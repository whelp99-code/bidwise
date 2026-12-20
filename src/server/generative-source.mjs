import {exactData,isHash,sha,validateGenerativeInput,assertGenerativeTextSequence} from './generative-contract.mjs';
import {validateDocumentReviewScope} from '../domain/document-decision.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {documentSequenceHasCredential} from './document-candidates.mjs';
import {validateRedactionEdits,validateRedactionScope,redactionScopeHash,REDACTION_POLICY} from '../domain/document-redaction.mjs';

const codes=new Set(['INPUT_INVALID','CONFIG_INVALID','SOURCE_INCOMPLETE','SOURCE_UNSAFE','STALE_SOURCE','SOURCE_UNAVAILABLE']);
export class GenerativeSourceError extends Error{constructor(code,blockers=[]){super(codes.has(code)?code:'SOURCE_UNAVAILABLE');this.code=this.message;this.blockers=blockers;}}
const fail=(code,blockers)=>{throw new GenerativeSourceError(code,blockers);};
const exact=(v,keys)=>{try{return exactData(v,keys);}catch{fail('INPUT_INVALID');}};
const h=v=>sha(JSON.stringify(v));
function target(raw){const t=exact(raw,['tenderId','revisionId','payloadHash']);if(!Object.values(t).every(isHash))fail('INPUT_INVALID');return t;}
function array(v,max){if(!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||v.length>max)fail('STALE_SOURCE');const ds=Object.getOwnPropertyDescriptors(v);if(Reflect.ownKeys(ds).length!==v.length+1)fail('STALE_SOURCE');return Array.from({length:v.length},(_,i)=>{if(!ds[i]?.enumerable||!Object.hasOwn(ds[i],'value'))fail('STALE_SOURCE');return ds[i].value;});}
const safeFlags=r=>r.publicationAllowed===false&&r.analysisReady===false&&r.externalAITransfer===false&&r.semanticPrivacyReview==='NOT_RUN';
function envelope(r,t,now){
 if(!r||r.schemaVersion!==1||r.policyVersion!=='document-candidates-v1'||!safeFlags(r)||!['REVIEW_REQUIRED','NOT_PREPARED'].includes(r.status)||Object.keys(t).some(k=>r[k]!==t[k])||!Number.isFinite(Date.parse(r.asOf))||Date.parse(r.asOf)>+now)fail('STALE_SOURCE');
 const seen=new Set(),docs=array(r.documents,11).map(raw=>{const d=exact(raw,['documentId','observedAt','status']);if(!isHash(d.documentId)||seen.has(d.documentId)||!['REVIEW_REQUIRED','SOURCE_PROCESSING_FAILED'].includes(d.status)||!Number.isFinite(Date.parse(d.observedAt))||Date.parse(d.observedAt)>+now)fail('STALE_SOURCE');seen.add(d.documentId);return d;});if((docs.length===0)!==(r.status==='NOT_PREPARED'))fail('STALE_SOURCE');return docs;
}
function candidate(raw,s){
 const c=exact(raw,['id','text','quoteHash','citation']),q=exact(c.citation,['documentId','revisionId','sourceSha256','extractionSha256','segmentId','segmentTextHash','blockPath','page','section','start','end','offsetUnit']);
 if(!isHash(c.id)||!isHash(c.quoteHash)||typeof c.text!=='string'||!c.text||c.text.length>2000||!c.text.isWellFormed()||sha(c.text)!==c.quoteHash||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>q[k]!==s[k])||![q.segmentId,q.segmentTextHash].every(isHash)||typeof q.blockPath!=='string'||q.blockPath.length>512||!Number.isSafeInteger(q.start)||q.start<0||!Number.isSafeInteger(q.end)||q.end-q.start!==c.text.length||q.offsetUnit!=='UTF16'||!((q.page===null&&Number.isSafeInteger(q.section)&&q.section>0)||(q.section===null&&Number.isSafeInteger(q.page)&&q.page>0)))fail('STALE_SOURCE');
 if(h([q.documentId,q.revisionId,q.sourceSha256,q.blockPath,q.segmentTextHash])!==q.segmentId||h([q.documentId,q.revisionId,q.extractionSha256,q.segmentId,q.start,q.end,c.quoteHash])!==c.id)fail('STALE_SOURCE');return {...c,citation:q};
}

// Trusted server selection, not an HTTP request body or external-transfer grant.
// Complete coverage refers ONLY to selected, processed documents. Notice-wide
// completeness, semantic privacy, legal rights and model permission remain unknown.
export function createGenerativeSourceReader({documentReviewReader,documentIds,clock=()=>new Date()}={}){
 if(typeof documentReviewReader!=='function'||typeof documentReviewReader.readCompleteDocument!=='function'||typeof documentReviewReader.withStableProcessing!=='function'||typeof clock!=='function')fail('CONFIG_INVALID');
 let selected;try{selected=array(documentIds,11).slice().sort();}catch{fail('CONFIG_INVALID');}if(!selected.length||!selected.every(isHash)||new Set(selected).size!==selected.length)fail('CONFIG_INVALID');
 const context=new AsyncLocalStorage();
 const assertActive=scope=>{if(scope?.active!==true||scope.signal?.aborted)fail('SOURCE_UNAVAILABLE');};
 async function load(raw,scope){assertActive(scope);const t=target(raw),started=clock();if(!(started instanceof Date)||!Number.isFinite(+started))fail('CONFIG_INVALID');
  const first=await documentReviewReader(t);assertActive(scope);const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<+started)fail('SOURCE_UNAVAILABLE');const inventory=envelope(first,t,now),inventoryHash=h(inventory);if(first.page!==null)fail('STALE_SOURCE');
  const sources=[],documents=[],citations=[],blockers=[];
  for(const documentId of selected){
   const entry=inventory.find(x=>x.documentId===documentId);if(!entry||entry.status!=='REVIEW_REQUIRED'){blockers.push({documentId,reason:entry?'PROCESSING_FAILED':'NOT_PREPARED'});continue;}
   const response=await documentReviewReader.readCompleteDocument({...t,documentId});assertActive(scope);const later=clock();if(!(later instanceof Date)||!Number.isFinite(+later)||+later<+now)fail('SOURCE_UNAVAILABLE');
   if(h(envelope(response,t,later))!==inventoryHash||response.page!==null)fail('STALE_SOURCE');const d=response.document;let s;try{s=validateDocumentReviewScope(d?.reviewScope);}catch{fail('STALE_SOURCE');}
   if(!d||d.schemaVersion!==1||d.status!=='REVIEW_REQUIRED'||d.policyVersion!==s.policyVersion||!safeFlags(d)||Object.keys(t).some(k=>s[k]!==t[k])||s.documentId!==documentId||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>d[k]!==s[k])||Date.parse(s.validUntil)<=+later)fail('STALE_SOURCE');
   const coverage=exact(d.coverage,['sourceSegments','sourceLines','candidateLines','excludedLines','limitedLines','reasons']);if(!['sourceSegments','sourceLines','candidateLines','excludedLines','limitedLines'].every(k=>Number.isSafeInteger(coverage[k])&&coverage[k]>=0)||coverage.sourceLines!==coverage.candidateLines+coverage.excludedLines+coverage.limitedLines||coverage.candidateLines!==s.candidateCount||coverage.excludedLines!==s.excludedLines||coverage.limitedLines!==s.limitedLines||!Number.isSafeInteger(d.parserWarnings)||d.parserWarnings<0||typeof d.needsOcr!=='boolean')fail('STALE_SOURCE');
   const cs=array(d.candidates,128).map(c=>candidate(c,s));if(cs.length!==s.candidateCount||h(cs)!==s.candidateSetSha256||new Set(cs.map(c=>c.id)).size!==cs.length)fail('STALE_SOURCE');
   const reason=d.needsOcr?'OCR_REQUIRED':d.parserWarnings?'PARSER_WARNINGS':coverage.excludedLines?'EXCLUDED_CONTENT':coverage.limitedLines?'LIMITED_CONTENT':!cs.length?'EMPTY_SOURCE':null;
   if(reason){blockers.push({documentId,reason,candidateLines:cs.length,excludedLines:coverage.excludedLines,limitedLines:coverage.limitedLines,parserWarnings:d.parserWarnings,needsOcr:d.needsOcr});continue;}
   documents.push(s);sources.push(...cs.map(({id,text,quoteHash})=>({id,text,quoteHash})));citations.push(...cs.map(c=>({sourceId:c.id,citation:c.citation})));
  }
  if(blockers.length)fail('SOURCE_INCOMPLETE',blockers);
  if(sources.length>128||sources.reduce((n,s)=>n+Buffer.byteLength(s.text),0)>65536)fail('SOURCE_INCOMPLETE',[{reason:'INPUT_BUDGET_EXCEEDED'}]);
  const final=await documentReviewReader(t);assertActive(scope);const end=clock();if(!(end instanceof Date)||!Number.isFinite(+end)||+end<+now||documents.some(s=>Date.parse(s.validUntil)<=+end))fail('STALE_SOURCE');
  if(h(envelope(final,t,end))!==inventoryHash||final.page!==null)fail('STALE_SOURCE');let input;try{input=validateGenerativeInput({...t,sources}).input;}catch{fail('SOURCE_UNSAFE');}
  const dossier={schemaVersion:1,policyVersion:'generative-source-v1',scope:'COMPLETE_SELECTED_DOCUMENTS',noticeCoverage:'NOT_ESTABLISHED',semanticPrivacyReview:'NOT_RUN',...t,inventoryHash,documents,citations};return {input,sourceScopeHash:h(dossier),dossier};
 }
 async function loadChunks(raw,scope){
  assertActive(scope);if(typeof documentReviewReader.readChunkedDocument!=='function')fail('CONFIG_INVALID');
  const t=target(raw);let last=clock();if(!(last instanceof Date)||!Number.isFinite(+last))fail('CONFIG_INVALID');
  const tick=()=>{assertActive(scope);const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<+last)fail('SOURCE_UNAVAILABLE');last=now;return now;};
  const first=await documentReviewReader(t),inventory=envelope(first,t,tick()),inventoryHash=h(inventory);if(first.page!==null)fail('STALE_SOURCE');
  const documents=[],scopes=[];
  for(const documentId of selected){
   if(inventory.find(d=>d.documentId===documentId)?.status!=='REVIEW_REQUIRED')fail('SOURCE_INCOMPLETE',[{documentId,reason:'NOT_PREPARED'}]);
   const response=await documentReviewReader.readChunkedDocument({...t,documentId});tick();
   if(h(envelope(response,t,last))!==inventoryHash||response.page!==null)fail('STALE_SOURCE');
   const d=response.document,s=exact(d?.sourceScope,['tenderId','revisionId','payloadHash','documentId','sourceSha256','extractionSha256','processingReceiptSha256','manifestSha256','policyVersion','validUntil']);
   if(!safeFlags(d)||d.status!=='REVIEW_REQUIRED'||d.schemaVersion!==1||d.policyVersion!=='document-chunks-v1'||s.policyVersion!==d.policyVersion||Object.keys(t).some(k=>s[k]!==t[k])||s.documentId!==documentId||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>d[k]!==s[k])||![s.sourceSha256,s.extractionSha256,s.processingReceiptSha256,s.manifestSha256].every(isHash)||!Number.isFinite(Date.parse(s.validUntil))||Date.parse(s.validUntil)<=+last)fail('STALE_SOURCE');
   // The native reader has already rebuilt the mapping from the current private
   // extraction. Bind that trusted result, not an uploaded/HTTP manifest.
   const m=d.manifest;
   if(!safeFlags(m)||m.redactionReview!=='NOT_RUN'||m.scope!=='ALL_EXTRACTED_SEGMENT_TEXT'||m.originalDocumentCoverage!=='NOT_ESTABLISHED'||m.policyVersion!==d.policyVersion||h(m)!==s.manifestSha256||d.manifestSha256!==s.manifestSha256||h(d.coverage)!==h(m.coverage)||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>m[k]!==s[k])||d.coverage.unmappedUtf16!==0||d.coverage.limitedLines!==0)fail('STALE_SOURCE');
   const sources=array(d.sources,32768).map(c=>candidate(c,s)),byId=new Map(sources.map(c=>[c.id,c]));if(byId.size!==sources.length)fail('STALE_SOURCE');
   const assigned=[];for(const chunk of array(m.chunks,32768)){const ids=array(chunk.sourceIds,128);if(!ids.length||ids.some(id=>!byId.has(id))||ids.reduce((n,id)=>n+Buffer.byteLength(byId.get(id).text),0)!==chunk.utf8Bytes||chunk.utf8Bytes>65536)fail('STALE_SOURCE');assigned.push(...ids);}
   if(h(assigned)!==h(sources.map(c=>c.id)))fail('STALE_SOURCE');
   documents.push({...d,sources});scopes.push(s);
  }
  // Re-screen the actual returned source order, including newly adjacent text
  // after withholding and document/chunk boundaries. Three-source overlap
  // preserves every up-to-four-source window without the single-call size cap.
  const texts=documents.flatMap(d=>d.sources.map(s=>s.text)),screenDeadline=performance.now()+15000;
  if(documentSequenceHasCredential(texts))fail('SOURCE_UNSAFE');
  for(let start=0;start<texts.length;start+=125){
   await new Promise(resolve=>setImmediate(resolve));assertActive(scope);if(performance.now()>=screenDeadline)fail('SOURCE_UNAVAILABLE');
   try{assertGenerativeTextSequence(texts.slice(Math.max(0,start-3),start+125));}catch{fail('SOURCE_UNSAFE');}
  }
  const final=await documentReviewReader(t);tick();if(h(envelope(final,t,last))!==inventoryHash||final.page!==null||scopes.some(s=>Date.parse(s.validUntil)<=+last))fail('STALE_SOURCE');
  const dossier={schemaVersion:1,policyVersion:'generative-chunk-source-v1',...t,inventoryHash,documents:scopes,scope:'ALL_SELECTED_EXTRACTED_SEGMENT_TEXT',noticeCoverage:'NOT_ESTABLISHED',semanticPrivacyReview:'NOT_RUN',redactionReview:'NOT_RUN'};
  return {status:'REVIEW_REQUIRED',documents,dossier,sourceScopeHash:h(dossier),analysisReady:false,publicationAllowed:false,externalAITransfer:false};
 }
 async function loadRedaction(raw,scope,edits,documentId=selected.length===1?selected[0]:null){
  assertActive(scope);if(!selected.includes(documentId)||typeof documentReviewReader.readRedactedDocument!=='function')fail('CONFIG_INVALID');
  const t=target(raw);let last=clock();if(!(last instanceof Date)||!Number.isFinite(+last))fail('CONFIG_INVALID');
  const tick=()=>{assertActive(scope);const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<+last)fail('SOURCE_UNAVAILABLE');last=now;};
  const first=await documentReviewReader(t);tick();const inventory=envelope(first,t,last),inventoryHash=h(inventory);if(first.page!==null||inventory.find(d=>d.documentId===documentId)?.status!=='REVIEW_REQUIRED')fail('STALE_SOURCE');
  const response=await documentReviewReader.readRedactedDocument({...t,documentId,redactionEdits:edits});tick();if(h(envelope(response,t,last))!==inventoryHash||response.page!==null)fail('STALE_SOURCE');
  const d=response.document;let s;try{s=validateRedactionScope(d?.sourceScope);}catch{fail('STALE_SOURCE');}
  const m=d?.manifest;
  if(!safeFlags(d)||!safeFlags(m)||d.status!=='REVIEW_DRAFT'||m.status!=='REVIEW_DRAFT'||d.policyVersion!==REDACTION_POLICY||m.policyVersion!==REDACTION_POLICY||m.redactionReview!=='NOT_RUN'||Object.keys(t).some(k=>s[k]!==t[k])||s.documentId!==documentId||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>d[k]!==s[k]||m[k]!==s[k])||d.baseManifestSha256!==s.manifestSha256||m.baseManifestSha256!==s.manifestSha256||m.editsHash!==h(edits)||h(m)!==d.manifestSha256||h(d.coverage)!==h(m.coverage)||!['PASS','BLOCKED'].includes(m.sourceSafety))fail('STALE_SOURCE');
  const sources=array(d.sources,32768).map(raw=>{const v=exact(raw,['id','text','quoteHash']);if(!isHash(v.id)||!isHash(v.quoteHash)||typeof v.text!=='string'||v.text.length>2000||sha(v.text)!==v.quoteHash)fail('STALE_SOURCE');return v;});
  if(new Set(sources.map(s=>s.id)).size!==sources.length||m.sourceSafety==='BLOCKED'&&sources.length)fail('STALE_SOURCE');
  if(documentSequenceHasCredential(sources.map(s=>s.text)))fail('SOURCE_UNSAFE');
  const screenDeadline=performance.now()+15000;
  for(let start=0;start<sources.length;start+=125){await new Promise(resolve=>setImmediate(resolve));assertActive(scope);if(performance.now()>=screenDeadline)fail('SOURCE_UNAVAILABLE');try{assertGenerativeTextSequence(sources.slice(Math.max(0,start-3),start+125).map(s=>s.text));}catch{fail('SOURCE_UNSAFE');}}
  const final=await documentReviewReader(t);tick();if(h(envelope(final,t,last))!==inventoryHash||final.page!==null||Date.parse(s.validUntil)<=+last)fail('STALE_SOURCE');
  return {scope:s,scopeHash:redactionScopeHash(s),resultHash:d.manifestSha256,edits,manifest:m,sources,status:'REVIEW_DRAFT',analysisReady:false,publicationAllowed:false,externalAITransfer:false};
 }
 async function loadOriginals(raw,scope,spanOffset){
  assertActive(scope);if(selected.length!==1||typeof documentReviewReader.readOriginalPage!=='function')fail('CONFIG_INVALID');
  const t=target(raw),documentId=selected[0];let last=clock();if(!(last instanceof Date)||!Number.isFinite(+last))fail('CONFIG_INVALID');
  const tick=()=>{assertActive(scope);const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<+last)fail('SOURCE_UNAVAILABLE');last=now;};
  const first=await documentReviewReader(t);tick();const inventory=envelope(first,t,last),inventoryHash=h(inventory);
  if(first.page!==null||inventory.find(d=>d.documentId===documentId)?.status!=='REVIEW_REQUIRED')fail('STALE_SOURCE');
  const response=await documentReviewReader.readOriginalPage({...t,documentId,spanOffset});tick();
  if(response.page!==null||h(envelope(response,t,last))!==inventoryHash)fail('STALE_SOURCE');
  const d=response.document;let s;try{s=validateRedactionScope(d?.sourceScope);}catch{fail('STALE_SOURCE');}
  if(!safeFlags(d)||d.policyVersion!=='document-original-review-v1'||d.purpose!=='INTERNAL_REDACTION_REVIEW_ONLY'||d.status!=='REVIEW_REQUIRED'||Object.keys(t).some(k=>s[k]!==t[k])||s.documentId!==documentId||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>d[k]!==s[k])||d.baseManifestSha256!==s.manifestSha256)fail('STALE_SOURCE');
  const p=d.page,items=array(p?.items,20);
  if(!Number.isInteger(p.spanCount)||p.spanCount<0||p.spanCount>32768||p.spanOffset!==spanOffset||spanOffset>0&&spanOffset>=p.spanCount||items.length!==Math.min(20,p.spanCount-spanOffset)||p.nextSpanOffset!==(spanOffset+20<p.spanCount?spanOffset+20:null)||h(p)!==d.pageHash)fail('STALE_SOURCE');
  const ids=new Set();for(const item of items){
   if(![item.spanId,item.segmentId,item.segmentTextHash,item.quoteHash].every(isHash)||ids.has(item.spanId)||!['SCREENED_CANDIDATE','REVIEW_REQUIRED'].includes(item.disposition)||item.offsetUnit!=='UTF16'||!Number.isInteger(item.start)||item.start<0||!Number.isInteger(item.end)||item.end<=item.start||item.end-item.start>2000||!Array.isArray(item.reasons)||!item.reasons.every(r=>typeof r==='string')||!((item.textStatus==='HIDDEN_SENSITIVE_OR_UNSAFE'&&item.text===null)||(item.textStatus==='INTERNAL_REVIEW_ONLY'&&typeof item.text==='string'&&item.text.length===item.end-item.start&&item.text.isWellFormed()&&sha(item.text)===item.quoteHash)))fail('STALE_SOURCE');
   const span={segmentId:item.segmentId,start:item.start,end:item.end,offsetUnit:item.offsetUnit,quoteHash:item.quoteHash,disposition:item.disposition,reasons:item.reasons};
   if(h(['document-chunks-v1',documentId,t.revisionId,s.extractionSha256,span])!==item.spanId)fail('STALE_SOURCE');ids.add(item.spanId);
  }
  const final=await documentReviewReader(t);tick();if(final.page!==null||h(envelope(final,t,last))!==inventoryHash||Date.parse(s.validUntil)<=+last)fail('STALE_SOURCE');
  return {scope:s,scopeHash:redactionScopeHash(s),document:d,analysisReady:false,publicationAllowed:false,externalAITransfer:false};
 }
 function guarded(raw,operation=load){
  const scope=context.getStore();
  const pending=(async()=>{try{const result=await operation(raw,scope);assertActive(scope);return result;}catch(e){if(e instanceof GenerativeSourceError)throw e;fail(['STALE_SOURCE','STATE_INVALID','VALIDATION_ERROR'].includes(e?.code)?'STALE_SOURCE':'SOURCE_UNAVAILABLE');}})();
  if(scope?.active===true){scope.pending.add(pending);pending.then(()=>scope.pending.delete(pending),()=>scope.pending.delete(pending));}
  return pending;
 }
 const reader=async raw=>{const scope=context.getStore(),{input,sourceScopeHash}=await guarded(raw);assertActive(scope);return {input,sourceScopeHash};};
 reader.withStableProcessing=async(work,{signal}={})=>{if(typeof work!=='function'||signal!==undefined&&!(signal instanceof AbortSignal))fail('INPUT_INVALID');const inherited=context.getStore();if(inherited){if(signal!==undefined&&signal!==inherited.signal)fail('INPUT_INVALID');assertActive(inherited);return work();}if(signal?.aborted)fail('SOURCE_UNAVAILABLE');let workError;
  try{return await documentReviewReader.withStableProcessing(async()=>{const scope={active:true,pending:new Set(),signal};try{assertActive(scope);return await context.run(scope,work);}catch(e){workError=e;throw e;}finally{
   // Invalidate before draining: a timed-out callback cannot start another read
   // or return an input. Keep the publisher lock until already-running reads
   // settle; dropping their results alone would leave file IO outside the lock.
   scope.active=false;await Promise.allSettled([...scope.pending]);
  }});}catch(e){if(e===workError)throw e;if(e instanceof GenerativeSourceError)throw e;fail('SOURCE_UNAVAILABLE');}
 };
 // Local private preparation. A dossier is proof of source binding, NOT approval.
 reader.prepare=raw=>reader.withStableProcessing(()=>guarded(raw));
 // Full local review plan, not an input accepted by the single-call transport.
 reader.prepareChunks=raw=>reader.withStableProcessing(()=>guarded(raw,loadChunks));
 reader.prepareRedaction=(raw,rawEdits)=>{let edits;try{edits=validateRedactionEdits(rawEdits);}catch{fail('INPUT_INVALID');}return reader.withStableProcessing(()=>guarded(raw,(target,scope)=>loadRedaction(target,scope,edits)));};
 // Trusted server-only selection within this reader's fixed document allowlist.
 // A batch caller can hold this SAME reader's processing context across all
 // document reads; there is no bypass flag or nested filesystem lock stealing.
 reader.prepareDocumentRedaction=(raw,documentId,rawEdits)=>{if(!isHash(documentId)||!selected.includes(documentId))fail('INPUT_INVALID');let edits;try{edits=validateRedactionEdits(rawEdits);}catch{fail('INPUT_INVALID');}return reader.withStableProcessing(()=>guarded(raw,(target,scope)=>loadRedaction(target,scope,edits,documentId)));};
 // Human-only path: these strings must never become sources in a model request.
 reader.readOriginals=(raw,spanOffset=0)=>{if(!Number.isInteger(spanOffset)||spanOffset<0||spanOffset>32767)fail('INPUT_INVALID');return reader.withStableProcessing(()=>guarded(raw,(target,scope)=>loadOriginals(target,scope,spanOffset)));};
 reader.inspectChunks=async raw=>{try{const r=await reader.prepareChunks(raw);return {status:r.status,sourceScopeHash:r.sourceScopeHash,scope:r.dossier.scope,noticeCoverage:r.dossier.noticeCoverage,redactionReview:r.dossier.redactionReview,documents:r.documents.map(d=>({documentId:d.documentId,manifestSha256:d.manifestSha256,coverage:d.coverage,chunkCount:d.manifest.chunks.length,sourceCount:d.sources.length,parserWarnings:d.parserWarnings,needsOcr:d.needsOcr})),externalAITransfer:false,publicationAllowed:false,analysisReady:false};}catch(e){return {status:'BLOCKED',reason:e.code,blockers:e.blockers??[],externalAITransfer:false,publicationAllowed:false,analysisReady:false};}};
 reader.inspect=async raw=>{try{const r=await reader.prepare(raw);return {status:'SOURCE_BOUND',sourceScopeHash:r.sourceScopeHash,sourceCount:r.input.sources.length,documentCount:r.dossier.documents.length,scope:r.dossier.scope,noticeCoverage:'NOT_ESTABLISHED',externalAITransfer:false,publicationAllowed:false,analysisReady:false};}catch(e){return {status:'BLOCKED',reason:e.code,blockers:e.blockers??[],externalAITransfer:false,publicationAllowed:false,analysisReady:false};}};
 return reader;
}
