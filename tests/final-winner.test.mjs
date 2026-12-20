import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fetchFinalWinners,normalizeFinalWinner} from '../src/server/ingestion/final-winner-client.mjs';
import {createCompanyIdentityCodec} from '../src/server/company-identity-codec.mjs';
const organizationId=randomUUID(),codec=createCompanyIdentityCodec('ab'.repeat(32)),observedAt='2026-09-09T00:00:00.000Z';
const target={businessType:'service',noticeNo:'WIN-1'};
const item=(extra={})=>({bidNtceNo:'WIN-1',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',bidwinnrBizno:'0123456789',bidwinnrNm:'PRIVATE_NAME',bidwinnrCeoNm:'PRIVATE_CEO',fnlSucsfDate:'2026-09-08',rgstDt:'2026-09-09 08:00:00',sucsfbidAmt:'1000',...extra});
const args=()=>({target,organizationId,codec,observedAt,serviceKey:'synthetic+/key=',beforeRequest:async()=>{}});
const page=(items,total=items.length,pageNo=1,rows=100)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:total,pageNo,numOfRows:rows}}}));
test('final winner preserves exact four keys, HMAC org scope, canonical hash but no raw identity',()=>{
 const n=normalizeFinalWinner(item(),args());assert.equal(n.winnerFingerprint,codec.fingerprint(organizationId,'0123456789'));assert.equal(n.record.naturalKey,'WIN-1:001:1:000');
 assert.doesNotMatch(JSON.stringify(n),/0123456789|PRIVATE_NAME|PRIVATE_CEO|bidwinnrBizno/);
 assert.notEqual(normalizeFinalWinner(item(),{...args(),organizationId:randomUUID()}).winnerFingerprint,n.winnerFingerprint);
 assert.throws(()=>normalizeFinalWinner(item({bidNtceNm:'reflected 0123456789'}),args()),{code:'MALFORMED_RESPONSE'});
 for(const extra of [{bidwinnrBizno:1234567890},{bidwinnrBizno:''},{bidNtceNo:'OTHER'},{bidNtceOrd:1},{rbidNo:null},{fnlSucsfDate:'2026-02-30'},{fnlSucsfDate:'2027-01-01'},{fnlSucsfDate:''}])assert.throws(()=>normalizeFinalWinner(item(extra),args()));
});
test('optional missing final date is incomplete evidence, not malformed or a negative match',async()=>{
 for(const value of [undefined,null,'']){
  const source=item({fnlSucsfDate:value});
  assert.throws(()=>normalizeFinalWinner(source,args()),{code:'FINAL_DATE_MISSING'});
  await assert.rejects(fetchFinalWinners({...args(),fetchImpl:async()=>page([source])}),{code:'FINAL_DATE_MISSING'});
 }
 for(const value of ['2026-02-30',1,' '])assert.throws(()=>normalizeFinalWinner(item({fnlSucsfDate:value}),args()),{code:'MALFORMED_RESPONSE'});
});
test('real fixed final-list endpoint uses notice division4, complete pagination and per-page quota',async()=>{
 const calls=[];let reserves=0;
 const r=await fetchFinalWinners({...args(),rows:1,beforeRequest:async()=>{reserves++;},fetchImpl:async(url,o)=>{calls.push(url);assert.equal(o.redirect,'error');const p=Number(url.searchParams.get('pageNo'));return page([item({bidClsfcNo:String(p)})],2,p,1);}});
 assert.equal(r.items.length,2);assert.equal(r.requests,2);assert.equal(reserves,2);
 for(const u of calls){assert.equal(u.origin,'https://apis.data.go.kr');assert.equal(u.pathname,'/1230000/as/ScsbidInfoService/getScsbidListSttusServc');assert.equal(u.searchParams.get('inqryDiv'),'4');assert.equal(u.searchParams.get('bidNtceNo'),'WIN-1');assert.equal(u.searchParams.has('bidNtceOrd'),false);assert.equal(u.searchParams.get('serviceKey'),'synthetic+/key=');}
});
test('duplicate scopes, drifting totals, excessive totals and empty partial pages never produce proof',async()=>{
 for(const mode of ['duplicate','drift','empty','large']){
  await assert.rejects(fetchFinalWinners({...args(),rows:1,fetchImpl:async url=>{const p=+url.searchParams.get('pageNo');return page(mode==='empty'?[]:[item()],mode==='large'?2001:mode==='drift'&&p===2?3:2,p,1);}}),{code:'PAGINATION_INCONSISTENT'});
 }
 const empty=await fetchFinalWinners({...args(),fetchImpl:async()=>page([])});assert.deepEqual(empty.items,[]);assert.equal(empty.totalCount,0);
});
test('bounded timeout even when upstream ignores abort; errors never leak URL/key/body',async()=>{
 const start=Date.now();await assert.rejects(fetchFinalWinners({...args(),timeoutMs:10,fetchImpl:()=>new Promise(()=>{})}),{code:'TIMEOUT'});assert.ok(Date.now()-start<500);
 await assert.rejects(fetchFinalWinners({...args(),fetchImpl:async()=>{throw Error('SECRET upstream body');}}),{message:'NETWORK_ERROR'});
 await assert.rejects(fetchFinalWinners({...args(),fetchImpl:async()=>new Response(new Uint8Array([0xff]))}),{code:'MALFORMED_RESPONSE'});
 await assert.rejects(fetchFinalWinners({...args(),fetchImpl:async()=>new Response('x'.repeat(1048577))}),{code:'MALFORMED_RESPONSE'});
 let calls=0;await assert.rejects(fetchFinalWinners({...args(),beforeRequest:async()=>{throw Object.assign(Error('SECRET'),{code:'DAILY_BUDGET_EXCEEDED'});},fetchImpl:async()=>{calls++;return page([]);}}),{code:'DAILY_BUDGET_EXCEEDED'});assert.equal(calls,0);
});
test('request budget cannot return an incomplete result',async()=>{
 await assert.rejects(fetchFinalWinners({...args(),rows:1,maxRequests:1,fetchImpl:async()=>page([item()],2,1,1)}),{code:'REQUEST_BUDGET_EXCEEDED'});
 for(const change of [{serviceKey:''},{target:{...target,businessType:'unknown'}},{rows:101},{maxRequests:21},{timeoutMs:20001}])await assert.rejects(fetchFinalWinners({...args(),...change,fetchImpl:async()=>assert.fail('network before valid input')}));
});
