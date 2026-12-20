import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {syncTenderSupplement} from '../src/server/ingestion/postgres-supplement.mjs';
import {runIngestionTick,setSchedulerPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
import {runIngestionWorker,readSchedulerStatus} from '../src/server/ingestion/ingestion-worker.mjs';
import {selectSupplementCandidates} from '../src/server/ingestion/supplement-schedule.mjs';
const operations=['tender-service','tender-goods','tender-construction','tender-foreign','award-service','contract-service','award-goods','award-construction','award-foreign','contract-goods','contract-construction','contract-foreign'];
const page=(items,rows=1,pageNo=1,totalCount=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,numOfRows:rows,pageNo,totalCount}}}));
const kind=url=>/getOpengResultListInfo(?:Servc|Thng|Cnstwk|Frgcpt)$/.test(new URL(url).pathname)?'opening':new URL(url).pathname.endsWith('LicenseLimit')?'licenses':new URL(url).pathname.endsWith('PrtcptPsblRgn')?'regions':'body';
const opening={bidNtceNo:'AUTO-OPEN',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
async function setup(t,{business='service'}={}){
 assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');assert.equal(process.env.PGTEST_PORT,'55437');assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
 const pool=new Pool({host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max:1});t.after(()=>pool.end());
 const c=await pool.connect();try{let peers=[];for(let i=0;i<100;i++){peers=(await c.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[],'all other E backends absent before DDL');await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{c.release();}
 await createPostgresLiveRepository({pool}).migrate();let at=new Date('2026-09-09T00:00:00.000Z');const now=()=>new Date(at),advance=ms=>at=new Date(+at+ms);
 const seed=async(business='service',no='AUTO-OPEN',ord='001')=>{const raw={bidNtceNo:no,bidNtceOrd:ord,bidNtceNm:'자동 개찰 합성 공고',rgstDt:'2026-09-09 09:00:00'};const r=await syncPostgres({pool,operationId:'tender-'+business,serviceKey:'synthetic-key',rows:1,maxRequests:1,dailyLimit:100,window:{start:'202609090000',end:'202609090900'},now,fetchImpl:async()=>page([raw])});assert.equal(r.status,'SUCCEEDED');return (await pool.query('SELECT id,current_revision_id FROM tender WHERE notice_no=$1',[no])).rows[0];};
 const tender=await seed(business);await setSchedulerPolicy({pool,now,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 for(const op of operations)await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,$2,'incremental','202609090000','202609090003','once','PENDING','2026-09-10')",[randomUUID(),op]);
 const principal={organizationId:randomUUID(),actorId:randomUUID()};await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,$2,'Synthetic opening')",[principal.organizationId,'qa-'+principal.organizationId]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Viewer',true)",[principal.organizationId,principal.actorId]);
 const calls=[];
 const fetchImpl=async url=>{const u=new URL(url),k=kind(url);calls.push(k);assert.notEqual(k,'body','no due date-job in fixture');const common={bidNtceNo:'AUTO-OPEN',bidNtceOrd:'001',bsnsDivNm:'용역',rgstDt:'2026-09-09 09:00:00',lmtSno:'1'};const item=k==='opening'?{...opening,opengCorpInfo:'PRIVATE_COMPANY',bidwinnrBizno:'1234567890'}:k==='regions'?{...common,prtcptPsblRgnNm:'서울'}:{...common,lmtGrpNo:'1',lcnsLmtNm:'정보통신업'};return page([item],Number(u.searchParams.get('numOfRows')),Number(u.searchParams.get('pageNo')));};
 return {pool,now,advance,seed,tender,calls,fetchImpl,read:()=>createPostgresWorkspaceRepository({pool}).opening({principal,tenderId:tender.id}),tick:extra=>runIngestionTick({pool,serviceKey:'synthetic-key',now,rows:1,fetchImpl,...extra})};
}
test('selector kinds are closed, bound and cannot return excluded kinds',async()=>{
 let calls=0;const q={query:async()=>{calls++;return {rows:[]};}};
 for(const kinds of [null,[],Array(1),['opening','opening'],['foreign'],[null],['opening','regions','licenses','opening']])await assert.rejects(selectSupplementCandidates(q,{kinds}),{code:'INVALID_INPUT'});assert.equal(calls,0);
 let values;await selectSupplementCandidates({query:async(_sql,v)=>{values=v;return {rows:[]};}},{kinds:['opening']});assert.deepEqual(values[2],['opening']);
 await assert.rejects(selectSupplementCandidates({query:async()=>({rows:[{tender_id:'a'.repeat(64),revision_id:'b'.repeat(64),kind:'regions',reason:'MISSING',due_at:new Date(0)}]})},{kinds:['opening']}),{code:'DB_UNAVAILABLE'});
});
test('actual E selector supports all four current nonconflicting business openings and no SQL writes',async t=>{
 const f=await setup(t);for(const business of ['goods','construction','foreign'])await f.seed(business,'OTHER-'+business);
 const initial=await selectSupplementCandidates(f.pool,{now:f.now(),kinds:['opening']});assert.equal(initial.length,4);assert.ok(initial.some(x=>x.tenderId===f.tender.id));
 await f.pool.query('BEGIN READ ONLY');try{assert.deepEqual(await selectSupplementCandidates(f.pool,{now:f.now(),kinds:['opening']}),initial);}finally{await f.pool.query('ROLLBACK');}
 await f.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'conflict',entity_id,source_record_id,'other',notice_ord,'CONFLICT',record FROM tender_revision WHERE id=$1",[f.tender.current_revision_id]);
 const remaining=await selectSupplementCandidates(f.pool,{now:f.now(),kinds:['opening']});assert.equal(remaining.length,3);assert.ok(remaining.every(x=>x.tenderId!==f.tender.id));assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,0);
});
test('actual default watch collects public opening with one connection and persists read contract without company inference',async t=>{
 const f=await setup(t),controller=new AbortController(),ticks=[];assert.equal((await f.read()).opening.status,'NOT_COLLECTED');
 const result=await runIngestionWorker({pool:f.pool,serviceKey:'synthetic-key',now:f.now,fetchImpl:f.fetchImpl,signal:controller.signal,onTick:v=>{ticks.push(v);controller.abort();}});
 assert.deepEqual(result,{status:'STOPPED',code:null,ticks:1,requests:3});assert.deepEqual(f.calls,['licenses','opening','regions']);assert.equal(ticks[0].supplements.find(x=>x.kind==='opening').status,'SUCCEEDED');
 const r=await f.read();assert.equal(r.opening.status,'READY');assert.equal(r.linkage,'PUBLIC_SCOPE_ONLY');assert.equal(r.companySubmission,'UNKNOWN');assert.deepEqual(r.opening.snapshot.items,[opening]);assert.doesNotMatch(JSON.stringify(r),/PRIVATE_COMPANY|1234567890|synthetic-key/);
 const usage=Object.fromEntries((await f.pool.query("SELECT service,used FROM ingestion_daily_usage WHERE day='2026-09-09'")).rows.map(r=>[r.service,r.used]));assert.equal(usage.award,1);assert.equal(usage.tender,3);assert.equal((await f.pool.query('SELECT requests FROM ingestion_tick')).rows[0].requests,3);
 assert.equal((await f.tick()).requests,0);f.advance(6*3600000);assert.equal((await selectSupplementCandidates(f.pool,{now:f.now(),kinds:['opening']}))[0].reason,'REFRESH');
});
test('all additional business openings use actual watch, shared award control and restart-safe public read',async t=>{
 for(const business of ['goods','construction','foreign'])await t.test(business,async t=>{
  const f=await setup(t,{business});await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-service'");
  const controller=new AbortController();const r=await runIngestionWorker({pool:f.pool,serviceKey:'synthetic-key',now:f.now,fetchImpl:f.fetchImpl,signal:controller.signal,onTick:()=>controller.abort()});
  assert.equal(r.requests,1);assert.deepEqual(f.calls,['opening']);const view=await f.read();assert.equal(view.opening.status,'READY');assert.equal(view.opening.snapshot.businessType,business);assert.equal(view.companySubmission,'UNKNOWN');assert.deepEqual(view.opening.snapshot.items,[opening]);assert.doesNotMatch(JSON.stringify(view),/PRIVATE_COMPANY|1234567890/);
  assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award'")).rows[0].used,1);
  f.advance(6*3600000);await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='award-service'");assert.equal((await f.tick()).requests,0);assert.equal(f.calls.length,1);
  await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=null WHERE operation_id='award-service'");
  const partial=await f.tick({maxRequests:1,fetchImpl:async()=>page([opening],1,1,2)});assert.equal(partial.requests,1);assert.equal(partial.supplements[0].code,'REQUEST_BUDGET_EXCEEDED');assert.equal((await f.read()).opening.status,'FAILED');assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,1);
 });
});
test('tender and award pauses are independent and status labels identify opening control',async t=>{
 const f=await setup(t);await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-foreign'");
 const first=await f.tick();assert.deepEqual(f.calls,['opening']);assert.equal(first.requests,1);
 let s=await readSchedulerStatus({pool:f.pool,now:f.now});assert.equal(s.supplements.pausedReason,'DENSE_WINDOW');assert.equal(s.supplements.openingPausedReason,null);
 await f.pool.query('UPDATE ingestion_scheduler_operation SET paused_reason=null');await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='award-service'");
 f.calls.length=0;const second=await f.tick();assert.deepEqual(f.calls,['licenses','regions']);assert.equal(second.requests,2);s=await readSchedulerStatus({pool:f.pool,now:f.now});assert.equal(s.supplements.pausedReason,null);assert.equal(s.supplements.openingPausedReason,'PERMANENT_UPSTREAM');
});
test('one exhausted API family cannot suppress the other family in the same tick',async t=>{
 for(const exhausted of ['tender','award'])await t.test(exhausted,async t=>{const f=await setup(t);await f.pool.query('UPDATE ingestion_daily_usage SET used=budget_limit WHERE service=$1',[exhausted]);const result=await f.tick();assert.deepEqual(f.calls,exhausted==='tender'?['opening']:['licenses','regions']);assert.equal(result.requests,f.calls.length);assert.equal(result.supplements.filter(r=>r.code==='DAILY_BUDGET_EXCEEDED').length,1);});
});
test('aborted opening response cannot publish and stops before a second page while preserving reserved use',async t=>{
 const f=await setup(t),controller=new AbortController();await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-foreign'");let calls=0;
 await f.pool.query("INSERT INTO ingestion_tick(id,mode,status,code,requests,started_at,completed_at) VALUES($1,'incremental','SUCCEEDED',null,0,$2,$2)",[randomUUID(),f.now()]);
 await f.pool.query("DELETE FROM ingestion_job WHERE operation_id='contract-service'");
 const jobsBefore=(await f.pool.query('SELECT id,operation_id,status FROM ingestion_job ORDER BY id')).rows;
 const result=await f.tick({signal:controller.signal,fetchImpl:async()=>{calls++;controller.abort();return page([opening],1,1,2);}});
 assert.equal(calls,1);assert.equal(result.code,'RUN_INTERRUPTED');assert.equal(result.requests,1);assert.equal(result.supplements[0].code,'RUN_INTERRUPTED');assert.equal((await f.read()).opening.status,'FAILED');assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
 assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award'")).rows[0].used,1);
 assert.equal(jobsBefore.length,operations.length-1);
 assert.deepEqual((await f.pool.query('SELECT id,operation_id,status FROM ingestion_job ORDER BY id')).rows,jobsBefore,'abort must not plan or mutate replacement body jobs');
});
test('shared tick budget retains partial accounting, not partial snapshots; subsequent complete empty result is unverified',async t=>{
 const f=await setup(t);await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-foreign'");let calls=0;
 const incomplete=await f.tick({maxRequests:1,fetchImpl:async()=>{calls++;return page([opening],1,1,2);}});assert.equal(calls,1);assert.equal(incomplete.requests,1);assert.equal(incomplete.supplements[0].code,'REQUEST_BUDGET_EXCEEDED');assert.equal((await f.read()).opening.snapshot,null);
 assert.deepEqual(await selectSupplementCandidates(f.pool,{now:f.now(),kinds:['opening']}),[]);f.advance(120000);const empty=await f.tick({fetchImpl:async()=>page([])});assert.equal(empty.supplements[0].status,'SUCCEEDED');const r=await f.read();assert.equal(r.opening.status,'EMPTY_UNVERIFIED');assert.equal(r.companySubmission,'UNKNOWN');
});
test('selected revision and pre-abort are checked before a run or HTTP can be created',async t=>{
 const f=await setup(t);await f.seed('service','AUTO-OPEN','002');let calls=0;const collect=extra=>syncTenderSupplement({pool:f.pool,tenderId:f.tender.id,kind:'opening',expectedRevisionId:f.tender.current_revision_id,serviceKey:'synthetic-key',now:f.now,fetchImpl:async()=>{calls++;return page([opening]);},...extra});
 const changed=await collect();assert.equal(changed.code,'STALE_REVISION');assert.equal(changed.runId,null);const controller=new AbortController();controller.abort();assert.equal((await collect({signal:controller.signal})).code,'RUN_INTERRUPTED');assert.equal(calls,0);assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,0);
});
test('abort at publication rolls back successful rows; uncommitted run insertion never returns a fabricated run ID',async t=>{
 for(const phase of ['publish','insert'])await t.test(phase,async t=>{
  const f=await setup(t),controller=new AbortController();let injected=false;
  const wrapped={connect:async()=>{const c=await f.pool.connect();return {on:(...args)=>c.on(...args),removeListener:(...args)=>c.removeListener(...args),release:(...args)=>c.release(...args),query:async(sql,values)=>{const r=await c.query(sql,values);if(!injected&&phase==='publish'&&sql.startsWith("UPDATE tender_supplement_run SET status='SUCCEEDED'")){injected=true;controller.abort();}if(!injected&&phase==='insert'&&sql.startsWith('INSERT INTO tender_supplement_run')){injected=true;throw Error('synthetic insertion failure');}return r;}};}};
  const result=await syncTenderSupplement({pool:wrapped,tenderId:f.tender.id,kind:'opening',serviceKey:'synthetic-key',rows:1,maxRequests:1,now:f.now,signal:controller.signal,fetchImpl:async()=>page([opening])});assert.equal(injected,true);assert.equal(result.code,phase==='publish'?'RUN_INTERRUPTED':'DB_UNAVAILABLE');
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
  if(phase==='insert'){assert.equal(result.runId,null);assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,0);}else{assert.equal((await f.read()).opening.status,'FAILED');assert.equal(result.requests,1);}
 });
});
