import {pauseCollectionService} from './portal-denial.mjs';
import {collectionQuota} from './collection-quota.mjs';
import crypto from "node:crypto";
import { createRequestBudget } from "./live-client.mjs";
import { fetchSupplementPage } from "./supplement-client.mjs";
import { buildSupplementSnapshot, normalizeSupplementRows, SupplementError } from "./supplement-normalize.mjs";
import { normalizeLiveItem } from "./live-normalize.mjs";

const CODES = new Set(["INVALID_INPUT", "KEY_MISSING", "NOT_FOUND", "STATE_INVALID", "SYNC_BUSY", "DB_UNAVAILABLE", "POLICY_MISSING", "POLICY_EXPIRED", "PAUSED", "DAILY_BUDGET_EXCEEDED", "REQUEST_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "NORMALIZATION_FAILED", "PAGINATION_INCONSISTENT", "STALE_REVISION", "RUN_INTERRUPTED"]);
const fail = (code) => { throw new SupplementError(CODES.has(code) ? code : "DB_UNAVAILABLE"); };
const stamp = (now) => new Date(now()).toISOString();
const day = (now) => new Date(new Date(now()).getTime() + 32_400_000).toISOString().slice(0, 10);
const stable = (value) => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
const output = (status, code, runId, requests = 0, received = 0, snapshotId = null, quality = null) => ({ status, code, runId, requests, received, snapshotId, quality });
const valid = (input) => input && typeof input === "object" && input.pool && typeof input.pool.connect === "function" && typeof input.tenderId === "string" && /^[0-9a-f]{64}$/.test(input.tenderId) && ["regions", "licenses", "opening"].includes(input.kind) && typeof input.serviceKey === "string" && input.serviceKey.trim() && Number.isInteger(input.rows ?? 100) && (input.rows ?? 100) > 0 && (input.rows ?? 100) <= 100 && Number.isInteger(input.maxRequests ?? 20) && (input.maxRequests ?? 20) > 0 && (input.maxRequests ?? 20) <= 20 && typeof (input.now ?? (() => new Date())) === "function" && typeof (input.fetchImpl ?? fetch) === "function" && Number.isInteger(input.timeoutMs ?? 20000) && (input.timeoutMs ?? 20000) > 0 && (input.timeoutMs ?? 20000) <= 20000;
const openingSourceSql=`SELECT t.id tender_id,t.current_revision_id,t.notice_no,t.business_type,t.record entity_record,r.id,r.entity_id,r.notice_ord,r.record,r.disposition,r.payload_hash,s.operation_id,s.raw,s.redaction
 FROM tender t JOIN tender_revision r ON r.id=t.current_revision_id AND r.entity_id=t.id JOIN source_record s ON s.id=r.source_record_id WHERE t.id=$1 FOR SHARE OF t,r,s`;
async function openingSource(client,tenderId){
 const row=(await client.query(openingSourceSql,[tenderId])).rows[0];if(!row)fail('NOT_FOUND');
 if(row.disposition!=='CURRENT'||row.payload_hash!==row.record?.payloadHash||!same(row.entity_record,row.record)||!same(row.raw,row.record?.raw))fail('STATE_INVALID');
 // Separate statement after the entity lock: observe a conflict committed while waiting.
 if((await client.query("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[tenderId])).rows[0]?.conflicted!==false)fail('STALE_REVISION');
 return targetFrom(row);
}
async function tx(client, work) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch { error.poison = true; }
    throw error;
  }
}
function targetFrom(row) {
  if (!row || row.redaction !== "ALLOWLIST_V1" || !row.raw || !row.record || row.entity_id !== row.tender_id || row.id !== row.current_revision_id || row.record.id !== row.tender_id || row.notice_no !== row.record.noticeNo || row.notice_ord !== row.record.noticeOrd || row.business_type !== row.record.businessType) fail("STATE_INVALID");
  let canonical; try { canonical = normalizeLiveItem(row.raw, { operationId: row.operation_id, fetchedAt: row.record.collectedAt }); } catch { fail("STATE_INVALID"); }
  if (!same(canonical, row.record) || !/^[0-9a-f]{64}$/.test(row.tender_id) || !/^[0-9a-f]{64}$/.test(row.id)) fail("STATE_INVALID");
  return { tenderId: row.tender_id, revisionId: row.id, noticeNo: row.notice_no, noticeOrd: row.notice_ord, businessType: row.business_type };
}
export async function syncTenderSupplement(input = {}) {
  if (!valid(input)||input.signal!==undefined&&!(input.signal instanceof AbortSignal)||input.expectedRevisionId!==undefined&&(typeof input.expectedRevisionId!=='string'||!/^[0-9a-f]{64}$/.test(input.expectedRevisionId))) return output("FAILED", !String(input?.serviceKey ?? "").trim() ? "KEY_MISSING" : "INVALID_INPUT", null);
  const now = input.now ?? (() => new Date()); let client; let runId = null; let committedRun=false; let requests = 0; let received = 0; let locked = false; let poisoned = false; let onError;
  const checkCancelled=()=>{if(input.signal?.aborted)fail('RUN_INTERRUPTED');};
  const quotaService=input.kind==='opening'?'award':'tender';
  try {
    checkCancelled();
    let late = false;
    let timer;
    const connected = Promise.resolve().then(() => input.pool.connect());
    connected.then((value) => {
      if (!late) return;
      try { value.release(new Error("late acquire")); } catch {}
    }, () => {});
    try {
      client = await Promise.race([connected, new Promise((_, reject) => {
        timer = setTimeout(() => { late = true; reject(new SupplementError("DB_UNAVAILABLE")); }, 5000);
      })]);
    } finally { clearTimeout(timer); }
    onError = () => { poisoned = true; }; client.on?.("error", onError);
    const lock = await client.query("SELECT pg_try_advisory_lock($1) acquired", [73103300]);
    if (!lock.rows[0]?.acquired) return output("FAILED", "SYNC_BUSY", null);
    locked = true;
    const target = await tx(client, async () => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [73103002]);
      await client.query("UPDATE tender_supplement_run SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$1 WHERE status='RUNNING'", [stamp(now)]);
      const found = input.kind==='opening'?null:await client.query("SELECT t.id tender_id,t.current_revision_id,t.notice_no,t.business_type,r.id,r.entity_id,r.notice_ord,r.record,s.operation_id,s.raw,s.redaction FROM tender t JOIN tender_revision r ON r.id=t.current_revision_id JOIN source_record s ON s.id=r.source_record_id WHERE t.id=$1", [input.tenderId]);
      if (found&&!found.rows[0]) fail("NOT_FOUND");
      const fixed = input.kind==='opening'?await openingSource(client,input.tenderId):targetFrom(found.rows[0]);
      if(input.expectedRevisionId!==undefined&&fixed.revisionId!==input.expectedRevisionId)fail('STALE_REVISION');
      checkCancelled();
      if(input.kind==='opening')normalizeSupplementRows({kind:input.kind,target:fixed,items:[],serviceKey:input.serviceKey});
      runId = crypto.randomUUID();
      await client.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,$4,'RUNNING',$5)", [runId, fixed.tenderId, fixed.revisionId, input.kind, stamp(now)]); return fixed;
    });
    committedRun=true;
    const budget = createRequestBudget(input.maxRequests ?? 20);
    const reserve = async () => tx(client, async () => {
      checkCancelled();
      await client.query("SELECT pg_advisory_xact_lock($1)", [73103002]);
      const policy = (await client.query("SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true")).rows[0];
      if (!policy) fail("POLICY_MISSING");
      if (policy.day !== day(now)) fail("POLICY_EXPIRED");
      if (!policy.enabled) fail("PAUSED");
      const service = policy.services?.[quotaService]; let quota;try{quota=collectionQuota(service);}catch{fail("STATE_INVALID");}
      const operations = input.kind==='opening'?await client.query("SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id='award-service'"):await client.query("SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%'");
      if (operations.rows.length !== (input.kind==='opening'?1:4)) fail("STATE_INVALID");
      if (operations.rows.some((row) => row.paused_reason)) fail("PAUSED");
      const usage = (await client.query("SELECT used,budget_limit FROM ingestion_daily_usage WHERE service=$2 AND day=$1 FOR UPDATE", [day(now),quotaService])).rows[0];
      if (!usage) fail("POLICY_MISSING");
      if (!Number.isInteger(usage.used) || !Number.isInteger(usage.budget_limit) || usage.used < 0 || usage.budget_limit < 1 || usage.budget_limit > 1000) fail("STATE_INVALID");
      if (usage.used >= Math.min(usage.budget_limit, quota.allowance)) fail("DAILY_BUDGET_EXCEEDED");
      await client.query("UPDATE ingestion_daily_usage SET used=used+1,updated_at=$2 WHERE service=$3 AND day=$1", [day(now), stamp(now),quotaService]); const run = await client.query("UPDATE tender_supplement_run SET requests=requests+1 WHERE id=$1 RETURNING requests", [runId]); requests = run.rows[0].requests;
    });
    let expected; const all = []; const identities = new Set();
    for (let pageNo = 1;; pageNo += 1) {
      checkCancelled();
      const page = await fetchSupplementPage({ kind: input.kind, target, serviceKey: input.serviceKey, pageNo, rows: input.rows ?? 100, budget, beforeRequest: reserve, fetchImpl: input.fetchImpl, timeoutMs: input.timeoutMs ?? 20000 });
      checkCancelled();
      if (expected == null) expected = page.totalCount;
      if (page.totalCount !== expected || page.items.length !== Math.min(input.rows ?? 100, expected - received)) fail("PAGINATION_INCONSISTENT");
      for (const item of page.items) {
        const key = JSON.stringify(input.kind==='opening'?[item.bidNtceNo,item.bidNtceOrd,item.bidClsfcNo,item.rbidNo]:input.kind === "regions" ? [item.bidNtceNo,item.bidNtceOrd,item.lmtSno] : [item.bidNtceNo,item.bidNtceOrd,item.lmtGrpNo,item.lmtSno]);
        if (identities.has(key)) fail("PAGINATION_INCONSISTENT");
        identities.add(key);
        all.push(item);
      }
      received += page.items.length;
      if (received === expected) break;
    }
    checkCancelled();
    const snapshot = buildSupplementSnapshot({ kind: input.kind, target, items: all });
    await tx(client, async () => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [73103002]);
      const current = await client.query("SELECT current_revision_id FROM tender WHERE id=$1 FOR UPDATE", [target.tenderId]);
      if (current.rows[0]?.current_revision_id !== target.revisionId) fail("STALE_REVISION");
      if(input.kind==='opening'&&!same(await openingSource(client,target.tenderId),target))fail('STALE_REVISION');
      checkCancelled();
      await client.query("INSERT INTO tender_supplement_snapshot(id,tender_id,revision_id,kind,payload,created_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING", [snapshot.id,target.tenderId,target.revisionId,input.kind,snapshot.payload,stamp(now)]);
      const stored = await client.query("SELECT payload FROM tender_supplement_snapshot WHERE id=$1", [snapshot.id]);
      if (!same(stored.rows[0]?.payload, snapshot.payload)) fail("STATE_INVALID");
      await client.query("UPDATE tender_supplement_run SET status='SUCCEEDED',snapshot_id=$2,completed_at=$3 WHERE id=$1", [runId,snapshot.id,stamp(now)]);
      checkCancelled();
    });
    return output("SUCCEEDED", null, runId, requests, received, snapshot.id, snapshot.payload.quality);
  } catch (error) {
    poisoned ||= Boolean(error?.poison);
    if(!committedRun)runId=null;
    const code = CODES.has(error?.code) ? error.code : "DB_UNAVAILABLE";
    if (client && runId) try { await tx(client, async () => { if(error?.serviceDenied===true)await pauseCollectionService(client.query.bind(client),quotaService); const row = await client.query("SELECT requests FROM tender_supplement_run WHERE id=$1 FOR UPDATE", [runId]); if (row.rows[0]) { requests = row.rows[0].requests; await client.query("UPDATE tender_supplement_run SET status='FAILED',code=$2,completed_at=$3 WHERE id=$1 AND status='RUNNING'", [runId,code,stamp(now)]); } }); } catch (secondary) { poisoned ||= Boolean(secondary?.poison); return output("FAILED", "DB_UNAVAILABLE", runId, requests, received); }
    return output("FAILED", code, runId, requests, received);
  } finally {
    if (!client) { /* acquisition failed before a connection existed */ } else {
    let cleanupFailed = poisoned;
    if (locked) {
      try {
        const unlock = await client.query("SELECT pg_advisory_unlock($1) unlocked", [73103300]);
        if (!unlock.rows[0]?.unlocked) cleanupFailed = true;
      } catch { cleanupFailed = true; }
    }
    client.removeListener?.("error", onError);
    try { client.release(cleanupFailed ? new Error("supplement discarded") : undefined); }
    catch { cleanupFailed = true; }
    if (cleanupFailed) return output("FAILED", "DB_UNAVAILABLE", runId, requests, received);
    }
  }
}
