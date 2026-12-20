import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {validateSubmissionScopeCommand} from '../src/domain/submission-scope.mjs';
import {createPostgresSubmissionScopeRepository} from '../src/server/db/postgres-submission-scope.mjs';
import {createPostgresCompanyProfileRepository} from '../src/server/db/postgres-company-profile.mjs';
import {createPostgresWorkflowRepository} from '../src/server/db/postgres-workflow.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {syncTenderSupplement} from '../src/server/ingestion/postgres-supplement.mjs';
import {setSchedulerPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'33333333-3333-4333-8333-333333333333'};
const item={bidNtceNo:'SCOPE-1',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
const raw={bidNtceNo:item.bidNtceNo,bidNtceOrd:item.bidNtceOrd,bidNtceNm:'합성 제출 승인',rgstDt:'2026-09-09 09:00:00'};
const now=()=>new Date('2026-09-09T00:00:00.000Z');
const page=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,pageNo:1,numOfRows:100,totalCount:items.length}}}));
const command=()=>({requestId:randomUUID(),expectedVersion:0,type:'APPROVE',payload:{reason:'제출 영수증 대조',expectedWorkflowVersion:4,sourceRevision:'b'.repeat(64),submissionEventId:randomUUID(),openingRunId:randomUUID(),evidenceId:randomUUID(),bidClsfcNo:'1',rbidNo:'000'}});
test('submission command preserves exact strings, detaches and rejects caller authority/hidden fields',()=>{
 const c=command(),out=validateSubmissionScopeCommand(c);c.payload.rbidNo='1';assert.equal(out.payload.rbidNo,'000');
 for(const mutate of [c=>c.payload.rbidNo=0,c=>c.payload.bidClsfcNo=' 1',c=>c.verified=true,c=>c.payload.companyIdentity='VERIFIED',c=>c.expectedVersion=-1,c=>c.payload.expectedWorkflowVersion=0,c=>c.payload.evidenceId='no',c=>Object.defineProperty(c.payload,'reason',{get(){throw Error('getter invoked');},enumerable:true}),c=>Object.defineProperty(c,'hidden',{value:'secret'})]){
  const c=command();mutate(c);assert.throws(()=>validateSubmissionScopeCommand(c),{code:'VALIDATION_ERROR'});
 }
 assert.deepEqual(validateSubmissionScopeCommand({requestId:randomUUID(),expectedVersion:1,type:'REVOKE',payload:{reason:'철회'}}).payload,{reason:'철회'});
});
async function setup(t,business='service'){
 assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');assert.equal(process.env.PGTEST_PORT,'55437');assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
 const pool=new Pool({host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max:3});t.after(()=>pool.end());
 const db=await pool.connect();try{let peers=[];for(let i=0;i<100;i++){peers=(await db.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[]);await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{db.release();}
 const live=createPostgresLiveRepository({pool});await live.migrate();await live.migrate();
 const sync=extra=>syncPostgres({pool,operationId:'tender-'+business,serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},now,maxRequests:1,dailyLimit:100,fetchImpl:async()=>page([raw]),...extra});
 assert.equal((await sync()).status,'SUCCEEDED');const tenderId=(await pool.query('SELECT id FROM tender')).rows[0].id;
 await setSchedulerPolicy({pool,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}},now});
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'scope','Scope')",[principal.organizationId]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Admin',true)",[principal.organizationId,principal.actorId]);
 const repo=createPostgresSubmissionScopeRepository({pool}),company=createPostgresCompanyProfileRepository({pool}),workflow=createPostgresWorkflowRepository({pool,participationEvidence:'WORKSPACE_RULES'});
 const target={principal,tenderId},get=()=>repo.get(target);
 const send=async(type,payload={})=>workflow.execute({...target,command:{requestId:randomUUID(),expectedVersion:(await get()).context.workflowVersion,type,payload}});
 const collect=extra=>syncTenderSupplement({pool,tenderId,kind:'opening',serviceKey:'synthetic-key',now,fetchImpl:async()=>page([item]),...extra});
 const document=await company.registerEvidence({principal,command:{requestId:randomUUID(),sourceLabel:'synthetic receipt',contentText:'PRIVATE_SUBMISSION_CONTENT',rightsConfirmed:true}});
 const submit=async()=>{await send('START_REVIEW');await send('APPROVE_PARTICIPATION',{reason:'reviewed',assigneeId:principal.actorId,acknowledgeUnknown:true});return send('MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'});};
 const approval=async()=>{const view=await get();return{...command(),expectedVersion:view.recorded?.version??0,payload:{...command().payload,expectedWorkflowVersion:view.context.workflowVersion,sourceRevision:view.context.sourceRevision,submissionEventId:view.context.submissionEventId,openingRunId:view.context.openingRunId,evidenceId:document.id}};};
 const execute=c=>repo.execute({...target,command:c});
 return{pool,repo,target,get,send,submit,collect,approval,execute,sync,document};
}
test('E approval and revocation are immutable, exact, authorized and replay does not resurrect approval',async t=>{
 const f=await setup(t);assert.equal((await f.get()).effectiveStatus,'NOT_RECORDED');await f.submit();assert.equal((await f.collect()).status,'SUCCEEDED');
 const c=await f.approval();
 await assert.rejects(f.execute({...c,payload:{...c.payload,rbidNo:'0'}}),{code:'LINK_UNCERTAIN'});
 await assert.rejects(f.execute({...c,payload:{...c.payload,evidenceId:randomUUID()}}),{code:'EVIDENCE_UNAVAILABLE'});
 await assert.rejects(f.execute({...c,payload:{...c.payload,expectedWorkflowVersion:1}}),{code:'STALE_VERSION'});
 const approved=await f.execute(c);assert.equal(approved.effectiveStatus,'APPROVED');assert.equal(approved.recorded.version,1);
 await f.send('SET_FAVORITE',{favorite:true});assert.equal((await f.get()).effectiveStatus,'APPROVED');
 assert.equal((await f.execute(c)).replayed,true);
 await assert.rejects(f.execute({...c,payload:{...c.payload,reason:'changed'}}),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(f.pool.query('UPDATE submission_scope_revision SET version=2'));
 await assert.rejects(f.pool.query('DELETE FROM submission_scope_revision'));
 await assert.rejects(f.pool.query('TRUNCATE submission_scope_revision'));
 const revoke={requestId:randomUUID(),expectedVersion:1,type:'REVOKE',payload:{reason:'withdraw'}};
 assert.equal((await f.execute(revoke)).effectiveStatus,'REVOKED');
 const replay=await f.execute(c);assert.equal(replay.recorded.status,'APPROVED');assert.equal(replay.effectiveStatus,'REVOKED');
 assert.equal((await createPostgresSubmissionScopeRepository({pool:f.pool}).get(f.target)).effectiveStatus,'REVOKED');
 await f.pool.query("UPDATE workflow_member SET role='Viewer'");assert.equal((await f.get()).recorded.reason,null);assert.doesNotMatch(JSON.stringify(await f.get()),/PRIVATE_SUBMISSION_CONTENT/);
 await assert.rejects(f.execute(c),{code:'FORBIDDEN'});
 await f.pool.query('UPDATE workflow_member SET active=false');await assert.rejects(f.get(),{code:'NOT_FOUND'});
});
test('E additional business scope approvals preserve audit on reobservation without bypassing company identity',async t=>{
 for(const business of ['goods','construction','foreign'])await t.test(business,async t=>{
  const f=await setup(t,business);await f.submit();assert.equal((await f.collect()).status,'SUCCEEDED');await f.execute(await f.approval());const before=await f.get();
  await f.collect();const after=await f.get();assert.equal(after.effectiveStatus,'APPROVED');assert.deepEqual(after.recorded,before.recorded);assert.notEqual(after.context.openingRunId,before.context.openingRunId);assert.equal(after.context.openingSnapshotId,before.recorded.snapshotId);
  await assert.rejects(f.repo.withOutcomeContext(f.target,{},async()=>assert.fail('unconfigured company identity callback')),{code:'EVIDENCE_UNAVAILABLE'});
  await f.collect({fetchImpl:async()=>page([{...item,rbidNo:'001'}])});assert.equal((await f.get()).effectiveStatus,'STALE_OPENING');
 });
});
test('E resubmission with identical timestamp invalidates the previous event binding; foreign evidence rejected',async t=>{
 const f=await setup(t);await f.submit();await f.collect();const c=await f.approval();await f.execute(c);
 await f.send('REOPEN',{reason:'resubmit'});assert.equal((await f.get()).effectiveStatus,'STALE_SUBMISSION');
 await f.send('APPROVE_PARTICIPATION',{reason:'reviewed',assigneeId:principal.actorId,acknowledgeUnknown:true});await f.send('MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'});
 const view=await f.get();assert.equal(view.effectiveStatus,'STALE_SUBMISSION');assert.notEqual(view.context.submissionEventId,c.payload.submissionEventId);
 await assert.rejects(f.execute({...await f.approval(),payload:{...(await f.approval()).payload,submissionEventId:c.payload.submissionEventId}}),{code:'INVALID_TRANSITION'});
 const other={organizationId:randomUUID(),actorId:randomUUID()};await f.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'other','Other')",[other.organizationId]);await f.pool.query("INSERT INTO workflow_member VALUES($1,$2,'Reviewer',true)",[other.organizationId,other.actorId]);
 const doc=await createPostgresCompanyProfileRepository({pool:f.pool}).registerEvidence({principal:other,command:{requestId:randomUUID(),sourceLabel:'other',contentText:'FOREIGN_PRIVATE',rightsConfirmed:true}});
 const next=await f.approval();await assert.rejects(f.execute({...next,payload:{...next.payload,evidenceId:doc.id}}),{code:'EVIDENCE_UNAVAILABLE'});
 assert.equal((await f.execute(next)).effectiveStatus,'APPROVED');
 assert.equal((await f.repo.get({principal:other,tenderId:f.target.tenderId})).recorded,null);
});
test('E identical reobservation preserves audit approval, changed content and source invalidate it',async t=>{
 const f=await setup(t);await f.submit();await f.collect();const c=await f.approval();await f.execute(c);
 const original=await f.get();await f.collect();const refreshed=await f.get();assert.equal(refreshed.effectiveStatus,'APPROVED');assert.equal((await f.execute(c)).effectiveStatus,'APPROVED');
 assert.notEqual(refreshed.context.openingRunId,original.context.openingRunId);assert.equal(refreshed.context.openingSnapshotId,original.recorded.snapshotId);assert.deepEqual(refreshed.recorded,original.recorded);
 assert.equal((await createPostgresSubmissionScopeRepository({pool:f.pool}).get(f.target)).effectiveStatus,'APPROVED');
 await assert.rejects(f.execute({...c,requestId:randomUUID(),expectedVersion:1}),{code:'STALE_SOURCE'});
 await f.collect({fetchImpl:async()=>page([{...item,progrsDivCdNm:'재입찰'}])});assert.equal((await f.get()).effectiveStatus,'STALE_OPENING');assert.notEqual((await f.get()).context.openingSnapshotId,original.recorded.snapshotId);
 const next=await f.approval();await f.execute(next);
 await f.collect({fetchImpl:async()=>new Response('fail',{status:503})});assert.equal((await f.get()).effectiveStatus,'STALE_OPENING');
 await assert.rejects(f.execute(await f.approval()),{code:'STALE_SOURCE'});
 assert.equal((await f.sync({fetchImpl:async()=>page([{...raw,chgDt:'2026-09-09 10:00:00',bidNtceNm:'수정 공고'}])})).status,'SUCCEEDED');
 assert.equal((await f.get()).effectiveStatus,'STALE_SOURCE');
 assert.equal((await f.execute({requestId:randomUUID(),expectedVersion:2,type:'REVOKE',payload:{reason:'source advanced'}})).effectiveStatus,'REVOKED');
});
test('E current failed, interrupted, running and empty observations cannot reuse an old success',async t=>{
 const f=await setup(t);await f.submit();await f.collect();await f.execute(await f.approval());const original=await f.get();
 for(const mode of ['failed','interrupted','running','empty','other-order']){
  assert.equal((await f.collect()).status,'SUCCEEDED');assert.equal((await f.get()).effectiveStatus,'APPROVED');
  if(mode==='running'||mode==='interrupted'){
   const id=randomUUID();await f.pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,'opening','RUNNING',clock_timestamp())",[id,f.target.tenderId,original.context.sourceRevision]);
   if(mode==='interrupted')await f.pool.query("UPDATE tender_supplement_run SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=clock_timestamp() WHERE id=$1",[id]);
  }else await f.collect({fetchImpl:async()=>mode==='failed'?new Response('fail',{status:503}):page(mode==='empty'?[]:[item,{...item,bidNtceOrd:'002'}])});
  const current=await f.get();assert.equal(current.effectiveStatus,'STALE_OPENING',mode);assert.deepEqual(current.recorded,original.recorded);
  if(mode!=='other-order'){assert.equal(current.context.openingSnapshotId,null);assert.deepEqual(current.context.scopes,[]);}
  else assert.notEqual(current.context.openingSnapshotId,original.recorded.snapshotId);
  // A synthetic active run is closed before another collector is started.
  if(mode==='running')await f.pool.query("UPDATE tender_supplement_run SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=clock_timestamp() WHERE status='RUNNING'");
 }
});
test('E collector exclusion, concurrent CAS and conflict prevent approval',async t=>{
 const f=await setup(t);await f.submit();await f.collect();const c=await f.approval();
 const lock=await f.pool.connect();try{
  await lock.query('SELECT pg_advisory_lock($1)',[73103300]);
  await assert.rejects(f.execute(c),{code:'EVIDENCE_UNAVAILABLE'});
  await lock.query('SELECT pg_advisory_unlock($1)',[73103300]);
 }finally{lock.release();}
 const results=await Promise.allSettled([f.execute(c),f.execute({...c,requestId:randomUUID()})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'STALE_VERSION');
 await f.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'scope-conflict',entity_id,source_record_id,'different',notice_ord,'CONFLICT',record FROM tender_revision WHERE id=$1",[c.payload.sourceRevision]);
 assert.equal((await f.get()).effectiveStatus,'STALE_SOURCE');await assert.rejects(f.execute(await f.approval()),{code:'STALE_SOURCE'});
});
test('E workflow REOPEN committed during approval lock wait is re-read, not approved from stale state',async t=>{
 const f=await setup(t);await f.submit();await f.collect();const c=await f.approval();
 let signal,release;const updated=new Promise(r=>signal=r),gate=new Promise(r=>release=r);
 const proxy={connect:async()=>{
  const client=await f.pool.connect();return{on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...a)=>{
   const result=await client.query(...a),sql=typeof a[0]==='string'?a[0]:a[0].text;
   if(sql.startsWith('UPDATE workflow_record SET')){signal();await gate;}return result;
  }};
 }};
 const workflow=createPostgresWorkflowRepository({pool:proxy,participationEvidence:'WORKSPACE_RULES'});
 const reopening=workflow.execute({...f.target,command:{requestId:randomUUID(),expectedVersion:c.payload.expectedWorkflowVersion,type:'REOPEN',payload:{reason:'reopen while approval waits'}}});
 await updated;const approving=f.execute(c);const rejected=assert.rejects(approving,{code:'STALE_VERSION'});
 try{
  let waiting=false;for(let i=0;i<50;i++){
   waiting=(await f.pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT version,state FROM workflow_record%') yes")).rows[0].yes;
   if(waiting)break;await new Promise(r=>setTimeout(r,10));
  }assert.equal(waiting,true);
 }finally{release();}
 await reopening;await rejected;assert.equal((await f.get()).recorded,null);assert.equal((await f.get()).context.submissionEventId,null);
});
test('E GET explicitly describes its RR observation when collection commits during the read',async t=>{
 const f=await setup(t);await f.submit();await f.collect();const c=await f.approval();await f.execute(c);
 let signal,release;const observed=new Promise(r=>signal=r),gate=new Promise(r=>release=r);
 const proxy={connect:async()=>{
  const client=await f.pool.connect();return{on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...a)=>{
   const result=await client.query(...a),sql=typeof a[0]==='string'?a[0]:a[0].text;
   if(sql==='SELECT clock_timestamp() as_of'){signal();await gate;}return result;
  }};
 }};
 const reading=createPostgresSubmissionScopeRepository({pool:proxy}).get(f.target);await observed;
 let barrier;try{barrier=(await f.pool.query('SELECT clock_timestamp() at')).rows[0].at;assert.equal((await f.collect()).status,'SUCCEEDED');}finally{release();}
 const old=await reading;assert.equal(old.observation,'TRANSACTION_SNAPSHOT');assert.equal(old.effectiveStatus,'APPROVED');assert.equal(old.context.openingRunId,c.payload.openingRunId);assert.ok(Date.parse(old.asOf)<=barrier.getTime());
 const fresh=await f.get();assert.equal(fresh.effectiveStatus,'APPROVED');assert.notEqual(fresh.context.openingRunId,old.context.openingRunId);assert.equal(fresh.context.openingSnapshotId,old.recorded.snapshotId);assert.deepEqual(fresh.recorded,old.recorded);assert.ok(Date.parse(fresh.asOf)>=barrier.getTime());
});
