import {WorkflowError} from '../../domain/workflow.mjs';
import {documentHash,validateDocumentDecisionTarget,validateDocumentDecisionCommand,validateDocumentReviewScope} from '../../domain/document-decision.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';
const fail=c=>{throw new WorkflowError(c);};
const flags={publicationAllowed:false,analysisReady:false,externalAITransfer:false};
const stored=(validate,value)=>{try{return validate(value);}catch{fail('STATE_INVALID');}};
function recorded(row,t){
 if(!row||row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||row.document_id!==t.documentId||!Number.isInteger(row.version)||row.version<1||!['Reviewer','Admin'].includes(row.actor_role)||documentHash(row.payload)!==row.payload_hash)fail('STATE_INVALID');
 const p=row.payload,s=stored(validateDocumentReviewScope,p?.scope),c=stored(validateDocumentDecisionCommand,{requestId:row.request_id,expectedVersion:row.version-1,scopeHash:p?.scopeHash,decision:p?.decision,reasonCode:p?.reasonCode,scopeOnly:p?.scopeOnly,reviewedAllCandidates:p?.reviewedAllCandidates});
 if(Object.keys(p).sort().join(',')!=='decision,reasonCode,reviewedAllCandidates,scope,scopeHash,scopeOnly'||s.documentId!==t.documentId||s.tenderId!==t.tenderId||s.revisionId!==row.source_revision||documentHash(s)!==p.scopeHash||documentHash({principal:{organizationId:row.organization_id,actorId:row.actor_id},tenderId:t.tenderId,documentId:t.documentId,command:c})!==row.command_hash||!(row.created_at instanceof Date)||!Number.isFinite(+row.created_at))fail('STATE_INVALID');
 return {version:row.version,requestId:row.request_id,actorId:row.actor_id,actorRole:row.actor_role,recordedAt:row.created_at.toISOString(),...p,...flags};
}
export function createPostgresDocumentDecisionRepository({pool,documentReviewReader}={}){
 if(typeof pool?.connect!=='function'||typeof documentReviewReader!=='function')throw TypeError('DOCUMENT_DECISION_CONFIG_INVALID');
 async function work(t,c){
  let client,timer,late=false,bad=false,begun=false;const onError=()=>{bad=true;};
  const connected=Promise.resolve().then(()=>pool.connect());void connected.then(x=>{if(late)try{x.release(Error('late document decision acquire'));}catch{}},()=>{});
  try{
   client=await Promise.race([connected,new Promise((_,j)=>timer=setTimeout(()=>{late=true;j(new WorkflowError('DB_UNAVAILABLE'));},5000))]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(bad)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(bad)fail('DB_UNAVAILABLE');return r;}catch(e){bad=true;throw e;}};
   await q(c?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='25s'");
   if(c){
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`document-request:${t.principal.organizationId}:${c.requestId}`]);
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`document-target:${t.principal.organizationId}:${t.tenderId}:${t.documentId}`]);
   }
   const role=(await q(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${c?' FOR SHARE':''}`,[t.principal.organizationId,t.principal.actorId])).rows[0]?.role;
   if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
   const digest=c?documentHash({...t,command:c}):null;
   const prior=c?(await q('SELECT * FROM document_decision WHERE organization_id=$1 AND request_id=$2',[t.principal.organizationId,c.requestId])).rows[0]:null;
   if(prior){if(prior.command_hash!==digest)fail('IDEMPOTENCY_CONFLICT');const result={recorded:recorded(prior,t),replayed:true,...flags};if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');begun=false;return result;}
   const finish=async()=>{let result;
   {
    const current=await readCanonicalTenderInTransaction({query:q},{organizationId:t.principal.organizationId,tenderId:t.tenderId,role,lock:!!c});
    if((await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[t.tenderId])).rows[0]?.conflicted!==false)fail('STALE_SOURCE');
    const rows=(await q('SELECT * FROM document_decision WHERE organization_id=$1 AND tender_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 21',[t.principal.organizationId,t.tenderId,t.documentId])).rows;
    const history=rows.slice(0,20).map(r=>recorded(r,t)),version=history[0]?.version??0;
    const response=await documentReviewReader({principal:t.principal,tenderId:t.tenderId,revisionId:current.tender.source.revisionId,payloadHash:current.payloadHash,documentId:t.documentId,offset:0});
    const scope=stored(validateDocumentReviewScope,response?.page?.reviewScope),scopeHash=documentHash(scope);
    if(scope.tenderId!==t.tenderId||scope.documentId!==t.documentId||scope.revisionId!==current.tender.source.revisionId||scope.payloadHash!==current.payloadHash||response.publicationAllowed!==false||response.analysisReady!==false||response.externalAITransfer!==false)fail('STATE_INVALID');
    const now=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!(now instanceof Date)||!Number.isFinite(+now))fail('DB_UNAVAILABLE');if(Date.parse(scope.validUntil)<=+now)fail('STALE_SOURCE');
    if(c){
     if(c.expectedVersion!==version)fail('STALE_VERSION');if(c.scopeHash!==scopeHash)fail('STALE_SOURCE');if(c.decision==='APPROVE_INTERNAL'&&scope.candidateCount===0)fail('INVALID_TRANSITION');
     const payload={scope,scopeHash,decision:c.decision,reasonCode:c.reasonCode,scopeOnly:true,reviewedAllCandidates:c.reviewedAllCandidates};
     const row=(await q('INSERT INTO document_decision(organization_id,tender_id,document_id,version,source_revision,actor_id,actor_role,request_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[t.principal.organizationId,t.tenderId,t.documentId,version+1,scope.revisionId,t.principal.actorId,role,c.requestId,digest,documentHash(payload),payload])).rows[0];
     result={recorded:recorded(row,t),replayed:false,...flags};
    }else result={tenderId:t.tenderId,documentId:t.documentId,revisionId:scope.revisionId,scope,scopeHash,version,asOf:now.toISOString(),current:history[0]?.scopeHash===scopeHash?history[0]:null,validity:history[0]?(history[0].scopeHash===scopeHash?'CURRENT':'STALE'):'NOT_REVIEWED',history,historyHasMore:rows.length>20,...flags};
   }
   if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');begun=false;return result;
   };
   if(c){if(typeof documentReviewReader.withStableProcessing!=='function')fail('DB_UNAVAILABLE');return await documentReviewReader.withStableProcessing(finish);}
   return await finish();
  }catch(e){if(client&&begun)try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{bad=true;e=new WorkflowError('DB_UNAVAILABLE');}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(bad?Error('document decision connection discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 return {get:raw=>work(validateDocumentDecisionTarget(raw),null),execute:({principal,tenderId,documentId,command}={})=>{
  const t=validateDocumentDecisionTarget({principal,tenderId,documentId}),c=validateDocumentDecisionCommand(command);
  return work(t,c);
 }};
}
