import {WorkflowError} from './workflow.mjs';
const fail=code=>{throw new WorkflowError(code);};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const text=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const positive=v=>Number.isInteger(v)&&v>=1&&v<=2147483647;
const business=v=>['service','goods','construction','foreign'].includes(v);
function data(raw,code='VALIDATION_ERROR'){
 let nodes=0;
 function copy(v,depth=0){
  if(++nodes>128||depth>4)fail(code);
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
  if(typeof v==='string'){if(v.length>2000)fail(code);return v;}
  if(!v||Object.getPrototypeOf(v)!==Object.prototype)fail(code);
  const ds=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(ds);if(keys.length>24)fail(code);
  return Object.fromEntries(keys.map(k=>{const d=ds[k];if(typeof k!=='string'||!d.enumerable||!Object.hasOwn(d,'value'))fail(code);return [k,copy(d.value,depth+1)];}));
 }
 return copy(raw);
}
export function validateContractLinkCommand(raw){
 const c=data(raw);
 if(!exact(c,['type','expectedVersion','requestId','payload'])||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646||!uuid(c.requestId))fail('VALIDATION_ERROR');
 const p=c.payload;
 if(c.type==='REVOKE'){if(!exact(p,['reason'])||!text(p.reason,1000))fail('VALIDATION_ERROR');return c;}
 if(c.type!=='APPROVE'||!exact(p,['expectedWorkflowVersion','sourceRevision','winEventId','contractId','contractRevision','evidenceId','reason','acknowledged'])||!positive(p.expectedWorkflowVersion)||!text(p.sourceRevision)||!uuid(p.winEventId)||!hex(p.contractId)||!text(p.contractRevision)||!uuid(p.evidenceId)||!text(p.reason,1000)||p.acknowledged!==true)fail('VALIDATION_ERROR');
 return c;
}
export function validateContractLinkTarget(raw){
 const t=data(raw);
 if(!t||typeof t!=='object'||!Object.hasOwn(t,'principal')||!Object.hasOwn(t,'tenderId')||Object.keys(t).some(k=>!['principal','tenderId','contractId','lock'].includes(k))||!exact(t.principal,['organizationId','actorId'])||!uuid(t.principal.organizationId)||!uuid(t.principal.actorId)||!text(t.tenderId))fail('VALIDATION_ERROR');
 if(Object.hasOwn(t,'contractId')&&t.contractId!==null&&!hex(t.contractId)||Object.hasOwn(t,'lock')&&typeof t.lock!=='boolean')fail('VALIDATION_ERROR');
 return {...t,contractId:t.contractId??null,lock:t.lock??false};
}
// Validates compatibility, not evidence existence or legal/company identity.
// The persistence caller must bind this to the same authenticated transaction.
export function validateContractLinkApproval(raw,rawContext){
 const c=validateContractLinkCommand(raw),x=data(rawContext,'STATE_INVALID');
 if(c.type!=='APPROVE')fail('VALIDATION_ERROR');
 if(!exact(x,['asOf','principal','role','tenderId','workflowVersion','workflowStatus','sourceRevision','sourcePayloadHash','businessType','tenderConflicted','winEventId','winSourceRevision','awardId','contract'])||!exact(x.principal,['organizationId','actorId'])||!uuid(x.principal.organizationId)||!uuid(x.principal.actorId)||!text(x.tenderId)||typeof x.asOf!=='string'||!Number.isFinite(Date.parse(x.asOf))||new Date(x.asOf).toISOString()!==x.asOf||!['Viewer','Analyst','Reviewer','Admin'].includes(x.role)||!positive(x.workflowVersion)||!['NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','EXCLUDED','SUBMITTED','WON','LOST','CANCELLED'].includes(x.workflowStatus)||!text(x.sourceRevision)||!hex(x.sourcePayloadHash)||!business(x.businessType)||typeof x.tenderConflicted!=='boolean'||x.winEventId!==null&&!uuid(x.winEventId)||x.winSourceRevision!==null&&!text(x.winSourceRevision)||x.awardId!==null&&!text(x.awardId))fail('STATE_INVALID');
 const k=x.contract,p=c.payload;
 if(k!==null&&(!exact(k,['id','revisionId','payloadHash','businessType','conflicted'])||!hex(k.id)||!text(k.revisionId)||!hex(k.payloadHash)||!business(k.businessType)||typeof k.conflicted!=='boolean'))fail('STATE_INVALID');
 if(!['Reviewer','Admin'].includes(x.role))fail('FORBIDDEN');
 if(x.workflowVersion!==p.expectedWorkflowVersion)fail('STALE_VERSION');
 if(x.workflowStatus!=='WON'||x.winEventId!==p.winEventId||!x.awardId)fail('INVALID_TRANSITION');
 if(x.sourceRevision!==p.sourceRevision||x.winSourceRevision!==x.sourceRevision||x.tenderConflicted||k&&(k.revisionId!==p.contractRevision||k.conflicted))fail('STALE_SOURCE');
 if(!k||k.id!==p.contractId||k.businessType!==x.businessType)fail('LINK_UNCERTAIN');
 return c;
}
