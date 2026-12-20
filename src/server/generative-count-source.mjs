import {createGenerativeSourceReader} from './generative-source.mjs';
import {validateRedactionScope,redactionScopeHash} from '../domain/document-redaction.mjs';
import {validateStoredDocumentRedaction} from './db/postgres-document-redactions.mjs';
import {buildGenerativeBatchPlan} from './generative-batch-plan.mjs';
import {buildGenerativeWirePlan} from './generative-wire-plan.mjs';
import {isHash,isUuid} from './generative-contract.mjs';
import {documentHash} from '../domain/document-decision.mjs';

const fail=()=>{throw Object.assign(new Error('STALE_SOURCE'),{code:'STALE_SOURCE'});};
// Fixed server-owned selection. Rebuilds all review/source bindings using the
// CALLER'S transaction/role/AbortSignal and the same native publisher guard.
export function createGenerativeCountSourceReader({documentReviewReader,documentIds,batchIndex=0,maxSourcesPerRequest=128,clock=()=>new Date()}={}){
 const native=createGenerativeSourceReader({documentReviewReader,documentIds,clock});
 if(!Number.isSafeInteger(batchIndex)||batchIndex<0||batchIndex>=2048||!Number.isSafeInteger(maxSourcesPerRequest)||maxSourcesPerRequest<1||maxSourcesPerRequest>128)throw Object.assign(new Error('CONFIG_INVALID'),{code:'CONFIG_INVALID'});
 const selected=Object.freeze([...documentIds].sort());
 const selection=Object.freeze({version:1,documentIds:selected,batchIndex,maxSourcesPerRequest});
 const load=async({principal,target,query:q,role,signal,model,credentialFingerprint,maxOutputTokens})=>{
  if(typeof q!=='function'||!['Reviewer','Admin'].includes(role)||!isUuid(principal?.organizationId)||!isUuid(principal?.actorId)||!isHash(credentialFingerprint)||!(signal instanceof AbortSignal)||signal.aborted)fail();
  const check=()=>{if(signal.aborted)fail();};
  for(const documentId of selected)await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${principal.organizationId}:${target.tenderId}:${documentId}`]);
  const snapshots=[];
  const prepare=async(documentId,edits)=>{check();const p=await native.prepareDocumentRedaction(target,documentId,edits);check();const s=validateRedactionScope(p.scope);if(s.documentId!==documentId||['tenderId','revisionId','payloadHash'].some(k=>s[k]!==target[k])||p.scopeHash!==redactionScopeHash(s))fail();return p;};
  for(const documentId of selected){check();const row=(await q('SELECT * FROM document_redaction WHERE organization_id=$1 AND tender_id=$2 AND document_id=$3 ORDER BY version DESC LIMIT 1',[principal.organizationId,target.tenderId,documentId])).rows[0],record=row?validateStoredDocumentRedaction(row,{principal,tenderId:target.tenderId,documentId}):null;
   const base=await prepare(documentId,[]),current=record?.scopeHash===base.scopeHash?record:null,prepared=current?await prepare(documentId,current.edits):base;if(prepared.scopeHash!==base.scopeHash||current&&prepared.resultHash!==current.resultHash)fail();snapshots.push({prepared,current,version:record?.version??0,validity:record?(current?'CURRENT':'STALE'):'NOT_REVIEWED'});
  }
  const at=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!(at instanceof Date)||!Number.isFinite(+at))fail();const started=performance.now(),monotonic=()=>new Date(+at+Math.max(0,performance.now()-started));
  const parent=await buildGenerativeBatchPlan({target:{organizationId:principal.organizationId,...target},snapshots},{clock:monotonic,signal});if(parent.status!=='PLANNED')fail();
  const wire=await buildGenerativeWirePlan(parent,{model,credentialFingerprint,maxOutputTokens,maxSourcesPerRequest,limits:null,rates:null,tokenReceipts:[]},{clock:monotonic,signal}),batch=wire.batches[batchIndex];check();if(!batch||wire.manifest.status==='BLOCKED')fail();
  const ids=new Set(batch.input.sources.map(s=>s.id)),provenance=snapshots.flatMap(s=>s.prepared.manifest.provenance).filter(p=>ids.has(p.sourceId));
  const evidence={version:1,selection,documents:parent.manifest.documents,sourceBindings:parent.manifest.sources.filter(s=>ids.has(s.sourceId)),provenance};
  return {input:batch.input,sourceScopeHash:documentHash({policyVersion:'generative-count-source-v1',selection,wireSourceScopeHash:batch.sourceScopeHash}),validUntil:parent.manifest.validUntil,evidence};
 };
 const reader=async args=>{const {evidence,...snapshot}=await load(args);return snapshot;};
 reader.readEvidence=load;
 reader.withStableProcessing=native.withStableProcessing;
 reader.selection=selection;
 return reader;
}
