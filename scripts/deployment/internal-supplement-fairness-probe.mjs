import pg from 'pg';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresLiveRepository} from '../../src/server/db/postgres-live.mjs';
import {syncPostgres} from '../../src/server/ingestion/postgres-sync.mjs';
import {syncTenderSupplement} from '../../src/server/ingestion/postgres-supplement.mjs';
import {setSchedulerPolicy} from '../../src/server/ingestion/scheduled-runner.mjs';
import {selectSupplementCandidates} from '../../src/server/ingestion/supplement-schedule.mjs';

// Only this invocation's newly created UUID database is writable. No live API or key.
if(process.env.INTERNAL_SUPPLEMENT_QA!=='1')throw Error('SYNTHETIC_QA_OPT_IN_REQUIRED');
const config={host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000};
const name='bidwise_supplement_qa_'+randomUUID().replaceAll('-',''),anchor=new pg.Pool(config);
const base=Date.parse('2026-09-11T03:00:00.000Z'),at=minutes=>new Date(base+minutes*60000);
let pool,created=false,cleanup=false,verified=false,stage='IDENTITY',syntheticRequests=0;
const page=items=>{syntheticRequests++;return new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:items.length,pageNo:1,numOfRows:100}}}));};
try{
 assert.deepEqual((await anchor.query("SELECT current_database() name,current_setting('port') port")).rows[0],{name:'bidwise_internal',port:'55439'});
 await anchor.query(`CREATE DATABASE "${name}" TEMPLATE template0`);created=true;
 await anchor.query(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
 pool=new pg.Pool({...config,database:name});assert.equal((await pool.query('SELECT current_database() name')).rows[0].name,name);
 stage='MIGRATION';await createPostgresLiveRepository({pool}).migrate();
 const seed=async(notice,minute,ordinal='001')=>{
  const raw={bidNtceNo:notice,bidNtceOrd:ordinal,bidNtceNm:'합성 보조 수집 순서 검증',rgstDt:'2026-09-11 09:00:00'};
  const result=await syncPostgres({pool,operationId:'tender-service',serviceKey:'synthetic',window:{start:'202609110000',end:'202609112359'},now:()=>at(minute),maxRequests:1,dailyLimit:1000,fetchImpl:async()=>page([raw])});
  assert.equal(result.status,'SUCCEEDED');return (await pool.query('SELECT id,current_revision_id FROM tender WHERE notice_no=$1',[notice])).rows[0];
 };
 const failure=async(t,code,minute,kind='regions')=>pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,code) VALUES($1,$2,$3,$4,'FAILED',$5,$5,$6)",[randomUUID(),t.id,t.current_revision_id,kind,at(minute),code]);
 const choose=(minute=5,limit=20,kinds=['regions'])=>selectSupplementCandidates(pool,{now:at(minute),limit,kinds});
 stage='OLD_RETRY';const retry=await seed('FAIR-RETRY',0);await failure(retry,'DAILY_BUDGET_EXCEEDED',0);
 const newer=await seed('FAIR-NEW',3);await seed('FAIR-NEW-2',4);
 stage='STARVATION_REPRODUCTION';const first=(await choose(5,1))[0];assert.equal(first.tenderId,retry.id);assert.equal(first.reason,'RETRY');assert.equal(first.dueAt,at(2).toISOString());
 stage='NEW_ARRIVALS';for(let n=0;n<5;n++){await seed('FAIR-STREAM-'+n,6+n);assert.equal((await choose(6+n,1))[0].tenderId,retry.id);}
 stage='IMMUTABLE_OBSERVATION';const original=(await choose(20)).find(r=>r.tenderId===newer.id);assert.equal(original.dueAt,at(3).toISOString());await seed('FAIR-NEW',20);assert.equal((await choose(20)).find(r=>r.tenderId===newer.id).dueAt,original.dueAt);
 stage='CURRENT_REVISION';const corrected=await seed('FAIR-RETRY',21,'002');assert.notEqual(corrected.current_revision_id,retry.current_revision_id);const current=(await choose(21)).find(r=>r.tenderId===retry.id);assert.equal(current.reason,'MISSING');assert.equal(current.dueAt,at(21).toISOString());
 stage='COOLDOWNS';const transient=await seed('FAIR-TRANSIENT',22),semantic=await seed('FAIR-SEMANTIC',22),orphan=await seed('FAIR-ORPHAN',22);
 await failure(transient,'HTTP_ERROR',22);await failure(semantic,'NORMALIZATION_FAILED',22);
 await pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,'regions','RUNNING',$4)",[randomUUID(),orphan.id,orphan.current_revision_id,at(22)]);
 assert.ok(!(await choose(23)).some(r=>[transient.id,semantic.id,orphan.id].includes(r.tenderId)));
 assert.equal((await choose(24)).find(r=>r.tenderId===transient.id).reason,'RETRY');
 assert.equal((await choose(27)).find(r=>r.tenderId===orphan.id).reason,'RECOVER');
 assert.ok(!(await choose(1461)).some(r=>r.tenderId===semantic.id));assert.equal((await choose(1462)).find(r=>r.tenderId===semantic.id).reason,'RETRY');
 stage='SUCCESS_AND_REFRESH';await setSchedulerPolicy({pool,now:()=>at(30),policy:{version:1,day:'2026-09-11',enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{basis:'LOCAL_CAP',limit:1000,externalUsed:null}]))}});
 const result=await syncTenderSupplement({pool,tenderId:transient.id,kind:'regions',serviceKey:'synthetic',now:()=>at(30),fetchImpl:async()=>page([])});assert.equal(result.status,'SUCCEEDED');assert.equal(result.quality,'EMPTY_UNVERIFIED');
 assert.ok(!(await choose(389)).some(r=>r.tenderId===transient.id));const refresh=(await choose(390)).find(r=>r.tenderId===transient.id);assert.equal(refresh.reason,'REFRESH');assert.equal(refresh.dueAt,at(390).toISOString());
 stage='READ_ONLY';const client=await pool.connect();try{await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const before=(await client.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n;await selectSupplementCandidates(client,{now:at(30),limit:20,kinds:['opening']});assert.equal((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only,'on');assert.equal((await client.query('SELECT count(*)::int n FROM tender_supplement_run')).rows[0].n,before);await client.query('COMMIT');}finally{client.release();}
 const succeed=async(id,kind,minute)=>{const result=await syncTenderSupplement({pool,tenderId:id,kind,serviceKey:'synthetic',now:()=>at(minute),fetchImpl:async()=>page([])});assert.equal(result.status,'SUCCEEDED');};
 stage='RECOVER_COMPETITION';for(const {id}of(await pool.query('SELECT id FROM tender')).rows)await succeed(id,'regions',50);
 const recovering=await seed('FAIR-RECOVER-WAIT',60);await pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,'regions','RUNNING',$4)",[randomUUID(),recovering.id,recovering.current_revision_id,at(60)]);
 await seed('FAIR-RECOVER-LATE',66);const recoverHead=(await choose(67,1))[0];assert.equal(recoverHead.tenderId,recovering.id);assert.equal(recoverHead.reason,'RECOVER');assert.equal(recoverHead.dueAt,at(65).toISOString());await succeed(recovering.id,'regions',67);
 stage='REFRESH_COMPETITION';const known=(await pool.query('SELECT id FROM tender')).rows.map(r=>r.id);await succeed(transient.id,'licenses',99);
 for(const id of known.filter(id=>id!==transient.id))await succeed(id,'licenses',100);
 const newest=await seed('FAIR-REFRESH-LATE',461);const refreshHead=(await choose(462,1,['licenses']))[0];assert.equal(refreshHead.tenderId,transient.id);assert.equal(refreshHead.reason,'REFRESH');assert.equal(refreshHead.dueAt,at(459).toISOString());
 stage='KIND_AND_ORDER';const expected=[...known.map(tenderId=>({tenderId,kind:'licenses',reason:'REFRESH',dueAt:at(tenderId===transient.id?459:460).toISOString()})),{tenderId:newest.id,kind:'licenses',reason:'MISSING',dueAt:at(461).toISOString()}].sort((a,b)=>a.dueAt.localeCompare(b.dueAt)||a.tenderId.localeCompare(b.tenderId));
 const licenses=await choose(462,20,['licenses']);assert.equal(licenses.length,known.length+1);assert.ok(licenses.length>0);const project=rows=>rows.map(({tenderId,kind,reason,dueAt})=>({tenderId,kind,reason,dueAt}));assert.deepEqual(project(licenses),expected);assert.deepEqual(project(await choose(462,7,['licenses'])),expected.slice(0,7));
 verified=true;
}catch{console.error(JSON.stringify({status:'FAILED',stage,realApiRequests:0}));process.exitCode=1;}
finally{
 try{await pool?.end();if(created){await anchor.query(`DROP DATABASE "${name}"`);cleanup=true;}}catch{console.error(JSON.stringify({status:'FAILED',code:'QA_CLEANUP_UNCONFIRMED',ownedDatabase:created?name:null}));process.exitCode=1;}
 await anchor.end();if(verified&&cleanup)console.log(JSON.stringify({status:'VERIFIED',oldRetryPrecedesNewMissing:true,newArrivalsDoNotStarveDueRetry:true,sourceFirstObservationStable:true,currentRevisionOnly:true,transientAndSemanticCooldownPreserved:true,recoveryAndRefreshDuePreserved:true,recoverAndRefreshPrecedeLaterMissing:true,readOnlySelector:true,kindFilteringAndStableOrder:true,independentTopSevenVerified:true,syntheticRequests,realApiRequests:0,ownedDatabaseRemoved:true}));
}
