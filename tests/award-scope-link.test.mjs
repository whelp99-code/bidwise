import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkflowRepository} from '../src/server/db/postgres-workflow.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
const target={host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test'};
const organizationId='11111111-1111-4111-8111-111111111111',actorId='44444444-4444-4444-8444-444444444444',principal={organizationId,actorId};
const observed='2026-09-09T00:00:00.000Z';
const base={bidNtceNo:'TEST-LINK',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'0',bidNtceNm:'합성 공고',rgstDt:'2026-09-01 09:00:00'};
async function setup(t,tenderPatch={},awardPatch={}){
 assert.equal(process.env.PGTEST_HOST,target.host);assert.equal(process.env.PGTEST_PORT,String(target.port));assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,target.database);
 const pool=new Pool({...target,max:2});t.after(()=>pool.end());const g=await pool.connect();
 try{let peers=[];for(let i=0;i<100;i++){peers=(await g.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[]);await g.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{g.release();}
 const live=createPostgresLiveRepository({pool});await live.migrate();
 const items=[['t','tender-service',{...base,...tenderPatch}],['a','award-service',{...base,fnlSucsfDate:'2026-09-08',...awardPatch}]].map(([name,operationId,raw])=>({name,operationId,raw,record:normalizeLiveItem(raw,{operationId,fetchedAt:observed})}));
 await live.importState({version:1,sourceRecords:items.map(x=>({id:x.name,operationId:x.operationId,raw:x.raw,firstObservedAt:observed,lastObservedAt:observed,redaction:'ALLOWLIST_V1'})),current:{tenders:{[items[0].record.id]:items[0].record},awards:{[items[1].record.id]:items[1].record},contracts:{}},revisions:items.map(x=>({id:`rev-${x.name}`,entityId:x.record.id,sourceRecordId:x.name,payloadHash:x.record.payloadHash,noticeOrd:x.record.noticeOrd,revisionTime:x.record.revisionTime,disposition:'CURRENT',record:x.record})),checkpoints:{},fetches:[]});
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'test','Test')",[organizationId]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Reviewer',true)",[organizationId,actorId]);
 let verified=false,calls=0;
 const tenderId=items[0].record.id,awardId=items[1].record.id;
 const repo=createPostgresWorkflowRepository({pool,now:()=>new Date(observed),evidenceProvider:async({revisionId})=>{calls++;return {revisionId,eligibility:'PASS',award:{status:verified?'VERIFIED':'UNKNOWN',awardId:verified?awardId:null},cancel:{status:'UNKNOWN',sourceRecordId:null}};}});
 const command=(type,payload,expectedVersion)=>({type,payload,expectedVersion,requestId:randomUUID()});
 let saved=await repo.execute({principal,tenderId,command:command('START_REVIEW',{},1)});
 saved=await repo.execute({principal,tenderId,command:command('APPROVE_PARTICIPATION',{reason:'synthetic trusted provider',assigneeId:actorId},saved.state.version)});
 saved=await repo.execute({principal,tenderId,command:command('MARK_SUBMITTED',{submittedAt:observed},saved.state.version)});
 verified=true;
 return {pool,repo,tenderId,awardId,command,saved,calls:()=>calls};
}
test('canonical exact composite permits trusted-provider WIN and source-backed LOSS, preserving audit and replay',async t=>{
 for(const type of ['CONFIRM_WIN','CONFIRM_LOSS'])await t.test(type,async t=>{
  const f=await setup(t),cmd=f.command(type,{awardId:f.awardId,reason:'synthetic independently verified identity'},f.saved.state.version);
  const result=await f.repo.execute({principal,tenderId:f.tenderId,command:cmd});assert.equal(result.state.status,type==='CONFIRM_WIN'?'WON':'LOST');
  const e=(await f.repo.events({principal,tenderId:f.tenderId})).find(e=>e.id===result.auditEventId);assert.equal(e.detail.evidence.award.dbLinkVerified,true);assert.equal(e.detail.evidence.award.awardRevisionId,'rev-a');assert.equal(e.detail.evidence.revisionId,'rev-t');
  const before=f.calls();assert.deepEqual(await f.repo.execute({principal,tenderId:f.tenderId,command:cmd}),result);assert.equal(f.calls(),before);
 });
});
test('missing, mismatched or lookalike scope never writes result or audit',async t=>{
 const cases=[['other-class',{}, {bidClsfcNo:'2'}],['other-rebid',{}, {rbidNo:'1'}],['other-order',{}, {bidNtceOrd:'1'}],['other-notice',{}, {bidNtceNo:'TEST-OTHER'}],['missing-tender-rebid',{rbidNo:null},{}],['missing-award-class',{}, {bidClsfcNo:null}],['padded-order',{}, {bidNtceOrd:'001 '}],['zero-padding',{}, {bidClsfcNo:'01'}],['blank-rebid',{}, {rbidNo:''}]];
 for(const [name,tp,ap] of cases)await t.test(name,async t=>{
  const f=await setup(t,tp,ap),before=await f.repo.events({principal,tenderId:f.tenderId});
  for(const type of ['CONFIRM_WIN','CONFIRM_LOSS'])await assert.rejects(f.repo.execute({principal,tenderId:f.tenderId,command:f.command(type,{awardId:f.awardId,reason:'must reject'},f.saved.state.version)}),{code:'LINK_UNCERTAIN'});
  assert.deepEqual((await f.repo.get({principal,tenderId:f.tenderId})).state,f.saved.state);assert.deepEqual(await f.repo.events({principal,tenderId:f.tenderId}),before);
 });
});
test('canonical source corruption and either-side conflicts invalidate structural verification',async t=>{
 for(const side of ['tender','award'])await t.test(side,async t=>{
  const f=await setup(t),sourceId=side==='tender'?'t':'a';
  await f.pool.query("UPDATE source_record SET raw=jsonb_set(raw,'{bidNtceNm}','\"tampered\"') WHERE id=$1",[sourceId]);
  const apply=()=>f.repo.execute({principal,tenderId:f.tenderId,command:f.command('CONFIRM_WIN',{awardId:f.awardId,reason:'must reject'},f.saved.state.version)});
  await assert.rejects(apply(),{code:'STATE_INVALID'});
  await f.pool.query(`UPDATE source_record SET raw=(SELECT record->'raw' FROM ${side}_revision WHERE source_record_id=$1 LIMIT 1) WHERE id=$1`,[sourceId]);
  await f.pool.query(`INSERT INTO ${side}_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) SELECT 'conflict',entity_id,source_record_id,'different',notice_ord,revision_time,'CONFLICT',record FROM ${side}_revision WHERE source_record_id=$1`,[sourceId]);
  await assert.rejects(apply(),{code:'LINK_UNCERTAIN'});assert.equal((await f.repo.get({principal,tenderId:f.tenderId})).state.status,'SUBMITTED');
 });
});
test('all composite identity fields reject type coercion during live sanitization',()=>{
 for(const name of ['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo'])for(const value of [1,true,{},[]])assert.throws(()=>sanitizeLiveItem({...base,[name]:value},{serviceKey:'synthetic-key'}),{code:'NORMALIZATION_FAILED'});
 const safe=sanitizeLiveItem({...base,bidwinnrBizno:'1234567890',bidwinnrNm:'private-company'},{serviceKey:'synthetic-key'});assert.equal(safe.bidNtceOrd,'001');assert.ok(!Object.hasOwn(safe,'bidwinnrBizno'));assert.ok(!Object.hasOwn(safe,'bidwinnrNm'));
});
test('conflict committed while an award entity lock is awaited is rechecked before result write',async t=>{
 const f=await setup(t),holder=await f.pool.connect();let running;
 try{
  await holder.query('BEGIN');await holder.query('SELECT id FROM award WHERE id=$1 FOR UPDATE',[f.awardId]);
  const holderPid=(await holder.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  running=f.repo.execute({principal,tenderId:f.tenderId,command:f.command('CONFIRM_WIN',{awardId:f.awardId,reason:'race'},f.saved.state.version)}).then(value=>({value}),error=>({error}));
  let waiting=false;
  for(let i=0;i<100;i++){await holder.query('SELECT pg_stat_clear_snapshot()');waiting=(await holder.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) waiting',[holderPid])).rows[0].waiting;if(waiting)break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(waiting,true,'observed real lock wait');
  await holder.query("INSERT INTO award_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) SELECT 'race-conflict',entity_id,source_record_id,'different',notice_ord,revision_time,'CONFLICT',record FROM award_revision WHERE id='rev-a'");
  await holder.query('COMMIT');const result=await running;assert.equal(result.error?.code,'LINK_UNCERTAIN');
  assert.equal((await f.repo.get({principal,tenderId:f.tenderId})).state.status,'SUBMITTED');assert.equal((await f.repo.events({principal,tenderId:f.tenderId})).length,3);
 }finally{await holder.query('ROLLBACK');holder.release();await running;}
});
