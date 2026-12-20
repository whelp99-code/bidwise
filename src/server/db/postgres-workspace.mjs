import { WorkflowError, initialWorkflow, validateWorkflowState, workflowActions } from "../../domain/workflow.mjs";
import { normalizeLiveItem } from "../ingestion/live-normalize.mjs";
import { toLiveTender } from "../live-view.mjs";
import { readTenderSupplements, readTenderSupplementsBatch, readTenderOpening } from "./postgres-supplement-read.mjs";
import { createHash } from "node:crypto";
import { normalizeWorkspaceFilters, validateContinuation, createWorkspaceAccumulator } from "../workspace-query.mjs";
import { createWorkspaceTrends, readWorkspaceTrendHistory } from "./postgres-workspace-trends.mjs";
import { readWorkspaceSourceHealth } from "./postgres-source-health.mjs";
import { readCompanyInTransaction } from './postgres-company-profile.mjs';
import { readConditionInTransaction } from './postgres-condition-read.mjs';
import { projectWorkspaceRules } from '../workspace-rules.mjs';
import { readRelatedContracts } from './postgres-contract-read.mjs';
import { buildGroundedAnalysis } from '../grounded-analysis.mjs';
import { hydrateWorkspaceAssignees } from './postgres-workspace-assignees.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLES = new Set(["Viewer", "Analyst", "Reviewer", "Admin"]);
const own = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fail = (code) => { throw new WorkflowError(code); };
const stable = (v) => Array.isArray(v) ? v.map(stable) : own(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
function iso(v, required = false) {
  if (v === null || v === undefined) { if (required) fail("STATE_INVALID"); return null; }
  const d = v instanceof Date ? v : new Date(v);
  if (!Number.isFinite(d.getTime())) fail("STATE_INVALID");
  return d.toISOString();
}
function asOf(v) {
  if (!(v instanceof Date) || !Number.isFinite(v.getTime())) fail("DB_UNAVAILABLE");
  return v.toISOString();
}
function exact(v, keys) { return own(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k)); }
function principal(v) {
  if (!exact(v, ["organizationId", "actorId"]) || !UUID.test(v.organizationId) || !UUID.test(v.actorId)) fail("VALIDATION_ERROR");
  return v;
}
function id(v) {
  if (typeof v !== "string" || v !== v.trim() || !v || v.length > 200 || v.includes("\0")) fail("VALIDATION_ERROR");
  return v;
}
function listInput(v) {
  if (!own(v) || !Object.hasOwn(v, "principal") || Object.keys(v).some((k) => !["principal", "afterId", "limit", "favorite"].includes(k))) fail("VALIDATION_ERROR");
  const afterId = v.afterId ?? null, limit = v.limit === undefined ? 50 : v.limit, favorite = v.favorite ?? null;
  if (afterId !== null) id(afterId);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (favorite !== null && typeof favorite !== "boolean")) fail("VALIDATION_ERROR");
  return { principal: principal(v.principal), afterId, limit, favorite };
}
function getInput(v) {
  if (!exact(v, ["principal", "tenderId"])) fail("VALIDATION_ERROR");
  return { principal: principal(v.principal), tenderId: id(v.tenderId) };
}
function searchInput(v) {
  if (!own(v) || !Object.hasOwn(v, "principal") || Object.keys(v).some(k => !["principal", "filters", "continuation"].includes(k))) fail("VALIDATION_ERROR");
  return { principal: principal(v.principal), filters: normalizeWorkspaceFilters(Object.hasOwn(v, "filters") ? v.filters : {}), continuation: validateContinuation(v.continuation ?? null) };
}
async function acquire(pool) {
  let timedOut = false, timer;
  const connected = Promise.resolve().then(() => pool.connect());
  const reclaim = connected.then((client) => {
    if (!timedOut) return;
    try { client.release(new Error("workspace late acquire")); } catch { /* late cleanup is consumed */ }
  }, () => undefined);
  void reclaim.catch(() => undefined);
  try {
    return await Promise.race([connected, new Promise((_, reject) => {
      timer = setTimeout(() => { timedOut = true; reject(new WorkflowError("DB_UNAVAILABLE")); }, 5000);
    })]);
  } finally {
    clearTimeout(timer); void connected.catch(() => undefined);
  }
}
function db(error) { if (error instanceof WorkflowError) throw error; fail("DB_UNAVAILABLE"); }
function tender(row, role) {
  const record = row.record;
  if (!row.revision_id || row.revision_entity_id !== row.id || row.disposition !== "CURRENT" || !same(record, row.revision_record) ||
    !same(row.source_raw, record?.raw) || row.redaction !== "ALLOWLIST_V1" || row.source_operation_id !== record?.operationId ||
    row.payload_hash !== record?.payloadHash || row.notice_ord !== record?.noticeOrd || iso(row.revision_time) !== record?.revisionTime ||
    record?.id !== row.id || record?.kind !== "tender" || record?.source !== row.source || record?.businessType !== row.business_type ||
    record?.naturalKey !== row.natural_key || record?.noticeNo !== row.notice_no || typeof record?.noticeNo !== "string" || !record.noticeNo) fail("STATE_INVALID");
  let canonical;
  try { canonical = normalizeLiveItem(row.source_raw, { operationId: row.source_operation_id, fetchedAt: record.collectedAt }); } catch { fail("STATE_INVALID"); }
  const optionalText = (value) => value === null || typeof value === "string";
  const optionalDate = (value) => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
  if (typeof canonical.noticeNo !== "string" || !canonical.noticeNo || !optionalText(canonical.title) ||
    !optionalText(canonical.agency) || !optionalText(canonical.sourceUrl) ||
    !optionalDate(canonical.publishedAt) || !optionalDate(canonical.deadline) ||
    !optionalDate(canonical.sourceAsOf) || !optionalDate(canonical.collectedAt)) fail("STATE_INVALID");
  const amount = row.amount === null ? null : Number(row.amount);
  if (!same(canonical, record) || canonical.id !== row.id || canonical.source !== row.source || canonical.businessType !== row.business_type ||
    canonical.naturalKey !== row.natural_key || canonical.noticeNo !== row.notice_no || canonical.title !== (row.title ?? null) ||
    canonical.amount !== amount || canonical.deadline !== iso(row.deadline) || canonical.sourceAsOf !== iso(row.source_as_of) ||
    canonical.collectedAt !== iso(row.collected_at) || canonical.noticeOrd !== row.notice_ord || canonical.revisionTime !== iso(row.revision_time) ||
    !Number.isFinite(canonical.amount ?? 0) || (canonical.amount ?? 0) < 0) fail("STATE_INVALID");
  if (row.version !== null && row.state === null) fail("STATE_INVALID");
  const state = row.state ?? initialWorkflow();
  validateWorkflowState(structuredClone(state));
  if (row.state !== null && state.version !== row.version) fail("STATE_INVALID");
  return { id: row.id, official: toLiveTender(canonical), internal: state, allowedActions: workflowActions(state, role),
    derived: { eligibility: "UNKNOWN", score: null, priority: "ADDITIONAL_REVIEW" }, ai: { status: "NOT_AVAILABLE" },
    source: { revisionId: row.revision_id, sourceRecordId: row.source_record_id, firstSeenAt: iso(row.first_seen, true) } };
}
const selectSql = (firstSeen, extraJoin = "") => `SELECT t.id,t.source,t.business_type,t.natural_key,t.notice_no,t.title,t.amount,t.deadline,t.source_as_of,t.collected_at,t.record,
 r.id revision_id,r.entity_id revision_entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record revision_record,
 s.operation_id source_operation_id,s.raw source_raw,s.redaction,w.version,w.state,
 ${firstSeen} first_seen
 FROM tender t LEFT JOIN tender_revision r ON r.entity_id=t.id AND r.id=t.current_revision_id LEFT JOIN source_record s ON s.id=r.source_record_id
 LEFT JOIN workflow_record w ON w.organization_id=$1 AND w.tender_id=t.id${extraJoin}`;
const SQL = selectSql('(SELECT MIN(s2.first_observed_at) FROM tender_revision r2 JOIN source_record s2 ON s2.id=r2.source_record_id WHERE r2.entity_id=t.id)');
const SCAN_SQL = selectSql('fs.first_seen', ` LEFT JOIN (
 SELECT r2.entity_id,MIN(s2.first_observed_at) first_seen FROM tender_revision r2
 JOIN source_record s2 ON s2.id=r2.source_record_id GROUP BY r2.entity_id
 ) fs ON fs.entity_id=t.id`);
// Internal helper: caller owns membership checks and the transaction. No nested read.
export async function readCanonicalTenderInTransaction(client, { organizationId, tenderId, role, lock = false }) {
  if (!UUID.test(organizationId) || !ROLES.has(role) || typeof lock !== 'boolean') fail('VALIDATION_ERROR');
  id(tenderId);
  const rows = (await client.query(`${SQL} WHERE t.id=$2${lock ? ' FOR SHARE OF t' : ''}`, [organizationId, tenderId])).rows;
  if (rows.length !== 1) fail('NOT_FOUND');
  return { tender: tender(rows[0], role), payloadHash: rows[0].payload_hash };
}
// Internal System decision only. Caller holds membership, tender/revision and
// workflow locks in its command transaction. Public workspace roles stay human.
export async function readCanonicalCancellationInTransaction(client, { organizationId, tenderId, revisionId }) {
  if (!UUID.test(organizationId)) fail('VALIDATION_ERROR');
  id(tenderId); id(revisionId);
  const rows = (await client.query(`${SQL} WHERE t.id=$2`, [organizationId, tenderId])).rows;
  if (rows.length !== 1) fail('NOT_FOUND');
  const item = tender(rows[0], 'System'); // Recompute and validate the full canonical chain.
  if (item.source.revisionId !== revisionId) fail('STALE_SOURCE');
  const conflict = (await client.query("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted", [tenderId])).rows[0]?.conflicted;
  if (typeof conflict !== 'boolean') fail('STATE_INVALID');
  const verified = !conflict && rows[0].source_raw.ntceKindNm === '취소공고';
  return { revisionId, eligibility:'UNKNOWN', award:{status:'UNKNOWN',awardId:null},
    cancel:{status:verified ? 'VERIFIED' : 'UNKNOWN',sourceRecordId:verified ? item.source.sourceRecordId : null} };
}
export function createPostgresWorkspaceRepository({ pool, documentReviewReader } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("pool with connect() is required");
  async function read(raw, single) {
    const dashboard = single === "dashboard", searching = single === "search" || dashboard;
    if (dashboard && !exact(raw, ["principal"])) fail("VALIDATION_ERROR");
    const related = single === 'contracts', documentReview=single==='documentReview';
    let input;
    if(documentReview){
      if(!exact(raw,['principal','tenderId','documentId','offset']))fail('VALIDATION_ERROR');
      input={...getInput({principal:raw.principal,tenderId:raw.tenderId}),documentId:raw.documentId,offset:raw.offset};
      if((input.documentId!==null&&!/^[a-f0-9]{64}$/.test(input.documentId))||!Number.isInteger(input.offset)||input.offset<0||input.offset>127||(input.documentId===null&&input.offset!==0))fail('VALIDATION_ERROR');
    }else if(related){
      if(!own(raw)||Object.keys(raw).some(k=>!['principal','tenderId','afterId','limit'].includes(k)))fail('VALIDATION_ERROR');
      input=getInput({principal:raw.principal,tenderId:raw.tenderId});input.afterId=raw.afterId??null;input.limit=raw.limit??20;
      if(input.afterId!==null)id(input.afterId);
      if(!Number.isInteger(input.limit)||input.limit<1||input.limit>100)fail('VALIDATION_ERROR');
    }else input = searching ? searchInput(raw) : single ? getInput(raw) : listInput(raw);
    let client, original, poisoned = false, started = false;
    const onError = () => { poisoned = true; };
    try {
      client = await acquire(pool); client.on("error", onError); original = client.query;
      client.query = async (...args) => { if (poisoned) fail("DB_UNAVAILABLE"); try { const result = await original.call(client, ...args); if (poisoned) fail("DB_UNAVAILABLE"); return result; } catch (error) { poisoned = true; throw error; } };
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); started = true;
      await client.query("SET LOCAL statement_timeout='5s'");
      const timestamp = asOf((await client.query("SELECT transaction_timestamp() AS as_of")).rows[0]?.as_of);
      const member = await client.query("SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true", [input.principal.organizationId, input.principal.actorId]);
      const role = member.rows[0]?.role; if (!ROLES.has(role)) fail("NOT_FOUND");
      if(documentReview&&!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
      const query=(sql,args)=>client.query(sql,args);
      const company=single==='analysis'||documentReview?null:await readCompanyInTransaction(query,input.principal,timestamp);
      const evaluate=async(item,evaluationAt,raw)=>{
        if(!company?.profile)return;
        const conditions=await readConditionInTransaction(query,{principal:input.principal,tenderId:item.id},{tender:item,payloadHash:item.official.revisionHash});
        const code=raw?.ntceInsttCd;
        const agencyCode=typeof code==='string'&&code.length>0&&code.length<=200&&code===code.trim()&&!/[\u0000-\u001f\u007f]/.test(code)?code:null;
        item.derived=projectWorkspaceRules({item,company,conditions,evaluationAt,agencyCode});
      };
      let output;
      if(documentReview){
        const rows=(await client.query(`${SQL} WHERE t.id=$2`,[input.principal.organizationId,input.tenderId])).rows;
        if(rows.length!==1)fail('NOT_FOUND');const current=tender(rows[0],role);
        if((await client.query("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[current.id])).rows[0]?.conflicted!==false)fail('STALE_SOURCE');
        if(typeof documentReviewReader!=='function')fail('DB_UNAVAILABLE');
        output=await documentReviewReader({principal:input.principal,tenderId:current.id,revisionId:current.source.revisionId,payloadHash:rows[0].payload_hash,documentId:input.documentId,offset:input.offset});
      }else if(single==='analysis'){
        const rows=(await client.query(`${SQL} WHERE t.id=$2`,[input.principal.organizationId,input.tenderId])).rows;
        if(rows.length!==1)fail('NOT_FOUND');const row=rows[0],current=tender(row,role);
        const conflicted=(await client.query("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[current.id])).rows[0]?.conflicted;
        const supplements=await readTenderSupplements(client,{tenderId:row.id,revisionId:row.revision_id,noticeNo:row.notice_no,noticeOrd:row.notice_ord,businessType:row.business_type});
        output=buildGroundedAnalysis({tender:current,supplements,asOf:timestamp,conflicted});
      } else if (single==='opening') {
        const rows=(await client.query(`${SQL} WHERE t.id=$2`,[input.principal.organizationId,input.tenderId])).rows;
        if(rows.length!==1)fail('NOT_FOUND');const row=rows[0],current=tender(row,role);
        if((await client.query("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[current.id])).rows[0]?.conflicted!==false)fail('STALE_SOURCE');
        output={asOf:timestamp,tenderId:current.id,tenderRevisionId:current.source.revisionId,linkage:'PUBLIC_SCOPE_ONLY',companySubmission:'UNKNOWN',opening:await readTenderOpening(client,{tenderId:row.id,revisionId:row.revision_id,noticeNo:row.notice_no,noticeOrd:row.notice_ord,businessType:row.business_type})};
      } else if (related) {
        const rows=(await client.query(`${SQL} WHERE t.id=$2`,[input.principal.organizationId,input.tenderId])).rows;
        if(rows.length!==1)fail('NOT_FOUND');
        const current=tender(rows[0],role);
        output={asOf:timestamp,tenderId:current.id,tenderRevisionId:current.source.revisionId,...await readRelatedContracts(client,{noticeNo:rows[0].notice_no,businessType:rows[0].business_type,afterId:input.afterId,limit:input.limit})};
      } else if (searching) {
        const evaluationAt = input.continuation?.evaluationAt ?? timestamp;
        if (evaluationAt > timestamp || new Date(timestamp) - new Date(evaluationAt) > 300000) fail("STALE_SOURCE");
        const result = createWorkspaceAccumulator(input.filters, evaluationAt, input.continuation?.anchor ?? null);
        const trends = dashboard ? createWorkspaceTrends(evaluationAt) : null;
        const hash = createHash("sha256"), deadline = performance.now() + 20000;
        // One ordered plan for the full snapshot; FETCH bounds row materialization.
        // The caller's ROLLBACK closes the cursor on any validation/query failure.
        await client.query(`DECLARE workspace_current_scan NO SCROLL CURSOR FOR ${SCAN_SQL} ORDER BY t.id COLLATE "C" ASC`, [input.principal.organizationId]);
        for (;;) {
          if (performance.now() > deadline) fail("DB_UNAVAILABLE");
          const batch = (await client.query('FETCH FORWARD 50 FROM workspace_current_scan')).rows;
          const items = batch.map(row => { if (performance.now() > deadline) fail("DB_UNAVAILABLE"); return tender(row, role); });
          for(let i=0;i<items.length;i++){if(performance.now()>deadline)fail('DB_UNAVAILABLE');await evaluate(items[i],evaluationAt,batch[i].record.raw);}
          const add = (index, regions) => {
            if (performance.now() > deadline) fail("DB_UNAVAILABLE");
            const row = batch[index], item = items[index];
            if (trends) trends.addCurrent(item);
            hash.update(JSON.stringify([item.id, row.revision_id, row.source_record_id, row.record, item.internal, item.derived, item.source.firstSeenAt, regions]));
            result.add(item, regions);
          };
          if (input.filters.region === null) items.forEach((_, index) => add(index, null));
          else if (batch.length) {
            const targets = batch.map(row => ({ tenderId: row.id, revisionId: row.revision_id, noticeNo: row.notice_no, noticeOrd: row.notice_ord, businessType: row.business_type }));
            for await (const { index, supplements } of readTenderSupplementsBatch(client, targets)) add(index, supplements.regions);
          }
          if (batch.length < 50) break;
        }
        await client.query('CLOSE workspace_current_scan');
        if (performance.now() > deadline) fail("DB_UNAVAILABLE");
        const fingerprint = hash.digest("hex");
        if (input.continuation && fingerprint !== input.continuation.fingerprint) fail("STALE_SOURCE");
        output = { ...result.finish(), asOf: timestamp, evaluationAt, fingerprint, appliedFilters: input.filters };
        if (trends) { await readWorkspaceTrendHistory(client, trends, { deadline }); output.trends = trends.finish(); }
        if (dashboard) output.sourceHealth = await readWorkspaceSourceHealth(client, { asOf: timestamp, deadline });
      } else if (single) {
        const rows = (await client.query(`${SQL} WHERE t.id=$2`, [input.principal.organizationId, input.tenderId])).rows;
        if (rows.length !== 1) fail("NOT_FOUND");
        const selected = tender(rows[0], role);
        await evaluate(selected,timestamp,rows[0].record.raw);
        selected.supplements = await readTenderSupplements(client, { tenderId: rows[0].id, revisionId: rows[0].revision_id, noticeNo: rows[0].notice_no, noticeOrd: rows[0].notice_ord, businessType: rows[0].business_type });
        output = { asOf: timestamp, tender: selected };
      } else {
        const values = [input.principal.organizationId];
        const after = input.afterId === null ? "" : ` AND t.id COLLATE "C" > $${values.push(input.afterId)}`;
        const favoriteIndex = input.favorite === null ? null : values.push(input.favorite);
        const favorite = favoriteIndex === null ? "" : ` AND CASE WHEN w.version IS NULL THEN false=$${favoriteIndex} WHEN jsonb_typeof(w.state->'favorite') IS DISTINCT FROM 'boolean' THEN true ELSE (w.state->>'favorite')::boolean=$${favoriteIndex} END`;
        values.push(input.limit + 1);
        const rows = (await client.query(`${SQL} WHERE true${after}${favorite} ORDER BY t.id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows;
        const all = rows.map((row) => tender(row, role)), items = all.slice(0, input.limit);
        for(let i=0;i<items.length;i++)await evaluate(items[i],timestamp,rows[i].record.raw);
        output = { asOf: timestamp, items, nextId: all.length > input.limit ? items.at(-1).id : null };
      }
      if(single===false||single===true||single==='search'||single==='dashboard'){
        const items=single===true?[output.tender]:[...(output.items??[]),...(output.aggregate?.todayQueue??[])];
        await hydrateWorkspaceAssignees(client,{organizationId:input.principal.organizationId,items,asOf:timestamp});
      }
      await client.query("COMMIT"); started = false; if (poisoned) fail("DB_UNAVAILABLE"); return output;
    } catch (error) {
      let finalError = error;
      if (started) {
        try { await original.call(client, "ROLLBACK"); }
        catch { poisoned = true; finalError = new WorkflowError("DB_UNAVAILABLE"); }
      }
      db(finalError);
    } finally {
      if (client) {
        client.removeListener("error", onError); client.query = original;
        try { client.release(poisoned ? new Error("workspace client discarded") : undefined); } catch { if (!poisoned) fail("DB_UNAVAILABLE"); }
      }
    }
  }
  return { list: (value = {}) => read(value, false), get: (value) => read(value, true), documentReview:value=>read(value,'documentReview'), analysis:value=>read(value,'analysis'), opening: value=>read(value,'opening'), contracts: value=>read(value,'contracts'), search: (value = {}) => read(value, "search"), dashboard: (value = {}) => read(value, "dashboard") };
}
