import {collectionQuota} from './collection-quota.mjs';
import {isValidKstWindow} from './schedule-plan.mjs';

const services=['tender','award','contract'];
const fail=()=>{const e=Error('INVALID_INPUT');e.code='INVALID_INPUT';throw e;};
const day=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)&&isValidKstWindow(value.replaceAll('-','')+'0000');
function values(object,keys){
 if(!object||![Object.prototype,null].includes(Object.getPrototypeOf(object)))fail();
 const descriptors=Object.getOwnPropertyDescriptors(object),actual=Reflect.ownKeys(descriptors);
 if(actual.length!==keys.length||!keys.every(k=>Object.hasOwn(descriptors,k))||actual.some(k=>typeof k!=='string'||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],'value')))fail();
 return Object.fromEntries(keys.map(k=>[k,descriptors[k].value]));
}
export function localCapRenewalEnabled(env){
 const flag=env?.INGESTION_LOCAL_CAP_RENEWAL;
 if(flag===undefined||flag==='0')return false;
 if(flag==='1')return true;
 fail();
}
// Only local ceilings can carry forward. A reported external usage figure
// belongs to its observed day and must never become next day's assumed zero.
export function localCapRenewalDecision(policy,currentDay){
 if(!day(currentDay))fail();
 if(policy===null)return 'MISSING';
 const p=values(policy,['day','enabled','services']);
 if(!day(p.day)||typeof p.enabled!=='boolean')fail();
 const rows=values(p.services,services),quotas=services.map(s=>collectionQuota(rows[s]));
 if(!p.enabled)return 'PAUSED';
 if(p.day>currentDay)return 'FUTURE';
 if(quotas.some(q=>q.basis!=='LOCAL_CAP'))return 'MANUAL';
 return p.day===currentDay?'CURRENT':'RENEW';
}
export function validateLocalCapRenewalResult(value){
 const r=values(value,['status','code','day']);
 if(!day(r.day))fail();
 if(['CURRENT','RENEWED'].includes(r.status)){if(r.code!==null)fail();}
 else if(r.status!=='SKIPPED'||!['POLICY_MISSING','PAUSED','POLICY_EXPIRED','MANUAL_POLICY','COORDINATOR_BUSY'].includes(r.code))fail();
 return r;
}
