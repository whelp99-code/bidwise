import test from 'node:test';
import assert from 'node:assert/strict';
import {minuteWindow,selectWindows,boundedFetch,summarizeRecords,cleanupOwned,OPERATIONS} from '../scripts/probe-live-workspace.mjs';
import pg from 'pg';
import {QA_TARGET,createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';

test('KST minute window contains seconds and rolls day/month/year without host timezone',()=>{
  assert.deepEqual(minuteWindow('2026-09-08 07:29:54'),{start:'202609080729',end:'202609080730'});
  assert.deepEqual(minuteWindow('2026-12-31 23:59:59'),{start:'202612312359',end:'202701010000'});
  for(const v of ['2026-02-30 01:00:00','2026-09-08 24:00:00','secret','2026-09-08T01:00:00'])assert.throws(()=>minuteWindow(v),/SEED_INVALID/);
});
test('all three service windows require unambiguous nonempty seed pages',()=>{
  const pages=OPERATIONS.map(operationId=>({operationId,items:[{rgstDt:'2026-09-08 07:29:54'}]}));
  assert.equal(selectWindows({pages}).length,3);
  for(const invalid of [pages.slice(1),[...pages,pages[0]],pages.map(p=>({...p,items:[]}))])assert.throws(()=>selectWindows({pages:invalid}),/SEED_INVALID/);
});
test('global network cap counts failed attempts and does not expose keyed transport errors',async()=>{
  let calls=0;const budget=boundedFetch(1,async()=>{calls++;throw Error('PRIVATE_KEY_IN_URL');});
  const url='https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoServc?serviceKey=PRIVATE_KEY_IN_URL';
  await assert.rejects(budget.fetch('https://evil.invalid/',{}),/ENDPOINT_NOT_ALLOWED/);assert.equal(budget.used,0);
  await assert.rejects(budget.fetch(url,{}),e=>e.message==='NETWORK_ERROR');
  await assert.rejects(budget.fetch(url,{}),/REQUEST_BUDGET_EXCEEDED/);
  assert.equal(calls,1);assert.equal(budget.used,1);
});
test('quality summary distinguishes zero from missing and never claims population quality',()=>{
  const p=summarizeRecords([{naturalKey:'a',amount:0},{naturalKey:'a',amount:null}]);
  assert.equal(p.duplicateNaturalKeys,1);assert.equal(p.missing.amount,1);assert.equal(p.invalidAmounts,0);
  assert.equal(p.populationQuality,'UNKNOWN');assert.equal(p.missing.noticeNo,2);
  assert.equal(JSON.stringify(p).includes('naturalKey":"a'),false);
});

test('wrapper forces GET and redirect:error and rejects body/method before spending quota',async()=>{
  let options;const budget=boundedFetch(1,async(url,o)=>{options=o;return Response.json({});});
  const url='https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoServc';
  await assert.rejects(budget.fetch(url,{method:'POST'}),/REQUEST_OPTIONS_INVALID/);
  await assert.rejects(budget.fetch(url,{body:'private'}),/REQUEST_OPTIONS_INVALID/);
  assert.equal(budget.used,0);await budget.fetch(url,{redirect:'follow'});
  assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
});
test('pool end failure still attempts owned drop; failed drop retains exact recovery name',async()=>{
  let drops=0;await assert.rejects(cleanupOwned({end:async()=>{throw Error('private');}},{name:'bidwise_qa_owned',drop:async()=>{drops++;}}),/POOL_END_FAILED/);assert.equal(drops,1);
  await assert.rejects(cleanupOwned({end:async()=>{}},{name:'bidwise_qa_owned',drop:async()=>{throw Error('private');}}),e=>e.message==='QA_DATABASE_CLEANUP_FAILED'&&e.recovery.database==='bidwise_qa_owned');
});

test('owned PG: partial pagination neither publishes currents nor advances checkpoints; repeat is idempotent', {skip:process.env.LIVE_WORKSPACE_PROBE_PG_TEST!=='1'},async()=>{
  const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});
  let owned,pool;
  try{
    owned=await createDisposableQaDatabase(anchor);
    const user=(await anchor.query('SELECT current_user AS name')).rows[0].name;
    pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name,user});
    await createPostgresLiveRepository({pool}).migrate();
    const window={start:'202609080000',end:'202609080100'};
    const options={pool,operationId:'tender-service',serviceKey:'SYNTHETIC_TEST_ONLY',window,rows:1,dailyLimit:20,
      fetchImpl:async url=>{const n=Number(new URL(url).searchParams.get('pageNo'));return Response.json({response:{header:{resultCode:'00'},body:{pageNo:n,numOfRows:1,totalCount:2,items:[{bidNtceNo:`SYNTHETIC-${n}`,bidNtceOrd:'000',bidNtceNm:'Synthetic QA',rgstDt:'2026-09-08 00:00:10'}]}}});}};
    const snapshot=async()=>({tenders:(await pool.query('SELECT id,current_revision_id FROM tender ORDER BY id')).rows,
      checkpoints:(await pool.query('SELECT operation_id,window_end,completed_at FROM ingestion_checkpoint ORDER BY operation_id')).rows});
    const empty=await snapshot();
    const partial=await syncPostgres({...options,maxRequests:1});
    assert.equal(partial.status,'FAILED');assert.equal(partial.code,'REQUEST_BUDGET_EXCEEDED');assert.equal(partial.received,1);
    assert.deepEqual(await snapshot(),empty);
    const complete=await syncPostgres({...options,maxRequests:2});assert.equal(complete.status,'SUCCEEDED');assert.equal(complete.inserted,2);
    const repeat=await syncPostgres({...options,maxRequests:2});assert.equal(repeat.status,'SUCCEEDED');assert.equal(repeat.inserted,0);assert.equal(repeat.revisionsAdded,0);
    const committed=await snapshot();
    const later=await syncPostgres({...options,window:{start:'202609080100',end:'202609080200'},maxRequests:1});
    assert.equal(later.status,'FAILED');assert.deepEqual(await snapshot(),committed);
  }finally{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}}
});
