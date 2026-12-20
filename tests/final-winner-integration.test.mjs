import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresCompanyProfileRepository} from '../src/server/db/postgres-company-profile.mjs';
import {createPostgresSubmissionScopeRepository} from '../src/server/db/postgres-submission-scope.mjs';
import {createPostgresWorkflowRepository} from '../src/server/db/postgres-workflow.mjs';
import {createCompanyIdentityCodec} from '../src/server/company-identity-codec.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {syncTenderSupplement} from '../src/server/ingestion/postgres-supplement.mjs';
import {setSchedulerPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
import {syncFinalWinner} from '../src/server/ingestion/postgres-final-winner.mjs';
import {winnerHash} from '../src/server/ingestion/final-winner-client.mjs';
import {createPostgresFinalWinnerRefreshRepository,runFinalWinnerRefresh} from '../src/server/db/postgres-final-winner-refresh.mjs';
import {runIngestionWorker} from '../src/server/ingestion/ingestion-worker.mjs';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';

const secret='ab'.repeat(32),number='0123456789';
const at='2026-09-09T00:00:00.000Z',now=()=>new Date(at);
const raw={bidNtceNo:'WIN-E',bidNtceOrd:'001',bidNtceNm:'synthetic tender',rgstDt:'2026-09-09 09:00:00'};
const opening={...raw,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
const winner={...opening,bidwinnrBizno:number,bidwinnrNm:'PRIVATE_WINNER',fnlSucsfDate:'2026-09-08',sucsfbidAmt:'1000'};
const response=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:items.length,pageNo:1,numOfRows:100}}}));
const outcomes=pool=>createPostgresWorkflowRepository({pool,outcomeEvidence:'FINAL_WINNER',identitySecret:secret});
const outcomeCommand=(type,awardId)=>({type,payload:{awardId,reason:'synthetic reviewed outcome'},expectedVersion:4,requestId:randomUUID()});
const refreshRepo=pool=>createPostgresFinalWinnerRefreshRepository({pool,identitySecret:secret,enabled:true});
test('E nonservice proof rejects cross-business canonical and payload substitution and honors both pause controls',async t=>{
 for(const business of ['goods','construction','foreign'])await t.test(business,async t=>{
  const f=await setup(t,{business}),repo=outcomes(f.pool);
  await canonicalAward({...f,business:'service'});
  assert.equal((await f.collect()).status,'SUCCEEDED');
  assert.equal((await repo.outcomeStatus(f.target)).reason,'LINK_UNCERTAIN','same notice and scope in another business is not canonical evidence');
  await canonicalAward(f);
  assert.equal((await repo.outcomeStatus(f.target)).status,'READY');
  for(const op of ['award-service','award-'+business]){
   await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id=$1",[op]);
   const before=(await f.pool.query("SELECT sum(used)::int n FROM ingestion_daily_usage WHERE service='award'")).rows[0].n;
   const blocked=await f.collect({fetchImpl:async()=>assert.fail('paused operation must not call upstream')});assert.equal(blocked.code,'PAUSED');assert.equal(blocked.requests,0);
   assert.equal((await f.pool.query("SELECT sum(used)::int n FROM ingestion_daily_usage WHERE service='award'")).rows[0].n,before);
   await f.pool.query('UPDATE ingestion_scheduler_operation SET paused_reason=null WHERE operation_id=$1',[op]);
  }
  assert.equal((await f.collect()).status,'SUCCEEDED');
  const row=(await f.pool.query('SELECT * FROM final_winner_run ORDER BY sequence DESC LIMIT 1')).rows[0],p=structuredClone(row.payload);
  p.items[0].record=normalizeLiveItem(p.items[0].record.raw,{operationId:'award-service',fetchedAt:p.observedAt});
  await f.pool.query("INSERT INTO final_winner_run(id,organization_id,actor_id,tender_id,revision_id,context_hash,status,started_at,completed_at,requests,payload,payload_hash) VALUES($1,$2,$3,$4,$5,$6,'SUCCEEDED',$7,$8,1,$9,$10)",[randomUUID(),row.organization_id,row.actor_id,row.tender_id,row.revision_id,row.context_hash,row.started_at,row.completed_at,p,winnerHash(p)]);
  assert.equal((await repo.outcomeStatus(f.target)).reason,'STATE_INVALID','rehashing a wrong-business private record does not authorize it');
  assert.equal((await f.collect()).status,'SUCCEEDED');assert.equal((await repo.outcomeStatus(f.target)).status,'READY');
  await f.pool.query("INSERT INTO award_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'business-conflict',entity_id,source_record_id,'other',notice_ord,'CONFLICT',record FROM award_revision WHERE entity_id=$1 LIMIT 1",[(await repo.outcomeStatus(f.target)).candidate.awardId]);
  assert.equal((await repo.outcomeStatus(f.target)).reason,'LINK_UNCERTAIN');assert.equal((await repo.get(f.target)).state.status,'SUBMITTED');
 });
});
test('E source-side transaction failures never finalize queue with nonexistent or nonterminal run',async t=>{
 for(const phase of ['insert','terminal'])await t.test(phase,async t=>{
  const f=await setup(t),repo=refreshRepo(f.pool);await repo.enqueue({...f.target,command:{requestId:randomUUID(),expectedVersion:4}});
  const wrapped={options:{max:4},connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(...a)=>{const sql=typeof a[0]==='string'?a[0]:a[0].text;
   if(phase==='insert'&&sql.startsWith('INSERT INTO final_winner_run(')||phase==='terminal'&&(sql.startsWith("UPDATE final_winner_run SET status='SUCCEEDED'")||sql.startsWith('UPDATE final_winner_run SET status=$3')))throw Error('synthetic persistent source failure');return c.query(...a);}};}};
  let calls=0;const work=()=>runFinalWinnerRefresh({pool:wrapped,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>{calls++;return response([winner]);}});
  if(phase==='insert'){const r=await work();assert.equal(r.code,'DB_UNAVAILABLE');const job=(await repo.get(f.target)).job;assert.equal(job.status,'FAILED');assert.equal(job.runId,null);assert.equal(calls,0);assert.equal((await f.pool.query('SELECT count(*)::int n FROM final_winner_run')).rows[0].n,0);}
  else {await assert.rejects(work(),{code:'DB_UNAVAILABLE'});const job=(await repo.get(f.target)).job;assert.equal(job.status,'RUNNING');assert.ok(job.runId);assert.equal(calls,1);assert.equal((await f.pool.query('SELECT status FROM final_winner_run WHERE id=$1',[job.runId])).rows[0].status,'RUNNING');
   assert.equal((await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>assert.fail('no repeat source')})).code,'NO_DUE_WORK');
   assert.equal((await repo.get(f.target)).job.status,'INTERRUPTED');assert.equal((await repo.get(f.target)).job.requests,1);assert.equal((await f.pool.query('SELECT status FROM final_winner_run WHERE id=$1',[job.runId])).rows[0].status,'INTERRUPTED');
  }
 });
});
test('E committed source is reconciled after queue finalization connection failure without another HTTP',async t=>{
 const f=await setup(t),repo=refreshRepo(f.pool),command={requestId:randomUUID(),expectedVersion:4};await repo.enqueue({...f.target,command});
 const wrapped={options:{max:4},connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(...a)=>{const sql=typeof a[0]==='string'?a[0]:a[0].text;if(sql.startsWith('UPDATE final_winner_refresh SET status=$2'))throw Error('synthetic finalize connection failure');return c.query(...a);}};}};
 let calls=0;await assert.rejects(runFinalWinnerRefresh({pool:wrapped,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>{calls++;return response([winner]);}}),{code:'DB_UNAVAILABLE'});
 const before=await repo.get(f.target);assert.equal(before.job.status,'RUNNING');assert.ok(before.job.runId);assert.equal((await f.pool.query('SELECT status FROM final_winner_run WHERE id=$1',[before.job.runId])).rows[0].status,'SUCCEEDED');
 const recovered=await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>assert.fail('no repeat source call')});assert.equal(recovered.code,'NO_DUE_WORK');
 const after=await repo.get(f.target);assert.equal(after.job.status,'SUCCEEDED');assert.equal(after.job.requests,1);assert.equal(after.job.runId,before.job.runId);assert.equal(calls,1);
});
test('E015 queue migration rolls back atomically and retries without losing014',async t=>{
 const f=await setup(t,{migrationFault:'refresh'});assert.equal((await f.pool.query("SELECT to_regclass('final_winner_refresh') table_name")).rows[0].table_name,'final_winner_refresh');
});
async function canonicalAward(f,item=winner){
 assert.equal((await syncPostgres({pool:f.pool,operationId:'award-'+f.business,serviceKey:'synthetic',window:{start:'202609090000',end:'202609092359'},now,maxRequests:1,dailyLimit:100,fetchImpl:async()=>response([item])})).status,'SUCCEEDED');
 return (await f.pool.query('SELECT id FROM award')).rows[0].id;
}
async function setup(t,{migrationFault=false,business='service'}={}){
 assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');assert.equal(process.env.PGTEST_PORT,'55437');assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
 const pool=new Pool({host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max:4,connectionTimeoutMillis:5000});t.after(()=>pool.end());
 const q=await pool.connect();try{let peers=[];for(let n=0;n<100;n++){peers=(await q.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[]);await q.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{q.release();}
 const live=createPostgresLiveRepository({pool});
 if(migrationFault){const refresh=migrationFault==='refresh',version=refresh?'015-final-winner-refresh.sql':'014-final-winner-runs.sql',table=refresh?'final_winner_refresh':'final_winner_run',fn=refresh?'final_winner_refresh_guard()':'final_winner_write_guard()';const wrapper={connect:async()=>{const c=await pool.connect();return{query:async(sql,values)=>{if(typeof sql==='string'&&sql.startsWith('INSERT INTO schema_migration')&&values[0]===version)throw Error('synthetic rollback');return c.query(sql,values);},release:e=>c.release(e)};}};await assert.rejects(createPostgresLiveRepository({pool:wrapper}).migrate());assert.equal((await pool.query('SELECT to_regclass($1) tbl',[table])).rows[0].tbl,null);assert.equal((await pool.query('SELECT to_regprocedure($1) fn',[fn])).rows[0].fn,null);assert.equal((await pool.query('SELECT count(*)::int n FROM schema_migration')).rows[0].n,refresh?17:16);}
await live.migrate();await live.migrate();assert.equal((await pool.query('SELECT count(*)::int n FROM schema_migration')).rows[0].n,20);
 assert.equal((await syncPostgres({pool,operationId:'tender-'+business,serviceKey:'synthetic',window:{start:'202609090000',end:'202609092359'},now,maxRequests:1,dailyLimit:100,fetchImpl:async()=>response([raw])})).status,'SUCCEEDED');
 const tenderId=(await pool.query('SELECT id FROM tender')).rows[0].id,principal={organizationId:randomUUID(),actorId:randomUUID()};
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,$2,'synthetic')",[principal.organizationId,principal.organizationId]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Admin',true)",[principal.organizationId,principal.actorId]);
 const company=createPostgresCompanyProfileRepository({pool,identitySecret:secret}),scope=createPostgresSubmissionScopeRepository({pool}),workflow=createPostgresWorkflowRepository({pool,participationEvidence:'WORKSPACE_RULES'}),target={principal,tenderId};
 const doc=await company.registerEvidence({principal,command:{requestId:randomUUID(),sourceLabel:'synthetic',contentText:'NO_PRIVATE_NUMBER_HERE',rightsConfirmed:true}});
 await company.reviewIdentity({principal,command:{requestId:randomUUID(),expectedVersion:0,action:'APPROVE',payload:{businessRegistrationNumber:number,evidenceId:doc.id,reason:'synthetic review',validUntil:'2027-09-09T00:00:00.000Z',acknowledged:true}}});
 const send=async(type,payload={})=>workflow.execute({...target,command:{requestId:randomUUID(),expectedVersion:(await scope.get(target)).context.workflowVersion,type,payload}});
 await send('START_REVIEW');await send('APPROVE_PARTICIPATION',{reason:'synthetic',assigneeId:principal.actorId,acknowledgeUnknown:true});await send('MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'});
 const day=(await pool.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS day")).rows[0].day;
 await setSchedulerPolicy({pool,policy:{version:1,day,enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 assert.equal((await syncTenderSupplement({pool,tenderId,kind:'opening',serviceKey:'synthetic',fetchImpl:async()=>response([opening])})).status,'SUCCEEDED');
 const view=await scope.get(target);await scope.execute({...target,command:{requestId:randomUUID(),expectedVersion:0,type:'APPROVE',payload:{reason:'synthetic receipt',expectedWorkflowVersion:view.context.workflowVersion,sourceRevision:view.context.sourceRevision,submissionEventId:view.context.submissionEventId,openingRunId:view.context.openingRunId,evidenceId:doc.id,bidClsfcNo:'1',rbidNo:'000'}}});
 const collect=extra=>syncFinalWinner({pool,...target,serviceKey:'synthetic',identitySecret:secret,fetchImpl:async()=>response([winner]),...extra});
 return {pool,live,company,scope,target,collect,send,doc,business};
}
test('E final winner collector persists private exact-bound source, shared quota and immutable successful rows',async t=>{
 const f=await setup(t),before=(await f.pool.query("SELECT sum(used)::int n FROM ingestion_daily_usage WHERE service='award'")).rows[0].n;
 const result=await f.collect();assert.equal(result.status,'SUCCEEDED');assert.equal(result.requests,1);assert.doesNotMatch(JSON.stringify(result),/fingerprint|0123456789|PRIVATE_WINNER/i);
 const row=(await f.pool.query('SELECT * FROM final_winner_run WHERE id=$1',[result.runId])).rows[0];assert.equal(row.payload_hash,winnerHash(row.payload));assert.equal(row.context_hash,winnerHash(row.payload.context));assert.equal(row.payload.items.length,1);assert.equal(row.payload.items[0].winnerFingerprint,createCompanyIdentityCodec(secret).fingerprint(f.target.principal.organizationId,number));
 assert.doesNotMatch(JSON.stringify(row),/0123456789|PRIVATE_WINNER|NO_PRIVATE_NUMBER_HERE|bidwinnrBizno/);assert.equal(row.payload.context.scopeVersion,1);assert.equal(row.payload.context.identity.version,1);
 assert.equal((await f.pool.query("SELECT sum(used)::int n FROM ingestion_daily_usage WHERE service='award'")).rows[0].n,before+1);
 for(const sql of ['UPDATE final_winner_run SET requests=2','DELETE FROM final_winner_run','TRUNCATE final_winner_run'])await assert.rejects(f.pool.query(sql));
 assert.equal((await createPostgresSubmissionScopeRepository({pool:f.pool}).get(f.target)).effectiveStatus,'APPROVED');
 assert.equal((await f.pool.query('SELECT state FROM workflow_record WHERE organization_id=$1',[f.target.principal.organizationId])).rows[0].state.status,'SUBMITTED');
 // Empty is a successful complete source observation, never LOSS or WIN proof.
 const empty=await f.collect({fetchImpl:async()=>response([])});assert.equal(empty.status,'SUCCEEDED');assert.equal((await f.pool.query('SELECT payload FROM final_winner_run WHERE id=$1',[empty.runId])).rows[0].payload.items.length,0);
});

test('E queued intent expires and active-page shutdown stops further pages without publishing',async t=>{
 await t.test('expiry',async t=>{
  const f=await setup(t);const context=await f.scope.withOutcomeContext(f.target,createCompanyIdentityCodec(secret),async(_q,c)=>c);
  await f.pool.query("INSERT INTO final_winner_refresh(id,organization_id,actor_id,tender_id,request_id,command_hash,context_hash,workflow_version,status,queued_at) VALUES($1,$2,$3,$4,$5,$6,$7,4,'PENDING',clock_timestamp()-interval '31 minutes')",[randomUUID(),f.target.principal.organizationId,f.target.principal.actorId,f.target.tenderId,randomUUID(),'a'.repeat(64),winnerHash(context)]);
  let calls=0;const r=await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>{calls++;return response([winner]);}});assert.equal(r.code,'REQUEST_EXPIRED');assert.equal(calls,0);assert.equal((await refreshRepo(f.pool).get(f.target)).job.status,'FAILED');
 });
 await t.test('abort current page',async t=>{
  const f=await setup(t),repo=refreshRepo(f.pool);await repo.enqueue({...f.target,command:{requestId:randomUUID(),expectedVersion:4}});
  const controller=new AbortController();let calls=0;
  const r=await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',signal:controller.signal,fetchImpl:async()=>{calls++;controller.abort();return response([winner]);}});
assert.equal(calls,1);assert.equal(r.code,'RUN_INTERRUPTED');assert.equal(r.requests,1);assert.equal((await repo.get(f.target)).job.status,'INTERRUPTED');
  assert.equal((await f.pool.query('SELECT payload FROM final_winner_run')).rows[0].payload,null);
 });
});


test('E refresh queues exact intent once, worker collects with shared quota and no workflow decision',async t=>{
 const f=await setup(t);await canonicalAward(f);const repo=refreshRepo(f.pool),command={requestId:randomUUID(),expectedVersion:4};
 const a=await repo.enqueue({...f.target,command});assert.equal(a.job.status,'PENDING');assert.equal(a.replayed,false);
 assert.equal((await repo.enqueue({...f.target,command})).job.id,a.job.id);assert.equal((await repo.enqueue({...f.target,command})).replayed,true);
 await assert.rejects(repo.enqueue({...f.target,command:{...command,expectedVersion:5}}),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(repo.enqueue({...f.target,command:{...command,requestId:randomUUID()}}),{code:'INVALID_TRANSITION'});
 await f.send('ADD_NOTE',{text:'note changes do not change approved collection intent'});
 const before=(await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award' ORDER BY day DESC LIMIT 1")).rows[0].used;
 let ticks=0,observed;const controller=new AbortController();
 const r=await runIngestionWorker({pool:f.pool,serviceKey:'synthetic',finalWinnerRefresh:{identitySecret:secret},signal:controller.signal,fetchImpl:async()=>response([winner]),runTick:async input=>{assert.equal(input.maxRequests,19);ticks++;return {status:'SKIPPED',code:'NO_DUE_WORK',tickId:null,requests:0,jobs:[]};},onTick:tick=>{observed=tick;controller.abort();}});
 assert.equal(r.status,'STOPPED');assert.equal(r.requests,1);assert.equal(ticks,1);assert.equal(observed.finalWinnerRefresh.status,'SUCCEEDED');
 const latest=await repo.get(f.target);assert.equal(latest.job.id,a.job.id);assert.equal(latest.job.status,'SUCCEEDED');assert.equal(latest.job.requests,1);
 assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award' ORDER BY day DESC LIMIT 1")).rows[0].used,before+1);
 assert.equal((await f.pool.query('SELECT state FROM workflow_record WHERE organization_id=$1',[f.target.principal.organizationId])).rows[0].state.status,'SUBMITTED');
 assert.equal((await outcomes(f.pool).outcomeStatus(f.target)).status,'READY');
 assert.doesNotMatch(JSON.stringify(latest),/context_hash|command_hash|fingerprint|0123456789|keyId/);
 const disabled=createPostgresFinalWinnerRefreshRepository({pool:f.pool,enabled:false});assert.equal((await disabled.enqueue({...f.target,command})).job.id,a.job.id);
 for(const sql of ['DELETE FROM final_winner_refresh','TRUNCATE final_winner_refresh',"UPDATE final_winner_refresh SET status='PENDING'"])await assert.rejects(f.pool.query(sql));
});
test('E identical opening reobservations preserve queued intent and current winner proof across repository restart',async t=>{
 const f=await setup(t);await canonicalAward(f);const original=await f.scope.get(f.target),repo=refreshRepo(f.pool);
 const a=await repo.enqueue({...f.target,command:{requestId:randomUUID(),expectedVersion:4}});
 const openingAgain=()=>syncTenderSupplement({pool:f.pool,tenderId:f.target.tenderId,kind:'opening',serviceKey:'synthetic',fetchImpl:async()=>response([opening])});
 assert.equal((await openingAgain()).status,'SUCCEEDED');
 assert.equal((await createPostgresSubmissionScopeRepository({pool:f.pool}).get(f.target)).effectiveStatus,'APPROVED');
 let calls=0;const r=await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>{calls++;assert.equal((await openingAgain()).status,'SUCCEEDED');return response([winner]);}});
 assert.equal(r.status,'SUCCEEDED');assert.equal(calls,1);assert.equal((await refreshRepo(f.pool).get(f.target)).job.id,a.job.id);
 const row=(await f.pool.query('SELECT payload FROM final_winner_run WHERE id=$1',[r.runId??(await repo.get(f.target)).job.runId])).rows[0];
 assert.equal(row.payload.context.openingRunId,original.recorded.openingRunId);
 assert.notEqual((await f.scope.get(f.target)).context.openingRunId,original.recorded.openingRunId);
 assert.equal((await outcomes(f.pool).outcomeStatus(f.target)).status,'READY');
 assert.equal((await openingAgain()).status,'SUCCEEDED');assert.equal((await outcomes(f.pool).outcomeStatus(f.target)).status,'READY');
 assert.equal((await syncTenderSupplement({pool:f.pool,tenderId:f.target.tenderId,kind:'opening',serviceKey:'synthetic',fetchImpl:async()=>new Response('fail',{status:503})})).status,'FAILED');
 assert.equal((await f.scope.get(f.target)).effectiveStatus,'STALE_OPENING');assert.notEqual((await outcomes(f.pool).outcomeStatus(f.target)).status,'READY');
});
test('E queued refresh rejects changed scope or revoked member before HTTP and retains closed failure',async t=>{
 for(const changed of ['scope','role'])await t.test(changed,async t=>{
  const f=await setup(t),repo=refreshRepo(f.pool);await repo.enqueue({...f.target,command:{requestId:randomUUID(),expectedVersion:4}});
  if(changed==='scope'){const v=await f.scope.get(f.target);await f.scope.execute({...f.target,command:{requestId:randomUUID(),expectedVersion:1,type:'APPROVE',payload:{reason:'changed approval',expectedWorkflowVersion:v.context.workflowVersion,sourceRevision:v.context.sourceRevision,submissionEventId:v.context.submissionEventId,openingRunId:v.context.openingRunId,evidenceId:f.doc.id,bidClsfcNo:'1',rbidNo:'000'}}});}
  else await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1",[f.target.principal.organizationId]);
  let calls=0;const r=await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic',fetchImpl:async()=>{calls++;return response([winner]);}});
  assert.equal(r.status,'FAILED');assert.equal(r.code,changed==='scope'?'STALE_SOURCE':'FORBIDDEN');assert.equal(calls,0);
  if(changed==='role')await assert.rejects(repo.get(f.target),{code:'FORBIDDEN'});
 });
});
test('E refresh crash recovery cannot overwrite a live lease or mutate historical request',async t=>{
 const f=await setup(t),repo=refreshRepo(f.pool);const a=await repo.enqueue({...f.target,command:{requestId:randomUUID(),expectedVersion:4}});
 await f.pool.query("UPDATE final_winner_refresh SET status='RUNNING',started_at=clock_timestamp() WHERE id=$1",[a.job.id]);
 const lease=await f.pool.connect();await lease.query('SELECT pg_advisory_lock($1)',[73103401]);
 try{assert.equal((await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic'})).code,'SYNC_BUSY');assert.equal((await repo.get(f.target)).job.status,'RUNNING');}
 finally{await lease.query('SELECT pg_advisory_unlock($1)',[73103401]);lease.release();}
 assert.equal((await runFinalWinnerRefresh({pool:f.pool,identitySecret:secret,serviceKey:'synthetic'})).code,'NO_DUE_WORK');assert.equal((await repo.get(f.target)).job.status,'INTERRUPTED');
 await assert.rejects(f.pool.query("UPDATE final_winner_refresh SET actor_id=$1 WHERE id=$2",[randomUUID(),a.job.id]));
});
test('E refresh enqueue enforces current approved context, tenant and disabled configuration',async t=>{
 const f=await setup(t),command={requestId:randomUUID(),expectedVersion:4},repo=refreshRepo(f.pool);
 await assert.rejects(repo.enqueue({...f.target,command:{...command,expectedVersion:3}}),{code:'STALE_VERSION'});
 await assert.rejects(repo.enqueue({...f.target,command:{...command,contextHash:'a'.repeat(64)}}),{code:'VALIDATION_ERROR'});
 await assert.rejects(createPostgresFinalWinnerRefreshRepository({pool:f.pool,identitySecret:secret}).enqueue({...f.target,command}),{code:'EVIDENCE_UNAVAILABLE'});
 await assert.rejects(repo.get({...f.target,principal:{...f.target.principal,organizationId:randomUUID()}}),{code:'NOT_FOUND'});
 await f.company.reviewIdentity({principal:f.target.principal,command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'withdraw'}}});
 await assert.rejects(repo.enqueue({...f.target,command}),{code:'EVIDENCE_UNAVAILABLE'});
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM final_winner_refresh')).rows[0].n,0);
});

test('E identity revocation during network invalidates publish and releases locks for subsequent refresh',async t=>{
 const f=await setup(t);
 const result=await f.collect({fetchImpl:async()=>{await f.company.reviewIdentity({principal:f.target.principal,command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'withdraw during network'}}});return response([winner]);}});
 assert.equal(result.status,'FAILED');assert.equal(result.code,'EVIDENCE_UNAVAILABLE');const row=(await f.pool.query('SELECT * FROM final_winner_run WHERE id=$1',[result.runId])).rows[0];assert.equal(row.status,'FAILED');assert.equal(row.payload,null);assert.equal(row.requests,1);
 let calls=0;const again=await f.collect({fetchImpl:async()=>{calls++;return response([winner]);}});assert.equal(again.status,'FAILED');assert.equal(calls,0);assert.notEqual(again.code,'SYNC_BUSY');
});
test('E missing optional final date records incomplete evidence without publishing winner proof',async t=>{
 const f=await setup(t),result=await f.collect({fetchImpl:async()=>response([{...winner,fnlSucsfDate:''}])});
 assert.equal(result.status,'FAILED');assert.equal(result.code,'FINAL_DATE_MISSING');assert.equal(result.requests,1);
 const row=(await f.pool.query('SELECT status,code,payload,payload_hash FROM final_winner_run WHERE id=$1',[result.runId])).rows[0];
 assert.deepEqual(row,{status:'FAILED',code:'FINAL_DATE_MISSING',payload:null,payload_hash:null});
 assert.equal((await f.pool.query('SELECT state FROM workflow_record WHERE organization_id=$1',[f.target.principal.organizationId])).rows[0].state.status,'SUBMITTED');
 assert.equal((await f.collect()).status,'SUCCEEDED');
});
test('E changed submission cannot publish stale winner context',async t=>{
 const f=await setup(t);const r=await f.collect({fetchImpl:async()=>{await f.send('REOPEN',{reason:'changed submission'});return response([winner]);}});assert.equal(r.status,'FAILED');assert.equal(r.code,'EVIDENCE_UNAVAILABLE');assert.equal((await f.pool.query('SELECT payload FROM final_winner_run WHERE id=$1',[r.runId])).rows[0].payload,null);
});
test('E changed opening content during network and membership downgrade prevent publication',async t=>{
 const f=await setup(t);const result=await f.collect({fetchImpl:async()=>{assert.equal((await syncTenderSupplement({pool:f.pool,tenderId:f.target.tenderId,kind:'opening',serviceKey:'synthetic',fetchImpl:async()=>response([{...opening,progrsDivCdNm:'재입찰'}])})).status,'SUCCEEDED');return response([winner]);}});
 assert.equal(result.code,'EVIDENCE_UNAVAILABLE');assert.equal((await f.pool.query('SELECT payload FROM final_winner_run WHERE id=$1',[result.runId])).rows[0].payload,null);
 const view=await f.scope.get(f.target);await f.scope.execute({...f.target,command:{requestId:randomUUID(),expectedVersion:1,type:'APPROVE',payload:{reason:'new opening reviewed',expectedWorkflowVersion:view.context.workflowVersion,sourceRevision:view.context.sourceRevision,submissionEventId:view.context.submissionEventId,openingRunId:view.context.openingRunId,evidenceId:f.doc.id,bidClsfcNo:'1',rbidNo:'000'}}});
 const role=await f.collect({fetchImpl:async()=>{await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1",[f.target.principal.organizationId]);return response([winner]);}});assert.equal(role.code,'FORBIDDEN');
});
test('E 014 migration rollback/retry and collector lease exclusion preserve history',async t=>{
 const f=await setup(t,{migrationFault:true});let calls=0;
 const held=await f.pool.connect();try{await held.query('SELECT pg_advisory_lock($1)',[73103400]);const r=await f.collect({fetchImpl:async()=>{calls++;return response([winner]);}});assert.equal(r.code,'SYNC_BUSY');assert.equal(calls,0);}finally{await held.query('SELECT pg_advisory_unlock($1)',[73103400]);held.release();}
 const r=await f.collect({fetchImpl:async()=>response([{...winner,bidClsfcNo:'2'},{...winner,bidwinnrBizno:'9876543210'}])});assert.equal(r.status,'SUCCEEDED');
 const payload=(await f.pool.query('SELECT payload FROM final_winner_run WHERE id=$1',[r.runId])).rows[0].payload;assert.equal(payload.totalCount,2);assert.equal(payload.items.length,1);assert.notEqual(payload.items[0].winnerFingerprint,payload.context.identity.fingerprint);assert.doesNotMatch(JSON.stringify(payload),/9876543210/);
});
test('E budgets, current role and key rotation fail closed without uncharged requests',async t=>{
 const f=await setup(t);let calls=0;const fetchImpl=async()=>{calls++;return response([winner]);};
 await f.pool.query("UPDATE ingestion_daily_usage SET used=budget_limit WHERE service='award'");const quota=await f.collect({fetchImpl});assert.equal(quota.code,'DAILY_BUDGET_EXCEEDED');assert.equal(quota.requests,0);assert.equal(calls,0);
 const key=await f.collect({identitySecret:'cd'.repeat(32),fetchImpl});assert.equal(key.code,'EVIDENCE_UNAVAILABLE');assert.equal(calls,0);
 await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1",[f.target.principal.organizationId]);assert.equal((await f.collect({fetchImpl})).code,'FORBIDDEN');assert.equal(calls,0);
});
test('E abandoned RUNNING is interrupted, latest failed refresh retained after older success',async t=>{
 const f=await setup(t),first=await f.collect();assert.equal(first.status,'SUCCEEDED');
 await f.pool.query("INSERT INTO final_winner_run(id,organization_id,actor_id,tender_id,revision_id,context_hash,status) SELECT $1,organization_id,actor_id,tender_id,revision_id,context_hash,'RUNNING' FROM final_winner_run WHERE id=$2",[randomUUID(),first.runId]);
 const failed=await f.collect({fetchImpl:async()=>response([winner,winner])});assert.equal(failed.code,'PAGINATION_INCONSISTENT');
 const rows=(await f.pool.query('SELECT status,payload FROM final_winner_run ORDER BY sequence')).rows;assert.deepEqual(rows.map(r=>r.status),['SUCCEEDED','INTERRUPTED','FAILED']);assert.equal(rows[1].payload,null);assert.equal(rows[2].payload,null);
});
test('E trusted outcomes bind ordinary tender to canonical award and company match; exact replay survives revocation',async t=>{
 for(const business of ['service','goods','construction','foreign'])for(const match of [true,false])await t.test(business+' '+(match?'WIN':'LOSS'),async t=>{
  const f=await setup(t,{business}),source={...winner,bidwinnrBizno:match?number:'9876543210'},awardId=await canonicalAward(f,source);
  assert.equal((await f.collect({fetchImpl:async()=>response([source])})).status,'SUCCEEDED');
  const repo=outcomes(f.pool),type=match?'CONFIRM_WIN':'CONFIRM_LOSS',command=outcomeCommand(type,awardId);
  const status=await repo.outcomeStatus(f.target);assert.equal(status.status,'READY');assert.equal(status.candidate.outcome,match?'WON':'LOST');assert.equal(status.candidate.awardId,awardId);assert.equal(status.workflowVersion,4);assert.equal(status.candidate.rbidNo,'000');assert.equal(status.reason,null);assert.doesNotMatch(JSON.stringify(status),/fingerprint|keyId|payloadHash|0123456789|9876543210/);
  await assert.rejects(repo.execute({...f.target,command:outcomeCommand(match?'CONFIRM_LOSS':'CONFIRM_WIN',awardId)}),{code:'LINK_UNCERTAIN'});
  const saved=await repo.execute({...f.target,command});assert.equal(saved.state.status,match?'WON':'LOST');
  assert.doesNotMatch(JSON.stringify(saved),/fingerprint|keyId|0123456789|9876543210/i);
  const event=(await repo.events(f.target)).find(e=>e.id===saved.auditEventId);assert.equal(event.detail.evidence.outcomeProof.outcome,saved.state.status);assert.equal(event.detail.evidence.award.dbLinkVerified,true);
  assert.doesNotMatch(JSON.stringify(event),/fingerprint|keyId|0123456789|9876543210/i);
  await f.company.reviewIdentity({principal:f.target.principal,command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'later revocation'}}});
  assert.deepEqual(await createPostgresWorkflowRepository({pool:f.pool,outcomeEvidence:'FINAL_WINNER'}).execute({...f.target,command}),saved);
  assert.equal((await repo.events(f.target)).length,4);
  assert.equal((await repo.outcomeStatus(f.target)).reason,'NOT_SUBMITTED');
 });
});
test('E latest failed or empty winner observation blocks older success and missing canonical source blocks confirmation',async t=>{
 const f=await setup(t);assert.equal((await f.collect()).status,'SUCCEEDED');const repo=outcomes(f.pool);
 const first=(await f.pool.query('SELECT payload FROM final_winner_run ORDER BY sequence DESC LIMIT 1')).rows[0].payload,awardId=first.items[0].record.id;
 const execute=()=>repo.execute({...f.target,command:outcomeCommand('CONFIRM_WIN',awardId)});
 await assert.rejects(execute(),{code:'LINK_UNCERTAIN'});await canonicalAward(f);
 assert.equal((await f.collect({fetchImpl:async()=>response([winner,winner])})).status,'FAILED');await assert.rejects(execute(),{code:'EVIDENCE_UNAVAILABLE'});
 assert.equal((await f.collect({fetchImpl:async()=>response([])})).status,'SUCCEEDED');await assert.rejects(execute(),{code:'EVIDENCE_UNAVAILABLE'});
 assert.equal((await repo.outcomeStatus(f.target)).reason,'EVIDENCE_UNAVAILABLE');assert.equal((await repo.outcomeStatus(f.target)).candidate,null);
 assert.equal((await repo.get(f.target)).state.status,'SUBMITTED');assert.equal((await repo.events(f.target)).length,3);
});
test('E outdated or future proof, rotated key, active collector and changed identity block new outcomes',async t=>{
 const f=await setup(t),awardId=await canonicalAward(f);assert.equal((await f.collect()).status,'SUCCEEDED');const repo=outcomes(f.pool),command=outcomeCommand('CONFIRM_WIN',awardId);
 await assert.rejects(createPostgresWorkflowRepository({pool:f.pool,outcomeEvidence:'FINAL_WINNER',identitySecret:'cd'.repeat(32)}).execute({...f.target,command}),{code:'EVIDENCE_UNAVAILABLE'});
 const held=await f.pool.connect();try{await held.query('SELECT pg_advisory_lock($1)',[73103400]);await assert.rejects(repo.execute({...f.target,command}),{code:'EVIDENCE_UNAVAILABLE'});}finally{await held.query('SELECT pg_advisory_unlock($1)',[73103400]);held.release();}
 const row=(await f.pool.query('SELECT * FROM final_winner_run ORDER BY sequence DESC LIMIT 1')).rows[0],dbAt=(await f.pool.query('SELECT clock_timestamp() at')).rows[0].at;
 for(const [offset,code] of [[-16*60000,'EVIDENCE_UNAVAILABLE'],[60000,'STATE_INVALID']]){
  const p=structuredClone(row.payload),date=new Date(dbAt.getTime()+offset).toISOString();p.observedAt=date;p.completedAt=date;p.items[0].record.collectedAt=date;
  await f.pool.query("INSERT INTO final_winner_run(id,organization_id,actor_id,tender_id,revision_id,context_hash,status,started_at,completed_at,requests,payload,payload_hash) VALUES($1,$2,$3,$4,$5,$6,'SUCCEEDED',$7,$7,1,$8,$9)",[randomUUID(),row.organization_id,row.actor_id,row.tender_id,row.revision_id,row.context_hash,date,p,winnerHash(p)]);
  await assert.rejects(repo.execute({...f.target,command}),{code});
 }
 assert.equal((await f.collect()).status,'SUCCEEDED');
 await f.company.reviewIdentity({principal:f.target.principal,command:{requestId:randomUUID(),expectedVersion:1,action:'APPROVE',payload:{businessRegistrationNumber:number,evidenceId:f.doc.id,reason:'new approval version',validUntil:'2027-09-09T00:00:00.000Z',acknowledged:true}}});
 await assert.rejects(repo.execute({...f.target,command}),{code:'STALE_SOURCE'});assert.equal((await repo.get(f.target)).state.status,'SUBMITTED');
});
