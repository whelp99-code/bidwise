import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSourceHealth } from '../src/server/db/postgres-source-health.mjs';
const now='2026-09-08T03:00:00.000Z';
const ops=['tender-service','tender-goods','tender-construction','tender-foreign','award-service','award-goods','award-construction','award-foreign','contract-service'];
const input=()=>({events:[],operations:ops.map(operation_id=>({operation_id,paused_reason:null,window_end:null,checkpoint_at:null})),policy:null,usage:[],supplements:[]});
const event=(status,completed_at,extra={})=>({operation_id:'tender-service',status,started_at:'2026-09-08T00:00:00.000Z',completed_at,activity_at:completed_at,requests:1,received:'5',code:status==='SUCCEEDED'?null:'HTTP_ERROR',evidence:'PG_RUN',...extra});
const active=x=>{x.policy={day:'2026-09-08',enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{limit:100,externalUsed:20}]))};x.usage=['tender','award','contract'].map(service=>({service,used:10,budget_limit:80}));return x;};
const tender=r=>r.services.find(s=>s.service==='tender');

test('local cap health never claims known external usage or portal remaining quota',()=>{
 const x=active(input());x.policy.services.tender={basis:'LOCAL_CAP',limit:20,externalUsed:null};
 const q=tender(projectSourceHealth(x,now)).quota;
 assert.equal(q.basis,'LOCAL_CAP');assert.equal(q.estimatedRemaining,10);assert.equal(q.reportedExternalUsed,null);assert.equal(q.portalRemaining,'UNKNOWN');
 x.usage[0].used=20;assert.equal(tender(projectSourceHealth(x,now)).operations[0].control,'QUOTA_EXHAUSTED');
});

test('three services and twelve operations never invent access, quality or quota for missing evidence',()=>{
  const r=projectSourceHealth(input(),now);assert.equal(r.services.length,3);assert.equal(r.services.flatMap(s=>s.operations).length,12);assert.equal(r.currentApproval,'UNKNOWN');
  assert.equal(tender(r).operations[0].recordedAccess,'UNKNOWN');assert.equal(tender(r).quota.estimatedRemaining,null);assert.equal(r.quality,'UNKNOWN');assert.equal(r.status,'UNKNOWN');
});
test('latest failure remains ERROR while preserving prior success, and unknown error text is not exposed',()=>{
  const x=active(input());x.events=[event('SUCCEEDED','2026-09-08T02:00:00.000Z'),event('FAILED','2026-09-08T02:50:00.000Z',{code:'secret=https://example.test/?serviceKey=SENTINEL'})];
  const r=projectSourceHealth(x,now),op=tender(r).operations[0];assert.equal(op.status,'ERROR');assert.equal(op.lastSuccessAt,'2026-09-08T02:00:00.000Z');assert.equal(op.lastAttempt.code,'OTHER_ERROR');assert.equal(op.recordedAccess,'SUCCESS_RECORDED');assert.equal(op.contract,'UNKNOWN');assert.equal(JSON.stringify(r).includes('SENTINEL'),false);
});
test('freshness, malformed contract and future metadata are distinct',()=>{
  const x=active(input());x.events=[event('SUCCEEDED','2026-09-08T00:00:00.000Z')];assert.equal(tender(projectSourceHealth(x,now)).operations[0].status,'STALE');
  x.events.push(event('FAILED','2026-09-08T02:30:00.000Z',{code:'MALFORMED_RESPONSE'}));assert.equal(tender(projectSourceHealth(x,now)).operations[0].contract,'FAILURE_RECORDED');
  x.events=[event('SUCCEEDED','2026-09-08T04:00:00.000Z')];assert.equal(tender(projectSourceHealth(x,now)).operations[0].status,'UNKNOWN');assert.equal(tender(projectSourceHealth(x,now)).operations[0].recordedAccess,'UNKNOWN');
});
test('quota subtracts reported external use once and distinguishes pause, expiry and exhaustion',()=>{
  const x=active(input());let s=tender(projectSourceHealth(x,now));assert.equal(s.quota.estimatedRemaining,70);assert.equal(s.operations[0].control,'ACTIVE');
  x.usage[0].used=80;assert.equal(tender(projectSourceHealth(x,now)).operations[0].control,'QUOTA_EXHAUSTED');
  x.policy.enabled=false;assert.equal(tender(projectSourceHealth(x,now)).operations[0].control,'PAUSED');
  x.policy.enabled=true;x.policy.day='2026-09-07';s=tender(projectSourceHealth(x,now));assert.equal(s.operations[0].control,'EXPIRED');assert.equal(s.quota.estimatedRemaining,null);
  x.policy.day='2026-09-08';x.usage=[];assert.equal(tender(projectSourceHealth(x,now)).operations[0].control,'UNKNOWN_QUOTA');
});
test('supplement metadata counts are not snapshot validation or whole-data quality',()=>{
  const x=active(input());x.supplements=[{kind:'regions',bucket:'SUCCEEDED',n:'1',last_attempt_at:now,last_success_at:now},{kind:'regions',bucket:'MISSING',n:'120',last_attempt_at:null,last_success_at:now}];
  const r=projectSourceHealth(x,now),s=r.supplements[0];assert.equal(s.targets,121);assert.equal(s.counts.MISSING,120);assert.equal(s.snapshotValidation,'NOT_EVALUATED_IN_HEALTH_SUMMARY');assert.equal(s.status,'UNKNOWN');assert.equal(r.quality,'UNKNOWN');
});

test('freshness boundary is exact and simultaneous failure cannot be hidden by success',()=>{
  const x=active(input());x.events=[event('SUCCEEDED','2026-09-08T01:29:59.999Z')];assert.equal(tender(projectSourceHealth(x,now)).operations[0].status,'STALE');
  x.events=[event('SUCCEEDED','2026-09-08T02:00:00.000Z'),event('FAILED','2026-09-08T02:00:00.000Z')];assert.equal(tender(projectSourceHealth(x,now)).operations[0].status,'ERROR');
});

test('unsafe counters, incoherent metadata and malformed policy fail closed',()=>{
  const x=input();x.events=[event('SUCCEEDED',now,{received:'9007199254740992'})];assert.throws(()=>projectSourceHealth(x,now),{code:'STATE_INVALID'});
  x.events=[event('SUCCEEDED','2026-09-07T23:00:00.000Z')];assert.throws(()=>projectSourceHealth(x,now),{code:'STATE_INVALID'});
  x.events=[];active(x);x.policy.day='2026-02-30';assert.throws(()=>projectSourceHealth(x,now),{code:'STATE_INVALID'});
});
