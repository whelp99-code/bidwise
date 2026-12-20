import {WorkflowError} from './workflow.mjs';
import {documentHash} from './document-decision.mjs';
export const REDACTION_POLICY='document-redaction-v1';
export const REDACTION_MARKER='[비식별]';
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
function exact(v,keys){if(!v||Object.getPrototypeOf(v)!==Object.prototype)fail();const ds=Object.getOwnPropertyDescriptors(v);if(Reflect.ownKeys(ds).length!==keys.length||!keys.every(k=>ds[k]?.enumerable&&Object.hasOwn(ds[k],'value')))fail();return Object.fromEntries(keys.map(k=>[k,ds[k].value]));}
function list(v,max){if(!Array.isArray(v)||Object.getPrototypeOf(v)!==Array.prototype||v.length>max)fail();const ds=Object.getOwnPropertyDescriptors(v);if(Reflect.ownKeys(ds).length!==v.length+1)fail();return Array.from({length:v.length},(_,i)=>{if(!ds[i]?.enumerable||!Object.hasOwn(ds[i],'value'))fail();return ds[i].value;});}
export function validateRedactionEdits(raw){
 let ranges=0;const seen=new Set();
 return list(raw,4096).map(item=>{const e=exact(item,['spanId','action','reasonCode','ranges']);
  if(!hash(e.spanId)||seen.has(e.spanId)||!['REDACT','WITHHOLD'].includes(e.action)||!['PERSONAL_DATA','CREDENTIAL','UNTRUSTED_INSTRUCTION','OTHER_SENSITIVE','INSUFFICIENT_SOURCE'].includes(e.reasonCode))fail();seen.add(e.spanId);
  let end=0;e.ranges=list(e.ranges,32).map(raw=>{const r=exact(raw,['start','end']);if(!Number.isInteger(r.start)||!Number.isInteger(r.end)||r.start<end||r.end<=r.start||r.end>2000)fail();end=r.end;if(++ranges>8192)fail();return r;});
  if((e.action==='WITHHOLD')!==(e.ranges.length===0))fail();return e;
 }).sort((a,b)=>a.spanId.localeCompare(b.spanId));
}
export function validateRedactionScope(raw){const s=exact(raw,['tenderId','revisionId','payloadHash','documentId','sourceSha256','extractionSha256','processingReceiptSha256','manifestSha256','policyVersion','validUntil']);
 if(!['tenderId','revisionId','payloadHash','documentId','sourceSha256','extractionSha256','processingReceiptSha256','manifestSha256'].every(k=>hash(s[k]))||s.policyVersion!=='document-chunks-v1'||typeof s.validUntil!=='string'||!Number.isFinite(Date.parse(s.validUntil))||new Date(s.validUntil).toISOString()!==s.validUntil)fail();return s;
}
export const redactionScopeHash=scope=>documentHash({policyVersion:REDACTION_POLICY,scope:validateRedactionScope(scope)});
export function validateRedactionCommand(raw){const c=exact(raw,['requestId','expectedVersion','scopeHash','edits','decision','reviewedAllEdits','acknowledgedSourceLimits']);
 if(!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646||!hash(c.scopeHash)||!['SAVE_DRAFT','REVIEW_INTERNAL'].includes(c.decision)||typeof c.reviewedAllEdits!=='boolean'||typeof c.acknowledgedSourceLimits!=='boolean')fail();
 if(c.decision==='REVIEW_INTERNAL'?(!c.reviewedAllEdits||!c.acknowledgedSourceLimits):c.reviewedAllEdits)fail();
 c.edits=validateRedactionEdits(c.edits);return c;
}
