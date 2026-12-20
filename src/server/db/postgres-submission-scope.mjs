import { createHash } from 'node:crypto';
import { WorkflowError, validateWorkflowState } from '../../domain/workflow.mjs';
import { validateSubmissionScopeCommand, validateSubmissionScopeTarget } from '../../domain/submission-scope.mjs';
import { readCanonicalTenderInTransaction } from './postgres-workspace.mjs';
import { readCompanyEvidenceReference } from './postgres-company-profile.mjs';
import { readTenderOpening } from './postgres-supplement-read.mjs';
import { buildSupplementSnapshot } from '../ingestion/supplement-normalize.mjs';
import { readApprovedCompanyIdentity } from './postgres-company-identity.mjs';
import { supportsFinalWinner } from '../ingestion/award-contract.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v!==null&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const same=(a,b)=>hash(a)===hash(b);
const reviewers=['Reviewer','Admin'],humans=['Viewer','Analyst',...reviewers];
const digest=(t,c)=>hash({actorId:t.principal.actorId,tenderId:t.tenderId,command:c});
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
function event(row,t){
 if(!row||row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||row.event_type!=='MARK_SUBMITTED'||!exact(row.result,['organizationId','tenderId','state','auditEventId'])||row.result.organizationId!==row.organization_id||row.result.tenderId!==row.tender_id||row.result.auditEventId!==row.id)fail('STATE_INVALID');
 validateWorkflowState(structuredClone(row.result.state));
 if(row.result.state.status!=='SUBMITTED'||row.result.state.submission.confirmerId!==row.actor_id)fail('STATE_INVALID');
 return row;
}
async function stored(q,row,t){
 if(!row)return null;
 let c,a;
 try{c=validateSubmissionScopeCommand(row.payload?.command);a=validateSubmissionScopeCommand(row.payload?.approval);validateSubmissionScopeTarget({principal:{organizationId:row.organization_id,actorId:row.actor_id},tenderId:row.tender_id});}catch{fail('STATE_INVALID');}
 const b=row.payload;
 if(row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||!reviewers.includes(row.actor_role)||!Number.isInteger(row.version)||row.version!==c.expectedVersion+1||row.request_id!==c.requestId||!exact(b,['command','approval','sourcePayloadHash','snapshotId','evidenceHash'])||!hex(b.sourcePayloadHash)||!hex(b.snapshotId)||!hex(b.evidenceHash)||a.type!=='APPROVE'||c.type==='APPROVE'&&!same(a,c)||row.payload_hash!==hash(b)||row.command_hash!==digest({...t,principal:{...t.principal,actorId:row.actor_id}},c)||!(row.created_at instanceof Date)||!Number.isFinite(row.created_at.getTime()))fail('STATE_INVALID');
 const p=a.payload;
 const source=(await q('SELECT record,payload_hash FROM tender_revision WHERE entity_id=$1 AND id=$2',[t.tenderId,p.sourceRevision])).rows[0];
 if(!source||source.payload_hash!==b.sourcePayloadHash)fail('STATE_INVALID');
 const run=(await q('SELECT r.*,s.payload FROM tender_supplement_run r JOIN tender_supplement_snapshot s ON s.id=r.snapshot_id WHERE r.id=$1',[p.openingRunId])).rows[0];
 const target={tenderId:t.tenderId,revisionId:p.sourceRevision,noticeNo:source.record.noticeNo,noticeOrd:source.record.noticeOrd,businessType:source.record.businessType};
 let rebuilt;try{rebuilt=buildSupplementSnapshot({kind:'opening',target,items:run?.payload?.items});}catch{fail('STATE_INVALID');}
 if(run?.status!=='SUCCEEDED'||run.kind!=='opening'||run.tender_id!==t.tenderId||run.revision_id!==p.sourceRevision||run.snapshot_id!==b.snapshotId||rebuilt.id!==b.snapshotId||!same(rebuilt.payload,run.payload)||!run.payload.items.some(i=>i.bidNtceOrd===target.noticeOrd&&i.bidClsfcNo===p.bidClsfcNo&&i.rbidNo===p.rbidNo))fail('STATE_INVALID');
 event((await q('SELECT * FROM workflow_event WHERE id=$1',[p.submissionEventId])).rows[0],t);
 if((await readCompanyEvidenceReference(q,t.principal.organizationId,p.evidenceId)).contentHash!==b.evidenceHash)fail('STATE_INVALID');
 return {row,command:c,approval:a,payload:b};
}
function publicRecord(record,role){
 if(!record)return null;const {row,command:c,approval:a,payload:b}=record,p=a.payload;
 return {version:row.version,status:c.type==='APPROVE'?'APPROVED':'REVOKED',sourceRevision:p.sourceRevision,submissionEventId:p.submissionEventId,openingRunId:p.openingRunId,snapshotId:b.snapshotId,bidClsfcNo:p.bidClsfcNo,rbidNo:p.rbidNo,evidenceId:p.evidenceId,reason:reviewers.includes(role)?c.payload.reason:null,reviewerId:row.actor_id,reviewedAt:row.created_at.toISOString()};
}
export function createPostgresSubmissionScopeRepository({pool}={}){
 if(typeof pool?.connect!=='function')throw new TypeError('SUBMISSION_SCOPE_CONFIG_INVALID');
 async function currentContext(q,t,role,lock,observed){
  const p=t.principal;
  const current=await readCanonicalTenderInTransaction({query:q},{organizationId:p.organizationId,tenderId:t.tenderId,role,lock});
  current.asOf=observed.toISOString();
  const w=(await q(`SELECT version,state FROM workflow_record WHERE organization_id=$1 AND tender_id=$2${lock?' FOR SHARE':''}`,[p.organizationId,t.tenderId])).rows[0];
  if(w){validateWorkflowState(structuredClone(w.state));if(w.version!==w.state.version)fail('STATE_INVALID');}
  current.state=w?.state??current.tender.internal;
  current.conflicted=(await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') value",[t.tenderId])).rows[0]?.value;
  if(typeof current.conflicted!=='boolean')fail('STATE_INVALID');
  const record=(await q('SELECT record FROM tender WHERE id=$1',[t.tenderId])).rows[0].record;
  current.target={tenderId:t.tenderId,revisionId:current.tender.source.revisionId,noticeNo:record.noticeNo,noticeOrd:record.noticeOrd,businessType:record.businessType};
  current.opening=await readTenderOpening({query:q},current.target);current.submission=null;
  // Only the verified latest READY projection can sustain an approval. An older
  // successful snapshot retained beside a failed/running attempt is not current.
  current.openingSnapshotId=current.opening.status==='READY'?buildSupplementSnapshot({kind:'opening',target:current.target,items:current.opening.snapshot.items}).id:null;
  if(current.state.status==='SUBMITTED'){
   const row=(await q("SELECT * FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 AND event_type='MARK_SUBMITTED' ORDER BY (result->'state'->>'version')::integer DESC LIMIT 1",[p.organizationId,t.tenderId])).rows[0];
   current.submission=event(row,t);
   if(row.result.state.version>current.state.version||!same(row.result.state.submission,current.state.submission))fail('STATE_INVALID');
  }
  return current;
 }
 async function work(t,c,callback){
  let client,timer,expired=false,poisoned=false,begun=false;
  const connecting=Promise.resolve().then(()=>pool.connect()),onError=()=>{poisoned=true;};
  void connecting.then(late=>{if(expired){try{late.release(new Error('scope late acquire'));}catch{}}},()=>undefined);
  try{
   client=await Promise.race([connecting,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(poisoned)fail('DB_UNAVAILABLE');return r;}catch(e){poisoned=true;throw e;}};
   await q(c?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;
   await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
   // For GET, this first SELECT establishes the RR snapshot and timestamps it.
   // Reads describe that snapshot, not a promise of currency at response arrival.
   const observed=(await q('SELECT clock_timestamp() as_of')).rows[0]?.as_of;
   if(!(observed instanceof Date)||!Number.isFinite(observed.getTime()))fail('STATE_INVALID');
   // Shared collector exclusion covers the absent next run as well as current rows.
   // Non-blocking: never wait for an upstream network request inside this transaction.
   if(c?.type==='APPROVE'&&!(await q('SELECT pg_try_advisory_xact_lock_shared($1) acquired',[73103300])).rows[0]?.acquired)fail('EVIDENCE_UNAVAILABLE');
   const p=t.principal;
   if(c&&!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[p.organizationId])).rowCount)fail('NOT_FOUND');
   const role=(await q(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${c?' FOR SHARE':''}`,[p.organizationId,p.actorId])).rows[0]?.role;
   if(!humans.includes(role))fail('NOT_FOUND');if(c&&!reviewers.includes(role))fail('FORBIDDEN');
   const current=await currentContext(q,t,role,!!c,observed);
   const result=await callback(q,role,current);const commit=await q('COMMIT');begun=false;if(commit.command!=='COMMIT')fail('DB_UNAVAILABLE');return result;
  }catch(e){if(client&&begun){try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{poisoned=true;e=new WorkflowError('DB_UNAVAILABLE');}}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(poisoned?new Error('scope discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 const latest=async(q,t)=>stored(q,(await q('SELECT * FROM submission_scope_revision WHERE organization_id=$1 AND tender_id=$2 ORDER BY version DESC LIMIT 1',[t.principal.organizationId,t.tenderId])).rows[0],t);
 function effective(r,current){
  if(!r)return 'NOT_RECORDED';if(r.command.type==='REVOKE')return 'REVOKED';const p=r.approval.payload;
  if(current.conflicted||current.target.revisionId!==p.sourceRevision||current.payloadHash!==r.payload.sourcePayloadHash)return 'STALE_SOURCE';
  if(current.submission?.id!==p.submissionEventId)return 'STALE_SUBMISSION';
  if(current.opening.status!=='READY'||current.openingSnapshotId!==r.payload.snapshotId)return 'STALE_OPENING';
  return 'APPROVED';
 }
 async function get(raw){const t=validateSubmissionScopeTarget(raw);return work(t,null,async(q,role,current)=>{
  const r=await latest(q,t);
  return {asOf:current.asOf,observation:'TRANSACTION_SNAPSHOT',organizationId:t.principal.organizationId,tenderId:t.tenderId,linkage:'HUMAN_ATTESTED_SUBMISSION_SCOPE',companyIdentity:'UNKNOWN',awardVerification:'UNKNOWN',recorded:publicRecord(r,role),effectiveStatus:effective(r,current),capabilities:{review:reviewers.includes(role)},context:{workflowVersion:current.state.version,sourceRevision:current.target.revisionId,submissionEventId:current.submission?.id??null,openingRunId:current.opening.lastAttempt?.id??null,openingSnapshotId:current.openingSnapshotId,openingStatus:current.opening.status,conflicted:current.conflicted,scopes:(current.opening.status==='READY'?current.opening.snapshot.items:[]).filter(i=>i.bidNtceOrd===current.target.noticeOrd)}};
 });}
 async function execute({principal,tenderId,command}={}){
  const t=validateSubmissionScopeTarget({principal,tenderId}),c=validateSubmissionScopeCommand(command);
  return work(t,c,async(q,role,current)=>{
   const old=(await q('SELECT * FROM submission_scope_revision WHERE organization_id=$1 AND request_id=$2',[principal.organizationId,c.requestId])).rows[0];
   if(old){if(old.command_hash!==digest(t,c))fail('IDEMPOTENCY_CONFLICT');return {recorded:publicRecord(await stored(q,old,t),role),effectiveStatus:effective(await latest(q,t),current),replayed:true};}
   const previous=await latest(q,t);if((previous?.row.version??0)!==c.expectedVersion)fail('STALE_VERSION');
   let payload;
   if(c.type==='REVOKE'){
    if(previous?.command.type!=='APPROVE')fail('INVALID_TRANSITION');payload={...previous.payload,command:c};
   }else{
    const p=c.payload;
    if(current.state.version!==p.expectedWorkflowVersion)fail('STALE_VERSION');
    if(current.state.status!=='SUBMITTED'||current.submission?.id!==p.submissionEventId)fail('INVALID_TRANSITION');
    if(current.conflicted||current.target.revisionId!==p.sourceRevision)fail('STALE_SOURCE');
    if(current.opening.status!=='READY'||current.opening.lastAttempt?.id!==p.openingRunId)fail('STALE_SOURCE');
    if(!current.opening.snapshot.items.some(i=>i.bidNtceOrd===current.target.noticeOrd&&i.bidClsfcNo===p.bidClsfcNo&&i.rbidNo===p.rbidNo))fail('LINK_UNCERTAIN');
    const evidence=await readCompanyEvidenceReference(q,principal.organizationId,p.evidenceId);
    payload={command:c,approval:c,sourcePayloadHash:current.payloadHash,snapshotId:buildSupplementSnapshot({kind:'opening',target:current.target,items:current.opening.snapshot.items}).id,evidenceHash:evidence.contentHash};
   }
   const row=(await q('INSERT INTO submission_scope_revision(organization_id,tender_id,version,actor_id,actor_role,request_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[principal.organizationId,tenderId,c.expectedVersion+1,principal.actorId,role,c.requestId,digest(t,c),hash(payload),payload])).rows[0];
   const saved=await stored(q,row,t);return {recorded:publicRecord(saved,role),effectiveStatus:effective(saved,current),replayed:false};
  });
 }
 // Server collector callback runs while organization/member/source/workflow and
 // opening exclusion locks are held. No external I/O belongs in the callback.
 async function approvedContext(q,t,current,codec){
   // Closed, verified final-list contract; public opening alone is not identity proof.
   if(!supportsFinalWinner(current.target.businessType))fail('EVIDENCE_UNAVAILABLE');
   const r=await latest(q,t);
   if(effective(r,current)!=='APPROVED'||current.state.status!=='SUBMITTED')fail('EVIDENCE_UNAVAILABLE');
   const identity=await readApprovedCompanyIdentity(q,{principal:t.principal,codec,readEvidence:readCompanyEvidenceReference});
   return {organizationId:t.principal.organizationId,...current.target,sourcePayloadHash:current.payloadHash,
    // Stable audit anchor, not a claim that the old run is the latest observation.
    // effective() above has revalidated the latest complete public content.
    scopeVersion:r.row.version,scopePayloadHash:r.row.payload_hash,submissionEventId:current.submission.id,openingRunId:r.approval.payload.openingRunId,
    bidClsfcNo:r.approval.payload.bidClsfcNo,rbidNo:r.approval.payload.rbidNo,identity};
 }
 async function withOutcomeContext(raw,codec,callback){
  const t=validateSubmissionScopeTarget(raw);
  return work(t,{type:'APPROVE'},async(q,role,current)=>callback(q,await approvedContext(q,t,current,codec)));
 }
 // Caller owns the transaction and must acquire the organization lock BEFORE
 // member/tender/workflow locks. Never creates a second pool transaction.
 async function readOutcomeContextInTransaction(client,raw,codec){
  const t=validateSubmissionScopeTarget(raw),q=(text,values=[])=>client.query(text,values);
  if(!(await q('SELECT pg_try_advisory_xact_lock_shared($1) acquired',[73103300])).rows[0]?.acquired)fail('EVIDENCE_UNAVAILABLE');
  if(!(await q('SELECT id FROM organization WHERE id=$1 FOR SHARE',[t.principal.organizationId])).rowCount)fail('NOT_FOUND');
  const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[t.principal.organizationId,t.principal.actorId])).rows[0]?.role;
  if(!role)fail('NOT_FOUND');if(!reviewers.includes(role))fail('FORBIDDEN');
  const observed=(await q('SELECT clock_timestamp() at')).rows[0]?.at;
  if(!(observed instanceof Date)||!Number.isFinite(observed.getTime()))fail('STATE_INVALID');
  return approvedContext(q,t,await currentContext(q,t,role,true,observed),codec);
 }
 return {get,execute,withOutcomeContext,readOutcomeContextInTransaction};
}
