import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {portalServiceDenied,pauseCollectionService} from '../src/server/ingestion/portal-denial.mjs';
import {fetchSupplementPage} from '../src/server/ingestion/supplement-client.mjs';
import {fetchFinalWinners} from '../src/server/ingestion/final-winner-client.mjs';
import {createRequestBudget,fetchLivePage} from '../src/server/ingestion/live-client.mjs';
import {createCompanyIdentityCodec} from '../src/server/company-identity-codec.mjs';

test('portal denial classification distinguishes daily/account denial from temporary throttling',()=>{
 for(const code of [20,22,29,30,31,'0022','030'])assert.equal(portalServiceDenied({resultCode:code}),true);
 for(const code of [0,'00',23,'023','03',null,{},undefined])assert.equal(portalServiceDenied({resultCode:code}),false);
 for(const status of [400,401,403,404])assert.equal(portalServiceDenied({status}),true);
 for(const status of [200,429,500,503])assert.equal(portalServiceDenied({status}),false);
});
test('service pause shares quota lock and updates only the selected service',async()=>{
 const calls=[];await pauseCollectionService(async(...args)=>calls.push(args),'award');
 assert.deepEqual(calls,[['SELECT pg_advisory_xact_lock($1)',[73103002]],["UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id LIKE $1",['award-%']]]);
 await assert.rejects(pauseCollectionService(async()=>assert.fail('invalid scope queried'),'untrusted'),/INVALID_COLLECTION_SERVICE/);
});
test('main page client propagates a sanitized persisted pause without HTTP or retry',async()=>{
 let calls=0;
 await assert.rejects(fetchLivePage({operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609110000',end:'202609110100'},pageNo:1,rows:1,budget:createRequestBudget(2),beforeRequest:async()=>{throw Object.assign(Error('PRIVATE_STATE'),{code:'PAUSED'});},fetchImpl:async()=>{calls++;assert.fail('paused HTTP');}}),{code:'PAUSED',message:'PAUSED'});
 assert.equal(calls,0);
});
const target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),noticeNo:'QA-DENIAL',noticeOrd:'001',businessType:'service'};
const privateText='PRIVATE_UPSTREAM_CONTENT';
const inputs=[
 ['supplement',fetchImpl=>fetchSupplementPage({kind:'regions',target,serviceKey:'synthetic-key',pageNo:1,rows:1,budget:createRequestBudget(2),beforeRequest:async()=>{},fetchImpl})],
 ['final winner',fetchImpl=>fetchFinalWinners({target,organizationId:randomUUID(),codec:createCompanyIdentityCodec('ab'.repeat(32)),serviceKey:'synthetic-key',observedAt:'2026-09-11T00:00:00.000Z',beforeRequest:async()=>{},fetchImpl})]
];
for(const [name,run] of inputs)test(name+' keeps only a sanitized denial flag through client error boundaries',async()=>{
 for(const [resultCode,denied] of [['22',true],['0022',true],['20',true],['31',true],['23',false]]){
  let calls=0;await assert.rejects(run(async()=>{calls++;return new Response(JSON.stringify({response:{header:{resultCode,resultMsg:privateText}}}));}),e=>{
   assert.equal(e.code,'PORTAL_ERROR');assert.equal(e.serviceDenied===true,denied);assert.doesNotMatch(e.message+JSON.stringify(e),/PRIVATE_UPSTREAM_CONTENT|synthetic-key/);return true;
  });assert.equal(calls,1);
 }
 for(const status of [403,429,503])await assert.rejects(run(async()=>new Response(privateText,{status})),e=>{assert.equal(e.code,'HTTP_ERROR');assert.equal(e.serviceDenied===true,status===403);assert.doesNotMatch(e.message+JSON.stringify(e),/PRIVATE_UPSTREAM_CONTENT/);return true;});
});
