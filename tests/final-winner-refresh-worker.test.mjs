import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {runIngestionWorker} from '../src/server/ingestion/ingestion-worker.mjs';
import {finalWinnerRefreshConfig,runFinalWinnerRefresh} from '../src/server/db/postgres-final-winner-refresh.mjs';
const secret='ab'.repeat(32),pool={connect:async()=>assert.fail('no database in unit')};
const tick=requests=>({status:'SKIPPED',code:'NO_DUE_WORK',tickId:null,requests,jobs:[]});
test('refresh configuration is explicit and never provisions or reuses a key',()=>{
 assert.equal(finalWinnerRefreshConfig({}),null);assert.equal(finalWinnerRefreshConfig({FINAL_WINNER_REFRESH_ENABLED:'false'}),null);
 for(const env of [{FINAL_WINNER_REFRESH_ENABLED:'yes'},{FINAL_WINNER_REFRESH_ENABLED:'true'},{FINAL_WINNER_REFRESH_ENABLED:'true',COMPANY_IDENTITY_HMAC_KEY:secret,DATA_GO_KR_SERVICE_KEY:secret}])assert.throws(()=>finalWinnerRefreshConfig(env));
 assert.deepEqual(finalWinnerRefreshConfig({FINAL_WINNER_REFRESH_ENABLED:'true',COMPANY_IDENTITY_HMAC_KEY:secret,DATA_GO_KR_SERVICE_KEY:'synthetic'}),{identitySecret:secret});
 for(const key of ['REPLACE_ME','KEY_MISSING','YOUR_KEY'])assert.throws(()=>finalWinnerRefreshConfig({FINAL_WINNER_REFRESH_ENABLED:'true',COMPANY_IDENTITY_HMAC_KEY:secret,DATA_GO_KR_SERVICE_KEY:key}));
});
test('worker alternates first claim and enforces a single20-request iteration budget',async()=>{
 const controller=new AbortController(),calls=[],seen=[];
 const result=await runIngestionWorker({pool,serviceKey:'synthetic',finalWinnerRefresh:{identitySecret:secret},signal:controller.signal,
  runRefresh:async x=>{calls.push(['refresh',x.maxRequests]);return {status:'SUCCEEDED',code:null,jobId:randomUUID(),requests:x.maxRequests};},
  runTick:async x=>{calls.push(['date',x.maxRequests]);return tick(20);},
  onTick:value=>{seen.push(value);if(seen.length===2)controller.abort();},sleep:async()=>{}});
 assert.deepEqual(calls,[['refresh',20],['date',20]]);assert.equal(result.ticks,2);assert.equal(result.requests,40);assert.equal(seen[0].finalWinnerRefresh.requests,20);assert.equal(seen[1].finalWinnerRefresh,undefined);
});
test('remaining budget reaches the second collector without exceeding20 and abort stops another step',async()=>{
 const controller=new AbortController(),calls=[];let n=0;
 const r=await runIngestionWorker({pool,serviceKey:'synthetic',finalWinnerRefresh:{identitySecret:secret},signal:controller.signal,
 runRefresh:async x=>{calls.push(['refresh',x.maxRequests]);return {status:'SUCCEEDED',code:null,jobId:randomUUID(),requests:2};},runTick:async x=>{calls.push(['date',x.maxRequests]);return tick(3);},onTick:()=>{if(++n===2)controller.abort();},sleep:async()=>{}});
 assert.deepEqual(calls,[['refresh',20],['date',18],['date',20],['refresh',17]]);assert.equal(r.requests,10);
 const stopped=new AbortController();stopped.abort();assert.equal((await runFinalWinnerRefresh({pool,identitySecret:secret,serviceKey:'synthetic',signal:stopped.signal})).code,'RUN_INTERRUPTED');
});
test('disabled refresh preserves old worker behavior; malformed result cannot reach output',async()=>{
 const controller=new AbortController();let refreshes=0;
 await runIngestionWorker({pool,serviceKey:'synthetic',signal:controller.signal,runTick:async()=>tick(0),runRefresh:async()=>refreshes++,onTick:()=>controller.abort()});assert.equal(refreshes,0);
 let outputs=0;const r=await runIngestionWorker({pool,serviceKey:'synthetic',finalWinnerRefresh:{identitySecret:secret},runRefresh:async()=>({status:'SUCCEEDED',code:null,jobId:randomUUID(),requests:21}),runTick:async()=>assert.fail('bad refresh must stop first'),onTick:()=>outputs++});
 assert.equal(r.code,'WORKER_TICK_FAILED');assert.equal(outputs,0);
});
