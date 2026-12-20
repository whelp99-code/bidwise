import test from 'node:test';
import assert from 'node:assert/strict';
import {runContractLinkageProbe} from '../scripts/probe-outcome-linkage.mjs';
const args={serviceKey:'private-synthetic-key',window:{start:'202609010000',end:'202609091200'}};
const notice={bidNtceNo:'NOTICE-PRIVATE',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000'};
const contract={untyCntrctNo:'CONTRACT-PRIVATE',ntceNo:notice.bidNtceNo};
const page=(items,total=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:20,totalCount:total,items}}}));
test('contract linkage uses fixed four maps and documented lookup without splitting, with aggregate only output',async()=>{
 const requests=[];const r=await runContractLinkageProbe({...args,fetchImpl:async(url,options)=>{
  requests.push(url);assert.equal(url.host,'apis.data.go.kr');assert.equal(options.redirect,'error');assert.equal(url.searchParams.get('serviceKey'),args.serviceKey);
  if(url.pathname.endsWith('PPSSrch')){assert.equal(url.searchParams.get('inqryDiv'),'4');assert.equal(url.searchParams.get('ntceNo'),notice.bidNtceNo);return page([contract,{...contract,untyCntrctNo:'C2',ntceNo:notice.bidNtceNo+notice.bidNtceOrd}]);}
  if(url.pathname.includes('BidPublicInfoService'))assert.equal(url.searchParams.get('inqryDiv'),'2');
  else assert.equal(url.searchParams.get('inqryDiv'),'1');
  return page(url.pathname.includes('CntrctInfoService')?[contract]:[notice]);
 }});
 assert.equal(requests.length,16);assert.equal(r.requestLimit,16);assert.ok(r.operations.every(o=>o.tenderLookup.status==='EXACT_TENDER_SAMPLE'&&o.contractLookup.status==='MATCHED_REFERENCE_SAMPLE'&&o.contractLookup.counts.exactNumber===1&&o.contractLookup.counts.exactNumberAndOrder===1));
 assert.doesNotMatch(JSON.stringify(r),/NOTICE-PRIVATE|CONTRACT-PRIVATE|private-synthetic-key/);assert.equal(r.companyWin,'UNKNOWN');assert.equal(r.nationalQuality,'UNKNOWN');
});
test('ambiguous tender, wrong notice and partial page never authorize contract lookup',async()=>{
 for(const mode of ['duplicate','wrong','partial','empty','badId']){
  const r=await runContractLinkageProbe({...args,fetchImpl:async url=>{
   assert.ok(!url.pathname.endsWith('PPSSrch'));
   if(!url.pathname.includes('BidPublicInfoService'))return page(url.pathname.includes('CntrctInfoService')?[contract]:[notice]);
   return mode==='duplicate'?page([notice,notice]):mode==='wrong'?page([{...notice,bidNtceNo:'OTHER'}]):mode==='partial'?page(Array.from({length:20},()=>notice),21):mode==='empty'?page([]):page([{...notice,bidNtceOrd:1}]);
  }});assert.equal(r.requestsUsed,12);assert.ok(r.operations.every(o=>o.contractLookup===null));
 }
 const empty=await runContractLinkageProbe({...args,fetchImpl:async()=>page([])});assert.equal(empty.requestsUsed,8);
});
test('contract source mismatch, empty and partial samples remain explicitly unverified',async()=>{
 for(const mode of ['empty','wrong','partial','missing','conflict']){
  const r=await runContractLinkageProbe({...args,fetchImpl:async url=>{
   if(!url.pathname.endsWith('PPSSrch'))return page(url.pathname.includes('CntrctInfoService')?[contract]:[notice]);
   return mode==='empty'?page([]):mode==='partial'?page(Array.from({length:20},()=>contract),21):mode==='missing'?page([{untyCntrctNo:'C'}]):mode==='conflict'?page([{...contract,bidNtceNo:'OTHER'}]):page([{...contract,ntceNo:notice.bidNtceNo+'000'}]);
  }});assert.ok(r.operations.every(o=>o.contractLookup.status!=='MATCHED_REFERENCE_SAMPLE'));
 }
 await assert.rejects(runContractLinkageProbe({...args,url:'https://example.invalid'}));
});
