import {WorkflowError} from '../domain/workflow.mjs';
import {documentHash} from '../domain/document-decision.mjs';
import {exactData,isHash,isUuid,sha} from './generative-contract.mjs';
import {detachGenerativeData} from './generative-result.mjs';
import {createGenerativeCountSourceReader} from './generative-count-source.mjs';
import {createPostgresGenerativeResultsRepository} from './db/postgres-generative-results.mjs';
import {readCanonicalTenderInTransaction} from './db/postgres-workspace.mjs';
import {validateGenerativeJobSpecification,validateGenerativeJobBinding,validateGenerativeJobOutcome} from './db/postgres-generative-jobs.mjs';

const fail=code=>{throw new WorkflowError(code);};
const ledgerHash=v=>sha(JSON.stringify(v));
const iso=v=>{if(!(v instanceof Date)||!Number.isFinite(+v))fail('STATE_INVALID');return v.toISOString();};
const digest=body=>({...body,summaryHash:documentHash(body)});
function target(raw,keys){
 try{const v=exactData(raw,keys),p=exactData(v.principal,['organizationId','actorId']);if(!isUuid(p.organizationId)||!isUuid(p.actorId)||!isHash(v.tenderId))fail('VALIDATION_ERROR');return {...v,principal:p};}catch{fail('VALIDATION_ERROR');}
}
function selection(raw){
 try{const s=exactData(raw,['version','documentIds','batchIndex','maxSourcesPerRequest']);
  if(s.version!==1||!Array.isArray(s.documentIds)||!s.documentIds.length||s.documentIds.length>11||!s.documentIds.every(isHash)||new Set(s.documentIds).size!==s.documentIds.length||JSON.stringify(s.documentIds)!==JSON.stringify([...s.documentIds].sort())||!Number.isSafeInteger(s.batchIndex)||s.batchIndex<0||s.batchIndex>2047||!Number.isSafeInteger(s.maxSourcesPerRequest)||s.maxSourcesPerRequest<1||s.maxSourcesPerRequest>128)fail('STATE_INVALID');return s;
 }catch{fail('STATE_INVALID');}
}

// Query-only capability. No credentials, count issuance, retry or model transport.
// The client selects a JOB, never private paths, source text, or document IDs.
export function createGenerativeReviewService({pool,documentReviewReader,clock=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof documentReviewReader!=='function'||typeof clock!=='function')throw TypeError('GENERATIVE_REVIEW_CONFIG_INVALID');
 async function read(p,tenderId,work){
  let client,committed=false,expired=false,broken=false,acquireTimer;const pending=Promise.resolve().then(()=>pool.connect());
  const failed=Promise.withResolvers();void failed.promise.catch(()=>{});
  const onError=()=>{broken=true;failed.reject(new WorkflowError('DB_UNAVAILABLE'));};
  void pending.then(c=>{if(expired)c.release(Error('late review acquisition'));},()=>{});
  try{
   client=await Promise.race([pending,new Promise((_,reject)=>{acquireTimer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},1000);})]);clearTimeout(acquireTimer);
   client.on('error',onError);const deadline=performance.now()+4000,check=()=>{if(broken||performance.now()>=deadline)fail('DB_UNAVAILABLE');};
   const q=async(text,values=[])=>{check();const r=await Promise.race([failed.promise,client.query({text,values,query_timeout:1500})]);check();return r;};
   // Driver query timeout and server timeouts bound each read; no external work
   // or native file lease is held in this metadata transaction.
   await q('BEGIN');await q("SET LOCAL statement_timeout='1s'");await q("SET LOCAL lock_timeout='700ms'");await q("SET LOCAL idle_in_transaction_session_timeout='5s'");
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[p.organizationId,p.actorId])).rows[0]?.role;
   if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
   const c=await readCanonicalTenderInTransaction({query:q},{organizationId:p.organizationId,tenderId,role,lock:true});
   const observedAt=iso((await q('SELECT clock_timestamp() AS now')).rows[0]?.now),context={tenderId,sourceRevision:c.tender.source.revisionId,payloadHash:c.payloadHash,observedAt};
   const result=await work(q,context);if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return result;
  }catch(e){if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(acquireTimer);if(client){client.release(committed&&!broken?undefined:Error('discard review metadata transaction'));client.removeListener('error',onError);}}
 }
 function job(j,context){
  let s,b,o=null;try{s=validateGenerativeJobSpecification(j.spec);b=validateGenerativeJobBinding(j.binding);if(j.outcome!==null)o=validateGenerativeJobOutcome(j.outcome);}catch{fail('STATE_INVALID');}
  if(s.tenderId!==context.tenderId||j.budget_id!==s.budgetId||ledgerHash({principal:{organizationId:j.organization_id,actorId:j.approver_id},spec:s})!==j.policy_id||ledgerHash(b)!==j.binding_hash||b.requestId!==j.request_id||Object.keys(b).filter(k=>!['requestId','endpoint'].includes(k)).some(k=>b[k]!==s[k])||BigInt(j.reserved_nano)!==BigInt(s.maxInputTokens)*BigInt(s.inputUnitNano)+BigInt(s.maxOutputTokens)*BigInt(s.outputUnitNano))fail('STATE_INVALID');
  if(o&&(ledgerHash(o)!==j.outcome_hash||o.requestId!==j.request_id||o.reservationId!==j.reservation_id||o.policyId!==j.policy_id||o.inputHash!==b.inputHash))fail('STATE_INVALID');
  const charged=o?.usage?BigInt(o.usage.inputTokens)*BigInt(s.inputUnitNano)+BigInt(o.usage.outputTokens)*BigInt(s.outputUnitNano):o?.chargeStatus==='NOT_SENT'?0n:null;
  if((charged===null)!==(j.charged_nano===null)||charged!==null&&BigInt(j.charged_nano)!==charged||j.has_result&&o?.status!=='SUCCEEDED')fail('STATE_INVALID');
  const status=!o?(+j.valid_until<=Date.parse(context.observedAt)?'RECONCILIATION_REQUIRED':'RESERVED_OUTCOME_UNKNOWN'):o.chargeStatus==='UNKNOWN'?'RECONCILIATION_REQUIRED':o.status==='SUCCEEDED'?(j.has_result?'DRAFT_STORED':'RESULT_MISSING'):o.chargeStatus==='NOT_SENT'?'NOT_SENT':'FAILED_SETTLED';
  return {jobRequestId:j.request_id,createdAt:iso(j.created_at),validUntil:iso(j.valid_until),status,chargeStatus:o?.chargeStatus??'UNKNOWN',reservedNano:String(j.reserved_nano),chargedNano:j.charged_nano===null?null:String(j.charged_nano),currency:'USD_NANO',sourceRevision:s.revisionId,sourceMatchesTender:s.revisionId===context.sourceRevision&&s.payloadHash===context.payloadHash,resultAvailable:j.has_result,sourceCurrentness:'NOT_CHECKED',canRetry:false};
 }
 async function guarded(fn){try{return await fn();}catch(e){if(e instanceof WorkflowError)throw e;fail(['NOT_FOUND','FORBIDDEN','STALE_SOURCE','STATE_INVALID'].includes(e?.code)?e.code:'DB_UNAVAILABLE');}}
 return {
  async checkAccess(raw){const v=target(raw,['principal','tenderId']);return read(v.principal,v.tenderId,async(q,c)=>c);},
  async list({principal,tenderId,afterRequestId=null,limit=20}={}){
   const v=target({principal,tenderId},['principal','tenderId']);if(afterRequestId!==null&&!isUuid(afterRequestId)||!Number.isSafeInteger(limit)||limit<1||limit>50)fail('VALIDATION_ERROR');
   return guarded(()=>read(v.principal,tenderId,async(q,c)=>{
    const rows=(await q(`SELECT j.*,a.spec,a.budget_id,a.actor_id AS approver_id,s.outcome,s.outcome_hash,s.charged_nano,EXISTS(SELECT 1 FROM generative_result r WHERE r.organization_id=j.organization_id AND r.request_id=j.request_id) AS has_result FROM generative_job j JOIN generative_approval a ON a.organization_id=j.organization_id AND a.id=j.policy_id LEFT JOIN generative_settlement s ON s.organization_id=j.organization_id AND s.request_id=j.request_id WHERE j.organization_id=$1 AND a.spec->>'tenderId'=$2 AND ($3::uuid IS NULL OR j.request_id>$3::uuid) ORDER BY j.request_id LIMIT $4`,[v.principal.organizationId,tenderId,afterRequestId,limit+1])).rows;
    const items=rows.slice(0,limit).map(r=>job(r,c));return digest({schemaVersion:1,kind:'JOB_LIST',...c,executionUI:'READ_ONLY',items,nextCursor:rows.length>limit?items.at(-1).jobRequestId:null});
   }));
  },
  async get(raw){const v=target(raw,['principal','tenderId','jobRequestId']);if(!isUuid(v.jobRequestId))fail('VALIDATION_ERROR');
   return guarded(async()=>{
    const selected=await read(v.principal,v.tenderId,async q=>{
     const row=(await q('SELECT evidence,evidence_hash FROM generative_result WHERE organization_id=$1 AND tender_id=$2 AND request_id=$3',[v.principal.organizationId,v.tenderId,v.jobRequestId])).rows[0];if(!row)fail('NOT_FOUND');
     let evidence;try{evidence=detachGenerativeData(row.evidence);}catch{fail('STATE_INVALID');}if(documentHash(evidence)!==row.evidence_hash)fail('STATE_INVALID');return selection(evidence.selection);
    });
    const sourceReader=createGenerativeCountSourceReader({documentReviewReader:documentReviewReader.forPrincipal?.(v.principal)??documentReviewReader,...selected,clock}),repo=createPostgresGenerativeResultsRepository({pool,sourceReader});
    const view=await repo.get({principal:v.principal,requestId:v.jobRequestId}),r=view.result;
    if(r.tenderId!==v.tenderId)fail('STATE_INVALID');
    const observedAt=iso(clock()),bindings=new Map(view.evidence.sourceBindings.map(s=>[s.sourceId,s])),documents=new Map(view.evidence.documents.map(d=>[d.documentId,d])),origins=new Map(view.evidence.provenance.map(p=>[p.sourceId,p]));
    const analyses=r.analyses.map(a=>({...a,items:a.items.map(i=>({...i,citations:i.citations.map(c=>{
     const b=bindings.get(c.sourceId),origin=origins.get(c.sourceId),d=documents.get(b?.documentId);if(!b||!origin||!d||b.kind!==origin.kind)fail('STATE_INVALID');
     return {...c,documentId:b.documentId,reviewVersion:d.reviewVersion,kind:b.kind,segmentId:origin.kind==='ORIGINAL'?origin.citation.segmentId:origin.segmentId,originalStart:origin.kind==='ORIGINAL'?origin.citation.start+c.start:null,originalEnd:origin.kind==='ORIGINAL'?origin.citation.start+c.end:null};
    })}))}));
    const displayExpiresAt=new Date(Math.min(Date.parse(observedAt)+60000,...view.evidence.documents.map(d=>Date.parse(d.validUntil)))).toISOString();if(displayExpiresAt<=observedAt)fail('STALE_SOURCE');
    const body={schemaVersion:1,kind:'DRAFT',tenderId:r.tenderId,sourceRevision:r.revisionId,payloadHash:r.payloadHash,observedAt,displayExpiresAt,executionUI:'READ_ONLY',jobRequestId:v.jobRequestId,resultHash:view.resultHash,generatedAt:r.generatedAt,storedAt:view.storedAt,modelVersion:r.modelVersion,promptVersion:r.promptVersion,status:'REVIEW_REQUIRED',sourceCurrentness:'CURRENT_AT_READ',semanticValidation:'NOT_RUN',publicationAllowed:false,analysisReady:false,analyses};
    if(Buffer.byteLength(JSON.stringify(body))>524288)fail('STATE_INVALID');return digest(body);
   });
  }
 };
}
