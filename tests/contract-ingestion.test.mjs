import test from 'node:test';
import {releaseHolderAndClose} from './helpers/scheduler-test-lifecycle.mjs';
import {createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {readdir,readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID,createHash} from 'node:crypto';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {CONTRACT_CONTRACTS} from '../src/server/ingestion/contract-contract.mjs';
import {LIVE_OPERATION_IDS} from '../src/server/ingestion/live-client.mjs';
import {runIngestionTick,setSchedulerPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
import {runIngestionWorker,readSchedulerStatus} from '../src/server/ingestion/ingestion-worker.mjs';
import {readWorkspaceSourceHealth} from '../src/server/db/postgres-source-health.mjs';
const operations=['contract-goods','contract-construction','contract-foreign'];
const now=()=>new Date('2026-09-09T05:00:00.000Z');
const window={start:'202609090000',end:'202609091400'};
const raw={untyCntrctNo:'CONTRACT-E',ntceNo:'NOTICE-E',cntrctNm:'합성 계약',cnstwkNm:'합성 공사',rgstDt:'2026-09-09 13:00:00',totCntrctAmt:'0',thtmCntrctAmt:'1234.50',totCntrctAmtCrncy:'EUR',thtmCntrctAmtCrncy:'USD',corpList:'0123456789 PRIVATE_NAME'};
const response=(items=[],pageNo=1,rows=100,total=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,pageNo,numOfRows:rows,totalCount:total}}}));
const config={host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test',max:4};
async function migrationManifest(){const root=new URL('../src/server/db/migrations/',import.meta.url);return Promise.all((await readdir(root)).filter(n=>n.endsWith('.sql')).sort().map(async version=>({version,checksum:createHash('sha256').update(JSON.stringify(await readFile(new URL(version,root),'utf8'))).digest('hex')})));}
async function setup(t,{migrate=true}={}){
 if(process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined){const owned=await createOwnedWorkspaceDatabase({poolMax:4});t.after(()=>owned.dispose());const repo=createPostgresLiveRepository({pool:owned.pool});if(migrate)await repo.migrate();return{pool:owned.pool,repo,name:owned.target.database,target:owned.target};}
 assert.equal(process.env.PGTEST_HOST,config.host);assert.equal(process.env.PGTEST_PORT,String(config.port));assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,config.database);
 const anchor=new Pool(config);let owned,pool;
 t.after(async()=>{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}});
 owned=await createDisposableQaDatabase(anchor);pool=new Pool({...config,database:owned.name});
 const repo=createPostgresLiveRepository({pool});if(migrate)await repo.migrate();return{pool,repo,name:owned.name,target:{...config,database:owned.name}};
}
const sync=(pool,operationId,fetchImpl=async()=>response([raw]))=>syncPostgres({pool,operationId,serviceKey:'synthetic',window,now,dailyLimit:100,maxRequests:2,retryDelayMs:0,fetchImpl});
async function policy(pool,limit=100,resumeOperations=[]){return setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit,externalUsed:0}},resumeOperations}});}
async function onlyNew(pool){await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id<>ALL($1)",[operations]);}
test('E017 atomic migration preserves old checksums and inherits only account-level pause',async t=>{
 for(const paused of ['PERMANENT_UPSTREAM','DENSE_WINDOW'])await t.test(paused,async t=>{
  const f=await setup(t,{migrate:false});
  const faulty={connect:async()=>{const c=await f.pool.connect();return{query:async(sql,args)=>{if(typeof sql==='string'&&sql.startsWith('INSERT INTO schema_migration')&&args[0]==='017-contract-operations.sql')throw Error('synthetic017rollback');return c.query(sql,args);},release:e=>c.release(e)};}};
  await assert.rejects(createPostgresLiveRepository({pool:faulty}).migrate());
  const before=(await f.pool.query('SELECT version,checksum FROM schema_migration ORDER BY version')).rows;assert.equal(before.length,19);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM ingestion_scheduler_operation')).rows[0].n,9);
  await assert.rejects(f.pool.query("INSERT INTO ingestion_scheduler_operation(operation_id) VALUES('contract-goods')"),{code:'23514'});
  await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=$1 WHERE operation_id='contract-service'",[paused]);
  await f.repo.migrate();await f.repo.migrate();const after=(await f.pool.query('SELECT version,checksum FROM schema_migration ORDER BY version')).rows;assert.deepEqual(after,await migrationManifest());assert.deepEqual(after.slice(0,19),before);
  const seeded=(await f.pool.query('SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id=ANY($1)',[operations])).rows;assert.equal(seeded.length,3);assert.ok(seeded.every(r=>r.paused_reason===(paused==='PERMANENT_UPSTREAM'?paused:null)));
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM ingestion_daily_usage')).rows[0].n,0,'migration never creates an operating allowance');
 });
});
test('E new contract operations collect canonical distinct IDs, shared quota and survive pool restart',async t=>{
 const f=await setup(t),ids=new Set();let calls=0;
 for(const op of operations){const contract=CONTRACT_CONTRACTS[op.slice(9)];const r=await sync(f.pool,op,async url=>{calls++;assert.equal(url.pathname,new URL(contract.url).pathname);assert.equal(url.searchParams.get('inqryDiv'),'1');return response([raw]);});assert.equal(r.status,'SUCCEEDED');assert.equal(r.requests,1);}
 const records=(await f.pool.query('SELECT id,business_type,record FROM contract ORDER BY business_type')).rows;
 for(const row of records){ids.add(row.id);assert.equal(row.record.operationId,'contract-'+row.business_type);assert.equal(row.record.amount,row.business_type==='foreign'?null:1234.5);assert.doesNotMatch(JSON.stringify(row.record),/0123456789|PRIVATE_NAME|bidwinnrBizno/);}
 assert.equal(ids.size,3);assert.equal(calls,3);assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='contract' AND day='2026-09-09'")).rows[0].used,3);
 assert.equal((await sync(f.pool,'contract-goods')).status,'SUCCEEDED');assert.equal((await f.pool.query('SELECT count(*)::int n FROM contract_revision')).rows[0].n,3);
 const reopened=new Pool(f.target);try{const status=await readSchedulerStatus({pool:reopened,now});assert.equal(status.operations.length,12);for(const id of operations)assert.ok(status.operations.find(o=>o.operationId===id));const health=await readWorkspaceSourceHealth(reopened,{asOf:now().toISOString(),deadline:performance.now()+10000});const a=health.services.find(s=>s.service==='contract');assert.equal(a.operations.length,4);assert.ok(a.operations.filter(o=>operations.includes(o.operationId)).every(o=>o.recordedAccess==='SUCCESS_RECORDED'&&o.quality==='UNKNOWN'));}finally{await reopened.end();}
});
test('E new per-operation locks are distinct and held lock never spends quota',async t=>{
 const f=await setup(t),holder=await f.pool.connect();let calls=0;
 try{await holder.query('SELECT pg_advisory_lock($1)',[73103110]);assert.equal((await sync(f.pool,'contract-goods',async()=>{calls++;return response([raw]);})).code,'SYNC_BUSY');assert.equal(calls,0);assert.equal((await sync(f.pool,'contract-construction')).status,'SUCCEEDED');}
 finally{await releaseHolderAndClose(holder,async()=>{},73103110);}
 assert.equal((await sync(f.pool,'contract-goods')).status,'SUCCEEDED');
});
test('E actual default watch accepts all new job DTOs and shared contract quota after restart',async t=>{
 const f=await setup(t);await policy(f.pool);await onlyNew(f.pool);const controller=new AbortController();let ticks=0;
 const r=await runIngestionWorker({pool:f.pool,serviceKey:'synthetic',now,signal:controller.signal,fetchImpl:async()=>response([raw]),onTick:tick=>{ticks++;assert.equal(tick.jobs.length,3);assert.deepEqual(tick.jobs.map(j=>j.operationId),operations);assert.ok(tick.jobs.every(j=>j.status==='SUCCEEDED'));assert.equal(tick.requests,3);controller.abort();}});
 assert.equal(r.status,'STOPPED');assert.equal(ticks,1);assert.equal(r.requests,3);assert.equal((await readSchedulerStatus({pool:f.pool,now})).operations.length,LIVE_OPERATION_IDS.length);
 const rows=(await f.pool.query('SELECT operation_id,window_end FROM ingestion_checkpoint ORDER BY operation_id')).rows;assert.equal(rows.length,3);assert.ok(rows.every(r=>operations.includes(r.operation_id)));
});
test('E shared quota is not multiplied by new operations and permanent failure pauses whole contract family',async t=>{
 const f=await setup(t);await policy(f.pool,2);await onlyNew(f.pool);let calls=0;
 const first=await runIngestionTick({pool:f.pool,serviceKey:'synthetic',now,fetchImpl:async()=>{calls++;return response([]);}});assert.equal(first.requests,2);assert.equal(calls,2);assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='contract' AND day='2026-09-09'")).rows[0].used,2);
 assert.equal((await runIngestionTick({pool:f.pool,serviceKey:'synthetic',now,fetchImpl:async()=>assert.fail('no quota')})).requests,0);
 await policy(f.pool,100,['contract-goods']);await f.pool.query("UPDATE ingestion_job SET status='RETRY',not_before=$1 WHERE operation_id='contract-goods'",[now()]);
 const failed=await runIngestionTick({pool:f.pool,serviceKey:'synthetic',now,fetchImpl:async()=>new Response('',{status:403})});assert.equal(failed.requests,1);
 const family=(await f.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE 'contract-%'")).rows;assert.equal(family.length,4);assert.ok(family.every(r=>r.paused_reason==='PERMANENT_UPSTREAM'));
 const status=await readSchedulerStatus({pool:f.pool,now});assert.equal(status.operations.filter(o=>o.operationId.startsWith('contract-')).length,4);
});
test('E default scheduler fairness covers all twelve operations within three bounded empty ticks',async t=>{
 const f=await setup(t);await policy(f.pool);const seen=new Set();
 for(let n=0;n<3;n++){
  const tick=await runIngestionTick({pool:f.pool,serviceKey:'synthetic',now,fetchImpl:async url=>response([],Number(url.searchParams.get('pageNo')),Number(url.searchParams.get('numOfRows')))});
  assert.ok(tick.jobs.length<=5);assert.ok(tick.requests<=20);assert.ok(tick.jobs.every(j=>j.status==='SUCCEEDED'));for(const job of tick.jobs)seen.add(job.operationId);
 }
 assert.deepEqual([...seen].sort(),[...LIVE_OPERATION_IDS].sort());
});
