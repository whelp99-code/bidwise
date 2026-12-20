import {portalServiceDenied} from './portal-denial.mjs';
import crypto from "node:crypto";
import {collectionQuota} from "./collection-quota.mjs";
import {localCapRenewalDecision} from './local-cap-renewal.mjs';
import { ENDPOINTS, LIVE_OPERATION_IDS, CHANGE_DATE_OPERATIONS, validateLiveRequest } from "./live-client.mjs";
import { syncPostgres } from "./postgres-sync.mjs";
import { planIngestion, readPlanningState, validatePlanningOptions } from "./schedule-plan.mjs";
import { collectScheduledSupplements } from "./scheduled-supplements.mjs";

const COORDINATOR = 73103200;
const ORDER = LIVE_OPERATION_IDS;
const CLOSED = new Set(["INVALID_INPUT", "KEY_MISSING", "DB_UNAVAILABLE", "COORDINATOR_BUSY", "POLICY_MISSING", "POLICY_EXPIRED", "POLICY_CONFLICT", "PAUSED", "NO_DUE_WORK", "WAITING", "QUOTA_EXHAUSTED", "PERMANENT_UPSTREAM", "DENSE_WINDOW", "RETRY_SCHEDULED", "RUN_INTERRUPTED", "COVERAGE_NOT_ESTABLISHED", "REQUEST_BUDGET_EXCEEDED", "DAILY_BUDGET_EXCEEDED", "SYNC_BUSY", "HTTP_ERROR", "PORTAL_ERROR", "NETWORK_ERROR", "TIMEOUT", "MALFORMED_RESPONSE", "PAGINATION_INCONSISTENT", "NORMALIZATION_FAILED"]);
function fail(code) { const error = new Error(CLOSED.has(code) ? code : "DB_UNAVAILABLE"); error.code = error.message; throw error; }
for (const code of ["STATE_INVALID", "NOT_FOUND", "STALE_REVISION"]) CLOSED.add(code);
function closed(code) { return CLOSED.has(code) ? code : "DB_UNAVAILABLE"; }
function object(value) { return value && typeof value === "object" && !Array.isArray(value); }
function dictionary(value) { if (!object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false; for (const key in value) if (!Object.hasOwn(value, key)) return false; return true; }
function actualSignal(value) { return typeof AbortSignal !== "undefined" && value instanceof AbortSignal; }
function stamp(now) { return new Date(now()).toISOString(); }
function day(now) { const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now())); const get = (t) => p.find((x) => x.type === t)?.value; return `${get("year")}-${get("month")}-${get("day")}`; }
function nextKstDay(now) { const p = new Intl.DateTimeFormat("en", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now())); const get = (t) => +p.find((x) => x.type === t)?.value; return new Date(Date.UTC(get("year"), get("month") - 1, get("day") + 1, -9)).toISOString(); }
function policyShape(policy, now) {
  if (!dictionary(policy) || policy.version !== 1 || typeof policy.day !== "string" || policy.day !== day(now) || typeof policy.enabled !== "boolean" || !dictionary(policy.services) || !["version", "day", "enabled", "services"].every((k) => Object.hasOwn(policy, k)) || !Object.keys(policy).every((k) => ["version", "day", "enabled", "services", "resumeOperations"].includes(k))) fail("INVALID_INPUT");
  for (const service of ["tender", "award", "contract"]) { try { collectionQuota(policy.services[service]); } catch { fail("INVALID_INPUT"); } }
  if (Object.keys(policy.services).length !== 3 || !["tender", "award", "contract"].every((key) => Object.hasOwn(policy.services, key))) fail("INVALID_INPUT");
  const resumed = policy.resumeOperations ?? [];
  if (!Array.isArray(resumed) || new Set(resumed).size !== resumed.length || !resumed.every((id) => ORDER.includes(id)) || (!policy.enabled && resumed.length)) fail("INVALID_INPUT");
  if (policy.enabled && Object.values(policy.services).some((x) => collectionQuota(x).allowance < 1)) fail("POLICY_CONFLICT");
  return { ...policy, resumeOperations: resumed };
}
async function tx(client, work) { await client.query("BEGIN"); try { const value = await work(); await client.query("COMMIT"); return value; } catch (error) { try { await client.query("ROLLBACK"); } catch { error.destroyClient = true; } throw error; } }
async function xact(client, work) { return tx(client, async () => { await client.query("SELECT pg_advisory_xact_lock($1)", [73103002]); return work(); }); }
async function checkout(pool) {
  if (!pool?.connect) fail("DB_UNAVAILABLE");
  const client = await pool.connect().catch(() => fail("DB_UNAVAILABLE"));
  let acquired;
  try { acquired = (await client.query("SELECT pg_try_advisory_lock($1) AS acquired", [COORDINATOR])).rows[0]?.acquired === true; } catch { try { client.release(new Error("discard")); } catch {} fail("DB_UNAVAILABLE"); }
  return { client, acquired };
}
async function release(client, held, poison) {
  let bad = poison;
  if (held && !bad) try { if ((await client.query("SELECT pg_advisory_unlock($1) AS released", [COORDINATOR])).rows[0]?.released !== true) bad = new Error("discard"); } catch { bad = new Error("discard"); }
  try { if (typeof client.release !== "function") throw new Error("discard"); client.release(bad); } catch { fail("DB_UNAVAILABLE"); }
  if (bad && !poison) fail("DB_UNAVAILABLE");
}
function facade(client, state) { return { connect: async () => ({ query: (...args) => { if (state.poison) fail("DB_UNAVAILABLE"); return client.query(...args); }, on: (...args) => client.on?.(...args), removeListener: (...args) => client.removeListener?.(...args), release: (reason) => { if (reason) state.poison = reason; } }) }; }
function guardedClient(client, state) { return new Proxy(client, { get(target, key) { if (key === "query") return async (...args) => { if (state.poison) fail("DB_UNAVAILABLE"); try { const result = await target.query(...args); if (state.poison) fail("DB_UNAVAILABLE"); return result; } catch (error) { if (args[0] === "ROLLBACK") { state.poison = new Error("discard"); error.destroyClient = true; } throw error; } }; const value = target[key]; return typeof value === "function" ? value.bind(target) : value; } }); }
function responseCode(response, payload) { return portalServiceDenied({status:response?.status,resultCode:payload?.response?.header?.resultCode??payload?.header?.resultCode}); }
function parseKst(value) { return new Date(Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8), +value.slice(8, 10) - 9, +value.slice(10))); }
function kst(date) { const p = new Intl.DateTimeFormat("en", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date); const get = (t) => p.find((x) => x.type === t)?.value; return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}`; }
function split(window) { const start = parseKst(window.start); const end = parseKst(window.end); const minutes = Math.floor((+end - +start) / 60000) + 1; if (minutes <= 1) return null; const left = Math.floor(minutes / 2); return [{ start: window.start, end: kst(new Date(+start + (left - 1) * 60000)) }, { start: kst(new Date(+start + left * 60000)), end: window.end }]; }

export async function setSchedulerPolicy(input = {}) {
  if (!dictionary(input)) fail("INVALID_INPUT");
  const { pool, policy, now = () => new Date() } = input;
  if (typeof now !== "function" || !Number.isFinite(+new Date(now()))) fail("INVALID_INPUT");
  const configuredPolicy = policyShape(policy, now); const owner = await checkout(pool);
  if (!owner.acquired) { await release(owner.client, false); fail("COORDINATOR_BUSY"); }
  let poison;
  try {
    await xact(owner.client, async () => {
      const quotaWakeups=[];
      for (const service of ["tender", "award", "contract"]) {
        const allowance = collectionQuota(configuredPolicy.services[service]).allowance;
        const existing = await owner.client.query("SELECT used,budget_limit FROM ingestion_daily_usage WHERE service=$1 AND day=$2 FOR UPDATE", [service, configuredPolicy.day]);
        if (configuredPolicy.enabled && existing.rows[0] && existing.rows[0].used > allowance) fail("POLICY_CONFLICT");
        if (configuredPolicy.enabled) await owner.client.query("INSERT INTO ingestion_daily_usage(service,day,used,budget_limit,updated_at) VALUES($1,$2,0,$3,$4) ON CONFLICT(service,day) DO UPDATE SET budget_limit=EXCLUDED.budget_limit,updated_at=EXCLUDED.updated_at", [service, configuredPolicy.day, allowance, stamp(now)]);
        const raised=existing.rows[0]&&allowance>existing.rows[0].budget_limit;
        const operationIds=ORDER.filter(id=>ENDPOINTS[id].service===service&&(raised||configuredPolicy.resumeOperations.includes(id)));
        if(configuredPolicy.enabled&&operationIds.length)quotaWakeups.push({operationIds,allowance,used:existing.rows[0]?.used??0});
      }
      await owner.client.query("INSERT INTO ingestion_scheduler_policy(singleton,day,enabled,services,updated_at) VALUES(true,$1,$2,$3,$4) ON CONFLICT(singleton) DO UPDATE SET day=EXCLUDED.day,enabled=EXCLUDED.enabled,services=EXCLUDED.services,updated_at=EXCLUDED.updated_at", [configuredPolicy.day, configuredPolicy.enabled, configuredPolicy.services, stamp(now)]);
      if (configuredPolicy.resumeOperations.length) { await owner.client.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id = ANY($1)", [configuredPolicy.resumeOperations]); await owner.client.query("UPDATE ingestion_job SET status='RETRY',not_before=$2,code=NULL WHERE operation_id=ANY($1) AND status='PAUSED'", [configuredPolicy.resumeOperations, stamp(now)]); }
      // Replenishing a same-day allowance must not leave quota-only retries
      // sleeping until midnight. Preserve all unrelated backoff and pause state.
      for(const w of quotaWakeups)await owner.client.query(`UPDATE ingestion_job AS j SET not_before=$2,code=NULL
        FROM ingestion_scheduler_operation AS o
        WHERE j.operation_id=o.operation_id AND j.operation_id=ANY($1) AND o.paused_reason IS NULL
          AND j.status='RETRY' AND j.code='QUOTA_EXHAUSTED' AND j.not_before>$2
          AND (CASE WHEN j.mode='backfill' THEN floor($3::numeric*0.6)::integer ELSE $3::integer END)-$4::integer
            >= CASE WHEN j.operation_id=ANY($5) THEN 2 ELSE 1 END`,[w.operationIds,stamp(now),w.allowance,w.used,CHANGE_DATE_OPERATIONS]);
    });
    return { status: "CONFIGURED", day: configuredPolicy.day, enabled: configuredPolicy.enabled };
  } catch (error) { if (error?.destroyClient) poison = error; fail(closed(error?.code)); } finally { await release(owner.client, true, poison); }
}

export async function pauseScheduler(input = {}) {
  if (!dictionary(input) || typeof input.now !== "undefined" && typeof input.now !== "function") fail("INVALID_INPUT");
  const now = input.now ?? (() => new Date());
  if (!Number.isFinite(+new Date(now()))) fail("INVALID_INPUT");
  const owner = await checkout(input.pool);
  if (!owner.acquired) { await release(owner.client, false); fail("COORDINATOR_BUSY"); }
  let poison;
  try { const row = await xact(owner.client, () => owner.client.query("UPDATE ingestion_scheduler_policy SET enabled=false,updated_at=$1 WHERE singleton=true RETURNING day::text AS day", [stamp(now)])); return row.rows[0] ? { status: "PAUSED", day: row.rows[0].day } : { status: "SKIPPED", code: "POLICY_MISSING" }; }
  catch (error) { if (error?.destroyClient) poison = error; fail(closed(error?.code)); } finally { await release(owner.client, true, poison); }
}

// Worker opt-in only. Never bootstraps a missing policy, changes an allowance,
// clears an operation pause, or resets an existing day's usage.
export async function renewLocalCapPolicy(input={}) {
 if(!dictionary(input)||typeof input.now!=='undefined'&&typeof input.now!=='function')fail('INVALID_INPUT');
 let captured;try{captured=new Date((input.now??(()=>new Date()))());}catch{fail('INVALID_INPUT');}if(!Number.isFinite(+captured))fail('INVALID_INPUT');
 const now=()=>captured,currentDay=day(now),owner=await checkout(input.pool);
 if(!owner.acquired){await release(owner.client,false);return {status:'SKIPPED',code:'COORDINATOR_BUSY',day:currentDay};}
 let poison;
 try{return await xact(owner.client,async()=>{
  const policy=(await owner.client.query('SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true FOR UPDATE')).rows[0]??null;
  let decision;try{decision=localCapRenewalDecision(policy,currentDay);}catch{fail('POLICY_CONFLICT');}
  const skipped={MISSING:'POLICY_MISSING',PAUSED:'PAUSED',FUTURE:'POLICY_EXPIRED',MANUAL:'MANUAL_POLICY'};
  if(skipped[decision])return {status:'SKIPPED',code:skipped[decision],day:currentDay};
  for(const service of ['tender','award','contract']){
   const allowance=collectionQuota(policy.services[service]).allowance;
   if(decision==='RENEW')await owner.client.query('INSERT INTO ingestion_daily_usage(service,day,used,budget_limit,updated_at) VALUES($1,$2,0,$3,$4) ON CONFLICT(service,day) DO NOTHING',[service,currentDay,allowance,stamp(now)]);
   const row=(await owner.client.query('SELECT used,budget_limit FROM ingestion_daily_usage WHERE service=$1 AND day=$2 FOR UPDATE',[service,currentDay])).rows[0];
   if(!row||!Number.isSafeInteger(row.used)||row.used<0||row.used>allowance||row.budget_limit!==allowance)fail('POLICY_CONFLICT');
  }
  if(decision==='RENEW')await owner.client.query('UPDATE ingestion_scheduler_policy SET day=$1,updated_at=$2 WHERE singleton=true',[currentDay,stamp(now)]);
  return {status:decision==='RENEW'?'RENEWED':'CURRENT',code:null,day:currentDay};
 });}catch(error){if(error?.destroyClient)poison=error;fail(closed(error?.code));}
 finally{await release(owner.client,true,poison);}
}

export async function runIngestionTick(input = {}) {
  if (!dictionary(input)) return { status: "FAILED", code: "INVALID_INPUT", tickId: null, requests: 0, jobs: [] };
  const { pool, serviceKey, mode = "incremental", from, to, maxRequests = 20, rows = 100, now = () => new Date(), fetchImpl = fetch, sleep, signal } = input;
  try { if (signal != null && !actualSignal(signal) || typeof now !== "function" || !Number.isFinite(+new Date(now())) || !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 20 || !Number.isInteger(rows) || rows < 1 || rows > 100 || typeof fetchImpl !== "function") fail("INVALID_INPUT"); validatePlanningOptions({ mode, from, to, maxJobs: 5 }, now()); validateLiveRequest({ operationId: ORDER[0], serviceKey, window: { start: "202601010000", end: "202601010000" }, rows, maxRequests }); } catch (error) { return { status: "FAILED", code: closed(error?.code), tickId: null, requests: 0, jobs: [] }; }
  if (signal?.aborted) return { status: "SKIPPED", code: "RUN_INTERRUPTED", tickId: null, requests: 0, jobs: [] };
  let owner; let poison; let abort; let handler; let cancel; let facadeState; let fatalWrite; let tickId = null; let total = 0; const jobs = []; const supplements = [];
  const extra = () => supplements.length ? { supplements } : {};
  try {
    owner = await checkout(pool);
    const rawClient = owner.client; const shared = facadeState = { poison: undefined }; owner.client = guardedClient(rawClient, shared);
    fatalWrite = async (...args) => { try { return await owner.client.query(...args); } catch { shared.poison = new Error("discard"); fail("DB_UNAVAILABLE"); } };
    if (!owner.acquired) return { status: "FAILED", code: "COORDINATOR_BUSY", tickId: null, requests: 0, jobs: [] };
    abort = new AbortController(); handler = () => { shared.poison = new Error("discard"); poison = shared.poison; abort.abort(); }; owner.client.on?.("error", handler); const cancelled = () => signal?.aborted === true; cancel = () => abort.abort(); signal?.addEventListener("abort", cancel, { once: true });
    if (cancelled()) return { status: "SKIPPED", code: "RUN_INTERRUPTED", tickId: null, requests: 0, jobs: [] };
    const policy = await owner.client.query("SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true");
    if (poison) fail("DB_UNAVAILABLE");
    if (cancelled()) return { status: "SKIPPED", code: "RUN_INTERRUPTED", tickId: null, requests: 0, jobs: [] };
    const current = day(now);
    if (!policy.rows[0]) return { status: "SKIPPED", code: "POLICY_MISSING", tickId: null, requests: 0, jobs: [] };
    if (!policy.rows[0].enabled) return { status: "SKIPPED", code: "PAUSED", tickId: null, requests: 0, jobs: [] };
    if (policy.rows[0].day !== current) return { status: "SKIPPED", code: "POLICY_EXPIRED", tickId: null, requests: 0, jobs: [] };
    await xact(owner.client, async () => { await owner.client.query("UPDATE ingestion_tick SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$1 WHERE status='RUNNING'", [stamp(now)]); await owner.client.query("UPDATE ingestion_job SET status='RETRY',not_before=$1,code='RUN_INTERRUPTED' WHERE status='RUNNING'", [stamp(now)]); });
    tickId = crypto.randomUUID(); await owner.client.query("INSERT INTO ingestion_tick(id,mode,status,started_at) VALUES($1,$2,'RUNNING',$3)", [tickId, mode, stamp(now)]);
    const state = facadeState; const leased = facade(owner.client, state);
    const supplementalMode = mode !== "backfill";
    const supplementalFirst = supplementalMode && (await owner.client.query("SELECT (count(*) % 2)::int AS parity FROM ingestion_tick WHERE mode IN ('incremental','reconcile')")).rows[0].parity === 0;
    const runSupplements = async () => {
      if (!supplementalMode || cancelled() || total >= maxRequests || day(now) !== current) return;
      await collectScheduledSupplements({ client: owner.client, pool: leased, serviceKey, now, rows, signal: abort.signal, remaining: () => maxRequests - total, fetchImpl, onOutcome: (outcome) => supplements.push(outcome),
        reserve: async () => {
          if (poison || state.poison || abort.signal.aborted || day(now) !== current) fail("DB_UNAVAILABLE");
          const reserved = await fatalWrite("UPDATE ingestion_tick SET requests=requests+1 WHERE id=$1 AND status='RUNNING' AND requests<$2 RETURNING requests", [tickId, maxRequests]);
          if (!reserved.rows[0]) fail("REQUEST_BUDGET_EXCEEDED");
          total = reserved.rows[0].requests;
          if (poison || state.poison || abort.signal.aborted || day(now) !== current) fail("DB_UNAVAILABLE");
        }
      });
    };
    if (supplementalFirst) await runSupplements();
    if(cancelled())fail('RUN_INTERRUPTED');
    const busy = await owner.client.query("SELECT operation_id FROM ingestion_scheduler_operation WHERE paused_reason IS NOT NULL OR operation_id IN (SELECT operation_id FROM ingestion_job WHERE status IN ('PENDING','RUNNING','RETRY','PAUSED'))");
    const selected = ORDER.filter((id) => !busy.rows.some((row) => row.operation_id === id));
    if (selected.length) { const planned = planIngestion({ ...(await readPlanningState(leased)), now: now(), operations: selected, mode, from, to, maxJobs: 35 }); const generation = mode === "reconcile" ? day(now).replaceAll("-", "") : "once"; for (const job of planned.jobs) {if(cancelled())fail('RUN_INTERRUPTED');await owner.client.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,$2,$3,$4,$5,$6,'PENDING',$7) ON CONFLICT(operation_id,mode,window_start,window_end,generation) DO NOTHING", [crypto.randomUUID(), job.operationId, mode, job.window.start, job.window.end, generation, stamp(now)]); } }
    const heads = await owner.client.query("SELECT DISTINCT ON (j.operation_id) j.*,o.paused_reason,o.last_attempt_at FROM ingestion_job j JOIN ingestion_scheduler_operation o USING(operation_id) WHERE j.status IN ('PENDING','RETRY','PAUSED') ORDER BY j.operation_id,j.window_start,j.id");
    const eligible = heads.rows.filter((job) => job.mode === mode && !job.paused_reason && job.status !== "PAUSED" && +new Date(job.not_before) <= +new Date(now())).sort((a, b) => (+new Date(a.last_attempt_at || 0)) - (+new Date(b.last_attempt_at || 0) || 0) || a.window_start.localeCompare(b.window_start) || ORDER.indexOf(a.operation_id) - ORDER.indexOf(b.operation_id)).slice(0, 5);
    for (const job of eligible) {
      if (poison || state.poison) fail("DB_UNAVAILABLE");
      if (cancelled()) { await fatalWrite("UPDATE ingestion_job SET status='RETRY',code='RUN_INTERRUPTED',not_before=$2 WHERE id=$1 AND status='RUNNING'", [job.id, stamp(now)]); await fatalWrite("UPDATE ingestion_tick SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$2 WHERE id=$1", [tickId, stamp(now)]); return { status: "FAILED", code: "RUN_INTERRUPTED", tickId, requests: total, jobs, ...extra() }; }
      if (day(now) !== current) break;
      const currentHead = await owner.client.query("SELECT j.status,j.window_start,j.not_before,o.paused_reason FROM ingestion_job j JOIN ingestion_scheduler_operation o USING(operation_id) WHERE j.operation_id=$1 AND j.status IN ('PENDING','RETRY','PAUSED') ORDER BY j.window_start,j.id LIMIT 1", [job.operation_id]);
      if (!currentHead.rows[0] || currentHead.rows[0].paused_reason || currentHead.rows[0].status === "PAUSED" || currentHead.rows[0].window_start !== job.window_start || +new Date(currentHead.rows[0].not_before) > +new Date(now())) continue;
      const service = ENDPOINTS[job.operation_id].service; const settings = policy.rows[0].services[service]; const cap = mode === "backfill" ? Math.floor(collectionQuota(settings).allowance * .6) : collectionQuota(settings).allowance;
      const usage = await owner.client.query("SELECT used FROM ingestion_daily_usage WHERE service=$1 AND day=$2", [service, current]); const used = usage.rows[0]?.used ?? 0; const full = Math.min(maxRequests, cap); const tickLimited = maxRequests - total < full; const dailyLimited = cap - used < full; const budget = Math.min(maxRequests - total, cap - used);
      const minimumRequests = CHANGE_DATE_OPERATIONS.includes(job.operation_id) ? 2 : 1;
      if (budget < minimumRequests) { const waitDaily=cap-used < minimumRequests; await owner.client.query("UPDATE ingestion_job SET status='RETRY',not_before=$2,code=$3 WHERE id=$1", [job.id, waitDaily ? nextKstDay(now) : new Date(+new Date(now()) + 60000).toISOString(), waitDaily ? "QUOTA_EXHAUSTED" : "RETRY_SCHEDULED"]); continue; }
      await xact(owner.client, async () => { await owner.client.query("UPDATE ingestion_job SET status='RUNNING',attempts=attempts+1,last_attempt_at=$2 WHERE id=$1", [job.id, stamp(now)]); await owner.client.query("UPDATE ingestion_scheduler_operation SET last_attempt_at=$2 WHERE operation_id=$1", [job.operation_id, stamp(now)]); });
      let permanent = false;
      const wrappedFetch = async (url, options) => {
        if (cancelled()) fail("RUN_INTERRUPTED"); if (poison || state.poison || abort.signal.aborted || day(now) !== current) fail("DB_UNAVAILABLE");
        const reserved = await owner.client.query("UPDATE ingestion_tick SET requests=requests+1 WHERE id=$1 AND status='RUNNING' AND requests<$2 RETURNING requests", [tickId, maxRequests]); if (!reserved.rows[0]) fail("REQUEST_BUDGET_EXCEEDED"); total = reserved.rows[0].requests;
        if (cancelled()) fail("RUN_INTERRUPTED"); if (poison || state.poison || abort.signal.aborted || day(now) !== current) fail("DB_UNAVAILABLE");
        const response = await fetchImpl(url, { ...options, signal: AbortSignal.any([options.signal, abort.signal]) }); if (responseCode(response)) permanent = true;
        return { ok: response?.ok, status: response?.status, json: async () => { const payload = await response.json(); if (responseCode(response, payload)) permanent = true; return payload; } };
      };
      const outcome = await syncPostgres({ pool: leased, operationId: job.operation_id, dateBasis:CHANGE_DATE_OPERATIONS.includes(job.operation_id) ? "REGISTERED_AND_CHANGED" : "REGISTERED", serviceKey, window: { start: job.window_start, end: job.window_end }, maxRequests: budget, rows, dailyLimit: cap, now, fetchImpl: wrappedFetch, sleep });
      const code = closed(outcome.code); const entry = { jobId: job.id, operationId: job.operation_id, window: { start: job.window_start, end: job.window_end }, status: outcome.status, code: outcome.code ?? null, requests: outcome.requests, received: outcome.received }; jobs.push(entry);
      if (poison || state.poison) { poison = poison ?? state.poison; fail("DB_UNAVAILABLE"); }
      if (cancelled()) { await fatalWrite("UPDATE ingestion_job SET status='RETRY',code='RUN_INTERRUPTED',not_before=$2 WHERE id=$1 AND status='RUNNING'", [job.id, stamp(now)]); await fatalWrite("UPDATE ingestion_tick SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$2 WHERE id=$1 AND status='RUNNING'", [tickId, stamp(now)]); return { status: "FAILED", code: "RUN_INTERRUPTED", tickId, requests: total, jobs, ...extra() }; }
      if (outcome.code === "DB_UNAVAILABLE") fail("DB_UNAVAILABLE");
      if (outcome.status === "SUCCEEDED") await owner.client.query("UPDATE ingestion_job SET status='SUCCEEDED',completed_at=$2,code=NULL WHERE id=$1", [job.id, stamp(now)]);
      else if (permanent) { await xact(owner.client, async () => { await owner.client.query("UPDATE ingestion_job SET status='PAUSED',code='PERMANENT_UPSTREAM' WHERE id=$1", [job.id]); await owner.client.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id IN (SELECT operation_id FROM ingestion_scheduler_operation WHERE operation_id=ANY($1))", [ORDER.filter((id) => ENDPOINTS[id].service === service)]); }); entry.code = "PERMANENT_UPSTREAM"; }
      else if (code === "REQUEST_BUDGET_EXCEEDED" && budget === full && split(entry.window)) { const children = split(entry.window); await xact(owner.client, async () => { await owner.client.query("UPDATE ingestion_job SET status='SPLIT',code='REQUEST_BUDGET_EXCEEDED',completed_at=$2 WHERE id=$1", [job.id, stamp(now)]); for (const window of children) await owner.client.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,parent_id,status,not_before) VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING',$8)", [crypto.randomUUID(), job.operation_id, mode, window.start, window.end, job.generation, job.id, stamp(now)]); }); }
      else if (code === "REQUEST_BUDGET_EXCEEDED" && budget === full) await xact(owner.client, async () => { await owner.client.query("UPDATE ingestion_job SET status='PAUSED',code='DENSE_WINDOW' WHERE id=$1", [job.id]); await owner.client.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id=$1", [job.operation_id]); });
      else { const waitDaily = code === "DAILY_BUDGET_EXCEEDED" || (code === "REQUEST_BUDGET_EXCEEDED" && dailyLimited); const waitTick = !waitDaily && (code === "SYNC_BUSY" || (code === "REQUEST_BUDGET_EXCEEDED" && tickLimited)); await owner.client.query("UPDATE ingestion_job SET status='RETRY',not_before=$2,code=$3 WHERE id=$1", [job.id, waitDaily ? nextKstDay(now) : waitTick ? new Date(+new Date(now()) + 60000).toISOString() : new Date(+new Date(now()) + Math.min(60, 2 ** Math.min(job.attempts, 6)) * 60000).toISOString(), waitDaily ? "QUOTA_EXHAUSTED" : "RETRY_SCHEDULED"]); }
    }
    if (!supplementalFirst) await runSupplements();
    const pending = await owner.client.query("SELECT j.status,j.not_before,j.code,o.paused_reason FROM ingestion_job j JOIN ingestion_scheduler_operation o USING(operation_id) WHERE j.mode=$1 AND j.status IN ('PENDING','RETRY') AND o.paused_reason IS NULL", [mode]);
    const exhausted = pending.rows.some((row) => row.code === "QUOTA_EXHAUSTED");
    const waiting = pending.rows.some((row) => row.code !== "QUOTA_EXHAUSTED" && (row.status === "PENDING" || +new Date(row.not_before) > +new Date(now())));
    const noJobCode = exhausted ? "QUOTA_EXHAUSTED" : waiting ? "WAITING" : "NO_DUE_WORK";
    const completed = [...jobs, ...supplements];
    const terminal = completed.length && completed.every((job) => job.status === "SUCCEEDED") && !pending.rows.length ? "SUCCEEDED" : "PARTIAL"; const code = completed.length ? (terminal === "SUCCEEDED" ? null : completed.find((job) => job.code)?.code ?? noJobCode) : noJobCode;
    if (poison || facadeState?.poison) fail("DB_UNAVAILABLE");
    if (cancelled()) { await fatalWrite("UPDATE ingestion_tick SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$2 WHERE id=$1 AND status='RUNNING'", [tickId, stamp(now)]); return { status: "FAILED", code: "RUN_INTERRUPTED", tickId, requests: total, jobs, ...extra() }; }
    await fatalWrite("UPDATE ingestion_tick SET status=$2,code=$3,completed_at=$4 WHERE id=$1", [tickId, terminal, code, stamp(now)]);
    return { status: completed.length ? terminal : "SKIPPED", code, tickId, requests: total, jobs, ...extra() };
  } catch (error) { if (error?.destroyClient) poison = error; if (facadeState?.poison) poison = facadeState.poison; let code = !poison && signal?.aborted ? "RUN_INTERRUPTED" : closed(error?.code); if (tickId && !poison) { try { await fatalWrite("UPDATE ingestion_tick SET status=$2,code=$3,completed_at=$4 WHERE id=$1 AND status='RUNNING'", [tickId, code === "RUN_INTERRUPTED" ? "INTERRUPTED" : "FAILED", code, stamp(now)]); } catch { poison = facadeState?.poison ?? new Error("discard"); code = "DB_UNAVAILABLE"; } } return { status: "FAILED", code, tickId, requests: total, jobs, ...extra() }; }
  finally {
    if (owner?.client) {
      if (handler) owner.client.removeListener?.("error", handler);
      if (cancel) signal?.removeEventListener("abort", cancel);
      try { await release(owner.client, owner.acquired, poison ?? facadeState?.poison); }
      catch { return { status: "FAILED", code: "DB_UNAVAILABLE", tickId, requests: total, jobs, ...extra() }; }
    }
  }
}
