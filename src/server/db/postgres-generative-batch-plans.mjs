import {WorkflowError} from '../../domain/workflow.mjs';
import {validateDocumentDecisionTarget} from '../../domain/document-decision.mjs';
import {validateRedactionScope,redactionScopeHash} from '../../domain/document-redaction.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';
import {validateStoredDocumentRedaction} from './postgres-document-redactions.mjs';
import {buildGenerativeBatchPlan,summarizeGenerativeBatchPlan} from '../generative-batch-plan.mjs';
const fail=code=>{throw new WorkflowError(code);};
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);

export function validateGenerativeBatchTarget(raw){
 if(!raw||Object.getPrototypeOf(raw)!==Object.prototype)fail('VALIDATION_ERROR');const ds=Object.getOwnPropertyDescriptors(raw);
 if(Reflect.ownKeys(ds).length!==3||!['principal','tenderId','documentIds'].every(k=>ds[k]?.enumerable&&Object.hasOwn(ds[k],'value')))fail('VALIDATION_ERROR');
 const ids=ds.documentIds.value;if(!Array.isArray(ids)||Object.getPrototypeOf(ids)!==Array.prototype||!ids.length||ids.length>11)fail('VALIDATION_ERROR');const items=Object.getOwnPropertyDescriptors(ids);if(Reflect.ownKeys(items).length!==ids.length+1)fail('VALIDATION_ERROR');
 const documentIds=Array.from({length:ids.length},(_,i)=>{if(!items[i]?.enumerable||!Object.hasOwn(items[i],'value')||!hash(items[i].value))fail('VALIDATION_ERROR');return items[i].value;});if(new Set(documentIds).size!==documentIds.length)fail('VALIDATION_ERROR');
 const t=validateDocumentDecisionTarget({principal:ds.principal.value,tenderId:ds.tenderId.value,documentId:documentIds[0]});return {principal:t.principal,tenderId:t.tenderId,documentIds:documentIds.sort()};
}

// Read-only, one current organization role/canonical row and all selected review
// locks under one DB transaction plus one SAME-reader native publisher guard.
// Only a bodyless planning summary leaves this repository, never model inputs.
export function createPostgresGenerativeBatchPlanRepository({pool,redactionReader}={}){
 if(typeof pool?.connect!=='function'||typeof redactionReader?.withStableProcessing!=='function'||typeof redactionReader?.prepareDocumentRedaction!=='function')throw TypeError('BATCH_PLAN_CONFIG_INVALID');
 return {async get(raw){const t=validateGenerativeBatchTarget(raw);
  let client,late=false,bad=false,committed=false,closed=false,timer,rejectFailure;const deadline=performance.now()+30000,controller=new AbortController(),failure=new Promise((_,reject)=>{rejectFailure=reject;});void failure.catch(()=>{});
  // Abort synchronously: a resolving inventory read must see cancellation before
  // it can start another private read after DB role/review locks are gone.
  const onError=()=>{bad=true;controller.abort();rejectFailure(new WorkflowError('DB_UNAVAILABLE'));};
  const within=async work=>{if(closed||bad||performance.now()>=deadline){onError();fail('DB_UNAVAILABLE');}let timeout;try{return await Promise.race([failure,Promise.resolve().then(work),new Promise((_,reject)=>timeout=setTimeout(()=>{onError();reject(new WorkflowError('DB_UNAVAILABLE'));},Math.max(1,deadline-performance.now())))]);}finally{clearTimeout(timeout);}};
  const pending=Promise.resolve().then(()=>pool.connect());void pending.then(c=>{if(late)try{c.release(Error('late batch acquire'));}catch{}},()=>{});
  try{
   client=await Promise.race([pending,new Promise((_,reject)=>timer=setTimeout(()=>{late=true;reject(new WorkflowError('DB_UNAVAILABLE'));},1000))]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{const r=await within(()=>client.query({text,values,query_timeout:Math.min(2500,Math.max(1,deadline-performance.now()))}));if(bad)fail('DB_UNAVAILABLE');return r;};
   await q('BEGIN');await q("SET LOCAL statement_timeout='2s'");await q("SET LOCAL lock_timeout='700ms'");await q("SET LOCAL idle_in_transaction_session_timeout='35s'");
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[t.principal.organizationId,t.principal.actorId])).rows[0]?.role;
   if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
   // Authorization precedes even acquiring the private filesystem guard.
   const result=await redactionReader.withStableProcessing(async()=>{
    const canonical=await readCanonicalTenderInTransaction({query:q},{organizationId:t.principal.organizationId,tenderId:t.tenderId,role,lock:true});
    if((await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') hit",[t.tenderId])).rows[0]?.hit!==false)fail('STALE_SOURCE');
    for(const id of t.documentIds)await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${t.principal.organizationId}:${t.tenderId}:${id}`]);
    const target={tenderId:t.tenderId,revisionId:canonical.tender.source.revisionId,payloadHash:canonical.payloadHash},snapshots=[];
    const prepare=async(documentId,edits)=>{let p;try{p=await within(()=>redactionReader.prepareDocumentRedaction(target,documentId,edits));}catch(e){if(e instanceof WorkflowError)throw e;fail(['STALE_SOURCE','SOURCE_INCOMPLETE'].includes(e.code)?'STALE_SOURCE':'DB_UNAVAILABLE');}
     let s;try{s=validateRedactionScope(p.scope);}catch{fail('STATE_INVALID');}if(s.documentId!==documentId||['tenderId','revisionId','payloadHash'].some(k=>s[k]!==target[k])||p.scopeHash!==redactionScopeHash(s))fail('STATE_INVALID');return p;};
    for(const documentId of t.documentIds){
     const row=(await q('SELECT * FROM document_redaction WHERE organization_id=$1 AND tender_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 1',[t.principal.organizationId,t.tenderId,documentId])).rows[0],record=row?validateStoredDocumentRedaction(row,{principal:t.principal,tenderId:t.tenderId,documentId}):null;
     const base=await prepare(documentId,[]),current=record?.scopeHash===base.scopeHash?record:null,prepared=current?await prepare(documentId,current.edits):base;
     if(prepared.scopeHash!==base.scopeHash||current&&prepared.resultHash!==current.resultHash)fail('STALE_SOURCE');
     snapshots.push({prepared,current,version:record?.version??0,validity:record?(current?'CURRENT':'STALE'):'NOT_REVIEWED'});
    }
    const at=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!(at instanceof Date)||!Number.isFinite(+at))fail('DB_UNAVAILABLE');const started=performance.now();
    let plan;try{plan=await within(()=>buildGenerativeBatchPlan({target:{organizationId:t.principal.organizationId,...target},snapshots},{clock:()=>new Date(+at+Math.max(0,performance.now()-started)),signal:controller.signal}));}catch(e){if(e instanceof WorkflowError)throw e;fail(e.code==='SOURCE_INVALID'?'STALE_SOURCE':'DB_UNAVAILABLE');}
    const end=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!(end instanceof Date)||+end<+at||snapshots.some(s=>Date.parse(s.prepared.scope.validUntil)<=+end))fail('STALE_SOURCE');
    const summary={...summarizeGenerativeBatchPlan(plan),tenderId:t.tenderId,documentIds:t.documentIds,sourceRevision:target.revisionId,reviewVersions:snapshots.map((s,i)=>({documentId:t.documentIds[i],version:s.version,scopeHash:s.prepared.scopeHash})),observedAt:end.toISOString(),accessCheck:'CURRENT_REVIEWER_OR_ADMIN',snapshotCheck:'LOCKED_LOCAL_READ',executionAllowed:false,externalAITransfer:false};
    // Commit while native guard is still held. An ambiguous commit returns no
    // summary; no plan/body is persisted and no execution reservation is made.
    if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return summary;
   },{signal:controller.signal});return result;
  }catch(e){if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{closed=true;controller.abort();clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(!committed||bad?Error('discard batch transaction'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }};
}
