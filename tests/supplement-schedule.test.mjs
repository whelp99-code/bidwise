import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import pg from 'pg';
import { selectSupplementCandidates } from '../src/server/ingestion/supplement-schedule.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { syncPostgres } from '../src/server/ingestion/postgres-sync.mjs';
import { syncTenderSupplement } from '../src/server/ingestion/postgres-supplement.mjs';
import { setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';

test('invalid selector input performs zero SQL and SQL failures are redacted', async () => {
  let calls = 0; const client = { query: async () => { calls++; throw new Error('private-data'); } };
  for (const options of [null, [], {limit:null}, {now:null}, {limit:0}, {limit:21}, {limit:'1'}, {now:'2026-02-30T00:00:00Z'}, {now:1}, {now:new Date(NaN)}, {unknown:true}]) {
    await assert.rejects(selectSupplementCandidates(client, options), {code:'INVALID_INPUT'});
  }
  assert.equal(calls,0);
  await assert.rejects(selectSupplementCandidates(null), {code:'INVALID_INPUT'});
  await assert.rejects(selectSupplementCandidates(client), e=>e.code==='DB_UNAVAILABLE' && e.message==='DB_UNAVAILABLE' && !e.cause);
  assert.equal(calls,1);
});

test('selector validates returned identifiers, dates, counts and duplicates', async () => {
  const row = {tender_id:'a'.repeat(64),revision_id:'b'.repeat(64),kind:'regions',reason:'MISSING',due_at:new Date(0)};
  for (const rows of [null, [null], [{...row,tender_id:'legacy'}], [{...row,kind:'other'}], [{...row,reason:'secret'}], [{...row,due_at:'bad'}], [{...row,due_at:new Date('2099-01-01')}], [row,row]]) {
    await assert.rejects(selectSupplementCandidates({query:async()=>({rows})},{now:'2026-09-08T00:00:00Z'}),{code:'DB_UNAVAILABLE'});
  }
  await assert.rejects(selectSupplementCandidates({query:async()=>({rows:[row,{...row,kind:'licenses'}]})},{limit:1}),{code:'DB_UNAVAILABLE'});
});

test('missing-work SQL uses immutable current-source observation and retains parameterized ordering',async()=>{
 let statement,args;
 const selected=await selectSupplementCandidates({query:async(sql,values)=>{statement=sql;args=values;return {rows:[]};}},{now:'2026-09-11T03:00:00Z',limit:7,kinds:['regions','licenses']});
 assert.deepEqual(selected,[]);assert.deepEqual(args,['2026-09-11T03:00:00.000Z',7,['regions','licenses']]);
 assert.match(statement,/WHEN last_run\.id IS NULL THEN source\.first_observed_at/);
 assert.match(statement,/JOIN tender_revision revision ON revision\.id=t\.current_revision_id AND revision\.entity_id=t\.id/);
 assert.match(statement,/JOIN source_record source ON source\.id=revision\.source_record_id/);
 assert.doesNotMatch(statement,/1970-01-01|last_observed_at/);assert.match(statement,/ORDER BY due_at,tender_id COLLATE "C",kind COLLATE "C" LIMIT \$2/);
});

test('real E selection uses current revisions, refresh, retry reset, orphan timing and read-only SQL', async () => {
  assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');
  assert.equal(process.env.PGTEST_PORT,'55437');
  assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
  const pool = new pg.Pool({host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE});
  let time = new Date('2026-09-08T01:00:00Z'); const now = ()=>new Date(time);
  const later = ms=>new Date(+time+ms);
  const page = (items,rows=1)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:rows,totalCount:items.length,items}}}));
  let title = '보충 일정 검증', ordinal = '001';
  const body = ()=>page([{bidNtceNo:'SCHED-1',bidNtceOrd:ordinal,bidNtceNm:title,ntceInsttNm:'검증기관',bidNtceDt:'2026-09-08 09:00:00'}]);
  const region = {bidNtceNo:'SCHED-1',bidNtceOrd:'001',bsnsDivNm:'공사',rgstDt:'2026-09-08 09:00:00',lmtSno:'1',prtcptPsblRgnNm:'서울'};
  const policy = {version:1,day:'2026-09-08',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:20,externalUsed:0},contract:{limit:20,externalUsed:0}}};
  try {
    assert.deepEqual((await pool.query('SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers')).rows[0],{name:'bidwise_product01_test',peers:0});
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    const repo=createPostgresLiveRepository({pool}); await repo.migrate();
    const importBody=()=>syncPostgres({pool,operationId:'tender-construction',serviceKey:'synthetic',window:{start:'202609080000',end:'202609080100'},rows:1,maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>body()});
    assert.equal((await importBody()).status,'SUCCEEDED'); await setSchedulerPolicy({pool,policy,now});
    const tender=(await pool.query('SELECT id,current_revision_id FROM tender')).rows[0];
    const choose=(at=time,limit=10)=>selectSupplementCandidates(pool,{now:at,limit});
    const initial=await choose(); assert.deepEqual(initial.map(x=>[x.kind,x.reason]),[['licenses','MISSING'],['opening','MISSING'],['regions','MISSING']]);
    assert.equal(initial[0].revisionId,tender.current_revision_id); assert.deepEqual(await choose(time,1),initial.slice(0,1));
    const collect=(fetchImpl)=>syncTenderSupplement({pool,tenderId:tender.id,kind:'regions',serviceKey:'synthetic',rows:1,maxRequests:1,now,fetchImpl});
    assert.equal((await collect(async()=>page([region]))).status,'SUCCEEDED');
    assert.ok(!(await choose(later(6*3600000-1))).some(x=>x.kind==='regions'));
    assert.equal((await choose(later(6*3600000))).find(x=>x.kind==='regions').reason,'REFRESH');
    time=later(1000);
    for (const minutes of [2,4,8,16,32,60,60]) {
      assert.equal((await collect(async()=>new Response('',{status:503}))).code,'HTTP_ERROR');
      assert.ok(!(await choose(later(minutes*60000-1))).some(x=>x.kind==='regions'));
      assert.equal((await choose(later(minutes*60000))).find(x=>x.kind==='regions').dueAt,later(minutes*60000).toISOString());
      time=later(minutes*60000);
    }
    assert.equal((await collect(async()=>page([region]))).status,'SUCCEEDED'); time=later(1000);
    assert.equal((await collect(async()=>new Response('',{status:503}))).code,'HTTP_ERROR');
    assert.equal((await choose(later(120000))).find(x=>x.kind==='regions').dueAt,later(120000).toISOString());
    time=later(120000);
    assert.equal((await collect(async()=>page([{...region,prtcptPsblRgnNm:'private@example.test'}]))).code,'NORMALIZATION_FAILED');
    assert.ok(!(await choose(later(24*3600000-1))).some(x=>x.kind==='regions'));
    assert.equal((await choose(later(24*3600000))).find(x=>x.kind==='regions').reason,'RETRY');
    await pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,'licenses','RUNNING',$4)",[crypto.randomUUID(),tender.id,tender.current_revision_id,time]);
    assert.ok(!(await choose(later(300000-1))).some(x=>x.kind==='licenses'));
    assert.equal((await choose(later(300000))).find(x=>x.kind==='licenses').reason,'RECOVER');
    await pool.query("UPDATE tender_supplement_run SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=$1 WHERE status='RUNNING'",[time]);
    assert.ok(!(await choose(later(120000-1))).some(x=>x.kind==='licenses'));
    assert.equal((await choose(later(120000))).find(x=>x.kind==='licenses').reason,'RETRY');
    assert.equal((await syncTenderSupplement({pool,tenderId:tender.id,kind:'licenses',serviceKey:'synthetic',rows:1,maxRequests:1,now,fetchImpl:async()=>page([])})).quality,'EMPTY_UNVERIFIED');
    assert.ok(!(await choose(later(6*3600000-1))).some(x=>x.kind==='licenses'));
    assert.equal((await choose(later(6*3600000))).find(x=>x.kind==='licenses').reason,'REFRESH');
    title='정정된 현재 공고'; ordinal='002'; time=later(1000); assert.equal((await importBody()).status,'SUCCEEDED');
    const updated=(await pool.query('SELECT current_revision_id FROM tender')).rows[0].current_revision_id;
    assert.notEqual(updated,tender.current_revision_id);
    assert.deepEqual((await choose()).map(x=>[x.revisionId,x.reason]),[[updated,'MISSING'],[updated,'MISSING'],[updated,'MISSING']]);
    const client=await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const before=(await client.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n;
      assert.equal((await selectSupplementCandidates(client,{now:time})).length,3);
      assert.equal((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only,'on');
      assert.equal((await client.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,before);
      await client.query('COMMIT');
    } finally { client.release(); }
  } finally { await pool.end(); }
});
