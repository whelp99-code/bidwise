import { WorkflowError } from './workflow.mjs';
export { validateTenderConditionsTarget as validateSubmissionScopeTarget } from './tender-conditions.mjs';
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const text=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
// No getters, hidden fields, prototypes, arrays or unbounded trees enter hashes.
function copy(v,depth=0){
 if(depth>3)fail();
 if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
 if(typeof v==='string'){if(v.length>2000)fail();return v;}
 if(!v||Object.getPrototypeOf(v)!==Object.prototype)fail();
 const ds=Object.getOwnPropertyDescriptors(v),entries=Reflect.ownKeys(ds);if(entries.length>16)fail();
 return Object.fromEntries(entries.map(k=>{const d=ds[k];if(typeof k!=='string'||!d.enumerable||!Object.hasOwn(d,'value'))fail();return[k,copy(d.value,depth+1)];}));
}
export function validateSubmissionScopeCommand(raw){
 const c=copy(raw);
 if(!exact(c,['requestId','expectedVersion','type','payload'])||!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646)fail();
 if(c.type==='REVOKE'){if(!exact(c.payload,['reason'])||!text(c.payload.reason,1000))fail();return c;}
 const p=c.payload;
 if(c.type!=='APPROVE'||!exact(p,['reason','expectedWorkflowVersion','sourceRevision','submissionEventId','openingRunId','evidenceId','bidClsfcNo','rbidNo'])||!text(p.reason,1000)||!Number.isInteger(p.expectedWorkflowVersion)||p.expectedWorkflowVersion<1||p.expectedWorkflowVersion>2147483647||!text(p.sourceRevision,200)||![p.submissionEventId,p.openingRunId,p.evidenceId].every(uuid)||![p.bidClsfcNo,p.rbidNo].every(v=>typeof v==='string'&&/^[A-Za-z0-9-]{1,40}$/.test(v)))fail();
 return c;
}
