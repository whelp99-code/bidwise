import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {localCapRenewalDecision as decision,localCapRenewalEnabled,validateLocalCapRenewalResult} from '../src/server/ingestion/local-cap-renewal.mjs';
import {runIngestionWorker} from '../src/server/ingestion/ingestion-worker.mjs';
import {renewLocalCapPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
const policy=()=>({day:'2026-09-11',enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{basis:'LOCAL_CAP',limit:6,externalUsed:null}]))});
test('daily renewal is strictly opt-in',()=>{
 assert.equal(localCapRenewalEnabled({}),false);assert.equal(localCapRenewalEnabled({INGESTION_LOCAL_CAP_RENEWAL:'0'}),false);assert.equal(localCapRenewalEnabled({INGESTION_LOCAL_CAP_RENEWAL:'1'}),true);
 for(const flag of [true,1,'true','',null,' 1'])assert.throws(()=>localCapRenewalEnabled({INGESTION_LOCAL_CAP_RENEWAL:flag}));
});
test('watch CLI rejects an ambiguous renewal flag before trying its database',()=>{
 const r=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/ingestion-run.mjs',import.meta.url)),'watch'],{encoding:'utf8',timeout:3000,env:{DATABASE_URL:'postgresql://not-used',DATA_GO_KR_SERVICE_KEY:'synthetic',INGESTION_LOCAL_CAP_RENEWAL:'true'}});
 assert.equal(r.status,2);assert.deepEqual(JSON.parse(r.stderr),{error:{code:'INVALID_INPUT'}});assert.equal(r.stdout,'');
});
test('a failing clock rejects before any database access without exposing its message',async()=>{
 await assert.rejects(renewLocalCapPolicy({pool:{connect:()=>assert.fail('must not connect')},now:()=>{throw Error('PRIVATE_CLOCK');}}),{code:'INVALID_INPUT',message:'INVALID_INPUT'});
});
test('only an enabled expired all-local policy can renew',()=>{
 assert.equal(decision(policy(),'2026-09-12'),'RENEW');assert.equal(decision(policy(),'2026-09-11'),'CURRENT');assert.equal(decision(policy(),'2026-09-10'),'FUTURE');assert.equal(decision({...policy(),enabled:false},'2026-09-12'),'PAUSED');assert.equal(decision(null,'2026-09-12'),'MISSING');
 for(const service of ['tender','award','contract']){const p=policy();p.services[service]={limit:6,externalUsed:2};assert.equal(decision(p,'2026-09-12'),'MANUAL');}
});
test('renewal rejects malformed dates, mixed unknown claims, getters and extra state',()=>{
 for(const p of [{...policy(),day:'2026-02-30'},{...policy(),extra:true},{...policy(),enabled:'true'},Object.assign(Object.create({}),policy())])assert.throws(()=>decision(p,'2026-09-12'));
 let read=false;const p=policy();Object.defineProperty(p,'day',{get(){read=true;return '2026-09-11';},enumerable:true});assert.throws(()=>decision(p,'2026-09-12'));assert.equal(read,false);
 assert.throws(()=>decision(policy(),'2026-09-31'));
});
test('renewal output rejects leaked or incoherent status',()=>{
 assert.deepEqual(validateLocalCapRenewalResult({status:'RENEWED',code:null,day:'2026-09-12'}),{status:'RENEWED',code:null,day:'2026-09-12'});
 for(const value of [{status:'RENEWED',code:'PAUSED',day:'2026-09-12'},{status:'SKIPPED',code:null,day:'2026-09-12'},{status:'CURRENT',code:null,day:'2026-09-12',raw:'private'}])assert.throws(()=>validateLocalCapRenewalResult(value));
});
const empty=()=>({status:'SUCCEEDED',code:null,tickId:null,requests:0,jobs:[]});
const base={pool:{connect:async()=>({})},serviceKey:'synthetic',now:()=>new Date('2026-09-12T01:00:00Z')};
test('worker renews before collection and emits only the validated receipt',async()=>{
 const controller=new AbortController(),seen=[];
 const result=await runIngestionWorker({...base,signal:controller.signal,localCapRenewal:true,renewPolicy:async()=>{seen.push('renew');return {status:'RENEWED',code:null,day:'2026-09-12'};},runTick:async()=>{seen.push('tick');return empty();},onTick:async value=>{assert.equal(value.renewal.status,'RENEWED');seen.push('output');controller.abort();}});
 assert.equal(result.status,'STOPPED');assert.deepEqual(seen,['renew','tick','output']);
});
test('coordinator collision skips collection and default mode never renews',async()=>{
 for(const enabled of [true,false]){const c=new AbortController();let renewals=0,ticks=0;
  const result=await runIngestionWorker({...base,signal:c.signal,localCapRenewal:enabled,renewPolicy:async()=>{renewals++;return {status:'SKIPPED',code:'COORDINATOR_BUSY',day:'2026-09-12'};},runTick:async()=>{ticks++;return empty();},onTick:()=>c.abort()});
  assert.equal(result.status,'STOPPED');assert.equal(renewals,enabled?1:0);assert.equal(ticks,enabled?0:1);
 }
});
test('renewal failure or malformed receipt stops before any collection',async()=>{
 for(const renewPolicy of [async()=>{throw Error('private');},async()=>({status:'CURRENT',code:null,day:'2026-09-12',raw:'private'})]){
  const r=await runIngestionWorker({...base,localCapRenewal:true,renewPolicy,runTick:async()=>assert.fail('must not collect')});assert.equal(r.code,'WORKER_TICK_FAILED');assert.equal(r.requests,0);
 }
});
