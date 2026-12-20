import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {AWARD_CONTRACTS,supportsFinalWinner} from '../src/server/ingestion/award-contract.mjs';
import {normalizeFinalWinner,fetchFinalWinners} from '../src/server/ingestion/final-winner-client.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {createCompanyIdentityCodec} from '../src/server/company-identity-codec.mjs';
import {runFinalWinnerBusinessProbe} from '../scripts/probe-outcome-linkage.mjs';
const organizationId=randomUUID(),codec=createCompanyIdentityCodec('ab'.repeat(32));
const item={bidNtceNo:'AWARD-SAMPLE',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',fnlSucsfDate:'2026-09-08',bidwinnrBizno:'0123456789',bidwinnrNm:'PRIVATE_NAME',bidwinnrCeoNm:'PRIVATE_CEO',sucsfbidAmt:'1,234.50',rgstDt:'2026-09-09 08:00:00'};
const args=businessType=>({target:{businessType,noticeNo:item.bidNtceNo},organizationId,codec,serviceKey:'synthetic+/key=',observedAt:'2026-09-09T00:00:00.000Z',beforeRequest:async()=>{}});
const page=(items,total=items.length,pageNo=1,rows=20)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:total,pageNo,numOfRows:rows}}}));
test('four final award adapters use fixed endpoints and canonical business identity with private org HMAC',async()=>{
 const ids=new Set();
 for(const[businessType,c]of Object.entries(AWARD_CONTRACTS)){
  let reservations=0,calls=0;
  const result=await fetchFinalWinners({...args(businessType),rows:20,beforeRequest:async()=>reservations++,fetchImpl:async(url,o)=>{
   calls++;assert.equal(reservations,calls);assert.equal(url.origin,'https://apis.data.go.kr');assert.equal(url.pathname,new URL(c.url).pathname);assert.equal(url.searchParams.get('inqryDiv'),'4');assert.equal(url.searchParams.get('serviceKey'),'synthetic+/key=');assert.equal(url.searchParams.has('bidNtceOrd'),false);assert.equal(o.redirect,'error');return page([item]);
  }});
  const n=result.items[0];assert.equal(calls,1);assert.equal(result.requests,1);assert.equal(n.record.operationId,c.operationId);assert.equal(n.record.businessType,businessType);assert.equal(n.record.amount,1234.5);assert.equal(c.currency,'KRW');assert.equal(n.record.naturalKey,'AWARD-SAMPLE:001:1:000');
  assert.equal(n.winnerFingerprint,codec.fingerprint(organizationId,item.bidwinnrBizno));assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NAME|PRIVATE_CEO|0123456789|synthetic/);ids.add(n.record.id);
  assert.deepEqual(n.record,normalizeLiveItem(sanitizeLiveItem(item,{serviceKey:'synthetic'}),{operationId:c.operationId,fetchedAt:args(businessType).observedAt}));
 }
 assert.equal(ids.size,4);
 for(const businessType of ['unknown','constructor','__proto__',null]){assert.equal(supportsFinalWinner(businessType),false);let calls=0;await assert.rejects(fetchFinalWinners({...args(businessType),fetchImpl:async()=>{calls++;return page([]);}}),{code:'INVALID_INPUT'});assert.equal(calls,0);}
});
test('new awards do not borrow tender estimates and preserve unsafe or missing amount as unknown',()=>{
 for(const businessType of ['goods','construction','foreign']){
  for(const sucsfbidAmt of [undefined,'','-1','1e9','1,23','NaN','9007199254740993','0.001']){
   const n=normalizeFinalWinner({...item,sucsfbidAmt,presmptPrce:'999999',asignBdgtAmt:'888888'},args(businessType));assert.equal(n.record.amount,null);
  }
  assert.equal(normalizeFinalWinner({...item,sucsfbidAmt:'0'},args(businessType)).record.amount,0);
  assert.throws(()=>normalizeFinalWinner({...item,fnlSucsfDate:undefined,FnlSucsfDate:'2026-09-08'},args(businessType)),{code:'FINAL_DATE_MISSING'});
  assert.throws(()=>normalizeFinalWinner({...item,rbidNo:undefined,rbidNtceNo:'000'},args(businessType)),{code:'MALFORMED_RESPONSE'});
 }
});
test('additional businesses retain complete paging, duplicate rejection and request reservations',async()=>{
 for(const b of ['goods','construction','foreign']){
  let reservations=0;
  const r=await fetchFinalWinners({...args(b),rows:1,beforeRequest:async()=>reservations++,fetchImpl:async url=>{const p=+url.searchParams.get('pageNo');return page([{...item,bidClsfcNo:String(p)}],2,p,1);}});
  assert.equal(r.items.length,2);assert.equal(reservations,2);
  for(const mode of ['duplicate','budget','wrongNotice'])await assert.rejects(fetchFinalWinners({...args(b),rows:1,maxRequests:mode==='budget'?1:20,fetchImpl:async url=>page([{...item,bidNtceNo:mode==='wrongNotice'?'WRONG':item.bidNtceNo}],2,+url.searchParams.get('pageNo'),1)}),{code:mode==='budget'?'REQUEST_BUDGET_EXCEEDED':mode==='wrongNotice'?'MALFORMED_RESPONSE':'PAGINATION_INCONSISTENT'});
 }
});
test('final winner probe keeps private fields and ephemeral fingerprint out of artifacts',async()=>{
 let calls=0;const result=await runFinalWinnerBusinessProbe({serviceKey:'synthetic+/key=',window:{start:'202609010000',end:'202609091200'},fetchImpl:async url=>{calls++;assert.ok(Object.values(AWARD_CONTRACTS).some(c=>url.pathname===new URL(c.url).pathname));return page([item]);}});
 assert.equal(calls,8);assert.equal(result.requestsUsed,8);assert.ok(result.operations.every(o=>o.noticeLookup.status==='MATCHED_COMPLETE_SAMPLE'&&o.noticeLookup.normalization.pass===1));assert.equal(result.companyWin,'UNKNOWN');assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NAME|PRIVATE_CEO|0123456789|AWARD-SAMPLE|synthetic|fingerprint|keyId/);
});
test('missing date, empty, malformed identity and partial samples never claim usable final proof',async()=>{
 for(const mode of ['missingDate','empty','badIdentity','partial','foreignNotice','duplicateOtherScope']){
  const r=await runFinalWinnerBusinessProbe({serviceKey:'synthetic',window:{start:'202609010000',end:'202609091200'},fetchImpl:async url=>{
   const x={...item};if(mode==='missingDate'){delete x.fnlSucsfDate;x.FnlSucsfDate='2026-09-08';}if(mode==='badIdentity')x.bidwinnrBizno='unknown';if(mode==='foreignNotice'&&url.searchParams.get('inqryDiv')==='4')x.bidNtceNo='OTHER';
   if(mode==='duplicateOtherScope')return page([x,{...x,bidClsfcNo:'2'},{...x,bidClsfcNo:'2'}]);
   return page(mode==='empty'?[]:mode==='partial'?Array.from({length:20},(_,i)=>({...x,bidClsfcNo:String(i)})):[x],mode==='partial'?21:mode==='empty'?0:1);
  }});
  assert.ok(r.operations.every(o=>o.noticeLookup?.status!=='MATCHED_COMPLETE_SAMPLE'));assert.equal(r.companyWin,'UNKNOWN');
 }
});
