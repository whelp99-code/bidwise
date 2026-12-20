import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {normalizeSupplementRows,buildSupplementSnapshot} from '../src/server/ingestion/supplement-normalize.mjs';
import {fetchSupplementPage} from '../src/server/ingestion/supplement-client.mjs';
import {createRequestBudget} from '../src/server/ingestion/live-client.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {syncTenderSupplement} from '../src/server/ingestion/postgres-supplement.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {setSchedulerPolicy} from '../src/server/ingestion/scheduled-runner.mjs';
import {readTenderOpening,readTenderSupplements,readTenderSupplementsBatch} from '../src/server/db/postgres-supplement-read.mjs';
const target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),noticeNo:'OPEN-1',noticeOrd:'001',businessType:'service'};
const item={bidNtceNo:'OPEN-1',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
const response=(items,pageNo=1,rows=1,totalCount=items.length)=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,pageNo,numOfRows:rows,totalCount}}}));
const now=()=>new Date('2026-09-09T00:00:00.000Z');
const policy={version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}};
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'33333333-3333-4333-8333-333333333333'};
test('opening exact fields, no private values, no order coercion and stable public-only snapshot',()=>{
 const rows=normalizeSupplementRows({kind:'opening',target,serviceKey:'private-key',items:[{...item,opengCorpInfo:'PRIVATE_COMPANY',bidwinnrBizno:'1234567890',opengRsltNtcCntnts:'private-key'},{...item,bidNtceOrd:'1',progrsDivCdNm:'untrusted status'}]});
 assert.deepEqual(rows,[item,{...item,bidNtceOrd:'1',progrsDivCdNm:'UNKNOWN'}]);
 const a=buildSupplementSnapshot({kind:'opening',target,items:rows}),b=buildSupplementSnapshot({kind:'opening',target,items:[...rows].reverse()});
 assert.equal(a.id,b.id);assert.equal(a.payload.quality,'PUBLIC_RESULTS_PRESENT');assert.equal(a.payload.noticeOrd,'001');assert.doesNotMatch(JSON.stringify(a),/PRIVATE_COMPANY|1234567890|private-key/);
 for(const patch of [{rbidNo:0},{bidNtceOrd:' 001'},{bidClsfcNo:''},{bidNtceNo:'FOREIGN'},{bidNtceNo:'01012345678'}])assert.throws(()=>normalizeSupplementRows({kind:'opening',target,items:[{...item,...patch}]}));
 assert.throws(()=>normalizeSupplementRows({kind:'opening',target:{...target,businessType:'unknown'},items:[]}));
 assert.throws(()=>normalizeSupplementRows({kind:'opening',target,items:[item,item]}));
 assert.throws(()=>buildSupplementSnapshot({kind:'opening',target,items:[{...item,bidwinnrBizno:'1234567890'}]}));
});
test('opening client reserves before fixed-host notice4 GET and strips unapproved response fields',async()=>{
 let reserved=0;const budget=createRequestBudget(1);
 const result=await fetchSupplementPage({kind:'opening',target,serviceKey:'a%2Bb',rows:1,budget,beforeRequest:async()=>{reserved++;},fetchImpl:async(url,options)=>{
  const u=new URL(url);assert.equal(reserved,1);assert.equal(u.origin,'https://apis.data.go.kr');assert.equal(u.pathname,'/1230000/as/ScsbidInfoService/getOpengResultListInfoServc');
  assert.equal(u.searchParams.get('inqryDiv'),'4');assert.equal(u.searchParams.get('serviceKey'),'a+b');assert.equal(u.searchParams.get('bidNtceNo'),target.noticeNo);assert.equal(u.searchParams.has('bidNtceOrd'),false);assert.equal(options.redirect,'error');
  return response([{...item,opengCorpInfo:'PRIVATE'}]);
 }});assert.deepEqual(result.items,[item]);assert.equal(budget.used,1);
});
async function setup(t){
 assert.equal(process.env.PGTEST_HOST,'/tmp/bidwise-pg-live03-socket');assert.equal(process.env.PGTEST_PORT,'55437');assert.equal(process.env.PGWORKFLOW_TEST_DATABASE,'bidwise_product01_test');
 const pool=new Pool({host:process.env.PGTEST_HOST,port:55437,database:process.env.PGWORKFLOW_TEST_DATABASE,max:2});t.after(()=>pool.end());
 const c=await pool.connect();try{let peers=[];for(let i=0;i<100;i++){peers=(await c.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[]);await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{c.release();}
 const live=createPostgresLiveRepository({pool});await live.migrate();await live.migrate();
 const raw={bidNtceNo:item.bidNtceNo,bidNtceOrd:item.bidNtceOrd,bidNtceNm:'합성 개찰 공고',rgstDt:'2026-09-09 09:00:00'};
 const result=await syncPostgres({pool,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:1,maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>response([raw])});assert.equal(result.status,'SUCCEEDED');
 const r=(await pool.query('SELECT id,current_revision_id FROM tender')).rows[0],fixed={...target,tenderId:r.id,revisionId:r.current_revision_id};
 await setSchedulerPolicy({pool,policy,now});
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'test','Test')",[principal.organizationId]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Viewer',true)",[principal.organizationId,principal.actorId]);
 const collect=extra=>syncTenderSupplement({pool,tenderId:r.id,kind:'opening',serviceKey:'synthetic-key',rows:1,maxRequests:5,now,fetchImpl:async()=>response([item]),...extra});
 const read=()=>createPostgresWorkspaceRepository({pool}).opening({principal,tenderId:r.id});
 return {pool,live,target:fixed,collect,read};
}
test('actual E complete pagination, award quota, immutable snapshot, restart read and existing supplement separation',async t=>{
 const f=await setup(t);assert.equal((await f.read()).opening.status,'NOT_COLLECTED');let calls=0;
 const options={fetchImpl:async(url)=>{calls++;const page=Number(new URL(url).searchParams.get('pageNo'));return response([{...item,rbidNo:String(page-1)}],page,1,2);}};
 const before=(await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-09'")).rows[0].used;
 const result=await f.collect(options);assert.equal(result.status,'SUCCEEDED',JSON.stringify(result));assert.equal(calls,2);
 assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award' AND day='2026-09-09'")).rows[0].used,2);
 assert.equal((await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-09'")).rows[0].used,before);
 const read=await f.read();assert.equal(read.opening.status,'READY');assert.equal(read.linkage,'PUBLIC_SCOPE_ONLY');assert.equal(read.companySubmission,'UNKNOWN');assert.equal(read.opening.snapshot.items.length,2);
 assert.equal((await f.collect(options)).snapshotId,result.snapshotId);assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,1);
 assert.deepEqual(await readTenderSupplements(f.pool,f.target),{regions:{status:'NOT_COLLECTED',snapshot:null,observedAt:null,lastAttempt:null},licenses:{status:'NOT_COLLECTED',snapshot:null,observedAt:null,lastAttempt:null}});
 const batch=[];for await(const r of readTenderSupplementsBatch(f.pool,[f.target]))batch.push(r);assert.equal(batch[0].supplements.regions.status,'NOT_COLLECTED');
 await assert.rejects(f.pool.query("UPDATE tender_supplement_snapshot SET payload='{}'"));
 assert.equal((await f.pool.query('SELECT record FROM tender')).rows[0].record.raw.bidClsfcNo,undefined);
});
test('failed/partial/duplicate collection never replaces prior success; budgets and paused award block fetch',async t=>{
 const f=await setup(t),ok=await f.collect();assert.equal(ok.status,'SUCCEEDED');
 for(const fetchImpl of [async()=>response([],1,1,2),async(url)=>response([item],Number(new URL(url).searchParams.get('pageNo')),1,2),async()=>response([{...item,bidNtceNo:'OTHER'}])]){
  const r=await f.collect({fetchImpl});assert.equal(r.status,'FAILED');const view=await f.read();assert.equal(view.opening.status,'FAILED');assert.equal(view.opening.snapshot.items.length,1);
 }
 let calls=0;await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='award-service'");
 assert.equal((await f.collect({fetchImpl:async()=>{calls++;return response([item]);}})).code,'PAUSED');assert.equal(calls,0);
 await f.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=null WHERE operation_id='award-service'");
 await f.pool.query("UPDATE ingestion_daily_usage SET used=budget_limit WHERE service='award'");
 assert.equal((await f.collect({fetchImpl:async()=>{calls++;}})).code,'DAILY_BUDGET_EXCEEDED');assert.equal(calls,0);
});
test('source advances or conflicts during network prevent publication; inactive principal cannot read',async t=>{
 const f=await setup(t);
 const result=await f.collect({fetchImpl:async()=>{
  await f.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'conflict',entity_id,source_record_id,'different',notice_ord,'CONFLICT',record FROM tender_revision WHERE id=$1",[f.target.revisionId]);return response([item]);
 }});assert.equal(result.code,'STALE_REVISION');assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,0);
 await assert.rejects(f.read(),{code:'STALE_SOURCE'});
 await f.pool.query('UPDATE workflow_member SET active=false');await assert.rejects(f.read(),{code:'NOT_FOUND'});
});
test('opening publication rejects a newly promoted canonical revision and new revision read has no old snapshot',async t=>{
 const f=await setup(t),first=await f.collect();assert.equal(first.status,'SUCCEEDED');
 const result=await f.collect({fetchImpl:async()=>{
  const raw={bidNtceNo:item.bidNtceNo,bidNtceOrd:item.bidNtceOrd,bidNtceNm:'수정된 합성 공고',rgstDt:'2026-09-09 09:00:00',chgDt:'2026-09-09 10:00:00'};
  const changed=await syncPostgres({pool:f.pool,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:1,maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>response([raw])});assert.equal(changed.status,'SUCCEEDED');return response([item]);
 }});
 assert.equal(result.code,'STALE_REVISION');assert.notEqual((await f.read()).tenderRevisionId,f.target.revisionId);assert.equal((await f.read()).opening.status,'NOT_COLLECTED');
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM tender_supplement_snapshot')).rows[0].n,1);
});
test('empty full result remains unverified and missing policy creates no network request',async t=>{
 const f=await setup(t);const r=await f.collect({fetchImpl:async()=>response([])});assert.equal(r.status,'SUCCEEDED');assert.equal((await f.read()).opening.status,'EMPTY_UNVERIFIED');
 await f.pool.query('DELETE FROM ingestion_scheduler_policy');let calls=0;
 assert.equal((await f.collect({fetchImpl:async()=>{calls++;}})).code,'POLICY_MISSING');assert.equal(calls,0);
});
test('operator CLI performs a separate-process E collection without migration or policy writes',async t=>{
 const f=await setup(t),exec=promisify(execFile),script=path.resolve('scripts/opening-sync.mjs');
 const today=new Date(Date.now()+32400000).toISOString().slice(0,10);await setSchedulerPolicy({pool:f.pool,policy:{...policy,day:today},now:()=>new Date()});
 const before=(await f.pool.query('SELECT * FROM ingestion_scheduler_policy')).rows;
 const preload='data:text/javascript,'+encodeURIComponent(`globalThis.fetch=async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:1,items:[${JSON.stringify({...item,opengCorpInfo:'PRIVATE_COMPANY'})}]}}}));`);
 const noargs=await exec(process.execPath,[script]);assert.match(noargs.stdout,/usage/);
 const connectionString='postgresql://localhost/bidwise_product01_test?host='+encodeURIComponent('/tmp/bidwise-pg-live03-socket')+'&port=55437';
 const result=await exec(process.execPath,['--import',preload,script,'--run','--tender',f.target.tenderId],{env:{...process.env,DATABASE_URL:connectionString,DATA_GO_KR_SERVICE_KEY:'synthetic-key'}});
 assert.equal(JSON.parse(result.stdout).status,'SUCCEEDED');assert.doesNotMatch(result.stdout+result.stderr,/synthetic-key|PRIVATE_COMPANY/);
 assert.equal((await f.read()).opening.status,'READY');assert.deepEqual((await f.pool.query('SELECT * FROM ingestion_scheduler_policy')).rows,before);
});
