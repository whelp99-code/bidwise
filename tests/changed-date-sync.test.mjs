import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { syncPostgres } from '../src/server/ingestion/postgres-sync.mjs';
import { fetchLivePage, createRequestBudget } from '../src/server/ingestion/live-client.mjs';
import { runIngestionTick, setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';
const target={host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test'};
const window={start:'202609090000',end:'202609090100'},now=()=>new Date('2026-09-09T00:00:00.000Z');
const raw=(n,extra={})=>({bidNtceNo:`TEST-${n}`,bidNtceOrd:'001',bidNtceNm:'합성 공고',rgstDt:'2026-08-01 09:00:00',ntceKindNm:'등록공고',...extra});
const response=(items,p=1,total=items.length,rows=2)=>({ok:true,status:200,json:async()=>({response:{header:{resultCode:'00'},body:{pageNo:p,numOfRows:rows,totalCount:total,items}}})});
async function setup(t){
 assert.equal(process.env.PGTEST_HOST,target.host);assert.equal(process.env.PGTEST_PORT,String(target.port));assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,target.database);
 const pool=new Pool({...target,max:1});t.after(()=>pool.end());
 const g=await pool.connect();try{
  assert.equal((await g.query('SELECT current_database() db')).rows[0].db,target.database);
  let peers=[];for(let i=0;i<100;i++){peers=(await g.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}
  assert.deepEqual(peers,[]);await g.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
 }finally{g.release();}
 await createPostgresLiveRepository({pool}).migrate();return pool;
}
const config=pool=>({pool,operationId:'tender-service',serviceKey:'synthetic-key',window,rows:2,maxRequests:20,dailyLimit:100,now,dateBasis:'REGISTERED_AND_CHANGED',retryDelayMs:0});
test('interrupted recovery preserves dual query lineage and historical unknowns',async t=>{
 const pool=await setup(t),dual=randomUUID(),historical=randomUUID();
 for(const [id,basis] of [[dual,[1,3]],[historical,null]]){
  await pool.query("INSERT INTO ingestion_run(id,operation_id,window_start,window_end,status,started_at,heartbeat_at,query_divisions) VALUES($1,'tender-service',$2,$3,'RUNNING',$4,$4,$5)",[id,window.start,window.end,new Date('2026-09-08T23:00:00Z'),basis]);
  await assert.rejects(pool.query('UPDATE ingestion_run SET query_divisions=ARRAY[3]::smallint[] WHERE id=$1',[id]),{code:'23514'});
  const result=await syncPostgres({...config(pool),fetchImpl:async()=>response([])});assert.equal(result.status,'SUCCEEDED');
 }
 const logs=(await pool.query("SELECT record FROM source_fetch WHERE record->>'code'='RUN_INTERRUPTED'")).rows.map(r=>r.record);
 assert.equal(logs.length,2);assert.ok(logs.some(r=>JSON.stringify(r.queryDivisions)==='[1,3]'));assert.ok(logs.some(r=>Object.hasOwn(r,'queryDivisions')&&r.queryDivisions===null));
 assert.equal((await pool.query("SELECT count(*) n FROM ingestion_run WHERE status='INTERRUPTED'")).rows[0].n,'2');
 assert.deepEqual((await pool.query("SELECT query_divisions FROM ingestion_run WHERE status='SUCCEEDED'")).rows[0].query_divisions,[1,3]);
 const registered=await syncPostgres({...config(pool),dateBasis:'REGISTERED',fetchImpl:async()=>response([])});assert.equal(registered.status,'SUCCEEDED');
 assert.equal((await pool.query("SELECT count(*) n FROM ingestion_run WHERE query_divisions=ARRAY[1]::smallint[]")).rows[0].n,'1');
});
test('changed-date requests use official division 3 only for supported domestic endpoints',async()=>{
 for(const operationId of ['tender-service','tender-goods','tender-construction']){
  let url;await fetchLivePage({operationId,serviceKey:'synthetic-key',window,pageNo:1,rows:2,budget:createRequestBudget(2),dateBasis:'CHANGED',fetchImpl:async u=>{url=u;return response([]);}});assert.equal(url.searchParams.get('inqryDiv'),'3');
 }
 for(const operationId of ['award-service','contract-service','tender-foreign'])await assert.rejects(fetchLivePage({operationId,serviceKey:'synthetic-key',window,pageNo:1,rows:2,budget:createRequestBudget(2),dateBasis:'CHANGED',fetchImpl:()=>assert.fail('no request')}),{code:'INVALID_INPUT'});
 await assert.rejects(fetchLivePage({operationId:'tender-service',serviceKey:'synthetic-key',window,pageNo:1,rows:2,budget:createRequestBudget(2),dateBasis:3,fetchImpl:()=>assert.fail('no request')}),{code:'INVALID_INPUT'});
});
test('dual stream imports old registration changed today, deduplicates overlap and commits one checkpoint',async t=>{
 const pool=await setup(t),calls=[];
 const a=raw(1),b=raw(2),cancel=raw(1,{chgDt:'2026-09-09 00:30:00',ntceKindNm:'취소공고'});
 const result=await syncPostgres({...config(pool),fetchImpl:async u=>{const d=u.searchParams.get('inqryDiv'),p=+u.searchParams.get('pageNo');calls.push([d,p]);return d==='1'?response([a,b]):p===1?response([b,cancel],1,3):response([raw(3)],2,3);}});
 assert.equal(result.status,'SUCCEEDED');assert.deepEqual(calls,[['1',1],['3',1],['3',2]]);assert.equal(result.requests,3);assert.equal(result.received,5);assert.equal(result.inserted,3);assert.equal(result.revisionsAdded,4);
 assert.equal((await pool.query("SELECT record->'raw'->>'ntceKindNm' kind FROM tender WHERE notice_no='TEST-1'")).rows[0].kind,'취소공고');
 assert.equal((await pool.query('SELECT count(*) n FROM source_record')).rows[0].n,'4');assert.equal((await pool.query('SELECT window_end FROM ingestion_checkpoint')).rows[0].window_end,window.end);
 const log=(await pool.query('SELECT record FROM source_fetch')).rows[0].record;assert.deepEqual(log.queryDivisions,[1,3]);assert.equal(log.requests,3);
});
test('second-stream failure and shared budget never publish partial first stream',async t=>{
 const pool=await setup(t);
 for(const mode of ['budget','bad-page','portal']){
  const before=(await pool.query('SELECT count(*) n FROM tender')).rows[0].n;
  const r=await syncPostgres({...config(pool),maxRequests:mode==='budget'?1:20,fetchImpl:async u=>u.searchParams.get('inqryDiv')==='1'?response([raw(mode)]):mode==='bad-page'?response([],2):({ok:true,status:200,json:async()=>({response:{header:{resultCode:'30'}}})})});
  assert.equal(r.status,'FAILED');assert.equal(r.code,mode==='budget'?'REQUEST_BUDGET_EXCEEDED':mode==='bad-page'?'MALFORMED_RESPONSE':'PORTAL_ERROR');
  assert.equal((await pool.query('SELECT count(*) n FROM tender')).rows[0].n,before);assert.equal((await pool.query('SELECT count(*) n FROM ingestion_checkpoint')).rows[0].n,'0');
 }
 const retry=await syncPostgres({...config(pool),fetchImpl:async()=>response([raw('retry')])});assert.equal(retry.status,'SUCCEEDED');assert.equal(retry.received,2);assert.equal(retry.inserted,1);assert.equal(retry.revisionsAdded,1);
});
test('scheduler production path requests both date streams before marking domestic job succeeded',async t=>{
 const pool=await setup(t);await setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id<>'tender-service'");
 const id=randomUUID();await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,'tender-service','incremental',$2,$3,'once','PENDING',$4)",[id,window.start,window.end,now()]);
 const calls=[];const result=await runIngestionTick({pool,serviceKey:'synthetic-key',mode:'incremental',rows:2,maxRequests:2,now,fetchImpl:async u=>{calls.push(u.searchParams.get('inqryDiv'));return response([]);}});
 assert.deepEqual(calls,['1','3']);assert.equal(result.requests,2);assert.equal(result.jobs[0].status,'SUCCEEDED');assert.equal((await pool.query('SELECT status FROM ingestion_job WHERE id=$1',[id])).rows[0].status,'SUCCEEDED');
});
test('dual scheduler defers one remaining request without consuming it or declaring a dense window',async t=>{
 const pool=await setup(t);await setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id<>'tender-service'");
 const id=randomUUID();await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,'tender-service','incremental',$2,$3,'once','PENDING',$4)",[id,window.start,window.end,now()]);
 const r=await runIngestionTick({pool,serviceKey:'synthetic-key',maxRequests:1,now,fetchImpl:()=>assert.fail('must reserve both empty streams')});
 assert.equal(r.requests,0);assert.notEqual(r.code,'QUOTA_EXHAUSTED');assert.deepEqual((await pool.query('SELECT status,code FROM ingestion_job WHERE id=$1',[id])).rows[0],{status:'RETRY',code:'RETRY_SCHEDULED'});assert.equal((await pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-service'")).rows[0].paused_reason,null);
});
test('combined full-budget exhaustion splits without publishing the registration stream',async t=>{
 const pool=await setup(t);await setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id<>'tender-service'");
 const id=randomUUID();await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,'tender-service','incremental',$2,$3,'once','PENDING',$4)",[id,window.start,window.end,now()]);
 const calls=[];await runIngestionTick({pool,serviceKey:'synthetic-key',rows:2,maxRequests:2,now,fetchImpl:async u=>{calls.push(u.searchParams.get('inqryDiv'));return u.searchParams.get('inqryDiv')==='1'?response([raw(1)]):response([raw(2),raw(3)],1,3);}});
 assert.deepEqual(calls,['1','3']);assert.equal((await pool.query('SELECT status FROM ingestion_job WHERE id=$1',[id])).rows[0].status,'SPLIT');assert.equal((await pool.query('SELECT count(*) n FROM tender')).rows[0].n,'0');assert.equal((await pool.query('SELECT count(*) n FROM ingestion_checkpoint')).rows[0].n,'0');
});
