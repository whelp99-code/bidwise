import crypto from "node:crypto";
import { readCanonicalCancellationInTransaction } from './postgres-workspace.mjs';
import { readWorkflowAssessment, validateWorkflowAssessment } from './postgres-workflow-assessment.mjs';
import { readAwardScopeLink } from './postgres-award-link.mjs';
import {readFinalWinnerEvidence,readFinalWinnerCandidate,validateOutcomeProof} from './postgres-final-winner-read.mjs';
import {createPostgresSubmissionScopeRepository} from './postgres-submission-scope.mjs';
import {createCompanyIdentityCodec} from '../company-identity-codec.mjs';
import { WorkflowError, applyWorkflowCommand, initialWorkflow, requiredWorkflowRole, validateWorkflowCommandForExecution, validateWorkflowState, workflowActions } from "../../domain/workflow.mjs";

const CODES = new Set(["VALIDATION_ERROR","NOT_FOUND","FORBIDDEN","STALE_VERSION","INVALID_TRANSITION","ELIGIBILITY_FAILED","UNKNOWN_ACK_REQUIRED","CHECKLIST_INCOMPLETE","LINK_UNCERTAIN","STALE_SOURCE","IDEMPOTENCY_CONFLICT","STATE_INVALID","DB_UNAVAILABLE","EVIDENCE_UNAVAILABLE"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const COMMAND_TYPES = new Set(["START_REVIEW","MARK_INTERESTED","HOLD","EXCLUDE","APPROVE_PARTICIPATION","MARK_SUBMITTED","CONFIRM_WIN","CONFIRM_LOSS","SOURCE_CANCELLED","REOPEN","ASSIGN","SET_FAVORITE","ADD_NOTE","DELETE_NOTE","ADD_CHECKLIST","UPDATE_CHECKLIST","DELETE_CHECKLIST"]);
const STATUSES = new Set(["NEW","REVIEWING","INTERESTED","HOLD","PARTICIPATING","EXCLUDED","SUBMITTED","WON","LOST","CANCELLED"]);
const ROLES = new Set(["Viewer","Analyst","Reviewer","Admin","System"]);
const USER_ROLE_ORDER = ["Viewer","Analyst","Reviewer","Admin"];
const own = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => own(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v,k));
const uuid = (v) => typeof v === "string" && UUID.test(v);
const utc = (v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const bounded = (v, max) => typeof v === "string" && v === v.trim() && v.length > 0 && v.length <= max;
const stable = (v) => Array.isArray(v) ? v.map(stable) : own(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;
function hash(actorId, command) {
  try {
    return crypto.createHash("sha256").update(JSON.stringify(stable({ actorId, command }))).digest("hex");
  } catch { fail("VALIDATION_ERROR"); }
}
const fail = (code) => { throw new WorkflowError(CODES.has(code) ? code : "DB_UNAVAILABLE"); };
const nowIso = (now) => { const value = now(); if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail("DB_UNAVAILABLE"); return value.toISOString(); };
const evidenceCommand = (type, command) => ["APPROVE_PARTICIPATION","CONFIRM_WIN","SOURCE_CANCELLED"].includes(type) || (type === "CONFIRM_LOSS" && command.payload?.awardId != null);
function principal(value) { if (!exact(value,["organizationId","actorId"]) || !uuid(value.organizationId) || !uuid(value.actorId)) fail("VALIDATION_ERROR"); return value; }
function jsonSafeCommand(value) {
  const ancestors = new Set();
  function copy(input) {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (typeof input !== "object" || ancestors.has(input)) fail("VALIDATION_ERROR");
    const array = Array.isArray(input);
    if (Object.getPrototypeOf(input) !== (array ? Array.prototype : Object.prototype)) fail("VALIDATION_ERROR");
    ancestors.add(input);
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(descriptors);
    const entries = [];
    for (const key of keys) {
      if (typeof key !== "string") fail("VALIDATION_ERROR");
      if (array && key === "length") continue;
      const descriptor = descriptors[key];
      if (!Object.hasOwn(descriptor,"value") || !descriptor.enumerable) fail("VALIDATION_ERROR");
      // Arrays must be dense and have no properties that JSON would omit.
      if (array && key !== String(entries.length)) fail("VALIDATION_ERROR");
      entries.push([key,copy(descriptor.value)]);
    }
    if (array && entries.length !== descriptors.length.value) fail("VALIDATION_ERROR");
    ancestors.delete(input);
    return array ? entries.map(([,item]) => item) : Object.fromEntries(entries);
  }
  // Inspect descriptors without invoking accessors; retain a detached JSON value
  // so validation, hashing and execution all observe the same command.
  try { return copy(value); }
  catch { fail("VALIDATION_ERROR"); }
}
function commandShape(value) {
  value = jsonSafeCommand(value);
  if (!exact(value,["type","payload","expectedVersion","requestId"]) ||
    !COMMAND_TYPES.has(value.type) || !own(value.payload) ||
    !Number.isInteger(value.expectedVersion) || value.expectedVersion < 1 ||
    value.expectedVersion > 2147483646 || !uuid(value.requestId)) fail("VALIDATION_ERROR");
  return value;
}
function validRawEvidence(value, revisionId) {
  if (!exact(value,["revisionId","eligibility","award","cancel"]) ||
    value.revisionId !== revisionId || !["PASS","FAIL","UNKNOWN"].includes(value.eligibility) ||
    !exact(value.award,["status","awardId"]) || !["VERIFIED","UNKNOWN"].includes(value.award.status) ||
    (value.award.awardId !== null && typeof value.award.awardId !== "string") ||
    !exact(value.cancel,["status","sourceRecordId"]) || !["VERIFIED","UNKNOWN"].includes(value.cancel.status) ||
    (value.cancel.sourceRecordId !== null && typeof value.cancel.sourceRecordId !== "string")) fail("STALE_SOURCE");
  return value;
}
function enrichedEvidence(raw) {
  return {
    revisionId: raw.revisionId,
    eligibility: raw.eligibility,
    award: { ...raw.award, awardRevisionId: null, dbLinkVerified: false },
    cancel: { ...raw.cancel, dbLinkVerified: false },
  };
}
function validStoredResult(value, organizationId, tenderId, eventId) {
  if (!exact(value,["organizationId","tenderId","state","auditEventId"]) ||
    value.organizationId !== organizationId || value.tenderId !== tenderId || value.auditEventId !== eventId || !uuid(value.auditEventId)) fail("STATE_INVALID");
  validateWorkflowState(structuredClone(value.state));
  return value;
}
function validDetail(value) {
  const keys=["fromStatus","toStatus","changedFields","reason","reasonCode","noteId","itemId","authorization","previousSubmission","previousOutcome","evidence"];
  const changed = new Set(["status","favorite","assigneeId","internalDeadline","reason","reasonCode","notes","checklist","submission","outcome","cancellation"]);
  const submission = value?.previousSubmission;
  const outcome = value?.previousOutcome;
  const evidence = value?.evidence;
  // Historical events keep their original exact contract. New internal rule
  // assessments are additive and validated before read, write and replay.
  const evidenceKeys=["revisionId","eligibility","award","cancel","acknowledgeUnknown"];
  if (evidence && Object.hasOwn(evidence,'assessment')) { validateWorkflowAssessment(evidence.assessment); evidenceKeys.push('assessment'); }
  if (evidence && Object.hasOwn(evidence,'outcomeProof')) {
    validateOutcomeProof(evidence.outcomeProof);evidenceKeys.push('outcomeProof');
    if(value.fromStatus!=='SUBMITTED'||value.toStatus!==evidence.outcomeProof.outcome||evidence.award?.status!=='VERIFIED'||evidence.award?.dbLinkVerified!==true)fail('STATE_INVALID');
  }
  if (!exact(value,keys) || !STATUSES.has(value.fromStatus) || !STATUSES.has(value.toStatus) ||
    !Array.isArray(value.changedFields) || !value.changedFields.every((field) => typeof field === "string" && changed.has(field)) ||
    (value.reason !== null && !bounded(value.reason,2000)) || (value.reasonCode !== null && !bounded(value.reasonCode,64)) ||
    (value.noteId !== null && !uuid(value.noteId)) || (value.itemId !== null && !uuid(value.itemId)) ||
    !exact(value.authorization,["requiredRole","noteAuthorId"]) || !ROLES.has(value.authorization.requiredRole) ||
    (value.authorization.noteAuthorId !== null && !uuid(value.authorization.noteAuthorId)) ||
    (submission !== null && (!exact(submission,["submittedAt","confirmerId","waiverReason"]) || !utc(submission.submittedAt) || !uuid(submission.confirmerId) || (submission.waiverReason !== null && !bounded(submission.waiverReason,2000)))) ||
    (outcome !== null && (!exact(outcome,["kind","awardId","reason"]) || !["WON","LOST"].includes(outcome.kind) || (outcome.awardId !== null && !bounded(outcome.awardId,200)) || !bounded(outcome.reason,2000))) ||
    (evidence !== null && (!exact(evidence,evidenceKeys) || typeof evidence.revisionId !== "string" || !["PASS","FAIL","UNKNOWN"].includes(evidence.eligibility) || typeof evidence.acknowledgeUnknown !== "boolean" || !exact(evidence.award,["status","awardId","awardRevisionId","dbLinkVerified"]) || !["VERIFIED","UNKNOWN"].includes(evidence.award.status) || (evidence.award.awardId !== null && !bounded(evidence.award.awardId,200)) || (evidence.award.awardRevisionId !== null && !bounded(evidence.award.awardRevisionId,200)) || typeof evidence.award.dbLinkVerified !== "boolean" || !exact(evidence.cancel,["status","sourceRecordId","dbLinkVerified"]) || !["VERIFIED","UNKNOWN"].includes(evidence.cancel.status) || (evidence.cancel.sourceRecordId !== null && !bounded(evidence.cancel.sourceRecordId,200)) || typeof evidence.cancel.dbLinkVerified !== "boolean"))) fail("STATE_INVALID");
  return value;
}
function broadCommandAllowed(role, type) {
  const required = requiredWorkflowRole(type);
  return required === "System" ? role === "System" : role !== "System" && USER_ROLE_ORDER.indexOf(role) >= USER_ROLE_ORDER.indexOf(required);
}
function closed(error) { if (error instanceof WorkflowError) throw error; fail("DB_UNAVAILABLE"); }

export function createPostgresWorkflowRepository({ pool, now = () => new Date(), evidenceProvider, participationEvidence = 'PROVIDER', cancellationEvidence = 'PROVIDER', outcomeEvidence = 'PROVIDER', identitySecret } = {}) {
  if (!pool?.connect) throw new TypeError("pool with connect() is required");
  if (!['PROVIDER','WORKSPACE_RULES'].includes(participationEvidence)) throw new TypeError('WORKFLOW_CONFIG_INVALID');
  if (!['PROVIDER','CANONICAL_SOURCE'].includes(cancellationEvidence)) throw new TypeError('WORKFLOW_CONFIG_INVALID');
  if (!['PROVIDER','FINAL_WINNER'].includes(outcomeEvidence)) throw new TypeError('WORKFLOW_CONFIG_INVALID');
  const identityCodec=createCompanyIdentityCodec(identitySecret),scopeRepository=createPostgresSubmissionScopeRepository({pool});
  async function clientWork(callback) {
    let client;
    let poisoned = false;
    let failure;
    let originalQuery;
    const onError = () => { poisoned = true; };
    try {
      client = await pool.connect();
      client.on("error", onError);
      originalQuery = client.query;
      client.query = async (...args) => {
        if (poisoned) fail("DB_UNAVAILABLE");
        try {
          const result = await originalQuery.call(client,...args);
          if (poisoned) fail("DB_UNAVAILABLE");
          return result;
        }
        catch (error) { poisoned = true; throw error; }
      };
      const result = await callback({ client, poison: () => { poisoned = true; }, isPoisoned: () => poisoned });
      if (poisoned) fail("DB_UNAVAILABLE");
      return result;
    } catch (error) {
      failure = error;
      closed(error);
    } finally {
      if (client) {
        client.removeListener("error", onError);
        client.query = originalQuery;
        try { client.release(poisoned ? new Error("workflow client discarded") : undefined); }
        catch { if (!failure) fail("DB_UNAVAILABLE"); }
      }
    }
  }
  async function membership(client, p, lock = "FOR SHARE") {
    const row = await client.query(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true ${lock}`, [p.organizationId,p.actorId]);
    if (!row.rows[0]) fail("NOT_FOUND"); return row.rows[0].role;
  }
  async function tender(client, tenderId, lock = " FOR SHARE") {
    const row = await client.query(`SELECT t.id,t.business_type,t.notice_no,t.current_revision_id,r.notice_ord,r.source_record_id FROM tender t JOIN tender_revision r ON r.entity_id=t.id AND r.id=t.current_revision_id WHERE t.id=$1${lock}`, [tenderId]);
    if (!row.rows[0]) fail("NOT_FOUND"); return row.rows[0];
  }
  async function databaseNow(client) {
    const value=(await client.query('SELECT clock_timestamp() AS assessment_at')).rows[0]?.assessment_at;
    return nowIso(()=>value);
  }
  async function readOnly(p, tenderId, callback) {
    return clientWork(async ({client,isPoisoned}) => {
      try { await client.query("BEGIN READ ONLY"); const role=await membership(client,p,""); await tender(client,tenderId,""); const result=await callback(client,role); await client.query("COMMIT"); return result; }
      catch(error) { if (!isPoisoned()) { try { await client.query("ROLLBACK"); } catch {} } closed(error); }
    });
  }
  async function get({ principal: raw, tenderId }) {
    const p=principal(raw); if(typeof tenderId!=="string"||!tenderId||tenderId.length>200)fail("VALIDATION_ERROR");
    return readOnly(p,tenderId,async(client,role)=>{ const row=await client.query("SELECT version,state FROM workflow_record WHERE organization_id=$1 AND tender_id=$2",[p.organizationId,tenderId]); const state=row.rows[0]?.state ?? initialWorkflow(); validateWorkflowState(structuredClone(state)); if (row.rows[0] && state.version !== row.rows[0].version) fail("STATE_INVALID"); return {organizationId:p.organizationId,tenderId,state,allowedActions:workflowActions(state,role)}; });
  }
  async function events({ principal: raw, tenderId, limit = 100 }) {
    const p=principal(raw); if(typeof tenderId!=="string"||!tenderId||tenderId.length>200||!Number.isInteger(limit)||limit<1||limit>100)fail("VALIDATION_ERROR");
    return readOnly(p,tenderId,async(client)=>{ const rows=await client.query("SELECT id,event_type,actor_id,detail,occurred_at FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 ORDER BY occurred_at DESC,id DESC LIMIT $3",[p.organizationId,tenderId,limit]); return rows.rows.map(r=>({id:r.id,type:r.event_type,actorId:r.actor_id,detail:validDetail(r.detail),occurredAt:r.occurred_at.toISOString()})); });
  }
  async function provider(p,tenderRow,controller) {
    if (!evidenceProvider) return { revisionId:tenderRow.current_revision_id, eligibility:"UNKNOWN", award:{status:"UNKNOWN",awardId:null}, cancel:{status:"UNKNOWN",sourceRecordId:null} };
    let timer;
    try { return await Promise.race([Promise.resolve(evidenceProvider({organizationId:p.organizationId,tenderId:tenderRow.id,revisionId:tenderRow.current_revision_id,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new WorkflowError("EVIDENCE_UNAVAILABLE"));},1000);})]); }
    catch(error) { fail("EVIDENCE_UNAVAILABLE"); }
    finally { clearTimeout(timer); }
  }
  async function assignees({ principal: raw, tenderId, afterId = null, limit = 100 }) {
    const p=principal(raw);
    if(typeof tenderId!=='string'||!tenderId||tenderId.length>200||(afterId!==null&&!uuid(afterId))||!Number.isInteger(limit)||limit<1||limit>100)fail('VALIDATION_ERROR');
    return readOnly(p,tenderId,async client=>{
      const result=await client.query(`SELECT m.actor_id AS id,u.name
        FROM workflow_member m JOIN auth_user u ON u.id=m.actor_id
        WHERE m.organization_id=$1 AND m.active=true AND m.role IN ('Viewer','Analyst','Reviewer','Admin')
        AND ($2::uuid IS NULL OR m.actor_id>$2::uuid) ORDER BY m.actor_id LIMIT $3`,[p.organizationId,afterId,limit+1]);
      const items=result.rows.slice(0,limit).map(r=>({id:r.id,name:typeof r.name==='string'&&r.name.trim()?r.name.trim().slice(0,200):'이름 미등록'}));
      return {items,nextAfterId:result.rows.length>limit?items.at(-1).id:null};
    });
  }
  async function linkEvidence(client,e,t) {
    const verified = enrichedEvidence(validRawEvidence(e, t.current_revision_id));
    if (verified.award.status === "VERIFIED") {
      const linked=await readAwardScopeLink(client,{tenderId:t.id,revisionId:t.current_revision_id,awardId:verified.award.awardId});
      verified.award.awardRevisionId=linked.awardRevisionId; verified.award.dbLinkVerified=true;
    }
    if (verified.cancel.status === "VERIFIED") { const row=await client.query("SELECT source_record_id FROM tender_revision WHERE entity_id=$1 AND id=$2 FOR SHARE",[t.id,t.current_revision_id]); if(!row.rows[0] || row.rows[0].source_record_id!==verified.cancel.sourceRecordId) fail("LINK_UNCERTAIN"); verified.cancel.dbLinkVerified=true; }
    return verified;
  }
  async function outcomeStatus({principal:raw,tenderId}) {
    const p=principal(raw);if(typeof tenderId!=='string'||!tenderId||tenderId.length>200)fail('VALIDATION_ERROR');
    return clientWork(async({client,isPoisoned})=>{
      try {
        await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='5s'");await client.query("SET LOCAL lock_timeout='2s'");await client.query("SET LOCAL idle_in_transaction_session_timeout='10s'");
        if(!(await client.query('SELECT id FROM organization WHERE id=$1 FOR SHARE',[p.organizationId])).rowCount)fail('NOT_FOUND');
        const role=await membership(client,p);if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
        const t=await tender(client,tenderId);
        const row=(await client.query('SELECT version,state FROM workflow_record WHERE organization_id=$1 AND tender_id=$2 FOR SHARE',[p.organizationId,tenderId])).rows[0];
        const state=row?.state??initialWorkflow();validateWorkflowState(structuredClone(state));if(row&&row.version!==state.version)fail('STATE_INVALID');
        let reason=outcomeEvidence!=='FINAL_WINNER'?'NOT_CONFIGURED':!identityCodec.configured?'KEY_UNAVAILABLE':state.status!=='SUBMITTED'?'NOT_SUBMITTED':null,candidate=null;
        if(!reason)try{candidate=(await readFinalWinnerCandidate(client,{principal:p,tenderId,revisionId:t.current_revision_id,codec:identityCodec,scopeRepository})).candidate;}
        catch(e){if(!(e instanceof WorkflowError)||!['EVIDENCE_UNAVAILABLE','STALE_SOURCE','LINK_UNCERTAIN','STATE_INVALID'].includes(e.code))throw e;reason=e.code;}
        const asOf=await databaseNow(client);
        if(candidate&&Date.parse(candidate.expiresAt)<=Date.parse(asOf)){candidate=null;reason='EVIDENCE_UNAVAILABLE';}
        const result={organizationId:p.organizationId,tenderId,asOf,observation:'LOCKED_TRANSACTION',workflowVersion:state.version,status:candidate?'READY':'UNAVAILABLE',reason,candidate};
        if((await client.query('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');return result;
      }catch(error){if(!isPoisoned())try{await client.query('ROLLBACK');}catch{}closed(error);}
    });
  }
  async function execute({ principal: raw, tenderId, command: rawCommand }) {
    const p=principal(raw), command=commandShape(rawCommand); if(typeof tenderId!=="string"||!tenderId||tenderId.length>200)fail("VALIDATION_ERROR"); const requestHash=hash(p.actorId,command);
    return clientWork(async ({client,isPoisoned}) => {
      try {
        await client.query("BEGIN");
        const assessedApproval = command.type === 'APPROVE_PARTICIPATION' && participationEvidence === 'WORKSPACE_RULES';
        const canonicalCancellation = command.type === 'SOURCE_CANCELLED' && cancellationEvidence === 'CANONICAL_SOURCE';
        const trustedOutcome = outcomeEvidence==='FINAL_WINNER' && (command.type==='CONFIRM_WIN'||command.type==='CONFIRM_LOSS'&&command.payload.awardId!=null);
        const databaseTimedDecision = trustedOutcome || canonicalCancellation || participationEvidence === 'WORKSPACE_RULES' && ['APPROVE_PARTICIPATION','MARK_SUBMITTED'].includes(command.type);
        if (canonicalCancellation || ['CONFIRM_WIN','CONFIRM_LOSS'].includes(command.type) && command.payload.awardId!=null) {
          await client.query("SET LOCAL statement_timeout='5s'");
          await client.query("SET LOCAL lock_timeout='2s'");
        }
        if (assessedApproval || trustedOutcome) {
          await client.query("SET LOCAL statement_timeout='5s'");
          await client.query("SET LOCAL lock_timeout='2s'");
          // Same lock order as company/conditions writers; covers absent rows too.
          if (!(await client.query('SELECT id FROM organization WHERE id=$1 FOR SHARE',[p.organizationId])).rowCount) fail('NOT_FOUND');
        }
        const role=await membership(client,p); if(!broadCommandAllowed(role,command.type))fail("FORBIDDEN"); const t=await tender(client,tenderId); let timestamp;
        if (databaseTimedDecision) timestamp=await databaseNow(client);
        await client.query("INSERT INTO workflow_record(organization_id,tender_id,version,state,updated_at) VALUES($1,$2,1,$3,$4) ON CONFLICT DO NOTHING",[p.organizationId,tenderId,initialWorkflow(),timestamp ??= nowIso(now)]);
        const record=(await client.query("SELECT version,state FROM workflow_record WHERE organization_id=$1 AND tender_id=$2 FOR UPDATE",[p.organizationId,tenderId])).rows[0]; if(!record)fail("DB_UNAVAILABLE"); validateWorkflowState(structuredClone(record.state)); if (record.state.version !== record.version) fail("STATE_INVALID");
        const prior=(await client.query("SELECT id,actor_id,request_hash,result,detail FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 AND request_id=$3",[p.organizationId,tenderId,command.requestId])).rows[0];
        if(prior) { validDetail(prior.detail); const required=prior.detail.authorization.requiredRole; const author=prior.detail.authorization.noteAuthorId; if(required==="System"?role!=="System":role==="System"||USER_ROLE_ORDER.indexOf(role)<USER_ROLE_ORDER.indexOf(required) || (author && author!==p.actorId && !["Reviewer","Admin"].includes(role)))fail("FORBIDDEN"); if(prior.actor_id!==p.actorId||prior.request_hash!==requestHash)fail("IDEMPOTENCY_CONFLICT"); validStoredResult(prior.result,p.organizationId,tenderId,prior.id); await client.query("COMMIT"); return prior.result; }
        const required=requiredWorkflowRole(command.type,record.state.status); if(required==="System"?role!=="System":role==="System"||USER_ROLE_ORDER.indexOf(role)<USER_ROLE_ORDER.indexOf(required))fail("FORBIDDEN");
        if(command.type==="DELETE_NOTE") { const note=record.state.notes.find(n=>n.id===command.payload.noteId); if(note&&note.actorId!==p.actorId&&!["Reviewer","Admin"].includes(role))fail("FORBIDDEN"); }
        if(record.version!==command.expectedVersion)fail("STALE_VERSION");
        if (databaseTimedDecision) timestamp=await databaseNow(client);
        validateWorkflowCommandForExecution({state:record.state,command,actor:{id:p.actorId,role},now:timestamp});
        if(["ASSIGN","APPROVE_PARTICIPATION"].includes(command.type)&&command.payload?.assigneeId!==null) { const assignee=await client.query("SELECT 1 FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE",[p.organizationId,command.payload.assigneeId]); if(!assignee.rows[0])fail("NOT_FOUND"); }
        let evidence, assessment, outcomeProof;
        if (assessedApproval) {
          // All membership/source/workflow/assignee locks are now held. Use live
          // DB time, not transaction-start time or an application clock, so lock
          // waits and host clock skew cannot revive expired evidence.
          timestamp=await databaseNow(client);
          const result=await readWorkflowAssessment(client,{principal:p,tenderId,revisionId:t.current_revision_id,role,evaluationAt:timestamp});
          evidence=await linkEvidence(client,result.evidence,t); assessment=result.assessment;
        } else if (canonicalCancellation) {
          evidence=await linkEvidence(client,await readCanonicalCancellationInTransaction(client,{organizationId:p.organizationId,tenderId,revisionId:t.current_revision_id}),t);
        } else if (trustedOutcome) {
          const result=await readFinalWinnerEvidence(client,{principal:p,tenderId,revisionId:t.current_revision_id,codec:identityCodec,scopeRepository,command});
          evidence=result.evidence;outcomeProof=result.proof;timestamp=result.checkedAt;
        } else if(evidenceCommand(command.type,command)) { const controller=new AbortController(); evidence=await linkEvidence(client,await provider(p,t,controller),t); }
        const generatedId=["ADD_NOTE","ADD_CHECKLIST"].includes(command.type)?crypto.randomUUID():null; const applied=applyWorkflowCommand({state:record.state,command,actor:{id:p.actorId,role},evidence,now:timestamp,generatedId}); applied.state.version=record.version+1; validateWorkflowState(applied.state);
        if (assessment) applied.detail.evidence.assessment=assessment;
        if (outcomeProof) applied.detail.evidence.outcomeProof=outcomeProof;
        validDetail(applied.detail); const result={organizationId:p.organizationId,tenderId,state:applied.state,auditEventId:crypto.randomUUID()}; validStoredResult(result,p.organizationId,tenderId,result.auditEventId);
        await client.query("UPDATE workflow_record SET version=$3,state=$4,updated_at=$5 WHERE organization_id=$1 AND tender_id=$2",[p.organizationId,tenderId,applied.state.version,applied.state,timestamp]);
        await client.query("INSERT INTO workflow_event(id,organization_id,tender_id,actor_id,event_type,request_id,request_hash,result,detail,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[result.auditEventId,p.organizationId,tenderId,p.actorId,command.type,command.requestId,requestHash,result,applied.detail,timestamp]);
        await client.query("COMMIT"); return result;
      } catch(error) { if (!isPoisoned()) { try { await client.query("ROLLBACK"); } catch {} } closed(error); }
    });
  }
  // Keep exact historical retries routable when a key becomes unavailable;
  // every new decision still requires a configured codec in the consumer.
  return { get, execute, events, assignees, outcomeStatus, capabilities:Object.freeze({participationAssessment:participationEvidence==='WORKSPACE_RULES',verifiedOutcomes:outcomeEvidence==='FINAL_WINNER',verifiedOutcomeKeyReady:outcomeEvidence==='FINAL_WINNER'&&identityCodec.configured}) };
}
