import test from 'node:test';
import assert from 'node:assert/strict';
import {CONTRACT_CONTRACTS,supportsContract,contractAmounts} from '../src/server/ingestion/contract-contract.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {runContractBusinessProbe,contractProbeExitCode} from '../scripts/probe-outcome-linkage.mjs';
const row={untyCntrctNo:'CONTRACT-PRIVATE-ID',ntceNo:'NOTICE-PRIVATE-ID',cntrctNm:'계약명',cnstwkNm:'공사명',totCntrctAmt:'0',thtmCntrctAmt:'1234.5678',totCntrctAmtCrncy:'EUR',thtmCntrctAmtCrncy:'USD',rgstDt:'2026-09-09 09:00:00',corpList:'PRIVATE_COMPANY_NUMBER',cntrctInsttOfclNm:'PRIVATE_PERSON'};
const args={serviceKey:'synthetic-key',window:{start:'202609010000',end:'202609091200'}};
const page=(items,total=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:total,pageNo:1,numOfRows:20}}}));
const normalize=(business,extra={})=>normalizeLiveItem(sanitizeLiveItem({...row,...extra},{serviceKey:args.serviceKey}),{operationId:'contract-'+business,fetchedAt:'2026-09-09T00:00:00.000Z'});
test('contract adapters preserve business IDs, official construction title and private allowlist',()=>{
 const ids=new Set();for(const business of ['service','goods','construction','foreign']){
  const n=normalize(business);ids.add(n.id);assert.equal(n.operationId,CONTRACT_CONTRACTS[business].operationId);assert.equal(n.businessType,business);assert.equal(n.title,business==='construction'?'공사명':'계약명');assert.equal(n.noticeNo,row.ntceNo);assert.equal(n.noticeOrd,null);assert.doesNotMatch(JSON.stringify(n),/PRIVATE_COMPANY_NUMBER|PRIVATE_PERSON/);
 }
 assert.equal(ids.size,4);for(const b of ['__proto__','constructor','bad',null]){assert.equal(supportsContract(b),false);assert.throws(()=>contractAmounts(row,b));}
 assert.equal(normalize('construction',{cnstwkNm:undefined}).title,null,'do not infer an undocumented alias');
 assert.equal(normalize('construction',{cnstwkNm:'person@example.test'}).title,null);
 for(const untyCntrctNo of [123,true,{},'',null,' A','A ','A/B'])assert.throws(()=>normalize('goods',{untyCntrctNo}));
 for(const business of ['goods','construction','foreign']){
  assert.equal(normalize(business,{untyCntrctNo:undefined,dcsnCntrctNo:'DCSN-1'}).naturalKey,'DCSN-1');
  for(const invalid of [123,true,{},' A','A/B','REDACTED'])assert.throws(()=>normalize(business,{untyCntrctNo:invalid,dcsnCntrctNo:'DCSN-1'}));
 }
 for(const field of ['ntceNo','bidNtceNo','untyCntrctNo','dcsnCntrctNo','ntceInsttCd','dminsttCd'])for(const value of ['person@example.test','010-1234-5678','01012345678'])assert.throws(()=>normalize('goods',{[field]:value}));
 assert.equal(normalize('goods',{untyCntrctNo:'20260902012345'}).naturalKey,'20260902012345','numeric source IDs are not phone substrings');
});
test('total and current amounts remain separate exact strings with independent currency and no implicit conversion',()=>{
 assert.deepEqual(contractAmounts(row,'foreign'),{total:{value:'0',currency:'EUR'},current:{value:'1234.5678',currency:'USD'}});
 assert.equal(normalize('foreign').amount,null);
 assert.equal(normalize('foreign',{thtmCntrctAmt:'1234.50',thtmCntrctAmtCrncy:'KRW'}).amount,1234.5);
 assert.equal(normalize('goods',{thtmCntrctAmt:'1234.50'}).amount,1234.5);
 assert.equal(normalize('goods',{thtmCntrctAmt:undefined,totCntrctAmt:'888'}).amount,null,'no total/current substitution');
 assert.equal(normalize('service',{thtmCntrctAmt:'1234.50'}).amount,0,'legacy canonical projection stays reconstructible');
 for(const currency of [undefined,null,'','US$','usd',' USD','KRW-secret']){assert.equal(contractAmounts({...row,thtmCntrctAmtCrncy:currency},'foreign').current.currency,null);assert.equal(normalize('foreign',{thtmCntrctAmtCrncy:currency}).amount,null);}
 for(const value of [undefined,null,'','-1','1e3','NaN','1,23','1.2.3',123,'1'.repeat(26)])assert.equal(contractAmounts({...row,thtmCntrctAmt:value},'goods').current.value,null);
 assert.equal(contractAmounts({...row,thtmCntrctAmt:'9007199254740993.1234567'},'foreign').current.value,'9007199254740993.1234567');
 assert.equal(normalize('goods',{thtmCntrctAmt:'9007199254740993.12'}).amount,null);
});
test('bounded contract probe validates each fixed date and identity request without persisting raw rows',async()=>{
 let calls=0;const r=await runContractBusinessProbe({...args,fetchImpl:async(url,options)=>{calls++;assert.ok(Object.values(CONTRACT_CONTRACTS).some(c=>c.url===url.origin+url.pathname));assert.equal(options.redirect,'error');assert.equal(url.searchParams.get('serviceKey'),args.serviceKey);assert.ok(['1','2'].includes(url.searchParams.get('inqryDiv')));if(url.searchParams.get('inqryDiv')==='2')assert.equal(url.searchParams.get('untyCntrctNo'),row.untyCntrctNo);return page([row]);}});
 assert.equal(calls,8);assert.equal(r.requestsUsed,8);assert.ok(r.operations.every(o=>o.identityLookup.status==='MATCHED_COMPLETE_SAMPLE'&&o.dateSample.normalization.invalid===0));assert.equal(r.noticeLinkage,'UNKNOWN');assert.equal(r.nationalQuality,'UNKNOWN');assert.doesNotMatch(JSON.stringify(r),/CONTRACT-PRIVATE-ID|NOTICE-PRIVATE-ID|PRIVATE_COMPANY|PRIVATE_PERSON|synthetic-key/);
 assert.equal(contractProbeExitCode({...r,sourceIntegrity:{unchanged:true}}),0,'non-KRW exact originals are complete, not converted');
 assert.equal(contractProbeExitCode({...r,sourceIntegrity:{unchanged:false}}),1);
 assert.equal(contractProbeExitCode({...r,operations:[],sourceIntegrity:{unchanged:true}}),2);
});
test('contract structural identity and sample completeness have independent verdicts',async()=>{
 for(const delta of [{cntrctNm:' ',cnstwkNm:''},{thtmCntrctAmt:undefined},{thtmCntrctAmtCrncy:undefined}]){
  const r=await runContractBusinessProbe({...args,fetchImpl:async()=>page([{...row,...delta}])});
  assert.ok(r.operations.every(o=>o.identityLookup.status==='MATCHED_COMPLETE_SAMPLE'));
  assert.ok(r.operations.some(o=>o.dateSample.completeness==='INCOMPLETE'));
  assert.equal(contractProbeExitCode({...r,sourceIntegrity:{unchanged:true}}),2);
 }
 const r=await runContractBusinessProbe({...args,fetchImpl:async url=>{assert.equal(url.searchParams.get('inqryDiv'),'1','dcsn never substituted in unty lookup');return page([{...row,untyCntrctNo:undefined,dcsnCntrctNo:'DCSN-1'}]);}});
 assert.equal(r.requestsUsed,4);assert.ok(r.operations.every(o=>o.dateSample.completeness==='SAMPLE_COMPLETE'&&o.dateSample.normalization.pass===1&&o.identityLookup===null));
 assert.equal(contractProbeExitCode({...r,sourceIntegrity:{unchanged:true}}),2,'date storage support does not prove identity lookup support');
});
test('partial, missing, ambiguous and invalid source never become complete contract identity proof',async()=>{
 for(const mode of ['empty','wrong','duplicate','partial','badId']){
  const r=await runContractBusinessProbe({...args,fetchImpl:async url=>{
   if(mode==='empty')return page([]);if(mode==='badId')return page([{...row,untyCntrctNo:123}]);
   if(url.searchParams.get('inqryDiv')==='1')return page([row]);
   return mode==='wrong'?page([{...row,untyCntrctNo:'OTHER'}]):mode==='duplicate'?page([row,row]):page(Array.from({length:20},()=>row),21);
  }});assert.ok(r.operations.every(o=>o.identityLookup?.status!=='MATCHED_COMPLETE_SAMPLE'));assert.ok(r.requestsUsed<=8);
 }
 const t=await runContractBusinessProbe({...args,timeoutMs:10,fetchImpl:()=>new Promise(()=>{})});assert.equal(t.requestsUsed,4);assert.ok(t.operations.every(o=>o.dateSample.errorCode==='TIMEOUT'));
 await assert.rejects(runContractBusinessProbe({...args,endpoint:'https://example.test'}));
});
