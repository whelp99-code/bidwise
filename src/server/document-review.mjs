import path from 'node:path';
import {opendir,lstat,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {WorkflowError} from '../domain/workflow.mjs';
import {DOCUMENT_SCREENING_POLICY} from './document-candidates.mjs';
import {inspectDocumentCandidatesInWorker,withDocumentReviewAdmission} from './document-review-worker-runner.mjs';
import {readPrivateDocument} from './ingestion/document-processing.mjs';
import {withDocumentGenerationLock} from './document-generation-lock.mjs';
import {buildDocumentTopicHints} from '../../public/document-topics.js';
import {createPostgresDocumentSource} from './db/postgres-document-source.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex');
const run=v=>/^run-[A-Za-z0-9_-]{1,32}$/.test(v);
const fail=code=>{throw new WorkflowError(code);};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
function principalValue(value){
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).some(k=>typeof k!=='string')||Reflect.ownKeys(value).sort().join(',')!=='actorId,organizationId')fail('VALIDATION_ERROR');
 const d=Object.getOwnPropertyDescriptors(value);if(Object.values(d).some(p=>!Object.hasOwn(p,'value')||!p.enumerable||!uuid(p.value)))fail('VALIDATION_ERROR');return Object.freeze({actorId:d.actorId.value,organizationId:d.organizationId.value});
}
async function privateDir(dir){const s=await lstat(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||await realpath(dir)!==dir)fail('STATE_INVALID');}

// No browser path/run names accepted. Latest PROCESSING attempt wins per document,
// including failed/legacy attempts; old success is never a fallback. Receipt and
// directory caps are fail-closed (local alpha store; not a production index).
async function index(root,tenderId,revisionId,now,organizationId=null){
 try{await privateDir(root);}catch(e){if(e.code==='ENOENT')return {items:[],fingerprint:sha('[]')};throw e;}
 const names=[];for await(const entry of await opendir(root)){if(!run(entry.name))fail('STATE_INVALID');names.push(entry.name);if(names.length>64)fail('STATE_INVALID');}
 const latest=new Map(),proof=[];
 for(const name of names.sort()){
  const dir=path.join(root,name);await privateDir(dir);
  const data=await readPrivateDocument(path.join(dir,'receipt.json'),128*1024),r=JSON.parse(data);
  if(![1,2].includes(r.schemaVersion)||r.processingRun!==name||!hash(r.tenderId)||!hash(r.revisionId)||typeof r.observedAt!=='string'||!Number.isFinite(Date.parse(r.observedAt))||new Date(r.observedAt).toISOString()!==r.observedAt||Date.parse(r.observedAt)>+now||!Array.isArray(r.results)||r.results.length<1||r.results.length>3)fail('STATE_INVALID');
  if(r.tenderId!==tenderId||r.revisionId!==revisionId)continue;
  if(r.sourceIntegrity?.kind==='POSTGRESQL'){
   const p=r.sourceIntegrity;
   if(Object.keys(p).sort().join(',')!=='actorId,kind,organizationId,revisionId,sha256,sourceRecordId,unchanged'||!uuid(p.actorId)||!uuid(p.organizationId)||![p.revisionId,p.sourceRecordId,p.sha256].every(hash)||p.revisionId!==r.revisionId||p.unchanged!==true)fail('STATE_INVALID');
   if(p.organizationId!==organizationId)continue;
  }else{
   const p=r.sourceIntegrity;
   // Legacy receipts either omitted this field or stored only their canonical
   // file SHA. A damaged PG marker retaining other provenance is not legacy.
   if(Object.hasOwn(r,'sourceIntegrity')&&(!p||Object.keys(p).sort().join(',')!=='sha256,unchanged'||!hash(p.sha256)||p.unchanged!==true))fail('STATE_INVALID');
   if(organizationId!==null)continue;
  }
  proof.push([name,sha(data)]);
  const seen=new Set();for(const d of r.results){
   if(!hash(d.documentId)||seen.has(d.documentId)||!['FAILED','REVIEW_REQUIRED','EXTRACTED_UNREVIEWED'].includes(d.status))fail('STATE_INVALID');seen.add(d.documentId);
   const item={documentId:d.documentId,processingRun:name,receiptHash:sha(data),observedAt:r.observedAt,status:d.status==='FAILED'?'SOURCE_PROCESSING_FAILED':'REVIEW_REQUIRED'};
   const prev=latest.get(d.documentId);
   if(prev&&prev.observedAt===item.observedAt)fail('STATE_INVALID');
   if(!prev||prev.observedAt<item.observedAt)latest.set(d.documentId,item);
  }
 }
 if(latest.size>11)fail('STATE_INVALID');
 return {items:[...latest.values()].sort((a,b)=>a.documentId.localeCompare(b.documentId)),fingerprint:sha(JSON.stringify(proof))};
}

export function createDocumentReviewReader({cwd=process.cwd(),clock=()=>new Date(),pool}={}){
 if(!path.isAbsolute(cwd)||typeof clock!=='function'||pool!==undefined&&typeof pool?.connect!=='function')throw new TypeError('invalid document store');
 const processing=new AsyncLocalStorage();
 const stable=async(work,allowEmpty=false)=>{
  if(typeof work!=='function')fail('VALIDATION_ERROR');const inherited=processing.getStore();
  if(inherited){if(!inherited.active)fail('DB_UNAVAILABLE');return work();}
  const within=async emptyOnly=>{const scope={active:true,pending:new Set(),emptyOnly};try{return await processing.run(scope,work);}finally{scope.active=false;await Promise.allSettled([...scope.pending]);}};
  if(allowEmpty){let missing=false;try{await lstat(path.join(cwd,'.runtime'));}catch(e){if(e.code!=='ENOENT')throw e;missing=true;}if(missing)return within(true);}
  return withDocumentGenerationLock(cwd,()=>within(false));
 };
 const guarded=async(args,representation)=>{
  const scope=processing.getStore();if(!scope)return stable(()=>guarded(args,representation),true);if(!scope.active)fail('DB_UNAVAILABLE');
  const pending=(async()=>{const value=await (pool?withDocumentReviewAdmission(()=>read(args,representation)):read(args,representation));if(!scope.active)fail('DB_UNAVAILABLE');return value;})();scope.pending.add(pending);try{return await pending;}finally{scope.pending.delete(pending);}
 };
 const read=async({tenderId,revisionId,payloadHash,documentId=null,offset=0,redactionEdits=[],spanOffset=0,principal},representation='PAGE')=>{
  if(![tenderId,revisionId,payloadHash].every(hash)||(documentId!==null&&!hash(documentId))||!Number.isInteger(offset)||offset<0||offset>127||(documentId===null&&offset!==0))fail('VALIDATION_ERROR');
  try{
   const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now))fail('STATE_INVALID');
   const p=pool?principalValue(principal):null,source=pool?createPostgresDocumentSource({pool,principal:p}):null,snapshot=source?await source.read(tenderId):null;
   if(snapshot&&(snapshot.integrity.revisionId!==revisionId||snapshot.record.payloadHash!==payloadHash))fail('STALE_SOURCE');
   const root=path.join(cwd,'.runtime/private-document-analysis'),inventory=async()=>{
    if(processing.getStore()?.emptyOnly){try{await lstat(path.join(cwd,'.runtime'));}catch(e){if(e.code==='ENOENT')return {items:[],fingerprint:sha('[]')};throw e;}fail('STATE_INVALID');}
    return index(root,tenderId,revisionId,now,p?.organizationId??null);
   },before=await inventory();
   const verify=async()=>{if((await inventory()).fingerprint!==before.fingerprint)fail('STALE_SOURCE');};
   let completeDocument=null;const result={schemaVersion:1,tenderId,revisionId,payloadHash,asOf:now.toISOString(),policyVersion:DOCUMENT_SCREENING_POLICY,status:before.items.length?'REVIEW_REQUIRED':'NOT_PREPARED',publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',
    documents:before.items.map(({documentId,observedAt,status})=>({documentId,observedAt,status})),page:null};
   if(documentId!==null){
    const selected=before.items.find(d=>d.documentId===documentId);if(!selected)fail('NOT_FOUND');
    if(selected.status==='SOURCE_PROCESSING_FAILED')fail('STALE_SOURCE');
    const inspected=await inspectDocumentCandidatesInWorker({cwd,processingRun:selected.processingRun,documentId,now,redactionEdits,spanOffset,...(source?{documentSource:source,tenderId,verifyIndex:verify}:{})},{representation:['CHUNKS','REDACTION','ORIGINALS'].includes(representation)?representation:'CANDIDATES'});
    if(inspected.processingReceiptSha256!==selected.receiptHash||inspected.tenderId!==tenderId||inspected.revisionId!==revisionId||inspected.payloadHash!==payloadHash)fail('STALE_SOURCE');
    const doc=inspected.documents[0];if(inspected.documents.length!==1||doc.documentId!==documentId)fail('STATE_INVALID');
    if(['CHUNKS','REDACTION','ORIGINALS'].includes(representation)){
     completeDocument={...doc,sourceScope:{tenderId,revisionId,payloadHash,documentId,sourceSha256:doc.sourceSha256,extractionSha256:doc.extractionSha256,processingReceiptSha256:selected.receiptHash,manifestSha256:['REDACTION','ORIGINALS'].includes(representation)?doc.baseManifestSha256:doc.manifestSha256,policyVersion:'document-chunks-v1',validUntil:new Date(Date.parse(selected.observedAt)+86400000).toISOString()}};
    }else{
    if(offset>0&&offset>=doc.candidates.length)fail('VALIDATION_ERROR');
    const candidates=doc.candidates.slice(offset,offset+20).map(c=>({...c,citationHash:sha(JSON.stringify(c.citation))}));
    result.page={documentId,offset,nextOffset:offset+20<doc.candidates.length?offset+20:null,total:doc.candidates.length,coverage:doc.coverage,parserWarnings:doc.parserWarnings,needsOcr:doc.needsOcr,candidates};
    result.page.topicHints=buildDocumentTopicHints(result.page);
    result.page.reviewScope={tenderId,revisionId,payloadHash,documentId,sourceSha256:doc.sourceSha256,extractionSha256:doc.extractionSha256,processingReceiptSha256:selected.receiptHash,candidateSetSha256:sha(JSON.stringify(doc.candidates)),policyVersion:DOCUMENT_SCREENING_POLICY,candidateCount:doc.candidates.length,excludedLines:doc.coverage.excludedLines,limitedLines:doc.coverage.limitedLines,validUntil:new Date(Date.parse(selected.observedAt)+86400000).toISOString()};
    if(representation==='COMPLETE')completeDocument={...doc,reviewScope:result.page.reviewScope};
    }
   }
   // For a selected PG document the worker runner already checks index and
   // private proof together under its terminal PG gate. Do not add a later DB
   // wait after stripping that proof. Inventory-only reads have their own gate.
   if(source&&documentId===null)await source.publish(snapshot,verify);else if(!source)await verify();
   return representation!=='PAGE'?{...result,page:null,document:completeDocument}:result;
  }catch(e){if(e instanceof WorkflowError)throw e;fail(['NOT_FOUND','FORBIDDEN','DB_UNAVAILABLE'].includes(e.code)?e.code:['SOURCE_CHANGED','SOURCE_CONFLICT','SCAN_STALE','EXTRACTION_CHANGED'].includes(e.code)?'STALE_SOURCE':'STATE_INVALID');}
 };
 const reader=args=>guarded(args);
 // Server-only source adapter entry point. HTTP pagination remains unchanged.
 // All candidates come from the same native worker inspection and receipt check.
 reader.readCompleteDocument=args=>guarded({...args,offset:0},'COMPLETE');
 reader.readChunkedDocument=args=>guarded({...args,offset:0},'CHUNKS');
 reader.readRedactedDocument=args=>guarded({...args,offset:0},'REDACTION');
 reader.readOriginalPage=args=>guarded({...args,offset:0},'ORIGINALS');
 reader.withStableProcessing=work=>stable(work);
 reader.forPrincipal=value=>{
  const p=principalValue(value),invoke=(method,args)=>{if(!args||Object.hasOwn(args,'principal'))fail('VALIDATION_ERROR');return method({...args,principal:p});},bound=args=>invoke(reader,args);
  for(const name of ['readCompleteDocument','readChunkedDocument','readRedactedDocument','readOriginalPage'])bound[name]=args=>invoke(reader[name],args);
  bound.withStableProcessing=reader.withStableProcessing;return Object.freeze(bound);
 };return reader;
}
