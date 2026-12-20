import {portalServiceDenied} from './portal-denial.mjs';
import { createHash } from 'node:crypto';
import { sanitizeLiveItem, normalizeLiveItem } from './live-normalize.mjs';
import { createRequestBudget } from './live-client.mjs';
import {AWARD_CONTRACTS,supportsFinalWinner} from './award-contract.mjs';

const codes=new Set(['INVALID_INPUT','KEY_MISSING','REQUEST_BUDGET_EXCEEDED','DAILY_BUDGET_EXCEEDED','POLICY_MISSING','POLICY_EXPIRED','PAUSED','STATE_INVALID','DB_UNAVAILABLE','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','PORTAL_ERROR','MALFORMED_RESPONSE','FINAL_DATE_MISSING','PAGINATION_INCONSISTENT']);
export const winnerFailure=(code,serviceDenied=false)=>{const e=Error(codes.has(code)?code:'NETWORK_ERROR');e.code=e.message;if(serviceDenied)e.serviceDenied=true;throw e;};
codes.add('RUN_INTERRUPTED');
const id=x=>typeof x==='string'&&/^[A-Za-z0-9-]{1,40}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const count=x=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0?x:typeof x==='string'&&/^\d+$/.test(x)&&Number.isSafeInteger(Number(x))?Number(x):null;
export const winnerHash=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;

function finalDate(value){
 // Official final-list date YYYY-MM-DD, never infer it from opening rank/date.
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))return null;
 const date=new Date(value+'T00:00:00.000Z');
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value?value:null;
}
export function normalizeFinalWinner(item,{target,organizationId,codec,serviceKey,observedAt}){
 if(!item||typeof item!=='object'||Array.isArray(item)||!iso(observedAt)||!uuid(organizationId)||!codec?.configured||typeof serviceKey!=='string'||!serviceKey.trim()||!supportsFinalWinner(target?.businessType)||!id(target.noticeNo))winnerFailure('INVALID_INPUT');
 const scope=['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo'];
 if(scope.some(k=>!id(item[k]))||item.bidNtceNo!==target.noticeNo)winnerFailure('MALFORMED_RESPONSE');
 // Optional in the source contract, but required for this trusted-candidate
 // collector. Missing is incomplete evidence, not a malformed source response.
 if(item.fnlSucsfDate==null||item.fnlSucsfDate==='')winnerFailure('FINAL_DATE_MISSING');
 const date=finalDate(item.fnlSucsfDate),number=item.bidwinnrBizno;
 // Unknown/missing identity or final date is not converted into a negative match.
 if(!date||typeof number!=='string'||!/^\d{10}$/.test(number)||date>new Date(Date.parse(observedAt)+32400000).toISOString().slice(0,10))winnerFailure('MALFORMED_RESPONSE');
 let raw;try{raw=sanitizeLiveItem(item,{serviceKey});}catch{winnerFailure('MALFORMED_RESPONSE');}
 if(JSON.stringify(raw).includes(number))winnerFailure('MALFORMED_RESPONSE');
 if(scope.some(k=>raw[k]!==item[k])||raw.fnlSucsfDate!==date)winnerFailure('MALFORMED_RESPONSE');
 const record=normalizeLiveItem(raw,{operationId:AWARD_CONTRACTS[target.businessType].operationId,fetchedAt:observedAt});
 return {record,winnerFingerprint:codec.fingerprint(organizationId,number),keyId:codec.keyId,finalAwardDate:date};
}

async function readPage(url,{pageNo,rows,fetchImpl,timeoutMs,beforeRequest,budget}){
 budget.consume();await beforeRequest();
 const controller=new AbortController();let reject,expired=false;
 const deadline=new Promise((_,r)=>reject=r),timer=setTimeout(()=>{expired=true;controller.abort();const e=Error('TIMEOUT');e.code='TIMEOUT';reject(e);},timeoutMs);
 let reader;
 try{
  const pending=Promise.resolve().then(()=>fetchImpl(url,{method:'GET',redirect:'error',headers:{accept:'application/json'},signal:controller.signal}));
  pending.then(r=>{if(expired)r?.body?.cancel?.().catch(()=>{});},()=>{});
  const response=await Promise.race([pending,deadline]);if(!response?.ok)winnerFailure('HTTP_ERROR',portalServiceDenied({status:response?.status}));
  if(!response.body)winnerFailure('MALFORMED_RESPONSE');reader=response.body.getReader();const chunks=[];let size=0;
  while(true){const chunk=await Promise.race([reader.read(),deadline]);if(chunk.done)break;size+=chunk.value.byteLength;if(size>1048576)winnerFailure('MALFORMED_RESPONSE');chunks.push(chunk.value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  let parsed;try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{winnerFailure('MALFORMED_RESPONSE');}
  const envelope=parsed?.response??parsed,code=envelope?.header?.resultCode;
  if(![0,'0','00','0000'].includes(code))winnerFailure(typeof code==='string'||typeof code==='number'?'PORTAL_ERROR':'MALFORMED_RESPONSE',portalServiceDenied({resultCode:code}));
  const b=envelope.body,items=Array.isArray(b?.items)?b.items:Array.isArray(b?.items?.item)?b.items.item:b?.items?.item&&typeof b.items.item==='object'?[b.items.item]:b?.items==null||b.items===''||b.items?.item===''?[]:null;
  if(!b||!Array.isArray(items)||count(b.totalCount)===null||count(b.pageNo)!==pageNo||count(b.numOfRows)!==rows||items.length>rows)winnerFailure('MALFORMED_RESPONSE');
  return {items,totalCount:count(b.totalCount)};
 }finally{clearTimeout(timer);controller.abort();try{reader?.cancel().catch(()=>{});}catch{}try{reader?.releaseLock();}catch{}}
}

// No raw number/name leaves this function. Caller must reserve the shared award
// quota per request and persist only the private comparison result, never log it.
export async function fetchFinalWinners({target,organizationId,codec,serviceKey,observedAt,rows=100,maxRequests=20,beforeRequest,fetchImpl=fetch,timeoutMs=20000}={}){
 try{
  if(!supportsFinalWinner(target?.businessType)||!id(target.noticeNo)||!uuid(organizationId)||!codec?.configured||!iso(observedAt)||!Number.isInteger(rows)||rows<1||rows>100||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000||typeof beforeRequest!=='function'||typeof fetchImpl!=='function')winnerFailure('INVALID_INPUT');
  if(typeof serviceKey!=='string'||!serviceKey.trim()||/^(KEY_MISSING|REPLACE_ME|CHANGE_ME)$/i.test(serviceKey.trim()))winnerFailure('KEY_MISSING');
  let key;try{key=decodeURIComponent(serviceKey.trim());}catch{winnerFailure('INVALID_INPUT');}
  const budget=createRequestBudget(maxRequests),all=[],seen=new Set();let total=null;
  for(let pageNo=1;;pageNo++){
   const url=new URL(AWARD_CONTRACTS[target.businessType].url);
   for(const [k,v] of Object.entries({serviceKey:key,type:'json',inqryDiv:4,bidNtceNo:target.noticeNo,pageNo,numOfRows:rows}))url.searchParams.set(k,String(v));
   const page=await readPage(url,{pageNo,rows,fetchImpl,timeoutMs,beforeRequest,budget});
   total??=page.totalCount;
   if(total>2000||page.totalCount!==total||page.items.length!==Math.min(rows,total-all.length))winnerFailure('PAGINATION_INCONSISTENT');
   for(const item of page.items){const normalized=normalizeFinalWinner(item,{target,organizationId,codec,serviceKey:key,observedAt});if(seen.has(normalized.record.id))winnerFailure('PAGINATION_INCONSISTENT');seen.add(normalized.record.id);all.push(normalized);}
   if(all.length===total)return {items:all,requests:budget.used,totalCount:total};
  }
 }catch(e){winnerFailure(e?.code,e?.serviceDenied===true);}
}
