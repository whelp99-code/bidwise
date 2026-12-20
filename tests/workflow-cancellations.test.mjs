import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Pool } from 'pg';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { createPostgresWorkflowRepository } from '../src/server/db/postgres-workflow.mjs';
import { createPostgresWorkspaceRepository } from '../src/server/db/postgres-workspace.mjs';
import { normalizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { reconcileWorkflowCancellations } from '../src/server/workflow-cancellations.mjs';
import { runIngestionWorker } from '../src/server/ingestion/ingestion-worker.mjs';
import { setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';

const target={host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test'};
const org='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const system='77777777-7777-4777-8777-777777777777',analyst='33333333-3333-4333-8333-333333333333',admin='55555555-5555-4555-8555-555555555555';
const p=(actorId=system,organizationId=org)=>({organizationId,actorId});
const cmd=(sourceRecordId,expectedVersion=2)=>({type:'SOURCE_CANCELLED',payload:{sourceRecordId},expectedVersion,requestId:randomUUID()});
function source(n,kind='취소공고',operationId='tender-service') {
  const raw={bidNtceNo:`TEST-${n}`,bidNtceOrd:'01',bidNtceNm:'취소 제목은 근거가 아니다',bidNtceDt:'2026-09-01 09:00:00',rgstDt:'2026-09-01 09:00:00',ntceKindNm:kind};
  const observed='2026-09-03T00:00:00.000Z',record=normalizeLiveItem(raw,{operationId,fetchedAt:observed});
  return {id:record.id,sourceId:`s-${n}`,revisionId:`r-${n}`,raw,record,observed,operationId};
}
async function setup(items=[source(1)]) {
  assert.equal(process.env.PGTEST_HOST,target.host);assert.equal(process.env.PGTEST_PORT,String(target.port));assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,target.database);
  const pool=new Pool(target);
  try {
    const guard=await pool.connect();
    try {
      assert.equal((await guard.query('SELECT current_database() name')).rows[0].name,target.database);
      let peers=[];
      for(let attempt=0;attempt<100;attempt++){
        peers=(await guard.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;
        if(!peers.length)break;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      assert.deepEqual(peers,[], 'E requires every other backend absent before DDL; no exclusions or termination');
      await guard.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    } finally { guard.release(); }
    const live=createPostgresLiveRepository({pool});await live.migrate();
    await live.importState({version:1,sourceRecords:items.map(x=>({id:x.sourceId,operationId:x.operationId,raw:x.raw,firstObservedAt:x.observed,lastObservedAt:x.observed,redaction:'ALLOWLIST_V1'})),
      current:{tenders:Object.fromEntries(items.map(x=>[x.id,x.record])),awards:{},contracts:{}},revisions:items.map(x=>({id:x.revisionId,entityId:x.id,sourceRecordId:x.sourceId,payloadHash:x.record.payloadHash,noticeOrd:x.record.noticeOrd,revisionTime:x.record.revisionTime,disposition:'CURRENT',record:x.record})),checkpoints:{},fetches:[]});
    await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')",[org,other]);
    for(const o of [org,other])for(const [a,role] of [[system,'System'],[analyst,'Analyst'],[admin,'Admin']])await pool.query('INSERT INTO workflow_member VALUES($1,$2,$3,true)',[o,a,role]);
    const manual=createPostgresWorkflowRepository({pool});
    for(const x of items) await manual.execute({principal:p(analyst),tenderId:x.id,command:{type:'START_REVIEW',payload:{},expectedVersion:1,requestId:randomUUID()}});
    return {pool,items,manual};
  } catch(e) { await pool.end();throw e; }
}
async function cancelCount(pool) {return (await pool.query("SELECT count(*)::int n FROM workflow_event WHERE event_type='SOURCE_CANCELLED'")).rows[0].n;}

test('actual worker dual-date ingestion commits official cancellation then updates tracked workflow and audit',async()=>{
 const f=await setup([source(61,'등록공고')]),x=f.items[0],c=new AbortController(),now=()=>new Date('2026-09-09T00:00:00Z');
 try{
  await setSchedulerPolicy({pool:f.pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
  await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id<>'tender-service'");
  await f.pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,'tender-service','incremental','202609090000','202609090100','once','PENDING',$2)",[randomUUID(),now()]);
  const calls=[],outputs=[];
  const result=await runIngestionWorker({pool:f.pool,serviceKey:'synthetic-key',now,signal:c.signal,cancellationPrincipal:p(),fetchImpl:async u=>{
   const division=u.searchParams.get('inqryDiv');calls.push(division);const items=division==='3'?[{...x.raw,chgDt:'2026-09-09 09:30:00',ntceKindNm:'취소공고'}]:[];
   return {ok:true,status:200,json:async()=>({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:items.length,items}}})};
  },onTick:async t=>{outputs.push(t);c.abort();}});
  assert.deepEqual(calls,['1','3']);assert.equal(result.status,'STOPPED');assert.equal(result.requests,2);
  assert.deepEqual(outputs[0].cancellations,{status:'SUCCEEDED',code:null,applied:1,failed:0,hasMore:false,retryFromStart:false});
  assert.equal((await f.manual.get({principal:p(admin),tenderId:x.id})).state.status,'CANCELLED');assert.equal(await cancelCount(f.pool),1);
  assert.equal((await createPostgresWorkspaceRepository({pool:f.pool}).get({principal:p(admin),tenderId:x.id})).tender.internal.status,'CANCELLED');
  assert.equal((await f.pool.query("SELECT window_end FROM ingestion_checkpoint WHERE operation_id='tender-service'")).rows[0].window_end,'202609090100');
 }finally{c.abort();await f.pool.end();}
});

test('actual worker cancellation pages survive restart and preserve tenant isolation',async()=>{
 const f=await setup(Array.from({length:6},(_,i)=>source(70+i))),c=new AbortController(),outputs=[];
 try{
  await f.manual.execute({principal:p(analyst,other),tenderId:f.items[0].id,command:{type:'START_REVIEW',payload:{},expectedVersion:1,requestId:randomUUID()}});
  const tick=async()=>({status:'SKIPPED',code:'NO_DUE_WORK',tickId:null,requests:0,jobs:[]});
  await runIngestionWorker({pool:f.pool,serviceKey:'mock',signal:c.signal,cancellationPrincipal:p(),runTick:tick,onTick:async t=>{outputs.push(t);c.abort();}});
  assert.equal(outputs[0].cancellations.applied,5);assert.equal(outputs[0].cancellations.hasMore,true);
  const restarted=new AbortController();await runIngestionWorker({pool:f.pool,serviceKey:'mock',signal:restarted.signal,cancellationPrincipal:p(),runTick:tick,onTick:async t=>{outputs.push(t);restarted.abort();}});
  assert.equal(outputs[1].cancellations.applied,1);assert.equal(await cancelCount(f.pool),6);
  assert.equal((await f.manual.get({principal:p(admin,other),tenderId:f.items[0].id})).state.status,'REVIEWING');
  const denied=await runIngestionWorker({pool:f.pool,serviceKey:'mock',cancellationPrincipal:p(admin),runTick:tick});assert.equal(denied.code,'WORKFLOW_CANCELLATION_FAILED');assert.equal(denied.ticks,1);assert.equal(await cancelCount(f.pool),6);
 }finally{c.abort();await f.pool.end();}
});

test('canonical cancellation ignores injected VERIFIED providers; System-only, DB clock, current source, replay and workspace read',async()=>{
  const f=await setup(),x=f.items[0];let calls=0;
  try {
    const repo=createPostgresWorkflowRepository({pool:f.pool,cancellationEvidence:'CANONICAL_SOURCE',now:()=>assert.fail('application clock used'),evidenceProvider:()=>{calls++;throw Error('must not call');}});
    const command=cmd(x.sourceId);
    await assert.rejects(repo.execute({principal:p(admin),tenderId:x.id,command}),{code:'FORBIDDEN'});
    await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command:cmd('wrong')}),{code:'LINK_UNCERTAIN'});
    assert.equal(await cancelCount(f.pool),0);
    const saved=await repo.execute({principal:p(),tenderId:x.id,command});
    assert.equal(saved.state.status,'CANCELLED');assert.deepEqual(saved.state.cancellation,{revisionId:x.revisionId,sourceRecordId:x.sourceId});
    assert.deepEqual(await repo.execute({principal:p(),tenderId:x.id,command}),saved);assert.equal(await cancelCount(f.pool),1);assert.equal(calls,0);
    const events=await repo.events({principal:p(admin),tenderId:x.id});
    assert.equal(events[0].detail.evidence.cancel.status,'VERIFIED');assert.equal(events[0].detail.evidence.cancel.dbLinkVerified,true);
    const db=(await f.pool.query('SELECT w.updated_at,e.occurred_at FROM workflow_record w JOIN workflow_event e ON e.id=$1 WHERE w.tender_id=$2 AND w.organization_id=$3',[saved.auditEventId,x.id,org])).rows[0];
    assert.equal(db.updated_at.toISOString(),db.occurred_at.toISOString());
    const workspace=createPostgresWorkspaceRepository({pool:f.pool});
    assert.equal((await workspace.get({principal:p(admin),tenderId:x.id})).tender.internal.status,'CANCELLED');
    await assert.rejects(workspace.get({principal:p(),tenderId:x.id}),{code:'NOT_FOUND'});
    await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,system]);
    await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command}),{code:'NOT_FOUND'});
  } finally {await f.pool.end();}
});

test('exact source kind only: normal/rebid/blank/lookalike fields and provider spoof cannot cancel',async()=>{
  const kinds=['등록공고','재공고','',' 취소공고','취소공고 ','취소','취소공고 아님'];const f=await setup(kinds.map((k,i)=>source(i,k)));
  try {
    const repo=createPostgresWorkflowRepository({pool:f.pool,cancellationEvidence:'CANONICAL_SOURCE',evidenceProvider:()=>assert.fail('provider bypass')});
    for(const x of f.items)await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command:cmd(x.sourceId)}),{code:'LINK_UNCERTAIN'});
    assert.equal(await cancelCount(f.pool),0);
  } finally {await f.pool.end();}
});

test('canonical source corruption and unresolved conflict fail closed without events',async()=>{
  const f=await setup(),x=f.items[0];
  try {
    const repo=createPostgresWorkflowRepository({pool:f.pool,cancellationEvidence:'CANONICAL_SOURCE'});
    await f.pool.query("UPDATE source_record SET raw=jsonb_set(raw,'{ntceKindNm}','\"등록공고\"') WHERE id=$1",[x.sourceId]);
    await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command:cmd(x.sourceId)}),{code:'STATE_INVALID'});
    await f.pool.query('UPDATE source_record SET raw=$2 WHERE id=$1',[x.sourceId,x.raw]);
    await f.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) SELECT 'conflict',entity_id,source_record_id,'different-hash',notice_ord,revision_time,'CONFLICT',record FROM tender_revision WHERE id=$1",[x.revisionId]);
    await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command:cmd(x.sourceId)}),{code:'LINK_UNCERTAIN'});
    assert.equal(await cancelCount(f.pool),0);
  } finally {await f.pool.end();}
});

test('bounded reconciliation processes tracked workflows only with tenant, pagination and restart protection',async()=>{
  const f=await setup([source(1),source(2),source(3,'등록공고')]);
  try {
    await assert.rejects(reconcileWorkflowCancellations({pool:f.pool,principal:p(admin)}),{code:'FORBIDDEN'});
    const otherResult=await reconcileWorkflowCancellations({pool:f.pool,principal:p(system,other)});assert.equal(otherResult.results.length,0);
    const one=await reconcileWorkflowCancellations({pool:f.pool,principal:p(),limit:1});assert.equal(one.results.length,1);assert.ok(one.nextAfterId);assert.equal(one.status,'SUCCEEDED');
    const two=await reconcileWorkflowCancellations({pool:f.pool,principal:p(),limit:1,afterId:one.nextAfterId});assert.equal(two.results.length,1);assert.equal(two.nextAfterId,null);
    assert.equal((await reconcileWorkflowCancellations({pool:f.pool,principal:p()})).results.length,0);assert.equal(await cancelCount(f.pool),2);
    assert.equal((await f.manual.get({principal:p(admin),tenderId:f.items[2].id})).state.status,'REVIEWING');
  } finally {await f.pool.end();}
});

test('reconciliation reports conflict as NOT_APPLIED and leaves it retryable on a later sweep',async()=>{
  const f=await setup(),x=f.items[0];
  try {
    await f.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'conflict',entity_id,source_record_id,'different','01','CONFLICT',record FROM tender_revision WHERE id=$1",[x.revisionId]);
    const r=await reconcileWorkflowCancellations({pool:f.pool,principal:p()});assert.equal(r.status,'PARTIAL');assert.equal(r.results[0].code,'LINK_UNCERTAIN');assert.equal(r.retryFromStart,true);assert.match(r.retryInstruction,/--after 없이/);assert.equal(await cancelCount(f.pool),0);
  } finally {await f.pool.end();}
});

test('runner bounds acquisition and destroys late connections without querying them',async()=>{
  let resolve,released=0;
  const pool={connect:()=>new Promise(r=>{resolve=r;})};
  await assert.rejects(reconcileWorkflowCancellations({pool,principal:p()}),{code:'DB_UNAVAILABLE'});
  resolve({query:()=>assert.fail('late query'),release:error=>{assert.ok(error instanceof Error);released++;}});
  await new Promise(r=>setImmediate(r));assert.equal(released,1);
});

test('repository rejects invalid cancellation mode; runner validates before DB access',async()=>{
  assert.throws(()=>createPostgresWorkflowRepository({pool:{connect(){}},cancellationEvidence:'VERIFIED'}),/WORKFLOW_CONFIG_INVALID/);
  for(const args of [{principal:p(),limit:0},{principal:p(),limit:101},{principal:{...p(),verified:true}},{principal:p(),afterId:' x'}])await assert.rejects(reconcileWorkflowCancellations({pool:{connect:()=>assert.fail('unexpected access')},...args}),{code:'VALIDATION_ERROR'});
});

test('current tender locks serialize official cancellation and ingestion writer; stale source cannot write',async()=>{
  const f=await setup(),x=f.items[0];let held,operation;
  try {
    held=await f.pool.connect();await held.query('BEGIN');await held.query('SELECT id FROM tender WHERE id=$1 FOR UPDATE',[x.id]);
    const repo=createPostgresWorkflowRepository({pool:f.pool,cancellationEvidence:'CANONICAL_SOURCE'});
    operation=repo.execute({principal:p(),tenderId:x.id,command:cmd(x.sourceId)});
    // Attach rejection immediately; do not turn a timer expiry into a restart.
    const outcome=operation.then(result=>({result}),error=>({error}));
    let blocked=false;
    for(let n=0;n<100;n++){
      const r=await held.query('SELECT count(*)::int n FROM pg_locks WHERE NOT granted AND pid<>pg_backend_pid()');
      if(r.rows[0].n){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(blocked,true,'must observe the actual blocked command');
    // A real canonical newer source wins before the command acquires its lock.
    const raw={...x.raw,ntceKindNm:'등록공고',bidNtceOrd:'02',chgDt:'2026-09-09 10:00:00'};
    const record=normalizeLiveItem(raw,{operationId:x.operationId,fetchedAt:x.observed});
    await held.query('INSERT INTO source_record VALUES($1,$2,$3,$4,$4,$5)',['new-source',x.operationId,raw,x.observed,'ALLOWLIST_V1']);
    await held.query("UPDATE tender_revision SET disposition='OLDER' WHERE id=$1",[x.revisionId]);
    await held.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) VALUES('new-revision',$1,'new-source',$2,$3,$4,'CURRENT',$5)",[x.id,record.payloadHash,record.noticeOrd,record.revisionTime,record]);
    await held.query("UPDATE tender SET current_revision_id='new-revision',record=$2,source_as_of=$3,collected_at=$4 WHERE id=$1",[x.id,record,record.sourceAsOf,record.collectedAt]);
    await held.query('COMMIT');held.release();held=null;
    // READ COMMITTED can recheck the changed tender against its old join
    // snapshot and return no row. This is safely NOT_FOUND, not permission to
    // retry inside the command or apply the stale cancellation.
    const r=await outcome;assert.equal(r.error?.code,'NOT_FOUND');
    await assert.rejects(repo.execute({principal:p(),tenderId:x.id,command:cmd(x.sourceId)}),{code:'LINK_UNCERTAIN'});
    assert.equal(await cancelCount(f.pool),0);
  } finally {if(held){await held.query('ROLLBACK');held.release();}await operation?.catch(()=>{});await f.pool.end();}
});

test('operator CLI uses configured System identity and exposes only bounded result metadata',async()=>{
  const f=await setup();
  try {
    const run=()=>new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,['scripts/workflow-cancellations.mjs','--run'],{env:{PATH:process.env.PATH,USER:process.env.USER,DATABASE_URL:`postgresql:///${target.database}?host=${encodeURIComponent(target.host)}&port=${target.port}`,WORKFLOW_SYSTEM_ORGANIZATION_ID:org,WORKFLOW_SYSTEM_ACTOR_ID:system},stdio:['ignore','pipe','pipe']});
      let out='',err='';child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.on('error',reject);child.on('close',code=>resolve({code,out,err}));
    });
    const r=await run();assert.equal(r.code,0,r.err);assert.equal(r.err,'');const result=JSON.parse(r.out);assert.equal(result.results[0].status,'CANCELLED');assert.ok(!r.out.includes(target.host));
    const second=await run();assert.equal(JSON.parse(second.out).results.length,0);assert.equal(await cancelCount(f.pool),1);
  } finally {await f.pool.end();}
});
