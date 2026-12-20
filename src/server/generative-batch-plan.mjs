import {types} from 'node:util';
import {setImmediate as yieldNow} from 'node:timers/promises';
import {documentHash} from '../domain/document-decision.mjs';
import {REDACTION_POLICY,validateRedactionScope,validateRedactionEdits,validateRedactionCommand,redactionScopeHash} from '../domain/document-redaction.mjs';
import {sha,isHash,isUuid,validateGenerativeInput,assertGenerativeTextSequence} from './generative-contract.mjs';
import {documentSequenceHasCredential} from './document-candidates.mjs';

export const GENERATIVE_BATCH_PLAN_POLICY='generative-batch-plan-v1';
const MAX_BYTES=16*1024*1024,MAX_SOURCES=32768;
const flags={analysisReady:false,publicationAllowed:false,externalAITransfer:false,executionAllowed:false,authorizationStatus:'NOT_CHECKED'};
const codes=new Set(['INPUT_INVALID','SOURCE_INVALID','RESOURCE_LIMIT','CANCELLED']);
export class GenerativeBatchPlanError extends Error{constructor(code){super(codes.has(code)?code:'SOURCE_INVALID');this.code=this.message;}}
const fail=code=>{throw new GenerativeBatchPlanError(code);};
const exact=(v,keys)=>{if(!v||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).sort().join(',')!==[...keys].sort().join(','))fail('INPUT_INVALID');return v;};
const int=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const safe=v=>v?.analysisReady===false&&v.publicationAllowed===false&&v.externalAITransfer===false;
const same=(a,b)=>documentHash(a)===documentHash(b);
const issued=new WeakSet();

// Detach trusted server snapshots defensively. No JSON.stringify getter/toJSON
// execution, proxies, cycles, sparse arrays or unbounded aggregate copies.
function detach(raw){let bytes=0,nodes=0;const ancestors=new Set();
 const add=n=>{bytes+=n;if(bytes>MAX_BYTES)fail('RESOURCE_LIMIT');};
 function copy(v,depth=0){if(++nodes>1000000||depth>32)fail('RESOURCE_LIMIT');
  if(v===null||typeof v==='boolean'){add(5);return v;}
  if(typeof v==='number'){if(!Number.isFinite(v))fail('INPUT_INVALID');add(24);return v;}
  if(typeof v==='string'){if(v.length>65536)fail('RESOURCE_LIMIT');add(Buffer.byteLength(JSON.stringify(v))+1);return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||ancestors.has(v))fail('INPUT_INVALID');
  const array=Array.isArray(v);if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))fail('INPUT_INVALID');
  const ds=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(ds);if(keys.some(k=>typeof k!=='string'))fail('INPUT_INVALID');
  if(array&&(!int(v.length,MAX_SOURCES)||keys.length!==v.length+1))fail('INPUT_INVALID');
  ancestors.add(v);add(2);const out=array?[]:{};
  for(const key of array?Array.from({length:v.length},(_,i)=>String(i)):keys){const d=ds[key];if(!d?.enumerable||!Object.hasOwn(d,'value')||key==='__proto__')fail('INPUT_INVALID');if(key.length>128)fail('RESOURCE_LIMIT');add(Buffer.byteLength(JSON.stringify(key))+2);out[key]=copy(d.value,depth+1);}
  ancestors.delete(v);return out;
 }return copy(raw);
}
function freeze(v){if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
const preparedKeys=['scope','scopeHash','resultHash','edits','manifest','sources','status','analysisReady','publicationAllowed','externalAITransfer'];
const reviewKeys=['version','requestId','actorId','actorRole','recordedAt','policyVersion','scope','scopeHash','edits','decision','reviewedAllEdits','acknowledgedSourceLimits','resultHash','coverage','sourceSafety','parserWarnings','needsOcr','publicationAllowed','analysisReady','externalAITransfer','semanticPrivacyReview'];

// Planning only: these objects must originate from current authorized native/DB
// reads. Shape/hash consistency is NOT proof of authenticity, current role,
// human semantic review, model permission, a budget reservation or permission to
// send. There is deliberately no HTTP route, provider, model or network call.
export async function buildGenerativeBatchPlan(raw,{clock=()=>new Date(),signal}={}){
 if(typeof clock!=='function'||signal!==undefined&&!(signal instanceof AbortSignal))fail('INPUT_INVALID');
 let last=-Infinity;const deadline=performance.now()+15000;
 const tick=()=>{if(signal?.aborted)fail('CANCELLED');if(performance.now()>deadline)fail('RESOURCE_LIMIT');const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<last)fail('SOURCE_INVALID');last=+now;return now;};
 const started=tick(),v=exact(detach(raw),['target','snapshots']),target=exact(v.target,['organizationId','tenderId','revisionId','payloadHash']);
 if(!isUuid(target.organizationId)||![target.tenderId,target.revisionId,target.payloadHash].every(isHash)||!Array.isArray(v.snapshots)||!v.snapshots.length||v.snapshots.length>11)fail('INPUT_INVALID');
 const blockers=[],bindings=[],sources=[],provenance=[],docIds=new Set(),sourceIds=new Set();let validUntil=Infinity,withheldSpans=0,redactedSpans=0;
 const hold=(documentId,reason)=>blockers.push({documentId,reason});
 for(const snap of v.snapshots){
  tick();exact(snap,['prepared','current','version','validity']);const p=exact(snap.prepared,preparedKeys),m=p.manifest;
  let scope,edits;try{scope=validateRedactionScope(p.scope);edits=validateRedactionEdits(p.edits);}catch{fail('SOURCE_INVALID');}
  if(['tenderId','revisionId','payloadHash'].some(k=>scope[k]!==target[k])||docIds.has(scope.documentId)||!same(edits,p.edits)||!safe(p)||p.status!=='REVIEW_DRAFT'||redactionScopeHash(scope)!==p.scopeHash||!isHash(p.resultHash)||!m||sha(JSON.stringify(m))!==p.resultHash||m.policyVersion!==REDACTION_POLICY||m.status!=='REVIEW_DRAFT'||!safe(m)||m.semanticPrivacyReview!=='NOT_RUN'||m.redactionReview!=='NOT_RUN'||m.baseManifestSha256!==scope.manifestSha256||m.editsHash!==sha(JSON.stringify(edits))||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>m[k]!==scope[k]))fail('SOURCE_INVALID');
  docIds.add(scope.documentId);validUntil=Math.min(validUntil,Date.parse(scope.validUntil));
  const c=m.coverage;if(!c||!Object.values(c).every(n=>int(n))||!['pendingSpans','blockedEdits','unmappedUtf16','limitedLines','withheldSpans','redactedSpans'].every(k=>int(c[k]))||!int(m.parserWarnings)||typeof m.needsOcr!=='boolean'||!['PASS','BLOCKED'].includes(m.sourceSafety)||!Array.isArray(p.sources)||!Array.isArray(m.provenance)||p.sources.length>MAX_SOURCES||!int(snap.version,2147483647)||!['CURRENT','STALE','NOT_REVIEWED'].includes(snap.validity))fail('SOURCE_INVALID');
  withheldSpans+=c.withheldSpans;redactedSpans+=c.redactedSpans;
  const r=snap.current;
  if(r!==null){exact(r,reviewKeys);try{validateRedactionScope(r.scope);validateRedactionCommand({requestId:r.requestId,expectedVersion:r.version-1,scopeHash:r.scopeHash,edits:r.edits,decision:r.decision,reviewedAllEdits:r.reviewedAllEdits,acknowledgedSourceLimits:r.acknowledgedSourceLimits});}catch{fail('SOURCE_INVALID');}
   if(r.version!==snap.version||!isUuid(r.actorId)||!['Reviewer','Admin'].includes(r.actorRole)||!instant(r.recordedAt)||Date.parse(r.recordedAt)>+started||r.policyVersion!==REDACTION_POLICY||r.scopeHash!==p.scopeHash||r.resultHash!==p.resultHash||!same(r.scope,scope)||!same(r.edits,edits)||!same(r.coverage,c)||r.sourceSafety!==m.sourceSafety||r.parserWarnings!==m.parserWarnings||r.needsOcr!==m.needsOcr||!safe(r)||r.semanticPrivacyReview!=='NOT_RUN')fail('SOURCE_INVALID');
  }
  if(snap.validity!=='CURRENT'||!r||r.decision!=='REVIEW_INTERNAL')hold(scope.documentId,'INTERNAL_REVIEW_REQUIRED');
  if(Date.parse(scope.validUntil)<=last)hold(scope.documentId,'SOURCE_EXPIRED');
  if(c.pendingSpans||c.blockedEdits||c.unmappedUtf16||c.limitedLines)hold(scope.documentId,'SOURCE_INCOMPLETE');
  if(m.needsOcr||m.parserWarnings)hold(scope.documentId,'EXTRACTION_REVIEW_REQUIRED');
  if(m.sourceSafety!=='PASS')hold(scope.documentId,'SOURCE_UNSAFE');
  bindings.push({documentId:scope.documentId,scopeHash:p.scopeHash,resultHash:p.resultHash,reviewVersion:snap.version,reviewHash:r?documentHash(r):null,validUntil:scope.validUntil});
  if(m.sourceSafety==='BLOCKED'){if(p.sources.length)fail('SOURCE_INVALID');continue;}
  if(m.provenance.length!==p.sources.length)fail('SOURCE_INVALID');
  const group=[],editBySpan=new Map(edits.map(e=>[e.spanId,e]));
  for(let i=0;i<p.sources.length;i++){
   const s=exact(p.sources[i],['id','text','quoteHash']),origin=m.provenance[i];
   if(!isHash(s.id)||sourceIds.has(s.id)||!isHash(s.quoteHash)||typeof s.text!=='string'||!s.text||s.text.length>2000||!s.text.isWellFormed()||sha(s.text)!==s.quoteHash||!origin||origin.sourceId!==s.id||!isHash(origin.spanId)||!['ORIGINAL','REDACTED'].includes(origin.kind))fail('SOURCE_INVALID');
   if(origin.kind==='ORIGINAL'){const q=origin.citation;if(!q||['documentId','revisionId','sourceSha256','extractionSha256'].some(k=>q[k]!==scope[k])||!isHash(q.segmentId)||!isHash(q.segmentTextHash)||!int(q.start)||!int(q.end)||q.end-q.start!==s.text.length||q.offsetUnit!=='UTF16'||sha(JSON.stringify([q.documentId,q.revisionId,q.extractionSha256,q.segmentId,q.start,q.end,s.quoteHash]))!==s.id)fail('SOURCE_INVALID');}
   else{const edit=editBySpan.get(origin.spanId);if(!edit||edit.action!=='REDACT'||origin.transformedQuoteHash!==s.quoteHash||!isHash(origin.originalQuoteHash)||Object.hasOwn(origin,'citation')||sha(JSON.stringify([REDACTION_POLICY,scope.manifestSha256,origin.spanId,edit,s.quoteHash]))!==s.id)fail('SOURCE_INVALID');}
   sourceIds.add(s.id);if(sourceIds.size>MAX_SOURCES)fail('RESOURCE_LIMIT');group.push({source:s,binding:{documentId:scope.documentId,sourceId:s.id,quoteHash:s.quoteHash,kind:origin.kind,provenanceHash:documentHash(origin)}});
  }
  sources.push({documentId:scope.documentId,group});
 }
 bindings.sort((a,b)=>a.documentId.localeCompare(b.documentId));sources.sort((a,b)=>a.documentId.localeCompare(b.documentId));
 const ordered=sources.flatMap(d=>d.group);for(const s of ordered)provenance.push(s.binding);
 const sourceBytes=ordered.reduce((n,s)=>n+Buffer.byteLength(s.source.text),0);
 const block=()=>finish('BLOCKED',[],null,null,blockers);
 if(!ordered.length)hold(null,'EMPTY_SOURCE');if(blockers.length)return block();
 const texts=ordered.map(s=>s.source.text);
 try{if(documentSequenceHasCredential(texts))throw Error('UNSAFE');for(let start=0;start<texts.length;start+=125){await yieldNow();tick();assertGenerativeTextSequence(texts.slice(Math.max(0,start-3),start+125));}}
 catch(e){if(e instanceof GenerativeBatchPlanError)throw e;hold(null,'SOURCE_UNSAFE');return block();}
 const batches=[];let current=[],currentBindings=[],bytes=0;
 const inputTarget={tenderId:target.tenderId,revisionId:target.revisionId,payloadHash:target.payloadHash};
 const flush=()=>{if(!current.length)return;const {input,inputHash}=validateGenerativeInput({...inputTarget,sources:current}),index=batches.length,sourceScopeHash=documentHash({policyVersion:GENERATIVE_BATCH_PLAN_POLICY,target,documents:bindings,sources:currentBindings,index,inputHash});batches.push({index,input,inputHash,sourceScopeHash,utf8Bytes:bytes});current=[];currentBindings=[];bytes=0;};
 for(const {source:s,binding} of ordered){const size=Buffer.byteLength(s.text);if(current.length>=128||bytes+size>65536)flush();current.push(s);currentBindings.push(binding);bytes+=size;}flush();
 tick();if(last>=validUntil){hold(null,'SOURCE_EXPIRED');return block();}
 const manifest={schemaVersion:1,policyVersion:GENERATIVE_BATCH_PLAN_POLICY,target,documents:bindings,sources:provenance,batches:batches.map(b=>({index:b.index,inputHash:b.inputHash,sourceScopeHash:b.sourceScopeHash,sourceIds:b.input.sources.map(s=>s.id),utf8Bytes:b.utf8Bytes})),validUntil:new Date(validUntil).toISOString(),coverage:{documentCount:bindings.length,sourceCount:ordered.length,sourceUtf8Bytes:sourceBytes,withheldSpans,redactedSpans,unplannedSources:0},noticeCoverage:'NOT_ESTABLISHED',sourceCurrentness:'REQUIRES_REVALIDATION',reviewEvidence:'STRUCTURALLY_MATCHED_NOT_AUTHENTICATED',...flags};
 return finish('PLANNED',batches,manifest,documentHash(manifest),[]);
 function finish(status,batches,manifest,planHash,blockers){const result=freeze({schemaVersion:1,policyVersion:GENERATIVE_BATCH_PLAN_POLICY,createdAt:started.toISOString(),status,planHash,manifest,batches,blockers:[...blockers].sort((a,b)=>(a.documentId??'').localeCompare(b.documentId??'')||a.reason.localeCompare(b.reason)),...flags});issued.add(result);return result;}
}

// Same-process projection only. Never serialize a full plan to a browser or log.
export function summarizeGenerativeBatchPlan(plan){if(!issued.has(plan))fail('INPUT_INVALID');return freeze({schemaVersion:1,policyVersion:GENERATIVE_BATCH_PLAN_POLICY,status:plan.status,planHash:plan.planHash,batchCount:plan.batches.length,coverage:plan.manifest?.coverage??null,validUntil:plan.manifest?.validUntil??null,blockers:plan.blockers,...flags});}
