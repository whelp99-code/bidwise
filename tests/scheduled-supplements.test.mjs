import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import pg from 'pg';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { syncPostgres } from '../src/server/ingestion/postgres-sync.mjs';
import { runIngestionTick, setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';
import { runIngestionWorker, readSchedulerStatus } from '../src/server/ingestion/ingestion-worker.mjs';
import { selectSupplementCandidates } from '../src/server/ingestion/supplement-schedule.mjs';
import { writeJsonLine } from '../scripts/ingestion-run.mjs';

const operations=['tender-service','tender-goods','tender-construction','award-service','contract-service','tender-foreign','award-goods','award-construction','award-foreign','contract-goods','contract-construction','contract-foreign'];
const page=(items,rows=1,pageNo=1,totalCount=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,numOfRows:rows,pageNo,totalCount}}}));
const body=(ordinal='001',no='AUTO-1')=>({bidNtceNo:no,bidNtceOrd:ordinal,bidNtceNm:'자동 보충 검증',ntceInsttNm:'검증기관',bidNtceDt:'2026-09-08 09:00:00'});
function source(url) {
  const u=new URL(url), kind=/getOpengResultListInfo(?:Servc|Thng|Cnstwk|Frgcpt)$/.test(u.pathname)?'opening':u.pathname.endsWith('LicenseLimit')?'licenses':u.pathname.endsWith('PrtcptPsblRgn')?'regions':'body';
  const rows=Number(u.searchParams.get('numOfRows')), number=Number(u.searchParams.get('pageNo'));
  return {kind,rows,number};
}
function supplement(kind,ordinal='001') {
  if(kind==='opening')return {bidNtceNo:'AUTO-1',bidNtceOrd:ordinal,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
  const common={bidNtceNo:'AUTO-1',bidNtceOrd:ordinal,bsnsDivNm:'공사',rgstDt:'2026-09-08 09:00:00',lmtSno:'1'};
  return kind==='licenses'?{...common,lmtGrpNo:'1',lcnsLmtNm:'건설업'}:{...common,prtcptPsblRgnNm:'서울'};
}
async function database({seed=true,ready=false,max=1}={}) {
  assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');
  assert.equal(process.env.PGTEST_PORT,'55437');
  assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
  const config={host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max};
  const pool=new pg.Pool(config); let time=new Date('2026-09-08T01:00:00Z'); const now=()=>new Date(time);
  try {
    let guard;
    for(let i=0;i<100;i++){
      guard=(await pool.query('SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers')).rows[0];
      if(guard.peers===0)break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    // Include every peer, including maintenance. Never terminate or exclude it.
    assert.deepEqual(guard,{name:config.database,peers:0});
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await createPostgresLiveRepository({pool}).migrate();
    const importBody=(ordinal='001')=>syncPostgres({pool,operationId:'tender-construction',serviceKey:'synthetic',window:{start:'202609080000',end:'202609080100'},rows:1,maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>page([body(ordinal)])});
    if(seed) assert.equal((await importBody()).status,'SUCCEEDED');
    await setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-08',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
    for(const operation of operations) await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,$2,'incremental','202609080000','202609080003','once','PENDING',$3)",[crypto.randomUUID(),operation,operation==='tender-construction'&&ready?time:new Date('2026-09-09')]);
    return {pool,config,now,importBody,advance:ms=>{time=new Date(+time+ms);},tick:options=>runIngestionTick({pool,serviceKey:'synthetic',now,rows:1,...options})};
  } catch(error) {await pool.end();throw error;}
}

test('actual tick imports body then both supplements with a one-connection pool and shared accounting',async()=>{
  const db=await database({seed:false,ready:true}); const calls=[];
  try {
    const tick=await db.tick({maxRequests:20,fetchImpl:async url=>{const {kind,rows}=source(url);calls.push(kind);return page([kind==='body'?body():supplement(kind)],rows);}});
    // Domestic body collection already reads registered AND changed-date streams.
    assert.deepEqual(calls,['body','body','licenses','opening','regions']); assert.equal(tick.requests,5);
    assert.equal(tick.jobs[0].requests,2);
    assert.deepEqual(tick.supplements.map(x=>[x.kind,x.status,x.received]),[['licenses','SUCCEEDED',1],['opening','SUCCEEDED',1],['regions','SUCCEEDED',1]]);
    const stored=(await db.pool.query('SELECT s.kind,s.revision_id,t.current_revision_id FROM tender_supplement_snapshot s JOIN tender t ON t.id=s.tender_id ORDER BY s.kind')).rows;
    assert.equal(stored.length,3);assert.ok(stored.every(x=>x.revision_id===x.current_revision_id));
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used,4);
    assert.equal((await db.pool.query('SELECT requests FROM ingestion_tick')).rows[0].requests,5);
    const noWork=await db.tick({fetchImpl:async url=>{const {kind,rows,number}=source(url);assert.equal(kind,'body','no duplicate supplements before refresh');return page([],rows,number);}});
    assert.equal(noWork.supplements,undefined);
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,3);
    const status=await readSchedulerStatus({pool:db.pool,now:db.now});assert.equal(status.quota.find(x=>x.service==='tender').used,4+noWork.requests);
  } finally {await db.pool.end();}
});

test('saturated body and supplements alternate across new pool lifetimes at fixed time',async()=>{
  const db=await database({ready:true}); const seen=[];
  const fetching=async url=>{const {kind,rows,number}=source(url);seen.push(kind);return kind==='body'?page([body('001',`DENSE-${number}`)],rows,number,3):page([supplement(kind)],rows);};
  let restarted;
  try {
    const first=await db.tick({maxRequests:2,fetchImpl:fetching}); assert.equal(first.requests,2);assert.deepEqual(seen,['body','body']);
    await db.pool.end();restarted=new pg.Pool(db.config);seen.length=0;
    const second=await runIngestionTick({pool:restarted,serviceKey:'synthetic',now:db.now,rows:1,maxRequests:2,fetchImpl:fetching});
    assert.equal(second.requests,2);assert.deepEqual(seen,['licenses','opening']);assert.equal(second.supplements.length,2);
    // Make successful supplements due again. Persisted parity still gives body the next turn.
    db.advance(6*3600000);seen.length=0;
    const third=await runIngestionTick({pool:restarted,serviceKey:'synthetic',now:db.now,rows:1,maxRequests:2,fetchImpl:fetching});
    assert.equal(third.requests,2);assert.deepEqual(seen,['body','body']);
    assert.ok((await restarted.query('SELECT requests FROM ingestion_tick')).rows.every(x=>x.requests<=2));
  } finally {if(restarted)await restarted.end();else if(!db.pool.ended)await db.pool.end();}
});

test('automatic supplement pause, daily exhaustion and retry cooling make no extra HTTP calls',async()=>{
  const db=await database(); let calls=0;
  const fetchImpl=async()=>{calls++;return new Response('',{status:503});};
  try {
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-foreign'");
    assert.equal((await db.tick({fetchImpl})).requests,1);assert.equal(calls,1);
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,1);
    await db.pool.query('UPDATE ingestion_scheduler_operation SET paused_reason=NULL');
    const failed=await db.tick({fetchImpl});assert.equal(failed.supplements.length,2);assert.equal(calls,3);
    const cooling=await db.tick({fetchImpl});assert.equal(cooling.requests,0);assert.equal(calls,3);
    db.advance(120000);await db.pool.query("UPDATE ingestion_daily_usage SET used=100 WHERE service='tender'");
    const quota=await db.tick({fetchImpl});assert.equal(quota.requests,1);assert.equal(quota.supplements[0].code,'DAILY_BUDGET_EXCEEDED');assert.equal(calls,4);assert.ok(quota.supplements.some(x=>x.kind==='opening'&&x.requests===1));
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used,100);
  } finally {await db.pool.end();}
});

test('cancellation preserves completed supplement output, stops requests, releases locks and worker JSON output',async()=>{
  const db=await database(); const controller=new AbortController(); const lines=[];let calls=0;
  const stream=new Writable({write(chunk,encoding,callback){lines.push(chunk.toString());callback();}});
  try {
    const result=await runIngestionWorker({pool:db.pool,serviceKey:'synthetic',now:db.now,signal:controller.signal,
      fetchImpl:async url=>{calls++;const {kind,rows}=source(url);if(kind==='regions'){controller.abort();throw Object.assign(new Error('private-key-sentinel'),{code:'RUN_INTERRUPTED'});}return page([supplement(kind)],rows);},
      onTick:tick=>writeJsonLine(stream,tick),sleep:async()=>assert.fail('must not sleep')});
    assert.deepEqual(result,{status:'STOPPED',code:null,ticks:1,requests:3});assert.equal(calls,3);
    const tick=JSON.parse(lines.join(''));assert.equal(tick.code,'RUN_INTERRUPTED');assert.equal(tick.supplements.length,3);
    assert.deepEqual(tick.supplements.map(x=>x.status),['SUCCEEDED','SUCCEEDED','FAILED']);assert.ok(!lines.join('').includes('private-key-sentinel'));
    assert.deepEqual((await db.pool.query('SELECT status,code,requests FROM ingestion_tick')).rows[0],{status:'INTERRUPTED',code:'RUN_INTERRUPTED',requests:3});
    const client=await db.pool.connect();try {for(const lock of [73103200,73103300]){assert.equal((await client.query('SELECT pg_try_advisory_lock($1) ok',[lock])).rows[0].ok,true);await client.query('SELECT pg_advisory_unlock($1)',[lock]);}}finally{client.release();}
  } finally {stream.destroy();await db.pool.end();}
});

test('revision change during actual collection fails closed and skips remaining stale selection',async()=>{
  const db=await database({max:2});let calls=0;
  try {
    const old=(await db.pool.query('SELECT current_revision_id FROM tender')).rows[0].current_revision_id;
    const tick=await db.tick({fetchImpl:async url=>{calls++;assert.equal((await db.importBody('002')).status,'SUCCEEDED');return page([supplement(source(url).kind)]);}});
    assert.equal(calls,1);assert.equal(tick.supplements[0].code,'STALE_REVISION');assert.equal(tick.code,'STALE_REVISION');
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
    const candidates=await selectSupplementCandidates(db.pool,{now:db.now()});assert.equal(candidates.length,3);assert.ok(candidates.every(x=>x.revisionId!==old&&x.reason==='MISSING'));
    assert.equal((await readSchedulerStatus({pool:db.pool,now:db.now})).lastTick.code,'STALE_REVISION');
  } finally {await db.pool.end();}
});

test('worker rejects malformed supplement projections before emitting any output',async()=>{
  const row={runId:crypto.randomUUID(),tenderId:'a'.repeat(64),kind:'regions',status:'SUCCEEDED',code:null,requests:1,received:1};
  const base={status:'PARTIAL',code:'WAITING',tickId:crypto.randomUUID(),requests:1,jobs:[],supplements:[row]};
  const invalid=[null,Array(11).fill(row),[{...row,raw:'secret'}],[{...row,tenderId:'legacy'}],[{...row,kind:'unknown'}],[{...row,code:'secret'}],[{...row,requests:21}],[{...row,received:2001}],[{...row,runId:null}]];
  for(const supplements of invalid){let emitted=0;const result=await runIngestionWorker({pool:{connect(){}},serviceKey:'synthetic',runTick:async()=>({...base,supplements}),onTick:()=>{emitted++;}});assert.equal(result.code,'WORKER_TICK_FAILED');assert.equal(emitted,0);}
});

test('body plus paged supplements never exceed twenty reserved requests and never publish partial snapshots',async()=>{
  const db=await database({seed:false,ready:true});let calls=0;
  try {
    const tick=await db.tick({maxRequests:20,fetchImpl:async url=>{calls++;const {kind,rows,number}=source(url);return kind==='body'?page([body()],rows):page([{...supplement(kind),lmtSno:String(number)}],rows,number,21);}});
    assert.equal(calls,20);assert.equal(tick.requests,20);assert.equal(tick.jobs[0].requests,2);
    assert.equal(tick.supplements.length,1);assert.equal(tick.supplements[0].requests,18);assert.equal(tick.supplements[0].received,18);
    assert.equal(tick.supplements[0].code,'REQUEST_BUDGET_EXCEEDED');
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used,20);
    const due=await selectSupplementCandidates(db.pool,{now:db.now()});assert.deepEqual(due.map(x=>x.kind),['opening','regions']);
  } finally {await db.pool.end();}
});

test('policy pause between supplement pages stops before the next HTTP reservation',async()=>{
  const db=await database({max:2});let calls=0;
  try {
    const tick=await db.tick({fetchImpl:async url=>{calls++;await db.pool.query('UPDATE ingestion_scheduler_policy SET enabled=false');const {kind,rows,number}=source(url);return page([supplement(kind)],rows,number,2);}});
    assert.equal(calls,1);assert.equal(tick.requests,1);assert.equal(tick.supplements[0].code,'PAUSED');
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used,2);
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
  } finally {await db.pool.end();}
});

test('later metadata failure retains already committed supplement evidence in the tick result',async()=>{
  const db=await database();let checks=0;
  const wrapped={connect:async()=>{const client=await db.pool.connect();return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(sql,values)=>{if(sql==='SELECT current_revision_id FROM tender WHERE id=$1'&&++checks===2)throw new Error('private-query-sentinel');return client.query(sql,values);}};}};
  try {
    const tick=await db.tick({pool:wrapped,fetchImpl:async url=>page([supplement(source(url).kind)])});
    assert.equal(tick.code,'DB_UNAVAILABLE');assert.equal(tick.requests,1);assert.equal(tick.supplements.length,1);assert.equal(tick.supplements[0].status,'SUCCEEDED');
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,1);
    assert.ok(!JSON.stringify(tick).includes('private-query-sentinel'));
  } finally {await db.pool.end();}
});

test('status and actual CLI expose bounded current-revision candidates without writes or keys',async()=>{
  const db=await database();
  try {
    const before=(await db.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n;
    let status=await readSchedulerStatus({pool:db.pool,now:db.now});
    assert.equal(status.supplements.policyState,'ACTIVE');assert.equal(status.supplements.sampleLimit,10);assert.equal(status.supplements.pausedReason,null);
    assert.deepEqual(status.supplements.dueCandidates.map(x=>[x.kind,x.reason]),[['licenses','MISSING'],['opening','MISSING'],['regions','MISSING']]);
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-foreign'");
    status=await readSchedulerStatus({pool:db.pool,now:db.now});assert.equal(status.supplements.pausedReason,'DENSE_WINDOW');
    const connectionString=`postgresql://localhost/${db.config.database}?host=${encodeURIComponent(db.config.host)}&port=55437`;
    const cli=spawnSync(process.execPath,['scripts/ingestion-run.mjs','status'],{cwd:process.cwd(),env:{...process.env,DATABASE_URL:connectionString,DATA_GO_KR_SERVICE_KEY:'private-key-sentinel'},encoding:'utf8',timeout:10000});
    assert.equal(cli.status,0,cli.stderr);const output=JSON.parse(cli.stdout);assert.equal(output.supplements.dueCandidates.length,3);assert.equal(output.supplements.pausedReason,'DENSE_WINDOW');
    assert.ok(!cli.stdout.includes('private-key-sentinel'));assert.equal((await db.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,before);
  } finally {await db.pool.end();}
});
