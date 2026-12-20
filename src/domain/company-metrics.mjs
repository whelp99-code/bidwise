import { validateCompanyProfile } from './company-profile.mjs';
import { metricDay } from '../../public/company-metric-values.js';
import { WorkflowError } from './workflow.mjs';

const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
const object=v=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype;
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const text=v=>typeof v==='string'&&v.length>0&&v.length<=200&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
const utc=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const integer=(v,min=0)=>Number.isSafeInteger(v)&&v>=min;
function detached(v,depth=0,budget={nodes:0,chars:0}) {
 if(depth>12||++budget.nodes>10000)fail();
 if(typeof v==='string'){budget.chars+=v.length;if(budget.chars>65536)fail();return v;}
 if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;
 const array=Array.isArray(v);if(!(object(v)||array&&Object.getPrototypeOf(v)===Array.prototype))fail();
 const entries=[],ds=Object.getOwnPropertyDescriptors(v);
 for(const k of Reflect.ownKeys(ds)){
  if(array&&k==='length')continue;const d=ds[k];
  if(typeof k!=='string'||!Object.hasOwn(d,'value')||!d.enumerable||array&&k!==String(entries.length))fail();
  budget.chars+=k.length;if(budget.chars>65536)fail();entries.push([k,detached(d.value,depth+1,budget)]);
 }
 if(array&&entries.length!==ds.length.value)fail();return array?entries.map(([,v])=>v):Object.fromEntries(entries);
}
const unknown=reason=>({status:'UNKNOWN',reason,evidenceRefs:[]});
/** Internal adapter primitive, never accept its review/scope claims from HTTP or an LLM.
 * Caller must bind canonical source and the current profile/reviews in one authorized RR.
 */
export function deriveScopedCompanyMetrics(raw){
 const v=detached(raw);if(Buffer.byteLength(JSON.stringify(v))>65536||!exact(v,['evaluationAt','profileVersion','profile','reviews','scope'])||!utc(v.evaluationAt)||!integer(v.profileVersion,1))fail();
 const profile=validateCompanyProfile(v.profile),s=v.scope;
 if(!exact(s,['periodFrom','periodThrough','categoryCodes','agencyCode','agencyGroupCode','staffFrom','staffThrough','requiredStaff'])||!metricDay(s.periodFrom)||!metricDay(s.periodThrough)||s.periodFrom>s.periodThrough||s.categoryCodes!==null&&(!Array.isArray(s.categoryCodes)||!s.categoryCodes.length||s.categoryCodes.length>20||!s.categoryCodes.every(text)||new Set(s.categoryCodes).size!==s.categoryCodes.length)||!(s.agencyCode===null||text(s.agencyCode))||!(s.agencyGroupCode===null||text(s.agencyGroupCode))||!(s.staffFrom===null||metricDay(s.staffFrom))||!(s.staffThrough===null||metricDay(s.staffThrough))||s.staffFrom!==null&&s.staffThrough!==null&&s.staffFrom>s.staffThrough||!(s.requiredStaff===null||integer(s.requiredStaff)))fail();
 if(!exact(v.reviews,['profileVersion','scope','items'])||v.reviews.scope!=='HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY'||!(v.reviews.profileVersion===null||integer(v.reviews.profileVersion,1))||!Array.isArray(v.reviews.items)||v.reviews.items.length>32||new Set(v.reviews.items.map(r=>r?.factId)).size!==v.reviews.items.length)fail();
 for(const r of v.reviews.items)if(!object(r)||!text(r.factId)||!integer(r.version)||!['APPROVED','PENDING','REVOKED','EXPIRED'].includes(r.status))fail();
 const day=new Date(Date.parse(v.evaluationAt)+9*3600000).toISOString().slice(0,10);
 function approved(kind){const f=profile.facts.find(f=>f.kind===kind),r=f&&v.reviews.items.find(r=>r.factId===f.id);if(!f||!r||v.reviews.profileVersion!==v.profileVersion||r.profileVersion!==v.profileVersion||r.status!=='APPROVED'||r.version<1||r.evidenceId!==f.evidenceRef||!f.evidenceRef||!hash(r.contentHash)||!utc(r.reviewedAt)||r.reviewedAt>v.evaluationAt||f.validUntil!==null&&f.validUntil<=v.evaluationAt)return null;return {value:f.value,evidenceRefs:[{id:f.evidenceRef,hash:r.contentHash}],factId:f.id,reviewVersion:r.version};}
 const contracts=approved('PERFORMANCE.contracts');let performance=unknown('CURRENT_APPROVED_CONTRACT_COVERAGE_MISSING'),agency=unknown('CURRENT_APPROVED_CONTRACT_COVERAGE_MISSING');
 if(contracts){const c=contracts.value.coverage;if(s.categoryCodes===null)performance=unknown('SOURCE_CATEGORY_SCOPE_MISSING');else if(s.periodThrough>day)performance=unknown('PERIOD_NOT_COMPLETED');else if(c.from>s.periodFrom||c.through<s.periodThrough||!s.categoryCodes.every(k=>c.categoryCodes.includes(k)))performance=unknown('CONTRACT_COVERAGE_MISMATCH');else{
   const matches=contracts.value.contracts.filter(r=>r.completedOn>=s.periodFrom&&r.completedOn<=s.periodThrough&&r.categoryCodes.some(k=>s.categoryCodes.includes(k)));
   const amount=matches.reduce((n,r)=>n+BigInt(r.amountWon),0n);
   performance=amount>BigInt(Number.MAX_SAFE_INTEGER)?unknown('SUM_EXCEEDS_SAFE_INTEGER'):{status:'KNOWN',reason:'REVIEWED_COMPLETE_SCOPE',count:matches.length,amountWon:Number(amount),contractIds:matches.map(r=>r.contractId),evidenceRefs:contracts.evidenceRefs};
   agency=s.agencyCode===null?unknown('SOURCE_AGENCY_CODE_MISSING'):{status:'KNOWN',sameAgencyCount:matches.filter(r=>r.agencyCode===s.agencyCode).length,similarAgencyCount:s.agencyGroupCode===null?null:matches.filter(r=>r.agencyCode!==s.agencyCode&&r.agencyGroupCode===s.agencyGroupCode).length,evidenceRefs:contracts.evidenceRefs};
 }if(performance.status==='UNKNOWN')agency=unknown(performance.reason);}
 const capacity=approved('CAPACITY.staff');let staff=unknown('CURRENT_APPROVED_CAPACITY_MISSING');
 if(capacity){const c=capacity.value;if(s.staffFrom===null||s.staffThrough===null||s.requiredStaff===null)staff=unknown('SOURCE_STAFF_REQUIREMENT_MISSING');else if(s.staffFrom<day)staff=unknown('STAFF_PERIOD_ALREADY_STARTED');else if(c.from>s.staffFrom||c.through<s.staffThrough)staff=unknown('STAFF_COVERAGE_MISMATCH');else staff={status:'KNOWN',availableStaff:c.availableStaff,requiredStaff:s.requiredStaff,meets:c.availableStaff>=s.requiredStaff,evidenceRefs:capacity.evidenceRefs};}
 const domain=Object.fromEntries(['BUSINESS.keywords','BUSINESS.categoryCodes'].map(kind=>{const f=approved(kind);return[kind,f?{status:'KNOWN',value:f.value,evidenceRefs:f.evidenceRefs}:unknown('CURRENT_APPROVED_BUSINESS_FACT_MISSING')];}));
 const declared=metric=>({...metric,attestation:metric.status==='KNOWN'?'HUMAN_REVIEWED_DECLARATION':'NOT_ESTABLISHED',legalEligibility:'NOT_DETERMINED'});
 return {scope:'REVIEWED_DECLARATIONS_NOT_LEGAL_ELIGIBILITY',metricScope:s,profileVersion:v.profileVersion,evaluationAt:v.evaluationAt,performance:declared(performance),agency:declared(agency),staff:declared(staff),domain:Object.fromEntries(Object.entries(domain).map(([key,metric])=>[key,declared(metric)]))};
}
