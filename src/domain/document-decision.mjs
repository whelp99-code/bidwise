import {createHash} from 'node:crypto';
import {WorkflowError} from './workflow.mjs';
export const documentHash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
function exact(v,keys){if(!v||Object.getPrototypeOf(v)!==Object.prototype)fail();const ds=Object.getOwnPropertyDescriptors(v);if(Reflect.ownKeys(ds).length!==keys.length||!keys.every(k=>ds[k]?.enumerable&&Object.hasOwn(ds[k],'value')))fail();return Object.fromEntries(keys.map(k=>[k,ds[k].value]));}
export function validateDocumentDecisionTarget(raw){const t=exact(raw,['principal','tenderId','documentId']),p=exact(t.principal,['organizationId','actorId']);if(!uuid(p.organizationId)||!uuid(p.actorId)||!hash(t.tenderId)||!hash(t.documentId))fail();return {...t,principal:p};}
export function validateDocumentDecisionCommand(raw){
 const c=exact(raw,['requestId','expectedVersion','scopeHash','decision','reasonCode','scopeOnly','reviewedAllCandidates']);
 if(!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646||!hash(c.scopeHash)||c.scopeOnly!==true||typeof c.reviewedAllCandidates!=='boolean')fail();
 if(c.decision==='APPROVE_INTERNAL'){if(c.reasonCode!=='REVIEWED_SCOPE'||!c.reviewedAllCandidates)fail();}
 else if(c.decision!=='REJECT'||!['PII_RISK','INACCURATE','INSUFFICIENT','MANUAL_REVIEW_REQUIRED'].includes(c.reasonCode))fail();return c;
}
export function validateDocumentReviewScope(raw){
 const s=exact(raw,['tenderId','revisionId','payloadHash','documentId','sourceSha256','extractionSha256','processingReceiptSha256','candidateSetSha256','policyVersion','candidateCount','excludedLines','limitedLines','validUntil']);
 if(!['tenderId','revisionId','payloadHash','documentId','sourceSha256','extractionSha256','processingReceiptSha256','candidateSetSha256'].every(k=>hash(s[k]))||s.policyVersion!=='document-candidates-v1'||!Number.isInteger(s.candidateCount)||s.candidateCount<0||s.candidateCount>128||!['excludedLines','limitedLines'].every(k=>Number.isInteger(s[k])&&s[k]>=0)||typeof s.validUntil!=='string'||!Number.isFinite(Date.parse(s.validUntil))||new Date(s.validUntil).toISOString()!==s.validUntil)fail();return s;
}
