import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cancellationWorkerConfig,createCancellationWorkerStep} from '../src/server/workflow-cancellation-worker.mjs';
import {runIngestionWorker} from '../src/server/ingestion/ingestion-worker.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'77777777-7777-4777-8777-777777777777'};
const tick={status:'SUCCEEDED',code:null,tickId:null,requests:0,jobs:[]};
const page=(nextAfterId=null,failed=false)=>({status:failed?'PARTIAL':'SUCCEEDED',results:[{status:failed?'NOT_APPLIED':'CANCELLED',code:failed?'LINK_UNCERTAIN':null}],nextAfterId,retryFromStart:failed,retryInstruction:null});
test('worker cancellation configuration is explicit, immutable and closed before DB/API',async()=>{
 for(const enabled of [undefined,'','false'])assert.equal(cancellationWorkerConfig({WORKFLOW_CANCELLATIONS_ENABLED:enabled}),null);
 for(const env of [{WORKFLOW_CANCELLATIONS_ENABLED:'yes'},{WORKFLOW_CANCELLATIONS_ENABLED:'true'},{WORKFLOW_CANCELLATIONS_ENABLED:'true',WORKFLOW_SYSTEM_ORGANIZATION_ID:'private',WORKFLOW_SYSTEM_ACTOR_ID:'private'}])assert.throws(()=>cancellationWorkerConfig(env),{code:'INVALID_INPUT'});
 const p=cancellationWorkerConfig({WORKFLOW_CANCELLATIONS_ENABLED:'true',WORKFLOW_SYSTEM_ORGANIZATION_ID:principal.organizationId,WORKFLOW_SYSTEM_ACTOR_ID:principal.actorId});assert.deepEqual(p,principal);assert.ok(Object.isFrozen(p));
 let calls=0;const result=await runIngestionWorker({pool:{connect:()=>{calls++}},serviceKey:'mock',cancellationPrincipal:{...principal,extra:true},runTick:()=>{calls++}});assert.equal(result.code,'INVALID_INPUT');assert.equal(calls,0);
});
test('pages advance across partial failures and start fresh after a completed sweep',async()=>{
 const cursors=[],pages=[page('b',true),page('c'),page(),page()];
 const step=createCancellationWorkerStep({pool:{},principal,reconcile:async args=>{assert.equal(args.limit,5);assert.deepEqual(args.principal,principal);cursors.push(args.afterId);return pages.shift();}});
 assert.deepEqual(await step(tick),{status:'PARTIAL',code:'RETRY_REQUIRED',applied:0,failed:1,hasMore:true,retryFromStart:true});
 await step(tick);await step(tick);await step(tick);assert.deepEqual(cursors,[null,'b','c',null]);
});
test('paused expired failed and competing ingestion cycles never mutate workflow',async()=>{
 let calls=0;const step=createCancellationWorkerStep({pool:{},principal,reconcile:async()=>{calls++;return page();}});
 for(const code of ['PAUSED','POLICY_MISSING','POLICY_EXPIRED','POLICY_CONFLICT','COORDINATOR_BUSY','DB_UNAVAILABLE','RUN_INTERRUPTED'])assert.equal((await step({...tick,status:'SKIPPED',code})).status,'SKIPPED');
 assert.equal((await step({...tick,status:'FAILED',code:null})).status,'SKIPPED');assert.equal(calls,0);
 for(const code of ['NO_DUE_WORK','WAITING','QUOTA_EXHAUSTED','RETRY_SCHEDULED'])assert.equal((await step({...tick,status:'SKIPPED',code})).status,'SUCCEEDED');assert.equal(calls,4);
});
test('failed or malformed producer outputs are fixed errors and reset cursors',async()=>{
 for(const output of [null,{...page(),results:[{status:'NOT_APPLIED',code:'PRIVATE_SENTINEL'}]},{...page(),retryFromStart:true},{...page(),nextAfterId:''},{...page(),results:Array(6).fill({status:'CANCELLED',code:null})}]){
  const step=createCancellationWorkerStep({pool:{},principal,reconcile:async()=>output});const r=await step(tick);assert.equal(r.code,'WORKFLOW_CANCELLATION_FAILED');assert.equal(r.status,'FAILED');assert.ok(!JSON.stringify(r).includes('PRIVATE'));
 }
 const args=[];let n=0;const step=createCancellationWorkerStep({pool:{},principal,reconcile:async a=>{args.push(a.afterId);if(++n===1)return page('z');if(n===2)return page('z');return page();}});await step(tick);assert.equal((await step(tick)).status,'FAILED');await step(tick);assert.deepEqual(args,[null,'z',null]);
});
test('abort before post-ingestion step performs no cancellation DB work',async()=>{
 const c=new AbortController();let db=0;
 const r=await runIngestionWorker({pool:{connect:()=>{db++;throw Error('no')}},serviceKey:'mock',signal:c.signal,cancellationPrincipal:principal,runTick:async()=>{c.abort();return tick;}});assert.equal(r.status,'STOPPED');assert.equal(db,0);
});
test('actual watch CLI rejects incomplete enabled System configuration without exposing values',()=>{
 const r=spawnSync(process.execPath,['scripts/ingestion-run.mjs','watch'],{encoding:'utf8',env:{PATH:process.env.PATH,DATABASE_URL:'postgres://unreachable.invalid/never',DATA_GO_KR_SERVICE_KEY:'mock',WORKFLOW_CANCELLATIONS_ENABLED:'true',WORKFLOW_SYSTEM_ACTOR_ID:'PRIVATE_SENTINEL'}});
 assert.equal(r.status,2);assert.equal(r.stdout,'');assert.deepEqual(JSON.parse(r.stderr),{error:{code:'INVALID_INPUT'}});assert.ok(!r.stderr.includes('PRIVATE'));
});
