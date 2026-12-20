import { WorkflowError } from './workflow.mjs';
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const reason=v=>typeof v==='string'&&v.length>0&&v.length<=1000&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
export const isIdentityDate=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export const isBusinessRegistrationNumber=v=>typeof v==='string'&&/^[0-9]{10}$/.test(v);
function copy(v,depth=0){
 if(depth>3)fail();
 if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
 if(typeof v==='string'){if(v.length>2000)fail();return v;}
 if(!v||Object.getPrototypeOf(v)!==Object.prototype)fail();
 const ds=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(ds);if(keys.length>12)fail();
 return Object.fromEntries(keys.map(k=>{const d=ds[k];if(typeof k!=='string'||!d.enumerable||!Object.hasOwn(d,'value'))fail();return[k,copy(d.value,depth+1)];}));
}
// Syntax only. No claim that this number is registered, active, or legally ours.
export function validateCompanyIdentityCommand(raw){
 const c=copy(raw);
 if(!exact(c,['requestId','expectedVersion','action','payload'])||!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646)fail();
 if(c.action==='REVOKE'){if(!exact(c.payload,['reason'])||!reason(c.payload.reason))fail();return c;}
 const p=c.payload;
 if(c.action!=='APPROVE'||!exact(p,['businessRegistrationNumber','evidenceId','reason','validUntil','acknowledged'])||!isBusinessRegistrationNumber(p.businessRegistrationNumber)||!uuid(p.evidenceId)||!reason(p.reason)||!isIdentityDate(p.validUntil)||p.acknowledged!==true)fail();
 return c;
}
