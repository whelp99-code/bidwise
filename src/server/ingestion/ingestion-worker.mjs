import {collectionQuota} from './collection-quota.mjs';
import { validateLiveRequest, LIVE_OPERATION_IDS } from "./live-client.mjs";
import { isValidKstWindow, planIngestion } from "./schedule-plan.mjs";
import { runIngestionTick,renewLocalCapPolicy } from "./scheduled-runner.mjs";
import {validateLocalCapRenewalResult} from './local-cap-renewal.mjs';
import { selectSupplementCandidates } from "./supplement-schedule.mjs";
import { createCancellationWorkerStep, validateCancellationPrincipal } from '../workflow-cancellation-worker.mjs';
import {runFinalWinnerRefresh,validateRefreshStep} from '../db/postgres-final-winner-refresh.mjs';
import {createCompanyIdentityCodec} from '../company-identity-codec.mjs';

const OPERATIONS = LIVE_OPERATION_IDS;
const SERVICES = Object.freeze(["tender", "award", "contract"]);
const CODES = new Set([null, "INVALID_INPUT", "KEY_MISSING", "DB_UNAVAILABLE", "COORDINATOR_BUSY", "POLICY_MISSING", "POLICY_EXPIRED", "POLICY_CONFLICT", "PAUSED", "NO_DUE_WORK", "WAITING", "QUOTA_EXHAUSTED", "PERMANENT_UPSTREAM", "DENSE_WINDOW", "RETRY_SCHEDULED", "RUN_INTERRUPTED", "COVERAGE_NOT_ESTABLISHED", "REQUEST_BUDGET_EXCEEDED", "DAILY_BUDGET_EXCEEDED", "SYNC_BUSY", "HTTP_ERROR", "PORTAL_ERROR", "NETWORK_ERROR", "TIMEOUT", "MALFORMED_RESPONSE", "PAGINATION_INCONSISTENT", "NORMALIZATION_FAILED"]);
const TICK_STATUSES = new Set(["SUCCEEDED", "PARTIAL", "SKIPPED", "FAILED"]);
for (const code of ["STATE_INVALID", "NOT_FOUND", "STALE_REVISION"]) CODES.add(code);
const DB_TICK_STATUSES = new Set(["RUNNING", "SUCCEEDED", "PARTIAL", "FAILED", "INTERRUPTED"]);
const JOB_STATUSES = new Set(["SUCCEEDED", "FAILED"]);
const HEAD_STATUSES = new Set(["PENDING", "RUNNING", "RETRY", "PAUSED"]);
const MODES = new Set(["incremental", "reconcile", "backfill"]);
const PAUSED_REASONS = new Set([null, "PERMANENT_UPSTREAM", "DENSE_WINDOW"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(code) { const error = new Error(code); error.code = code; throw error; }
function ownObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
function exactKeys(value, keys) { return ownObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)); }
function count(value, max = Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(value) && value >= 0 && value <= max; }
function uuid(value, nullable = false) { return (nullable && value === null) || typeof value === "string" && UUID.test(value); }
function validSignal(value) { return typeof AbortSignal !== "undefined" && value instanceof AbortSignal; }
function validDate(value) {
  if (value instanceof Date) return Number.isFinite(+value) ? new Date(+value) : null;
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const parsed = new Date(value);
  return Number.isFinite(+parsed) ? parsed : null;
}
function kstDay(value) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
function validDay(value) { return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) && isValidKstWindow(`${value.replaceAll("-", "")}0000`); }

function projectTick(value) {
  const hasSupplements = ownObject(value) && Object.hasOwn(value, "supplements");
  const keys = ["status", "code", "tickId", "requests", "jobs", ...(hasSupplements ? ["supplements"] : [])];
  if (!exactKeys(value, keys) || !TICK_STATUSES.has(value.status) || !CODES.has(value.code) || value.status === "SUCCEEDED" && value.code !== null || value.status === "FAILED" && value.code === null || !uuid(value.tickId, true) || !count(value.requests, 20) || !Array.isArray(value.jobs)) fail("WORKER_TICK_FAILED");
  if (hasSupplements && (!Array.isArray(value.supplements) || value.supplements.length > 10)) fail("WORKER_TICK_FAILED");
  const supplements = hasSupplements ? value.supplements.map(projectSupplement) : null;
  return { status: value.status, code: value.code, tickId: value.tickId, requests: value.requests, jobs: value.jobs.map(projectJob), ...(hasSupplements ? { supplements } : {}) };
}
function projectSupplement(value) {
  if (!exactKeys(value, ["runId", "tenderId", "kind", "status", "code", "requests", "received"]) || !uuid(value.runId, true) || typeof value.tenderId !== "string" || !/^[0-9a-f]{64}$/.test(value.tenderId) || !["regions", "licenses", "opening"].includes(value.kind) || !JOB_STATUSES.has(value.status) || !CODES.has(value.code) || !count(value.requests, 20) || !count(value.received, 2000) || (value.status === "SUCCEEDED" ? value.code !== null || value.runId === null : value.code === null)) fail("WORKER_TICK_FAILED");
  return { runId: value.runId, tenderId: value.tenderId, kind: value.kind, status: value.status, code: value.code, requests: value.requests, received: value.received };
}
function projectJob(value) {
  if (!exactKeys(value, ["jobId", "operationId", "window", "status", "code", "requests", "received"]) || !uuid(value.jobId) || !OPERATIONS.includes(value.operationId) || !exactKeys(value.window, ["start", "end"]) || !isValidKstWindow(value.window.start) || !isValidKstWindow(value.window.end) || value.window.start > value.window.end || !JOB_STATUSES.has(value.status) || !CODES.has(value.code) || value.status === "SUCCEEDED" && value.code !== null || value.status === "FAILED" && value.code === null || !count(value.requests, 20) || !count(value.received)) fail("WORKER_TICK_FAILED");
  return { jobId: value.jobId, operationId: value.operationId, window: { start: value.window.start, end: value.window.end }, status: value.status, code: value.code, requests: value.requests, received: value.received };
}

export function abortableSleep(milliseconds, signal) {
  return new Promise((resolve) => {
    let timer = null;
    const done = () => { if (timer !== null) clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    if (signal?.aborted) return done();
    timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function runIngestionWorker(input = {}) {
  if (!ownObject(input)) return { status: "FAILED", code: "INVALID_INPUT", ticks: 0, requests: 0 };
  const { pool, serviceKey, intervalMs = 60_000, signal, now = () => new Date(), fetchImpl = fetch, sleep = abortableSleep, onTick, runTick = runIngestionTick, cancellationPrincipal = null } = input;
  const {finalWinnerRefresh=null,runRefresh=runFinalWinnerRefresh}=input;
  const {localCapRenewal=false,renewPolicy=renewLocalCapPolicy}=input;
  try {
    if(typeof localCapRenewal!=='boolean'||typeof renewPolicy!=='function')fail('INVALID_INPUT');
    if (!pool?.connect || !Number.isInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 3_600_000 || typeof now !== "function" || typeof fetchImpl !== "function" || typeof sleep !== "function" || typeof runTick !== "function" || onTick != null && typeof onTick !== "function" || signal != null && !validSignal(signal)) fail("INVALID_INPUT");
    const capturedNow = validDate(now());
    if(cancellationPrincipal!==null)validateCancellationPrincipal(cancellationPrincipal);
    if(typeof runRefresh!=='function'||finalWinnerRefresh!==null&&(!exactKeys(finalWinnerRefresh,['identitySecret'])||!createCompanyIdentityCodec(finalWinnerRefresh.identitySecret).configured))fail('INVALID_INPUT');
    if (!capturedNow) fail("INVALID_INPUT");
    validateLiveRequest({ operationId: "tender-service", serviceKey, window: { start: "202601010000", end: "202601010000" }, rows: 1, maxRequests: 20 });
  } catch (error) {
    return { status: "FAILED", code: error?.code === "KEY_MISSING" ? "KEY_MISSING" : "INVALID_INPUT", ticks: 0, requests: 0 };
  }
  let ticks = 0;
  let requests = 0;
  const cancellationStep=cancellationPrincipal===null?null:createCancellationWorkerStep({pool,principal:cancellationPrincipal});
  while (!signal?.aborted) {
    let tick;
    let refresh=null;
    let renewal=null;
    const collect=async budget=>{
      if(!finalWinnerRefresh||signal?.aborted||budget<1)return;
      const r=await runRefresh({pool,serviceKey,identitySecret:finalWinnerRefresh.identitySecret,maxRequests:budget,signal,fetchImpl});
      validateRefreshStep(r,budget);
      refresh=r;if(r.code==='DB_UNAVAILABLE'||r.code==='STATE_INVALID'||r.code==='INVALID_INPUT')fail('WORKER_TICK_FAILED');
    };
    try {
      if(localCapRenewal)renewal=validateLocalCapRenewalResult(await renewPolicy({pool,now}));
      // Alternate first claim so neither date ingestion nor human refresh can
      // starve the other. Both share the existing 20-request iteration budget.
      if(renewal?.code==='COORDINATOR_BUSY')tick={status:'SKIPPED',code:'COORDINATOR_BUSY',tickId:null,requests:0,jobs:[]};
      else {
      if(ticks%2===0)await collect(20);
      const remaining=20-(refresh?.requests??0);
      tick=remaining>0&&!signal?.aborted?projectTick(await runTick({pool,serviceKey,mode:'incremental',maxRequests:remaining,signal,now,fetchImpl})):{status:'SKIPPED',code:signal?.aborted?'RUN_INTERRUPTED':'REQUEST_BUDGET_EXCEEDED',tickId:null,requests:0,jobs:[]};
      if(ticks%2!==0)await collect(20-tick.requests);
      }
    }
    catch { return { status: "FAILED", code: "WORKER_TICK_FAILED", ticks, requests }; }
    ticks += 1;
    requests += tick.requests+(refresh?.requests??0);
    if(refresh)tick={...tick,finalWinnerRefresh:refresh};
    if(renewal)tick={...tick,renewal};
    if(cancellationStep&&!signal?.aborted)tick={...tick,cancellations:await cancellationStep(tick)};
    try { await onTick?.(tick); }
    catch { return { status: "FAILED", code: "WORKER_OUTPUT_FAILED", ticks, requests }; }
    if(tick.cancellations?.status==='FAILED')return {status:'FAILED',code:'WORKFLOW_CANCELLATION_FAILED',ticks,requests};
    if (tick.status === "FAILED" && tick.code === "RUN_INTERRUPTED" && signal?.aborted) return { status: "STOPPED", code: null, ticks, requests };
    if (tick.status === "FAILED" && tick.code !== "COORDINATOR_BUSY") return { status: "FAILED", code: tick.code, ticks, requests };
    if (signal?.aborted) {
      if (["DB_UNAVAILABLE", "INVALID_INPUT", "KEY_MISSING"].includes(tick.code)) return { status: "FAILED", code: tick.code, ticks, requests };
      return { status: "STOPPED", code: null, ticks, requests };
    }
    if (["DB_UNAVAILABLE", "INVALID_INPUT", "KEY_MISSING"].includes(tick.code)) return { status: "FAILED", code: tick.code, ticks, requests };
    try { await sleep(intervalMs, signal); }
    catch { return signal?.aborted ? { status: "STOPPED", code: null, ticks, requests } : { status: "FAILED", code: "WORKER_WAIT_FAILED", ticks, requests }; }
  }
  return { status: "STOPPED", code: null, ticks, requests };
}

function projectServices(value) {
  if (!exactKeys(value, SERVICES)) fail("DB_UNAVAILABLE");
  const projected = {};
  for (const service of SERVICES) {
    const row = value[service];
    let q;try{q=collectionQuota(row);}catch{fail("DB_UNAVAILABLE");}
    projected[service] = { limit: q.limit, externalUsed: q.externalUsed, ...(q.basis==='LOCAL_CAP'?{basis:q.basis}:{}) };
  }
  return projected;
}
function projectPolicy(value) {
  if (value === null) return null;
  if (!exactKeys(value, ["day", "enabled", "services"]) || !validDay(value.day) || typeof value.enabled !== "boolean") fail("DB_UNAVAILABLE");
  return { day: value.day, enabled: value.enabled, services: projectServices(value.services) };
}
function projectLastTick(value) {
  if (value === null) return null;
  if (!exactKeys(value, ["id", "mode", "status", "code", "requests", "started_at", "completed_at"]) || !uuid(value.id) || !MODES.has(value.mode) || !DB_TICK_STATUSES.has(value.status) || !CODES.has(value.code) || !count(value.requests, 20) || !validDate(value.started_at) || value.completed_at !== null && !validDate(value.completed_at)) fail("DB_UNAVAILABLE");
  return { id: value.id, mode: value.mode, status: value.status, code: value.code, requests: value.requests, startedAt: validDate(value.started_at).toISOString(), completedAt: value.completed_at === null ? null : validDate(value.completed_at).toISOString() };
}
function projectRows(rows, kind) {
  if (!Array.isArray(rows) || rows.some((row) => !ownObject(row))) fail("DB_UNAVAILABLE");
  const map = new Map();
  for (const row of rows) { const key = row[kind]; if (typeof key !== "string" || map.has(key)) fail("DB_UNAVAILABLE"); map.set(key, row); }
  return map;
}
function projectOperation(value, id) {
  if (!value || !exactKeys(value, ["operation_id", "paused_reason", "last_attempt_at"]) || value.operation_id !== id || !PAUSED_REASONS.has(value.paused_reason) || value.last_attempt_at !== null && !validDate(value.last_attempt_at)) fail("DB_UNAVAILABLE");
  return { pausedReason: value.paused_reason, lastAttemptAt: value.last_attempt_at === null ? null : validDate(value.last_attempt_at).toISOString() };
}
function projectHead(value, id) {
  if (value === undefined) return null;
  if (!exactKeys(value, ["id", "operation_id", "mode", "status", "window_start", "window_end", "attempts", "not_before", "code"]) || !uuid(value.id) || value.operation_id !== id || !MODES.has(value.mode) || !HEAD_STATUSES.has(value.status) || !isValidKstWindow(value.window_start) || !isValidKstWindow(value.window_end) || value.window_start > value.window_end || !count(value.attempts) || !validDate(value.not_before) || !CODES.has(value.code)) fail("DB_UNAVAILABLE");
  return { id: value.id, mode: value.mode, status: value.status, window: { start: value.window_start, end: value.window_end }, attempts: value.attempts, notBefore: validDate(value.not_before).toISOString(), code: value.code };
}
function projectCheckpoint(value, id, asOf) {
  if (value === undefined) return null;
  if (!exactKeys(value, ["operation_id", "window_end", "completed_at"]) || value.operation_id !== id || !isValidKstWindow(value.window_end) || !validDate(value.completed_at) || +validDate(value.completed_at) > +asOf) fail("DB_UNAVAILABLE");
  const window = new Date(`${value.window_end.slice(0, 4)}-${value.window_end.slice(4, 6)}-${value.window_end.slice(6, 8)}T${value.window_end.slice(8, 10)}:${value.window_end.slice(10, 12)}:00+09:00`);
  if (+window > +asOf) fail("DB_UNAVAILABLE");
  return { windowEnd: value.window_end, completedAt: validDate(value.completed_at).toISOString() };
}

export async function readSchedulerStatus(input = {}) {
  if (!ownObject(input)) fail("INVALID_INPUT");
  const { pool, now = () => new Date() } = input;
  if (!pool?.connect || typeof now !== "function") fail("INVALID_INPUT");
  let asOf;
  try { asOf = validDate(now()); } catch { fail("INVALID_INPUT"); }
  if (!asOf) fail("INVALID_INPUT");
  let client;
  let poison = false;
  let inTransaction = false;
  let onError;
  try {
    client = await pool.connect();
    if (!client?.query || !client?.release) fail("DB_UNAVAILABLE");
    onError = () => { poison = true; };
    client.on?.("error", onError);
    const query = async (text, values) => { if (poison) fail("DB_UNAVAILABLE"); return client.query(text, values); };
    await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); inTransaction = true;
    const currentDay = kstDay(asOf);
    const policy = projectPolicy((await query("SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true")).rows[0] ?? null);
    const usage = (await query("SELECT service,used,budget_limit FROM ingestion_daily_usage WHERE day=$1", [currentDay])).rows;
    const lastTick = projectLastTick((await query("SELECT id,mode,status,code,requests,started_at,completed_at FROM ingestion_tick ORDER BY started_at DESC,id DESC LIMIT 1")).rows[0] ?? null);
    const operations = projectRows((await query("SELECT operation_id,paused_reason,last_attempt_at FROM ingestion_scheduler_operation")).rows, "operation_id");
    const heads = projectRows((await query("SELECT DISTINCT ON(operation_id) id,operation_id,mode,status,window_start,window_end,attempts,not_before,code FROM ingestion_job WHERE status IN('PENDING','RUNNING','RETRY','PAUSED') ORDER BY operation_id,window_start,id")).rows, "operation_id");
    const checkpoints = projectRows((await query("SELECT operation_id,window_end,completed_at FROM ingestion_checkpoint WHERE operation_id = ANY($1)", [OPERATIONS])).rows, "operation_id");
    await query("SET LOCAL statement_timeout='5s'");
    const dueSupplements = await selectSupplementCandidates({ query }, { now: asOf, limit: 10 });
    await query("COMMIT"); inTransaction = false;
    if (poison || operations.size !== OPERATIONS.length || [...operations.keys()].some((id) => !OPERATIONS.includes(id)) || [...heads.keys()].some((id) => !OPERATIONS.includes(id)) || [...checkpoints.keys()].some((id) => !OPERATIONS.includes(id))) fail("DB_UNAVAILABLE");
    const usageByService = projectRows(usage, "service");
    if ([...usageByService.keys()].some((service) => !SERVICES.includes(service))) fail("DB_UNAVAILABLE");
    for (const row of usageByService.values()) if (!exactKeys(row, ["service", "used", "budget_limit"]) || !count(row.used, 1000) || !count(row.budget_limit,1000) || row.budget_limit<1 || row.used>row.budget_limit) fail("DB_UNAVAILABLE");
    const projectedCheckpoints = Object.fromEntries(OPERATIONS.map((id) => [id, projectCheckpoint(checkpoints.get(id), id, asOf)]).filter(([, value]) => value));
    const planned = planIngestion({ checkpoints: projectedCheckpoints, fetches: [], now: asOf, mode: "incremental" });
    const planning = projectRows(planned.operations, "operationId");
    const state = !policy ? "MISSING" : !policy.enabled ? "PAUSED" : policy.day !== currentDay ? "EXPIRED" : "ACTIVE";
    return {
      version: 1, asOf: asOf.toISOString(), timezone: "Asia/Seoul", policy: { state, day: policy?.day ?? null, enabled: policy?.enabled ?? false },
      quota: SERVICES.map((service) => { const ledger=usageByService.get(service); const used = ledger?.used ?? null; const allowance = policy?.day === currentDay ? collectionQuota(policy.services[service]).allowance : null; return { service, day: currentDay, used, allowance, remaining: allowance === null || used === null ? null : Math.max(0, Math.min(allowance,ledger.budget_limit) - used), ...(policy?.services[service].basis==='LOCAL_CAP'?{basis:'LOCAL_CAP',externalUsed:null,portalRemaining:'UNKNOWN'}:{}) }; }),
      lastTick,
      supplements: {
        policyState: state,
        pausedReason: OPERATIONS.filter(id => id.startsWith("tender-")).map(id => projectOperation(operations.get(id), id).pausedReason).find(Boolean) ?? null,
        openingPausedReason: projectOperation(operations.get('award-service'),'award-service').pausedReason,
        dueCandidates: dueSupplements, sampleLimit: 10
      },
      operations: OPERATIONS.map((id) => { const operation = projectOperation(operations.get(id), id); const plan = planning.get(id); if (!plan || !exactKeys(plan, ["operationId", "intervalMinutes", "collectionAgeMinutes", "coverageLagMinutes", "nextDueAt", "status"]) || !["NO_CHECKPOINT", "DUE", "NOT_DUE"].includes(plan.status)) fail("DB_UNAVAILABLE"); return { operationId: id, ...operation, head: projectHead(heads.get(id), id), collectionAgeMinutes: plan.collectionAgeMinutes, coverageLagMinutes: plan.coverageLagMinutes, nextDueAt: plan.nextDueAt, coverageStatus: plan.status }; }),
      quality: "UNKNOWN", linkage: "UNKNOWN"
    };
  } catch (error) {
    if (inTransaction && !poison) { try { await client.query("ROLLBACK"); } catch { poison = true; } }
    if (error?.code === "INVALID_INPUT" && !client) throw error;
    fail("DB_UNAVAILABLE");
  } finally {
    if (client) {
      client.removeListener?.("error", onError);
      try { client.release(poison ? new Error("discard") : undefined); } catch { fail("DB_UNAVAILABLE"); }
    }
  }
}
