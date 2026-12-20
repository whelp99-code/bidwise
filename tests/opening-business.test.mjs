import test from 'node:test';
import assert from 'node:assert/strict';
import {OPENING_OPERATIONS,supportsOpening} from '../src/server/ingestion/opening-contract.mjs';
import {fetchSupplementPage} from '../src/server/ingestion/supplement-client.mjs';
import {normalizeSupplementRows,buildSupplementSnapshot} from '../src/server/ingestion/supplement-normalize.mjs';
import {createRequestBudget} from '../src/server/ingestion/live-client.mjs';
import {runOpeningBusinessProbe} from '../scripts/probe-outcome-linkage.mjs';
const target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),noticeNo:'PUBLIC-OPEN',noticeOrd:'001'};
const item={bidNtceNo:target.noticeNo,bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
const page=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:items.length,pageNo:1,numOfRows:20}}}));
test('four fixed official opening operations preserve exact public-only scope without alias guessing',async()=>{
 const ids=new Set();
 for(const[businessType,operation]of Object.entries(OPENING_OPERATIONS)){
  let calls=0,reserved=0;const fixed={...target,businessType};
  const result=await fetchSupplementPage({kind:'opening',target:fixed,serviceKey:'a%2Bb',rows:20,budget:createRequestBudget(1),beforeRequest:async()=>reserved++,fetchImpl:async(url,o)=>{calls++;assert.equal(reserved,1);assert.equal(url.origin,'https://apis.data.go.kr');assert.equal(url.pathname,'/1230000/as/ScsbidInfoService/'+operation);assert.equal(url.searchParams.get('inqryDiv'),'4');assert.equal(url.searchParams.get('serviceKey'),'a+b');assert.equal(url.searchParams.has('bidNtceOrd'),false);assert.equal(o.redirect,'error');return page([{...item,opengCorpInfo:'PRIVATE',bidwinnrBizno:'0123456789'}]);}});
  assert.equal(calls,1);assert.deepEqual(result.items,[item]);ids.add(buildSupplementSnapshot({kind:'opening',target:fixed,items:result.items}).id);
  assert.throws(()=>normalizeSupplementRows({kind:'opening',target:fixed,items:[{...item,rbidNo:undefined,rbidNtceNo:'000'}]}));
 }
 assert.equal(ids.size,4,'business type belongs to snapshot identity');
 for(const businessType of ['unknown','__proto__','constructor',null]){assert.equal(supportsOpening(businessType),false);await assert.rejects(fetchSupplementPage({kind:'opening',target:{...target,businessType},serviceKey:'synthetic',budget:createRequestBudget(1),beforeRequest:async()=>assert.fail('no reserve'),fetchImpl:async()=>assert.fail('no HTTP')}),{code:'INVALID_INPUT'});}
});
test('bounded business probe uses eight fixed calls and emits no raw values or private data',async()=>{
 let calls=0;const r=await runOpeningBusinessProbe({serviceKey:'secret-value',window:{start:'202609010000',end:'202609072359'},fetchImpl:async url=>{calls++;assert.ok(Object.values(OPENING_OPERATIONS).some(op=>url.pathname.endsWith(op)));return page([{...item,opengCorpInfo:'PRIVATE_COMPANY',bidwinnrBizno:'0123456789',extra:'secret-value'}]);}});
 assert.equal(calls,8);assert.equal(r.requestsUsed,8);assert.ok(r.operations.every(o=>o.noticeLookup.normalization==='PASS'));assert.equal(r.nationalQuality,'UNKNOWN');assert.doesNotMatch(JSON.stringify(r),/PRIVATE_COMPANY|0123456789|secret-value|PUBLIC-OPEN/);
});
test('empty, denied and undocumented-only alias never become positive contract quality',async()=>{
 for(const mode of ['empty','denied','alias']){
  const r=await runOpeningBusinessProbe({serviceKey:'synthetic',window:{start:'202609010000',end:'202609072359'},fetchImpl:async()=>mode==='denied'?new Response('denied',{status:403}):page(mode==='empty'?[]:[{...item,rbidNo:undefined,rbidNtceNo:'000'}])});
  assert.equal(r.requestsUsed,4);assert.ok(r.operations.every(o=>o.noticeLookup===null));assert.equal(r.nationalQuality,'UNKNOWN');
 }
});
