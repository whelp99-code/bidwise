import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';
import { normalizeWorkspaceFilters, queryInstant, queryAnchor, classifyWorkspaceTender, createWorkspaceAccumulator } from '../src/server/workspace-query.mjs';
import { initialWorkflow } from '../src/domain/workflow.mjs';
import { normalizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { createPostgresWorkspaceRepository } from '../src/server/db/postgres-workspace.mjs';
import { createWorkspaceHttp } from '../src/server/workspace-http.mjs';
import { setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';
import { syncTenderSupplement } from '../src/server/ingestion/postgres-supplement.mjs';
import { buildSupplementSnapshot } from '../src/server/ingestion/supplement-normalize.mjs';
import { readTenderSupplements, readTenderSupplementsBatch } from '../src/server/db/postgres-supplement-read.mjs';
import {insertContract} from './helpers/contract-fixture.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';

const ids={org:'11111111-1111-4111-8111-111111111111',other:'22222222-2222-4222-8222-222222222222',actor:'33333333-3333-4333-8333-333333333333'};
const principal=(organizationId=ids.org)=>({organizationId,actorId:ids.actor});
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
const kst=v=>new Date(+new Date(v)+9*3600000).toISOString().slice(0,19).replace('T',' ');
async function closeFixturePool(pool,ownedPids){
  await pool.end();
  // A discarded pg-pool client can leave a backend briefly alive after end().
  // Inspect only this fixture's PIDs, from postgres so the probe never becomes an E peer.
  const probe=new pg.Client({host:process.env.PGTEST_HOST,port:55437,database:'postgres',connectionTimeoutMillis:5000,statement_timeout:1000});
  try{
    await probe.connect();const deadline=performance.now()+5000;
    for(;;){
      const {rows}=await probe.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname='bidwise_product01_test' AND pid=ANY($1::int[])",[[...ownedPids]]);
      if(rows[0].n===0)return;
      assert.ok(performance.now()<deadline,'fixture-owned PostgreSQL sessions did not drain');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  }finally{await probe.end();}
}
async function fixture(count=121,prepare=()=>{}){
  const owned=process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined?await createOwnedWorkspaceDatabase({poolMax:1}):null;
  if(!owned){assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');assert.equal(process.env.PGTEST_PORT,'55437');assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');}
  const target=owned?.target??{host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max:1};
  const pool=owned?.pool??new pg.Pool(target);
  const ownedPids=new Set();pool.on('connect',client=>ownedPids.add(client.processID));
  const close=owned?()=>owned.dispose():()=>closeFixturePool(pool,ownedPids);
  try {
   if(!owned){
    assert.equal((await pool.query('SELECT current_database() name')).rows[0].name,'bidwise_product01_test');
    let peers=[];
    for(let attempt=0;attempt<100;attempt++){
      peers=(await pool.query('SELECT pid,backend_type FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;
      if(!peers.length)break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.equal(peers.length,0,`E must have no other backends before fixture DDL: ${JSON.stringify(peers)}`);
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
   }
    const live=createPostgresLiveRepository({pool});await live.migrate();
    const state={version:1,sourceRecords:[],revisions:[],current:{tenders:{},awards:{},contracts:{}},checkpoints:{},fetches:[]};
    const observed=new Date().toISOString(),records=[];
    for(let i=0;i<count;i++){
      const raw={bidNtceNo:`QUERY-${i}`,bidNtceOrd:'001',bidNtceNm:i%2===0?'서울 CCTV 공고':'서버 공급',ntceInsttNm:'테스트기관',bidNtceDt:kst(observed),rgstDt:kst(observed),bidClseDt:i===0?'':kst(new Date(+new Date(observed)+86400000)),presmptPrce:i===0?'':String(i)};
      const record=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:observed}),sourceId=sha(`source-${i}`),revisionId=sha(`revision-${i}`);
      state.sourceRecords.push({id:sourceId,operationId:'tender-service',raw,firstObservedAt:observed,lastObservedAt:observed,redaction:'ALLOWLIST_V1'});
      state.revisions.push({id:revisionId,entityId:record.id,sourceRecordId:sourceId,payloadHash:record.payloadHash,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition:'CURRENT',record});state.current.tenders[record.id]=record;records.push(record);
    }
    prepare(state,records,observed);
    await live.importState(state);await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'q-one','One'),($2,'q-two','Two')",[ids.org,ids.other]);
    for(const org of [ids.org,ids.other])await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Viewer',true)",[org,ids.actor]);
    return {pool,target,records,observed,close,trackPid:pid=>ownedPids.add(pid),repo:createPostgresWorkspaceRepository({pool}),setState:async(index,changes)=>{const s={...initialWorkflow(),...changes};await pool.query('INSERT INTO workflow_record VALUES($1,$2,$3,$4,$5) ON CONFLICT(organization_id,tender_id) DO UPDATE SET version=EXCLUDED.version,state=EXCLUDED.state,updated_at=EXCLUDED.updated_at',[ids.org,records[index].id,s.version,s,new Date()]);}};
  } catch(error){await close();throw error;}
}

test('filter normalization rejects unsafe/ambiguous inputs and canonicalizes aliases and Korean calendar boundaries',()=>{
  const normalized=normalizeWorkspaceFilters({keyword:' CCTV ',amountMin:'0',amountMax:'100.5',deadlineFrom:'2026-09-08',deadlineTo:'2026-09-08',priorityBucket:'ADDITIONAL_REVIEW',workflowStatus:'NEW',sourceFreshness:'FRESH',favorite:'false',limit:'10'});
  assert.equal(normalized.keyword,'CCTV');assert.equal(normalized.amountMax,100.5);assert.equal(normalized.favorite,false);assert.equal(normalized.limit,10);assert.equal(normalized.priority,'ADDITIONAL_REVIEW');assert.equal(normalized.deadlineFrom,'2026-09-07T15:00:00.000Z');assert.equal(normalized.deadlineTo,'2026-09-08T14:59:59.999Z');
  for(const input of [null,[],{secret:true},{keyword:''},{keyword:'a\0b'},{region:'x'.repeat(101)},{amountMin:-1},{amountMin:Infinity},{amountMin:'1e3'},{amountMin:true},{amountMin:5,amountMax:4},{deadlineFrom:'2026-02-30'},{deadlineFrom:'2026-09-09',deadlineTo:'2026-09-08'},{deadlineTo:'2026-09-08T25:00:00Z'},{limit:101},{limit:1.5},{limit:''},{favorite:0},{workType:'other'},{eligibility:'LIKELY'},{status:'FINISHED'},{assignee:'who'},{sort:'DROP TABLE'},{priority:'RECOMMENDED',priorityBucket:'RECOMMENDED'}])assert.throws(()=>normalizeWorkspaceFilters(input),{code:'VALIDATION_ERROR'});
  assert.throws(()=>queryInstant('2026-02-30T00:00:00Z'),{code:'VALIDATION_ERROR'});
  assert.throws(()=>normalizeWorkspaceFilters({limit:null}),{code:'VALIDATION_ERROR'});
});

test('card rules distinguish unknown scores, threshold recommendations, expired deadlines and null-last sorts',()=>{
  const at='2026-09-08T01:00:00.000Z';const base={id:'a',official:{deadline:'2026-09-09T01:00:00.000Z',amount:10,collectedAt:at,category:'용역'},source:{firstSeenAt:at},internal:initialWorkflow(),derived:{eligibility:'UNKNOWN',score:null}};
  assert.deepEqual(classifyWorkspaceTender(base,at).queues,['TODAY_DISCOVERED','ADDITIONAL_REVIEW','DEADLINE_SOON','UNASSIGNED']);
  for(const [score,priority]of [[64,'ADDITIONAL_REVIEW'],[65,'RECOMMENDED'],[79,'RECOMMENDED'],[80,'MUST_REVIEW']])assert.equal(classifyWorkspaceTender({...base,derived:{eligibility:'PASS',score}},at).priority,priority);
  assert.equal(classifyWorkspaceTender({...base,official:{...base.official,deadline:at}},at).queues.includes('DEADLINE_SOON'),false);
  assert.equal(classifyWorkspaceTender({...base,source:{firstSeenAt:'2026-09-08T02:00:00.000Z'}},at).queues.includes('TODAY_DISCOVERED'),false);
  for(const status of ['EXCLUDED','CANCELLED','SUBMITTED','WON','LOST','PARTICIPATING'])assert.equal(classifyWorkspaceTender({...base,internal:{...base.internal,status}},at).priority,null);
  const acc=createWorkspaceAccumulator(normalizeWorkspaceFilters({limit:1,sort:'AMOUNT_DESC'}),at);acc.add({...base,id:'null',official:{...base.official,amount:null}});acc.add(base);const r=acc.finish();assert.equal(r.total,2);assert.equal(r.items[0].id,'a');assert.equal(r.aggregate.evaluationPending,2);assert.equal(r.aggregate.cards.RECOMMENDED,0);
});

test('actual 121-row search and organization-scoped cards traverse full sorted pages without truncating totals',async()=>{
  const f=await fixture();try{
    await f.setState(1,{status:'EXCLUDED',favorite:true});await f.setState(2,{assigneeId:ids.actor});
    const first=await f.repo.search({principal:principal(),filters:{limit:50}});
    assert.equal(first.total,121);assert.equal(first.items.length,50);assert.equal(first.aggregate.cards.TODAY_DISCOVERED,121);assert.equal(first.aggregate.cards.EXCLUDED,1);assert.equal(first.aggregate.cards.ADDITIONAL_REVIEW,120);assert.equal(first.aggregate.cards.UNASSIGNED,119);assert.equal(first.aggregate.cards.DEADLINE_SOON,119);assert.equal(first.aggregate.evaluationPending,121);assert.equal(first.aggregate.workTypeDistribution.service,121);
    const found=[...first.items];let page=first;
    while(page.nextAnchor){page=await f.repo.search({principal:principal(),filters:{limit:50},continuation:{fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:page.nextAnchor}});assert.equal(page.total,121);found.push(...page.items);}
    assert.equal(found.length,121);assert.equal(new Set(found.map(x=>x.id)).size,121);assert.equal(found.at(-1).id,f.records[0].id);
    const other=await f.repo.search({principal:principal(ids.other)});assert.equal(other.aggregate.cards.EXCLUDED,0);assert.equal(other.aggregate.cards.UNASSIGNED,121);
    const filtered=await f.repo.search({principal:principal(),filters:{keyword:'CCTV',amountMin:100,amountMax:110,workType:'service',status:'NEW',assignee:'UNASSIGNED',eligibility:'UNKNOWN',freshness:'FRESH',favorite:false}});assert.equal(filtered.total,6);assert.equal(filtered.items.length,6);
    assert.equal((await f.repo.search({principal:principal(),filters:{favorite:true}})).total,1);
    assert.equal((await f.repo.search({principal:principal(),filters:{priority:'ADDITIONAL_REVIEW'}})).total,120);
    for(const queue of Object.keys(first.aggregate.cards))assert.equal((await f.repo.search({principal:principal(),filters:{queue}})).total,first.aggregate.cards[queue]);
  }finally{await f.close();}
});

test('deadline-unknown queue includes only active strict-null dates and does not promote recommendations',()=>{
 const at='2026-09-12T00:00:00.000Z',base={id:'a',official:{deadline:null,collectedAt:at,amount:null,category:'용역'},source:{firstSeenAt:at},internal:initialWorkflow(),derived:{score:99,eligibility:'PASS'}};
 assert.equal(normalizeWorkspaceFilters({queue:'DEADLINE_UNKNOWN'}).queue,'DEADLINE_UNKNOWN');
 assert.throws(()=>normalizeWorkspaceFilters({priority:'DEADLINE_UNKNOWN'}),{code:'VALIDATION_ERROR'});
 for(const status of ['NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','SUBMITTED','EXCLUDED','CANCELLED','WON','LOST']){
  const c=classifyWorkspaceTender({...base,internal:{...base.internal,status}},at);
  assert.equal(c.queues.includes('DEADLINE_UNKNOWN'),!['EXCLUDED','CANCELLED','WON','LOST'].includes(status),status);
  assert.equal(c.queues.includes('DEADLINE_SOON'),false);assert.ok(!['MUST_REVIEW','RECOMMENDED'].includes(c.priority));
 }
 for(const deadline of [undefined,'bad',at,'2026-09-13T00:00:00.000Z'])assert.equal(classifyWorkspaceTender({...base,official:{...base.official,deadline}},at).queues.includes('DEADLINE_UNKNOWN'),false);
 const acc=createWorkspaceAccumulator(normalizeWorkspaceFilters(),at);
 for(let i=0;i<11;i++)acc.add({...base,id:`dated-${i}`,official:{...base.official,deadline:'2026-09-13T00:00:00.000Z'}});
 acc.add(base);const r=acc.finish();assert.equal(r.aggregate.cards.DEADLINE_UNKNOWN,1);assert.equal(r.aggregate.todayQueue.length,10);assert.ok(r.aggregate.todayQueue.every(t=>t.official.deadline!==null));
});

test('actual deadline-unknown HTTP pages match scoped card counts and isolate terminal states',async()=>{
 const f=await fixture(64,(state,records,at)=>{
  for(let i=0;i<61;i++){
   const raw={...state.sourceRecords[i].raw,bidClseDt:''},record=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:at});
   state.sourceRecords[i].raw=raw;Object.assign(state.revisions[i],{record,payloadHash:record.payloadHash});state.current.tenders[record.id]=record;records[i]=record;
  }
 });
 let handler;const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,'http://localhost').pathname,requestId:crypto.randomUUID()}));
 try{
  await f.setState(0,{status:'EXCLUDED'});await f.setState(1,{status:'SUBMITTED'});await f.setState(2,{status:'WON'});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
  handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-deadline-secret-at-least-32-characters',readRepository:f.repo,workflowRepository:{execute:async()=>assert.fail('read-only')},kernel:{resolvePrincipal:async()=>principal(),auth:{api:{getSession:async()=>null}}}});
  const get=async path=>{const response=await fetch(origin+path);assert.equal(response.status,200);return response.json();};
  const dashboard=await get('/api/v1/dashboard');assert.equal(dashboard.cards.DEADLINE_UNKNOWN,59);
  const prefix='/api/v1/tenders?queue=DEADLINE_UNKNOWN&limit=25',first=await get(prefix),found=[];let page=first;
  for(;;){assert.equal(page.total,59);assert.ok(page.items.every(t=>t.official.deadline===null&&!['EXCLUDED','CANCELLED','WON','LOST'].includes(t.internal.status)));found.push(...page.items);if(!page.nextCursor)break;page=await get(prefix+'&cursor='+encodeURIComponent(page.nextCursor));}
  assert.equal(found.length,59);assert.equal(new Set(found.map(t=>t.id)).size,59);assert.ok(found.some(t=>t.internal.status==='SUBMITTED'));
  assert.equal((await f.repo.dashboard({principal:principal(ids.other)})).aggregate.cards.DEADLINE_UNKNOWN,61);
  assert.equal((await f.repo.search({principal:principal(),filters:{queue:'DEADLINE_UNKNOWN',deadlineFrom:'2026-09-01'}})).total,0);
  assert.equal((await fetch(origin+'/api/v1/tenders?queue=DEADLINE_SOON&limit=25&cursor='+encodeURIComponent(first.nextCursor))).status,400);
  await f.setState(3,{status:'CANCELLED'});assert.equal((await get('/api/v1/dashboard')).cards.DEADLINE_UNKNOWN,58);
  await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[ids.org]);assert.equal((await fetch(origin+prefix)).status,404);
 }finally{await new Promise(resolve=>server.close(resolve));await f.close();}
});

test('search rejects stale cursors, invalid input, inactive members and corrupt rows beyond page one',async()=>{
  const f=await fixture();try{
    const first=await f.repo.search({principal:principal(),filters:{limit:1}}),continuation={fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:first.nextAnchor};
    await f.setState(3,{favorite:true,version:2});await assert.rejects(f.repo.search({principal:principal(),filters:{limit:1},continuation}),{code:'STALE_SOURCE'});
    await assert.rejects(f.repo.search({principal:principal(),filters:{},continuation:{...continuation,evaluationAt:'2000-01-01T00:00:00.000Z'}}),{code:'STALE_SOURCE'});
    await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[ids.other]);await assert.rejects(f.repo.search({principal:principal(ids.other)}),{code:'NOT_FOUND'});
    const last=f.records.map(x=>x.id).sort().at(-1);await f.pool.query("UPDATE tender SET title='tampered' WHERE id=$1",[last]);await assert.rejects(f.repo.search({principal:principal(),filters:{keyword:'no such result',limit:1}}),{code:'STATE_INVALID'});
    let connections=0;const repo=createPostgresWorkspaceRepository({pool:{connect:async()=>{connections++;throw new Error('must not connect');}}});await assert.rejects(repo.search({principal:principal(),filters:{amountMin:-1}}),{code:'VALIDATION_ERROR'});assert.equal(connections,0);
  }finally{await f.close();}
});

test('region search uses only validated current revision restriction snapshots, not agency address or empty results',async()=>{
  const f=await fixture(2);try{
    const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    await setSchedulerPolicy({pool:f.pool,policy:{version:1,day,enabled:true,services:{tender:{limit:10,externalUsed:0},award:{limit:1,externalUsed:0},contract:{limit:1,externalUsed:0}}}});
    const record=f.records[0];const response=()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:1,items:[{bidNtceNo:record.noticeNo,bidNtceOrd:'001',bsnsDivNm:'용역',rgstDt:kst(new Date()),lmtSno:'1',prtcptPsblRgnNm:'서울특별시'}]}}}));
    assert.equal((await syncTenderSupplement({pool:f.pool,tenderId:record.id,kind:'regions',serviceKey:'synthetic',fetchImpl:async()=>response()})).status,'SUCCEEDED');
    const matched=await f.repo.search({principal:principal(),filters:{region:'서울'}});assert.equal(matched.total,1);assert.equal(matched.items[0].id,record.id);
    assert.equal((await f.repo.search({principal:principal(),filters:{region:'부산'}})).total,0);
    await f.pool.query("UPDATE tender_supplement_run SET status='FAILED',code='HTTP_ERROR',snapshot_id=NULL");
    assert.equal((await f.repo.search({principal:principal(),filters:{region:'서울'}})).total,0);
  }finally{await f.close();}
});

test('analysis pins current revision across concurrent collector change and only consumes ready verified restrictions',async()=>{
 const f=await fixture(1),writer=new pg.Pool(f.target);writer.on('connect',c=>f.trackPid(c.processID));let changed=false;
 try{
  const raw={...f.records[0].raw,bidNtceOrd:'002',bidNtceNm:'새 원천 제목'};
  const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{assert.ok(!/company_profile_revision|company_fact_review|company_evidence/.test(sql),'analysis must not read private company tables');const result=await c.query(sql,args);if(!changed&&sql.includes('WHERE t.id=$2')){changed=true;const synced=await syncPostgres({pool:writer,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:100,maxRequests:1,dailyLimit:100,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items:[raw],pageNo:1,numOfRows:100,totalCount:1}}}))});assert.equal(synced.status,'SUCCEEDED');}return result;}};}};
  const first=await createPostgresWorkspaceRepository({pool:wrapped}).analysis({principal:principal(),tenderId:f.records[0].id});assert.equal(first.payloadHash,f.records[0].payloadHash);assert.equal(first.analyses[0].items[0].value,f.records[0].title);
  const second=await f.repo.analysis({principal:principal(),tenderId:f.records[0].id});assert.notEqual(second.revisionId,first.revisionId);assert.equal(second.analyses[0].items[0].value,raw.bidNtceNm);
  const current=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:f.observed});
  await setSchedulerPolicy({pool:f.pool,policy:{version:1,day:new Date(Date.now()+9*3600000).toISOString().slice(0,10),enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{limit:100,externalUsed:0}]))}});
  const restriction={bidNtceNo:current.noticeNo,bidNtceOrd:'002',bsnsDivNm:'용역',rgstDt:kst(new Date()),lmtSno:'1',lmtGrpNo:'1',lcnsLmtNm:'정보통신공사업',permsnIndstrytyList:null,indstrytyMfrcFldList:null};
  const result=await syncTenderSupplement({pool:f.pool,tenderId:current.id,kind:'licenses',serviceKey:'synthetic-key',fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items:[restriction],pageNo:1,numOfRows:100,totalCount:1}}}))});assert.equal(result.status,'SUCCEEDED',JSON.stringify(result));
  const ready=await f.repo.analysis({principal:principal(),tenderId:current.id});assert.equal(ready.analyses[1].items[0].value,'정보통신공사업');assert.ok(ready.sources.some(s=>s.kind==='SUPPLEMENT_FIELD'));
  await f.pool.query("UPDATE tender_supplement_run SET status='FAILED',code='HTTP_ERROR',snapshot_id=NULL");const failed=await f.repo.analysis({principal:principal(),tenderId:current.id});assert.equal(failed.analyses[1].items[0].status,'UNKNOWN');assert.equal(failed.coverage.supplements.licenses,'FAILED');
 }finally{await writer.end();await f.close();}
});

test('actual dashboard caps contract diagnostics at 1000 with explicit partial coverage and bounded query time',async t=>{
 const expected=[];
 const f=await fixture(2000,(state,records,at)=>{
  for(let i=0;i<1001;i++){
   const raw={untyCntrctNo:`COVERAGE-${i}`,ntceNo:i%2===0?records[i].noticeNo:'NO-STORED-NOTICE',cntrctNm:'합성 규모 계약',totCntrctAmt:'0',rgstDt:kst(at)};
   const record=normalizeLiveItem(raw,{operationId:'contract-service',fetchedAt:at}),sourceId=sha(`coverage-source-${i}`),revisionId=sha(`coverage-revision-${i}`);
   state.sourceRecords.push({id:sourceId,operationId:'contract-service',raw,firstObservedAt:at,lastObservedAt:at,redaction:'ALLOWLIST_V1'});
   state.revisions.push({id:revisionId,entityId:record.id,sourceRecordId:sourceId,payloadHash:record.payloadHash,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition:'CURRENT',record});state.current.contracts[record.id]=record;
   expected.push({id:record.id,matched:i%2===0});
  }
 });
 try{
  const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{const start=performance.now();try{return await c.query(sql,args);}catch(error){t.diagnostic(`query failure ${String(sql).slice(0,60)} code=${error.code}`);throw error;}finally{const ms=performance.now()-start;if(ms>100)t.diagnostic(`query ${String(sql).slice(0,60)} ${ms.toFixed(2)}ms`);}}};}};
  const started=performance.now(),result=await createPostgresWorkspaceRepository({pool:wrapped}).dashboard({principal:principal()}),elapsed=performance.now()-started,cr=result.sourceHealth.contractReferences;
  expected.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);const matched=expected.slice(0,1000).filter(r=>r.matched).length;
  assert.equal(cr.scanned,1000);assert.equal(cr.hasMore,true);assert.equal(cr.counts.SINGLE_NOTICE_MATCH,matched);assert.equal(cr.counts.NO_STORED_NOTICE,1000-matched);assert.equal(cr.counts.INVALID_SOURCE,0);assert.equal(result.aggregate.total,2000);
  assert.equal(result.sourceHealth.linkage,'UNKNOWN');assert.ok(elapsed<20000,`dashboard deadline: ${elapsed}`);t.diagnostic(`2000 tenders /1001 contracts dashboard ${elapsed.toFixed(2)}ms; first1000 only`);
 }finally{await f.close();}
});

test('actual HTTP exposes full search/dashboard with signed filter-bound cursors and read-only authorization',async()=>{
  const f=await fixture();let handler;const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,'http://localhost').pathname,requestId:crypto.randomUUID()}));
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-query-secret-at-least-32-characters',readRepository:f.repo,workflowRepository:{execute:async()=>assert.fail('read-only')},kernel:{resolvePrincipal:async req=>principal(req.headers['x-qa-org']??ids.org),auth:{api:{getSession:async()=>null}}}});
    const call=async(path,options)=>{const r=await fetch(origin+path,options);return {status:r.status,body:await r.json()};};
    const before=(await f.pool.query('SELECT count(*)::int n FROM workflow_record')).rows[0].n;
    const first=await call('/api/v1/tenders?limit=1&keyword=CCTV&sort=AMOUNT_DESC');assert.equal(first.status,200);assert.equal(first.body.total,61);assert.equal(first.body.items[0].official.amount,120);assert.equal(first.body.appliedFilters.keyword,'CCTV');assert.ok(first.body.nextCursor);
    const cursor=encodeURIComponent(first.body.nextCursor),path=`/api/v1/tenders?limit=1&keyword=CCTV&sort=AMOUNT_DESC&cursor=${cursor}`;
    const next=await call(path);assert.equal(next.status,200);assert.equal(next.body.items[0].official.amount,118);
    assert.equal((await call(path,{headers:{'x-qa-org':ids.other}})).status,400);
    assert.equal((await call(path.replace('CCTV','서버'))).status,400);assert.equal((await call(path+'x')).status,400);
    assert.equal((await call('/api/v1/tenders?keyword=a&keyword=b')).status,400);assert.equal((await call('/api/v1/tenders?priority=RECOMMENDED&priorityBucket=RECOMMENDED')).status,400);assert.equal((await call('/api/v1/tenders?unknown=1')).status,400);
    const dashboard=await call('/api/v1/dashboard');assert.equal(dashboard.status,200);assert.equal(dashboard.body.total,121);assert.equal(dashboard.body.cards.TODAY_DISCOVERED,121);assert.equal(dashboard.body.todayQueue.length,10);assert.equal(dashboard.body.sourceHealth.quality,'UNKNOWN');assert.equal(dashboard.body.trends.status,'AVAILABLE');assert.equal(dashboard.body.trends.days.length,14);assert.equal(dashboard.body.trends.days.at(-1).discovered,121);
    assert.equal((await call('/api/v1/dashboard?asOf=2026-01-01')).status,400);
    assert.equal((await f.pool.query('SELECT count(*)::int n FROM workflow_record')).rows[0].n,before);
    await f.setState(1,{favorite:true,version:2});assert.equal((await call(path)).status,409);
    await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[ids.org]);assert.equal((await call('/api/v1/dashboard')).status,404);
  }finally{await new Promise(resolve=>server.close(resolve));await f.close();}
});

function addHistory(state,records,index,{ordinal,at,disposition='OLDER',deadline=null,title=null}){
  const base=records[index],raw={...base.raw,bidNtceOrd:ordinal,bidNtceNm:title??base.title};
  if(deadline!==null)raw.bidClseDt=kst(deadline);
  const record=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:at});
  const sourceId=sha(`history-source-${record.payloadHash}`),revisionId=sha(`history-revision-${record.payloadHash}`);
  if(disposition==='CURRENT'){
    for(const r of state.revisions)if(r.entityId===record.id&&r.disposition==='CURRENT')r.disposition='OLDER';
    state.current.tenders[record.id]=record;records[index]=record;
  }
  state.sourceRecords.push({id:sourceId,operationId:'tender-service',raw,firstObservedAt:at,lastObservedAt:at,redaction:'ALLOWLIST_V1'});
  state.revisions.push({id:revisionId,entityId:record.id,sourceRecordId:sourceId,payloadHash:record.payloadHash,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition,record});
  return {sourceId,revisionId};
}
const ago=(at,days)=>new Date(Date.parse(at)-days*86400000).toISOString();

async function healthRun(pool,operationId,status,at,{code=null,requests=1,received=0}={}){
  const id=crypto.randomUUID();await pool.query('INSERT INTO ingestion_run(id,operation_id,window_start,window_end,status,started_at,heartbeat_at,completed_at,requests,received,code) VALUES($1,$2,$3,$3,$4,$5,$5,$6,$7,$8,$9)',[id,operationId,'202609010000',status,at,status==='RUNNING'?null:at,requests,received,code]);return id;
}

test('actual dashboard health separates source evidence, control, quota and current-revision supplement counts',async()=>{
  let previousRevision;
  const f=await fixture(3,(state,records,at)=>{previousRevision=state.revisions[1].id;addHistory(state,records,1,{ordinal:'002',at,disposition:'CURRENT'});});
  let handler;const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,'http://localhost').pathname,requestId:crypto.randomUUID()}));
  try{
    const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),successAt=new Date(Date.now()-20*60000).toISOString(),failedAt=new Date(Date.now()-10*60000).toISOString();
    await setSchedulerPolicy({pool:f.pool,policy:{version:1,day,enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{limit:100,externalUsed:20}]))}});
    const record={operationId:'tender-service',window:{start:'202609010000',end:'202609010000'},status:'SUCCEEDED',startedAt:successAt,completedAt:successAt,requests:1,received:7,code:null};
    await f.pool.query('INSERT INTO source_fetch VALUES($1,1,$2,$3,$4,$4,$5)',[sha('health-fetch'),record.operationId,record.status,successAt,record]);
    const importedOnly={...record,operationId:'tender-construction'};
    await f.pool.query('INSERT INTO source_fetch VALUES($1,2,$2,$3,$4,$4,$5)',[sha('health-fetch-only'),importedOnly.operationId,importedOnly.status,successAt,importedOnly]);
    await healthRun(f.pool,'tender-service','SUCCEEDED',successAt,{received:7});
    await healthRun(f.pool,'tender-service','FAILED',failedAt,{code:'private-SENTINEL-https://secret.invalid',requests:2});
    await healthRun(f.pool,'tender-goods','SUCCEEDED',new Date(Date.now()-200*60000).toISOString());
    await healthRun(f.pool,'award-service','RUNNING',failedAt,{requests:0});
    const r=f.records[0];assert.equal((await syncTenderSupplement({pool:f.pool,tenderId:r.id,kind:'regions',serviceKey:'synthetic',fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:1,items:[{bidNtceNo:r.noticeNo,bidNtceOrd:r.noticeOrd,bsnsDivNm:'용역',rgstDt:kst(new Date()),lmtSno:'1',prtcptPsblRgnNm:'서울특별시'}]}}}))})).status,'SUCCEEDED');
    const old=f.records[1],target={tenderId:old.id,revisionId:previousRevision,noticeNo:old.noticeNo,noticeOrd:'001',businessType:'service'},snapshot=buildSupplementSnapshot({kind:'regions',target,items:[]});
    await f.pool.query('INSERT INTO tender_supplement_snapshot VALUES($1,$2,$3,$4,$5,$6)',[snapshot.id,old.id,previousRevision,'regions',snapshot.payload,successAt]);
    await f.pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,requests,snapshot_id) VALUES($1,$2,$3,'regions','SUCCEEDED',$4,$4,1,$5)",[crypto.randomUUID(),old.id,previousRevision,successAt,snapshot.id]);
    await f.pool.query("UPDATE ingestion_daily_usage SET used=10 WHERE service='tender'");
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-health-secret-at-least-32-characters',readRepository:f.repo,workflowRepository:{execute:async()=>assert.fail('read-only')},kernel:{resolvePrincipal:async()=>principal(),auth:{api:{getSession:async()=>null}}}});
    const response=await fetch(origin+'/api/v1/dashboard');assert.equal(response.status,200);const body=await response.json(),h=body.sourceHealth,t=h.services.find(s=>s.service==='tender');
    assert.equal(h.services.length,3);assert.equal(t.operations.length,4);assert.equal(t.operations[0].status,'ERROR');assert.equal(t.operations[0].lastSuccessAt,successAt);assert.equal(t.operations[0].lastAttempt.code,'OTHER_ERROR');assert.equal(t.operations[0].recordedAccess,'SUCCESS_RECORDED');
    assert.equal(t.operations[1].status,'STALE');assert.equal(h.services[1].operations[0].status,'RUNNING');assert.equal(h.services[2].operations[0].status,'UNKNOWN');assert.equal(t.quota.estimatedRemaining,70);assert.equal(h.currentApproval,'UNKNOWN');assert.equal(h.quality,'UNKNOWN');assert.equal(JSON.stringify(body).includes('SENTINEL'),false);
    assert.equal(t.operations[2].recordedAccess,'SUCCESS_RECORDED');assert.equal(t.operations[2].lastAttempt.evidence,'SOURCE_FETCH');
    assert.equal(h.supplements[0].targets,3);assert.equal(h.supplements[0].counts.SUCCEEDED,1);assert.equal(h.supplements[0].counts.MISSING,2);assert.equal(h.supplements[1].counts.MISSING,3);assert.equal(h.collectionAgeCounts.FRESH,3);
    await f.pool.query("UPDATE source_fetch SET record=jsonb_set(record,'{status}','\"FAILED\"') WHERE id=$1",[sha('health-fetch-only')]);assert.equal((await fetch(origin+'/api/v1/dashboard')).status,503);
    await f.pool.query('UPDATE source_fetch SET record=$2 WHERE id=$1',[sha('health-fetch-only'),importedOnly]);
    await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='tender-goods'");assert.equal((await f.repo.dashboard({principal:principal()})).sourceHealth.supplements[0].control,'BLOCKED_BY_TENDER_CONTROL');
    await f.pool.query('UPDATE ingestion_scheduler_policy SET enabled=false');assert.equal((await f.repo.dashboard({principal:principal()})).sourceHealth.services[0].operations[0].control,'PAUSED');
    await f.pool.query("UPDATE ingestion_scheduler_policy SET enabled=true,day=day-1");assert.equal((await f.repo.dashboard({principal:principal()})).sourceHealth.services[0].operations[0].control,'EXPIRED');
    await f.pool.query("UPDATE ingestion_scheduler_policy SET day=day+1");await f.pool.query("UPDATE ingestion_daily_usage SET used=80 WHERE service='tender'");assert.equal((await f.repo.dashboard({principal:principal()})).sourceHealth.services[0].operations[0].control,'QUOTA_EXHAUSTED');
    await healthRun(f.pool,'contract-service','SUCCEEDED',successAt);await healthRun(f.pool,'contract-service','FAILED',successAt,{code:'NETWORK_ERROR'});
    assert.equal((await f.repo.dashboard({principal:principal()})).sourceHealth.services[2].operations[0].status,'ERROR');
    await f.pool.query("UPDATE ingestion_scheduler_policy SET services=jsonb_set(services,'{tender,limit}','\"INVALID_SENTINEL\"')");
    const invalid=await fetch(origin+'/api/v1/dashboard');assert.equal(invalid.status,503);const invalidBody=await invalid.json();assert.equal(invalidBody.error.code,'STATE_INVALID');assert.equal(JSON.stringify(invalidBody).includes('INVALID_SENTINEL'),false);
    await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[ids.org]);assert.equal((await fetch(origin+'/api/v1/dashboard')).status,404);
  }finally{await new Promise(resolve=>server.close(resolve));await f.close();}
});

test('health uses the dashboard snapshot during a concurrent collector status update with bounded query count',async()=>{
  const f=await fixture(121),writer=new pg.Client(f.target);let changed=false,healthQueries=0;
  try{
    const run=await healthRun(f.pool,'tender-service','SUCCEEDED',f.observed);
    await writer.connect();f.trackPid(writer.processID);
    const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{
      const result=await c.query(sql,args);
      if(/^(WITH events|SELECT day::|SELECT service,|SELECT o\.operation|WITH current_runs|WITH selected)/.test(sql))healthQueries++;
      if(sql.startsWith('WITH events')&&!changed){changed=true;await writer.query("UPDATE ingestion_run SET status='FAILED',code='NETWORK_ERROR' WHERE id=$1",[run]);await insertContract({connect:async()=>({query:writer.query.bind(writer),release(){}})},f.records[0].noticeNo);}
      return result;
    }};}};
    const first=await createPostgresWorkspaceRepository({pool:wrapped}).dashboard({principal:principal()});assert.equal(first.sourceHealth.services[0].operations[0].status,'FRESH');assert.equal(first.aggregate.total,121);assert.equal(healthQueries,6);
    assert.equal(first.sourceHealth.contractReferences.scanned,0);
    const next=await f.repo.dashboard({principal:principal()});assert.equal(next.sourceHealth.services[0].operations[0].status,'ERROR');assert.equal(next.sourceHealth.contractReferences.scanned,1);assert.equal(next.sourceHealth.contractReferences.counts.SINGLE_NOTICE_MATCH,1);
  }finally{await writer.end();await f.close();}
});

test('actual dashboard counts full canonical history without late-version inflation and rejects old-history corruption',async()=>{
  let oldId;
  const f=await fixture(121,(state,records,at)=>{
    state.sourceRecords[0].firstObservedAt=ago(at,20);state.sourceRecords[0].lastObservedAt=at;
    oldId=state.revisions[0].id;
    addHistory(state,records,0,{ordinal:'000',at:ago(at,2)});
    addHistory(state,records,0,{ordinal:'002',at:ago(at,1),disposition:'CURRENT'});
    addHistory(state,records,0,{ordinal:'003',at:new Date(Date.parse(ago(at,1))+1000).toISOString(),disposition:'CURRENT'});
    addHistory(state,records,0,{ordinal:'004',at,disposition:'CURRENT',deadline:at});
    addHistory(state,records,1,{ordinal:'002',at,disposition:'CURRENT'});
    addHistory(state,records,2,{ordinal:'001',at,disposition:'CONFLICT',title:'충돌 버전'});
  });
  let handler;const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,'http://localhost').pathname,requestId:crypto.randomUUID()}));
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-trend-secret-at-least-32-characters',readRepository:f.repo,workflowRepository:{execute:async()=>assert.fail('read-only')},kernel:{resolvePrincipal:async()=>principal(),auth:{api:{getSession:async()=>null}}}});
    const r=await f.repo.dashboard({principal:principal()});assert.equal(r.aggregate.total,121);
    assert.equal(r.trends.days.at(-1).discovered,120);assert.equal(r.aggregate.cards.TODAY_DISCOVERED,120);
    assert.equal(r.trends.days.at(-1).amended,1);assert.equal(r.trends.days.at(-2).amended,1);assert.equal(r.trends.days.at(-3).amended,0);
    assert.equal(r.trends.days.at(-1).deadline,1);assert.equal(r.trends.uncertainty.conflictingRevisions,1);assert.equal(r.trends.uncertainty.simultaneousInitialRevisions,1);
    assert.equal(r.trends.coverage,'STORED_DATASET_ONLY');assert.equal(r.trends.historicalCompleteness,'UNKNOWN');
    assert.deepEqual((await f.repo.dashboard({principal:principal(ids.other)})).trends,r.trends);
    const http=await fetch(origin+'/api/v1/dashboard');assert.equal(http.status,200);assert.deepEqual((await http.json()).trends,r.trends);
    await f.pool.query('UPDATE source_record SET last_observed_at=now()');assert.deepEqual((await f.repo.dashboard({principal:principal()})).trends,r.trends);
    await assert.rejects(f.repo.dashboard({principal:principal(),filters:{}}),{code:'VALIDATION_ERROR'});
    const future=new Date(Date.now()+3600000).toISOString();await f.pool.query('UPDATE source_record SET first_observed_at=$2,last_observed_at=$2 WHERE id=$1',[sha('source-120'),future]);
    const skew=await f.repo.dashboard({principal:principal()});assert.equal(skew.aggregate.cards.TODAY_DISCOVERED,119);assert.equal(skew.trends.days.at(-1).discovered,119);assert.equal(skew.trends.uncertainty.futureObservations,1);
    await f.pool.query("UPDATE tender_revision SET record=jsonb_set(record,'{title}','\"tampered history\"') WHERE id=$1",[oldId]);
    await assert.rejects(f.repo.dashboard({principal:principal()}),{code:'STATE_INVALID'});
    const bad=await fetch(origin+'/api/v1/dashboard');assert.equal(bad.status,503);const error=await bad.json();assert.equal(error.error.code,'STATE_INVALID');assert.equal(JSON.stringify(error).includes('tampered history'),false);
    assert.equal((await f.repo.search({principal:principal()})).total,121);
  }finally{await new Promise(resolve=>server.close(resolve));await f.close();}
});

test('actual dashboard keeps history in the cards read-only snapshot across a concurrent timestamp change',async()=>{
  let changedSource;
  const f=await fixture(121,(state,records,at)=>{
    state.sourceRecords[0].firstObservedAt=ago(at,20);
    changedSource=addHistory(state,records,0,{ordinal:'002',at:ago(at,1),disposition:'CURRENT'}).sourceId;
  });
  const writer=new pg.Client(f.target);let fetches=0,changed=false;
  try{
    await writer.connect();f.trackPid(writer.processID);
    const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,values)=>{
      const result=await c.query(sql,values);
      if(sql.startsWith('DECLARE workspace_trend_history')&&!changed){changed=true;await writer.query('UPDATE source_record SET first_observed_at=$2,last_observed_at=$2 WHERE id=$1',[changedSource,f.observed]);}
      if(sql==='FETCH FORWARD 100 FROM workspace_trend_history')fetches++;
      return result;
    }};}};
    const first=await createPostgresWorkspaceRepository({pool:wrapped}).dashboard({principal:principal()});
    assert.equal(changed,true);assert.equal(fetches,2);assert.equal(first.trends.days.at(-2).amended,1);assert.equal(first.trends.days.at(-1).amended,0);
    const next=await f.repo.dashboard({principal:principal()});assert.equal(next.trends.days.at(-2).amended,0);assert.equal(next.trends.days.at(-1).amended,1);
    assert.equal((await f.pool.query("SELECT count(*)::int n FROM pg_cursors WHERE name='workspace_trend_history'")).rows[0].n,0);
  }finally{await writer.end();await f.close();}
});

test('multi-batch search pins one read-only snapshot across a concurrent last-batch workflow mutation',async()=>{
  const f=await fixture();const writer=new pg.Client(f.target);const statements=[];let batches=0;
  try{
    await writer.connect();f.trackPid(writer.processID);const last=f.records.map(x=>x.id).sort().at(-1);
    const wrapped={connect:async()=>{const client=await f.pool.connect();return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(sql,values)=>{
      statements.push(sql);const result=await client.query(sql,values);
      if(sql==='FETCH FORWARD 50 FROM workspace_current_scan'&&++batches===1){const state={...initialWorkflow(),favorite:true};await writer.query('INSERT INTO workflow_record VALUES($1,$2,1,$3,$4)',[ids.org,last,state,new Date()]);}
      return result;
    }};}};
    const repo=createPostgresWorkspaceRepository({pool:wrapped});
    assert.equal((await repo.search({principal:principal(),filters:{favorite:true}})).total,0);
    assert.equal(batches,3);assert.equal(statements[0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');assert.equal(statements.at(-1),'COMMIT');
    assert.equal(statements.filter(sql=>sql.startsWith('DECLARE workspace_current_scan NO SCROLL CURSOR FOR')).length,1);
    assert.equal(statements.filter(sql=>sql==='CLOSE workspace_current_scan').length,1);
    assert.ok(statements.every(sql=>/^(BEGIN|SET|SELECT|COMMIT)/.test(sql)||sql.startsWith('DECLARE workspace_current_scan NO SCROLL CURSOR FOR SELECT t.id,t.source')||['FETCH FORWARD 50 FROM workspace_current_scan','CLOSE workspace_current_scan'].includes(sql)));
    assert.equal((await f.repo.search({principal:principal(),filters:{favorite:true}})).total,1);
  }finally{await writer.end();await f.close();}
});

test('current cursor closes after success and canonical failure; middle FETCH failure rolls back and permits same-pool recovery',async()=>{
  const f=await fixture();const statements=[];let fetches=0,inject=false;
  try{
    const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,values)=>{
      statements.push(sql);
      if(sql==='FETCH FORWARD 50 FROM workspace_current_scan'&&++fetches===2&&inject)return c.query('SELECT 1/0');
      return c.query(sql,values);
    }};}};
    const repo=createPostgresWorkspaceRepository({pool:wrapped});
    const noCursor=async()=>assert.equal((await f.pool.query("SELECT count(*)::int n FROM pg_cursors WHERE name IN ('workspace_current_scan','workspace_trend_history')")).rows[0].n,0);
    assert.equal((await repo.dashboard({principal:principal()})).aggregate.total,121);assert.equal(fetches,3);await noCursor();
    statements.length=0;fetches=0;inject=true;
    await assert.rejects(repo.search({principal:principal()}),{code:'DB_UNAVAILABLE'});
    assert.equal(fetches,2);assert.equal(statements.at(-1),'ROLLBACK');assert.equal(statements.includes('COMMIT'),false);await noCursor();
    inject=false;fetches=0;assert.equal((await repo.search({principal:principal()})).total,121);await noCursor();
    const last=f.records.map(x=>x.id).sort().at(-1);await f.pool.query("UPDATE tender SET title='invalid current' WHERE id=$1",[last]);
    statements.length=0;fetches=0;
    await assert.rejects(repo.search({principal:principal(),filters:{keyword:'no match'}}),{code:'STATE_INVALID'});
    assert.equal(fetches,3);assert.equal(statements.at(-1),'ROLLBACK');assert.equal(statements.includes('COMMIT'),false);await noCursor();
  }finally{await f.close();}
});

async function supplementTargets(f){
  const revisions=new Map((await f.pool.query('SELECT id,current_revision_id FROM tender')).rows.map(r=>[r.id,r.current_revision_id]));
  return f.records.map(r=>({tenderId:r.id,revisionId:revisions.get(r.id),noticeNo:r.noticeNo,noticeOrd:r.noticeOrd,businessType:r.businessType}));
}

test('full scan groups first observations once and preserves legacy earliest-source semantics across history and concurrent change',async()=>{
  let changedSource;const f=await fixture(121,(state,records,at)=>{
    changedSource=state.sourceRecords[0].id;state.sourceRecords[0].firstObservedAt=ago(at,30);
    addHistory(state,records,0,{ordinal:'002',at:ago(at,1),disposition:'CURRENT'});
    addHistory(state,records,1,{ordinal:'000',at:ago(at,15)});
    addHistory(state,records,2,{ordinal:'001',at:ago(at,20),disposition:'CONFLICT',title:'historical conflict'});
    state.sourceRecords[3].lastObservedAt=new Date(Date.parse(at)+1000).toISOString();
  });
  const writer=new pg.Client(f.target);let mutate=false,changed=false;const statements=[];
  try{
    await writer.connect();f.trackPid(writer.processID);
    const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{
      statements.push(sql);const r=await c.query(sql,args);
      if(mutate&&!changed&&sql.startsWith('DECLARE workspace_current_scan')){changed=true;await writer.query('UPDATE source_record SET first_observed_at=$2 WHERE id=$1',[changedSource,ago(f.observed,10)]);}
      return r;
    }};}};
    const repo=createPostgresWorkspaceRepository({pool:wrapped}),filters={limit:100,sort:'FIRST_SEEN_DESC'};
    const a=await repo.search({principal:principal(),filters}),b=await repo.search({principal:principal(),filters,continuation:{fingerprint:a.fingerprint,evaluationAt:a.evaluationAt,anchor:a.nextAnchor}});
    const legacyA=await repo.list({principal:principal(),limit:100}),legacyB=await repo.list({principal:principal(),limit:100,afterId:legacyA.nextId});
    const observed=items=>Object.fromEntries(items.map(i=>[i.id,i.source.firstSeenAt]));
    assert.deepEqual(observed([...a.items,...b.items]),observed([...legacyA.items,...legacyB.items]));assert.equal(a.total,121);
    assert.equal((await repo.get({principal:principal(),tenderId:f.records[0].id})).tender.source.firstSeenAt,ago(f.observed,30));
    const declarations=statements.filter(sql=>sql.startsWith('DECLARE workspace_current_scan'));
    assert.ok(declarations.every(sql=>sql.includes('GROUP BY r2.entity_id')&&!sql.includes('WHERE r2.entity_id=t.id')));
    assert.ok(statements.filter(sql=>sql.startsWith('SELECT t.id,t.source')).every(sql=>sql.includes('WHERE r2.entity_id=t.id')&&!sql.includes('GROUP BY r2.entity_id')));
    mutate=true;const pinned=await repo.search({principal:principal(),filters});assert.equal(changed,true);assert.equal(pinned.fingerprint,a.fingerprint);
    assert.equal((await repo.get({principal:principal(),tenderId:f.records[0].id})).tender.source.firstSeenAt,ago(f.observed,10));
    await assert.rejects(repo.search({principal:principal(),filters,continuation:{fingerprint:pinned.fingerprint,evaluationAt:pinned.evaluationAt,anchor:pinned.nextAnchor}}),{code:'STALE_SOURCE'});
    assert.notEqual((await repo.search({principal:principal(),filters})).fingerprint,pinned.fingerprint);
  }finally{await writer.end();await f.close();}
});
async function seedBatchSnapshot(f,target,kind='regions',count=1,large=false){
  const items=Array.from({length:count},(_,i)=>({bidNtceNo:target.noticeNo,bidNtceOrd:target.noticeOrd,bsnsDivNm:'용역',rgstDt:kst(f.observed),lmtSno:String(i+1),...(kind==='regions'?{prtcptPsblRgnNm:'서울특별시'}:{lmtGrpNo:'1',lcnsLmtNm:'검증 면허',permsnIndstrytyList:large?'가'.repeat(1300):null,indstrytyMfrcFldList:large?'나'.repeat(1300):null})}));
  const built=buildSupplementSnapshot({kind,target,items});
  await f.pool.query('INSERT INTO tender_supplement_snapshot(id,tender_id,revision_id,kind,payload,created_at) VALUES($1,$2,$3,$4,$5,$6)',[built.id,target.tenderId,target.revisionId,kind,built.payload,f.observed]);
  await f.pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,requests,snapshot_id) VALUES($1,$2,$3,$4,'SUCCEEDED',$5,$5,1,$6)",[crypto.randomUUID(),target.tenderId,target.revisionId,kind,f.observed,built.id]);return built;
}

test('actual 51-target batches equal single reads for mixed states, old revisions and bounded UTF8 payload packs',async()=>{
  let oldRevision;const f=await fixture(51,(state,records,at)=>{oldRevision=state.revisions[6].id;addHistory(state,records,6,{ordinal:'002',at,disposition:'CURRENT'});});
  try{
    const targets=await supplementTargets(f);
    await seedBatchSnapshot(f,targets[0]);await seedBatchSnapshot(f,targets[0],'licenses');await seedBatchSnapshot(f,targets[2],'regions',0);
    for(const [index,status] of [[3,'RUNNING'],[4,'FAILED'],[5,'INTERRUPTED']]){
      await seedBatchSnapshot(f,targets[index]);await f.pool.query('INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,requests,code) VALUES($1,$2,$3,$4,$5,$6,$7,1,$8)',[crypto.randomUUID(),targets[index].tenderId,targets[index].revisionId,'regions',status,f.observed,status==='RUNNING'?null:f.observed,status==='RUNNING'?null:status==='FAILED'?'HTTP_ERROR':'RUN_INTERRUPTED']);
    }
    await seedBatchSnapshot(f,{...targets[6],revisionId:oldRevision,noticeOrd:'001'});await seedBatchSnapshot(f,targets[50]);
    for(const [i,n]of [[7,80],[8,80],[9,140]])await seedBatchSnapshot(f,targets[i],'licenses',n,true);
    const sizes=new Map((await f.pool.query('SELECT id,tender_id,octet_length(payload::text) bytes FROM tender_supplement_snapshot')).rows.map(r=>[r.id,r]));
    let metadata=0;const packs=[],got=[];const c=await f.pool.connect();
    try{
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const wrapped={query:async(sql,args)=>{if(sql.startsWith('WITH batch_targets'))metadata++;if(sql.startsWith('SELECT id,payload FROM tender_supplement_snapshot'))packs.push(args[0]);return c.query(sql,args);}};
      for(let offset=0;offset<targets.length;offset+=50)for await(const row of readTenderSupplementsBatch(wrapped,targets.slice(offset,offset+50))){assert.equal(row.index,got.length-offset);got.push(row.supplements);}
      for(let i=0;i<targets.length;i++)assert.deepEqual(got[i],await readTenderSupplements(c,targets[i]));
      await c.query('COMMIT');
    }finally{await c.query('ROLLBACK');c.release();}
    assert.equal(metadata,2);assert.equal(got.length,51);assert.equal(packs.length,4);
    assert.deepEqual(got.slice(0,7).map(x=>x.regions.status),['READY','NOT_COLLECTED','EMPTY_UNVERIFIED','RUNNING','FAILED','INTERRUPTED','NOT_COLLECTED']);
    assert.equal(got[50].regions.status,'READY');assert.equal(got[0].licenses.status,'READY');
    let oversized=0;for(const pack of packs){const bytes=pack.reduce((n,id)=>n+sizes.get(id).bytes,0);if(bytes>1048576){oversized++;assert.equal(new Set(pack.map(id=>sizes.get(id).tender_id)).size,1);}}
    assert.equal(oversized,1);assert.equal(new Set(packs.flat()).size,packs.flat().length);
    assert.equal((await f.repo.search({principal:principal(),filters:{region:'서울'}})).total,2);
    const filters={region:'서울',limit:1},first=await f.repo.search({principal:principal(),filters});
    const continuation={fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:first.nextAnchor};
    const next=await f.repo.search({principal:principal(),filters,continuation});assert.equal(next.total,2);assert.notEqual(first.items[0].id,next.items[0].id);
    await f.setState(0,{favorite:true,version:2});await assert.rejects(f.repo.search({principal:principal(),filters,continuation}),{code:'STALE_SOURCE'});
  }finally{await f.close();}
});

test('actual region batch pins supplement metadata and payload to one snapshot; corrupt license and SQL failures fail closed',async()=>{
  const f=await fixture(121);const writer=new pg.Client(f.target);
  let handler;const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,'http://localhost').pathname,requestId:crypto.randomUUID()}));
  try{
    const targets=await supplementTargets(f);const last=targets.toSorted((a,b)=>a.tenderId<b.tenderId?-1:1).at(-1);
    await seedBatchSnapshot(f,last);const license=await seedBatchSnapshot(f,last,'licenses');await writer.connect();f.trackPid(writer.processID);
    let changed=false,metaQueries=0,corrupt=false,sqlFailure=false;
    const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{
      if(sql.startsWith('SELECT id,payload FROM tender_supplement_snapshot')&&sqlFailure)return c.query('SELECT 1/0');
      const r=await c.query(sql,args);
      if(sql.startsWith('WITH batch_targets')){
        metaQueries++;
        if(!changed){changed=true;await writer.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,requests,code) VALUES($1,$2,$3,'regions','FAILED',now(),now(),1,'HTTP_ERROR')",[crypto.randomUUID(),last.tenderId,last.revisionId]);}
      }
      if(corrupt&&sql.startsWith('SELECT id,payload FROM tender_supplement_snapshot')){const rows=structuredClone(r.rows);const row=rows.find(r=>r.id===license.id);if(row)row.payload.items[0].lcnsLmtNm='tampered-license';return {rows};}
      return r;
    }};}};
    const repo=createPostgresWorkspaceRepository({pool:wrapped});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
    handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-region-batch-secret-at-least32',readRepository:repo,workflowRepository:{execute:async()=>assert.fail('read-only')},kernel:{resolvePrincipal:async()=>principal(),auth:{api:{getSession:async()=>null}}}});
    assert.equal((await repo.search({principal:principal(),filters:{region:'서울'}})).total,1);assert.equal(changed,true);assert.equal(metaQueries,3);
    assert.equal((await repo.search({principal:principal(),filters:{region:'서울'}})).total,0);
    corrupt=true;await assert.rejects(repo.search({principal:principal(),filters:{region:'없는지역'}}),{code:'STATE_INVALID'});
    const response=await fetch(origin+'/api/v1/tenders?region='+encodeURIComponent('없는지역'));assert.equal(response.status,503);const error=await response.json();assert.equal(error.error.code,'STATE_INVALID');assert.equal(Object.hasOwn(error,'items'),false);assert.equal(JSON.stringify(error).includes('tampered-license'),false);corrupt=false;
    sqlFailure=true;await assert.rejects(repo.search({principal:principal(),filters:{region:'서울'}}),{code:'DB_UNAVAILABLE'});sqlFailure=false;
    assert.equal((await repo.search({principal:principal(),filters:{region:'서울'}})).total,0);
    await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[ids.org]);const before=metaQueries;
    await assert.rejects(repo.search({principal:principal(),filters:{region:'서울'}}),{code:'NOT_FOUND'});assert.equal(metaQueries,before);
    assert.equal((await f.pool.query("SELECT count(*)::int n FROM pg_cursors WHERE name='workspace_current_scan'")).rows[0].n,0);
  }finally{await new Promise(resolve=>server.close(resolve));await writer.end();await f.close();}
});
