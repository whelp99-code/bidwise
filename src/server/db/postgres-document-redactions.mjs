import {WorkflowError} from '../../domain/workflow.mjs';
import {documentHash,validateDocumentDecisionTarget} from '../../domain/document-decision.mjs';
import {REDACTION_POLICY,validateRedactionCommand,validateRedactionScope,redactionScopeHash} from '../../domain/document-redaction.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';
const flags={publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN'};
const fail=c=>{throw new WorkflowError(c);};
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const stored=(validate,v)=>{try{return validate(v);}catch{fail('STATE_INVALID');}};
function recorded(row,t){
 if(!row||row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||row.document_id!==t.documentId||!Number.isInteger(row.version)||row.version<1||!['Reviewer','Admin'].includes(row.actor_role)||documentHash(row.payload)!==row.payload_hash)fail('STATE_INVALID');
 const p=row.payload,s=stored(validateRedactionScope,p.scope),c=stored(validateRedactionCommand,{requestId:row.request_id,expectedVersion:row.version-1,scopeHash:p.scopeHash,edits:p.edits,decision:p.decision,reviewedAllEdits:p.reviewedAllEdits,acknowledgedSourceLimits:p.acknowledgedSourceLimits});
 if(Object.keys(p).sort().join(',')!=='acknowledgedSourceLimits,coverage,decision,edits,needsOcr,parserWarnings,policyVersion,resultHash,reviewedAllEdits,scope,scopeHash,sourceSafety'||p.policyVersion!==REDACTION_POLICY||s.tenderId!==t.tenderId||s.documentId!==t.documentId||s.revisionId!==row.source_revision||redactionScopeHash(s)!==p.scopeHash||!hash(p.resultHash)||!['PASS','BLOCKED'].includes(p.sourceSafety)||typeof p.needsOcr!=='boolean'||!Number.isSafeInteger(p.parserWarnings)||p.parserWarnings<0||!p.coverage||!Object.values(p.coverage).every(v=>Number.isSafeInteger(v)&&v>=0)||documentHash({principal:{organizationId:row.organization_id,actorId:row.actor_id},tenderId:t.tenderId,documentId:t.documentId,command:c})!==row.command_hash||!(row.created_at instanceof Date)||!Number.isFinite(+row.created_at))fail('STATE_INVALID');
 return {version:row.version,requestId:row.request_id,actorId:row.actor_id,actorRole:row.actor_role,recordedAt:row.created_at.toISOString(),...p,...flags};
}
// Shared validation of an already-authorized, locked DB row. This export does
// not query a database or grant authorization by itself.
export {recorded as validateStoredDocumentRedaction};

// One trusted, document-selected redaction reader per repository instance.
// HTTP uses a bounded service projection; there is no default approval.
// Only ranges, codes and hashes persist;
// neither original nor transformed text is stored in the audit table.
export function createPostgresDocumentRedactionRepository({pool,redactionReader}={}){
 if(typeof pool?.connect!=='function'||typeof redactionReader?.prepareRedaction!=='function'||typeof redactionReader?.withStableProcessing!=='function')throw TypeError('REDACTION_CONFIG_INVALID');
 async function transaction(fn){
  let client,late=false,closed=false,bad=false,committed=false,timer;const deadline=Date.now()+20000,onError=()=>{bad=true;};
  const within=async work=>{if(closed||bad||Date.now()>=deadline)fail('DB_UNAVAILABLE');let timeout;try{return await Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>timeout=setTimeout(()=>{bad=true;reject(new WorkflowError('DB_UNAVAILABLE'));},Math.max(1,deadline-Date.now())))]);}finally{clearTimeout(timeout);}};
  const pending=Promise.resolve().then(()=>pool.connect());void pending.then(c=>{if(late)try{c.release(Error('late redaction acquire'));}catch{}},()=>{});
  try{
   client=await Promise.race([pending,new Promise((_,reject)=>timer=setTimeout(()=>{late=true;reject(new WorkflowError('DB_UNAVAILABLE'));},1000))]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{const r=await within(()=>client.query({text,values,query_timeout:Math.min(2500,Math.max(1,deadline-Date.now()))}));if(bad)fail('DB_UNAVAILABLE');return r;};
   await q('BEGIN');await q("SET LOCAL statement_timeout='2s'");await q("SET LOCAL lock_timeout='700ms'");await q("SET LOCAL idle_in_transaction_session_timeout='25s'");
   const result=await within(()=>fn(q,within));if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return result;
  }catch(e){if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{closed=true;clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(!committed||bad?Error('discard redaction transaction'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function work(t,c,originalOptions=null){
  try{return await redactionReader.withStableProcessing(()=>transaction(async(q,within)=>{
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[t.principal.organizationId,t.principal.actorId])).rows[0]?.role;
   if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
   const digest=c?documentHash({...t,command:c}):null;
   if(c){
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-request:${t.principal.organizationId}:${c.requestId}`]);
    const prior=(await q('SELECT * FROM document_redaction WHERE organization_id=$1 AND request_id=$2',[t.principal.organizationId,c.requestId])).rows[0];
    if(prior){if(prior.command_hash!==digest)fail('IDEMPOTENCY_CONFLICT');return {recorded:recorded(prior,t),replayed:true,validity:'HISTORICAL_NOT_REVALIDATED',...flags};}
   }
   await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${t.principal.organizationId}:${t.tenderId}:${t.documentId}`]);
   const current=await readCanonicalTenderInTransaction({query:q},{organizationId:t.principal.organizationId,tenderId:t.tenderId,role,lock:true});
   if((await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') hit",[t.tenderId])).rows[0]?.hit!==false)fail('STALE_SOURCE');
   const rows=(await q('SELECT * FROM document_redaction WHERE organization_id=$1 AND tender_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 21',[t.principal.organizationId,t.tenderId,t.documentId])).rows,history=rows.slice(0,20).map(r=>recorded(r,t)),version=history[0]?.version??0;
   const target={tenderId:t.tenderId,revisionId:current.tender.source.revisionId,payloadHash:current.payloadHash};
   const prepare=async edits=>{let r;try{r=await within(()=>redactionReader.prepareRedaction(target,edits));}catch(e){if(e instanceof WorkflowError)throw e;fail(['STALE_SOURCE','SOURCE_INCOMPLETE'].includes(e.code)?'STALE_SOURCE':e.code==='INPUT_INVALID'?'VALIDATION_ERROR':'DB_UNAVAILABLE');}
    const scope=stored(validateRedactionScope,r?.scope);if(scope.tenderId!==t.tenderId||scope.documentId!==t.documentId||scope.revisionId!==target.revisionId||scope.payloadHash!==target.payloadHash||redactionScopeHash(scope)!==r.scopeHash||!hash(r.resultHash)||r.manifest?.policyVersion!==REDACTION_POLICY||r.analysisReady!==false||r.externalAITransfer!==false||r.publicationAllowed!==false)fail('STATE_INVALID');return r;};
   const base=await prepare([]),scopeHash=base.scopeHash;
   if(originalOptions){
    if(originalOptions.version!==version)fail('STALE_VERSION');if(originalOptions.scopeHash!==scopeHash)fail('STALE_SOURCE');
    if(typeof redactionReader.readOriginals!=='function')fail('DB_UNAVAILABLE');let original;
    try{original=await within(()=>redactionReader.readOriginals(target,originalOptions.spanOffset));}catch(e){if(e instanceof WorkflowError)throw e;fail(e.code==='STALE_SOURCE'?'STALE_SOURCE':'DB_UNAVAILABLE');}
    const now=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;
    if(original.scopeHash!==scopeHash||redactionScopeHash(stored(validateRedactionScope,original.scope))!==scopeHash||!(now instanceof Date)||Date.parse(original.scope.validUntil)<=+now)fail('STALE_SOURCE');
    return {tenderId:t.tenderId,documentId:t.documentId,version,scopeHash,original:original.document,...flags};
   }
   if(c&&c.expectedVersion!==version)fail('STALE_VERSION');if(c&&c.scopeHash!==scopeHash)fail('STALE_SOURCE');
   const latest=history[0]?.scopeHash===scopeHash?history[0]:null,preview=await prepare(c?c.edits:latest?.edits??[]);
   const now=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!(now instanceof Date)||!Number.isFinite(+now))fail('DB_UNAVAILABLE');if(preview.scopeHash!==scopeHash||Date.parse(preview.scope.validUntil)<=+now)fail('STALE_SOURCE');
   if(!c){if(latest&&latest.resultHash!==preview.resultHash)fail('STATE_INVALID');return {tenderId:t.tenderId,documentId:t.documentId,scope:preview.scope,scopeHash,version,current:latest,validity:history[0]?(latest?'CURRENT':'STALE'):'NOT_REVIEWED',history,historyHasMore:rows.length>20,preview,...flags};}
   const m=preview.manifest;if(c.decision==='REVIEW_INTERNAL'&&(m.coverage.pendingSpans!==0||m.coverage.blockedEdits!==0||m.sourceSafety!=='PASS'))fail('INVALID_TRANSITION');
   const payload={policyVersion:REDACTION_POLICY,scope:preview.scope,scopeHash,edits:c.edits,decision:c.decision,reviewedAllEdits:c.reviewedAllEdits,acknowledgedSourceLimits:c.acknowledgedSourceLimits,resultHash:preview.resultHash,coverage:m.coverage,sourceSafety:m.sourceSafety,parserWarnings:m.parserWarnings,needsOcr:m.needsOcr};
   const row=(await q('INSERT INTO document_redaction(organization_id,tender_id,document_id,version,source_revision,actor_id,actor_role,request_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[t.principal.organizationId,t.tenderId,t.documentId,version+1,preview.scope.revisionId,t.principal.actorId,role,c.requestId,digest,documentHash(payload),payload])).rows[0];
   return {recorded:recorded(row,t),replayed:false,validity:'CURRENT',...flags};
  }));}catch(e){if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
 }
 return {get:raw=>work(validateDocumentDecisionTarget(raw),null),execute:({principal,tenderId,documentId,command}={})=>work(validateDocumentDecisionTarget({principal,tenderId,documentId}),validateRedactionCommand(command)),
  readOriginals:({principal,tenderId,documentId,scopeHash,version,spanOffset=0}={})=>{
   const t=validateDocumentDecisionTarget({principal,tenderId,documentId});
   if(!hash(scopeHash)||!Number.isInteger(version)||version<0||version>2147483647||!Number.isInteger(spanOffset)||spanOffset<0||spanOffset>32767)fail('VALIDATION_ERROR');
   return work(t,null,{scopeHash,version,spanOffset});
  }};
}
