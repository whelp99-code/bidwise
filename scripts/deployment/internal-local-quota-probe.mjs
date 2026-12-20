import pg from 'pg';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresLiveRepository} from '../../src/server/db/postgres-live.mjs';
import {setSchedulerPolicy,runIngestionTick,renewLocalCapPolicy,pauseScheduler} from '../../src/server/ingestion/scheduled-runner.mjs';
import {readSchedulerStatus} from '../../src/server/ingestion/ingestion-worker.mjs';
import {syncPostgres} from '../../src/server/ingestion/postgres-sync.mjs';
import {syncTenderSupplement} from '../../src/server/ingestion/postgres-supplement.mjs';
import {syncFinalWinner} from '../../src/server/ingestion/postgres-final-winner.mjs';
import {createPostgresCompanyProfileRepository} from '../../src/server/db/postgres-company-profile.mjs';
import {createPostgresSubmissionScopeRepository} from '../../src/server/db/postgres-submission-scope.mjs';
import {createPostgresWorkflowRepository} from '../../src/server/db/postgres-workflow.mjs';
import {probeQuotaReplenishment} from './probe-quota-replenishment.mjs';

// No live API/key; only a database created by this invocation can be changed/dropped.
if(process.env.INTERNAL_QUOTA_QA!=='1')throw Error('SYNTHETIC_QA_OPT_IN_REQUIRED');
const config={host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000};
const anchor=new pg.Pool(config),name='bidwise_quota_qa_'+randomUUID().replaceAll('-','');
const now=()=>new Date('2026-09-11T03:00:00.000Z'),services=['tender','award','contract'];
const localPolicy=limit=>({version:1,day:'2026-09-11',enabled:true,services:Object.fromEntries(services.map(s=>[s,{basis:'LOCAL_CAP',limit,externalUsed:null}]))});
let created=false,pool,stage='IDENTITY',verified=false,cleanup=false;
try{
 const identity=(await anchor.query("SELECT current_database() name,current_setting('port') port")).rows[0];assert.deepEqual(identity,{name:'bidwise_internal',port:'55439'});
 await anchor.query(`CREATE DATABASE "${name}" TEMPLATE template0`);created=true;
 await anchor.query(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
 pool=new pg.Pool({...config,database:name});stage='MIGRATION';await createPostgresLiveRepository({pool}).migrate();
 stage='LOCAL_POLICY';await setSchedulerPolicy({pool,policy:localPolicy(3),now});
 const stored=(await pool.query('SELECT services FROM ingestion_scheduler_policy')).rows[0].services;assert.deepEqual(stored,localPolicy(3).services);
 stage='MISSING_LEDGER';await pool.query("DELETE FROM ingestion_daily_usage WHERE service='contract'");
 const missing=(await readSchedulerStatus({pool,now})).quota.find(q=>q.service==='contract');assert.equal(missing.used,null);assert.equal(missing.remaining,null);
 await setSchedulerPolicy({pool,policy:localPolicy(3),now});
 stage='LOWER_LEDGER_CAP';await pool.query("UPDATE ingestion_daily_usage SET budget_limit=1 WHERE service='contract'");
 assert.equal((await readSchedulerStatus({pool,now})).quota.find(q=>q.service==='contract').remaining,1);
 await setSchedulerPolicy({pool,policy:localPolicy(3),now});
 let calls=0;
 const fetchImpl=async url=>{calls++;return {ok:true,status:200,json:async()=>({response:{header:{resultCode:'00'},body:{totalCount:0,pageNo:Number(url.searchParams.get('pageNo')),numOfRows:Number(url.searchParams.get('numOfRows')),items:[]}}})};};
 stage='BOUNDED_TICKS';for(let i=0;i<6;i++){const r=await runIngestionTick({pool,serviceKey:'synthetic-quota-fixture',now,maxRequests:20,fetchImpl});assert.notEqual(r.status,'FAILED');}
 const usage=(await pool.query('SELECT service,used,budget_limit FROM ingestion_daily_usage ORDER BY service')).rows;
 assert.ok(calls>0&&calls<=9);assert.equal(usage.reduce((n,r)=>n+r.used,0),calls);assert.ok(usage.every(r=>r.used<=3&&r.budget_limit===3));
 stage='STATUS';const status=await readSchedulerStatus({pool,now});assert.equal(status.policy.state,'ACTIVE');
 for(const q of status.quota){assert.equal(q.basis,'LOCAL_CAP');assert.equal(q.externalUsed,null);assert.equal(q.portalRemaining,'UNKNOWN');assert.equal(q.remaining,Math.max(0,3-q.used));}
 stage='EXPIRY';const expired=await runIngestionTick({pool,serviceKey:'synthetic-quota-fixture',now:()=>new Date('2026-09-12T03:00:00Z'),fetchImpl});assert.equal(expired.code,'POLICY_EXPIRED');assert.equal(expired.requests,0);
 stage='PORTAL_LIMIT';await setSchedulerPolicy({pool,policy:localPolicy(6),now});
 await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id<>'tender-service'");
 await pool.query("UPDATE ingestion_job SET not_before=$1,status='RETRY' WHERE operation_id='tender-service' AND status IN ('PENDING','RETRY')",[now().toISOString()]);
 await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,'tender-service','incremental','202609010000','202609010001','quota-limit-fixture','PENDING',$2)",[randomUUID(),now().toISOString()]);
 let limitedCalls=0;const limited=async()=>{limitedCalls++;return {ok:true,status:200,json:async()=>({response:{header:{resultCode:'22'},body:{}}})};};
 await runIngestionTick({pool,serviceKey:'synthetic-quota-fixture',now,fetchImpl:limited});assert.equal(limitedCalls,1);
 assert.ok((await pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%'")).rows.every(r=>r.paused_reason==='PERMANENT_UPSTREAM'));
 await runIngestionTick({pool,serviceKey:'synthetic-quota-fixture',now,fetchImpl:limited});assert.equal(limitedCalls,1);
 stage='LEGACY';const legacy={version:1,day:'2026-09-11',enabled:true,services:Object.fromEntries(services.map(s=>[s,{limit:20,externalUsed:10}]))};
 await setSchedulerPolicy({pool,policy:legacy,now});assert.ok((await pool.query('SELECT budget_limit FROM ingestion_daily_usage')).rows.every(r=>r.budget_limit===10));
 stage='SUPPLEMENT_DENIAL';await setSchedulerPolicy({pool,policy:localPolicy(20),now});
 await pool.query('UPDATE ingestion_scheduler_operation SET paused_reason=NULL');
 const raw={bidNtceNo:'QA-DENIAL',bidNtceOrd:'001',bidNtceNm:'synthetic tender',rgstDt:'2026-09-11 09:00:00'};
 const response=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,totalCount:items.length,pageNo:1,numOfRows:100}}}));
 assert.equal((await syncPostgres({pool,operationId:'tender-service',serviceKey:'synthetic',window:{start:'202609110000',end:'202609112359'},now,maxRequests:1,dailyLimit:20,fetchImpl:async()=>response([raw])})).status,'SUCCEEDED');
 const tenderId=(await pool.query('SELECT id FROM tender')).rows[0].id;
 let deniedCalls=0;const denied=async()=>{deniedCalls++;return new Response(JSON.stringify({response:{header:{resultCode:'22'}}}));};
 const supplement=extra=>syncTenderSupplement({pool,tenderId,kind:'regions',serviceKey:'synthetic',now,fetchImpl:denied,...extra});
 const allPaused=async service=>assert.ok((await pool.query('SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE $1',[service+'-%'])).rows.every(r=>r.paused_reason==='PERMANENT_UPSTREAM'));
 assert.equal((await supplement()).code,'PORTAL_ERROR');assert.equal(deniedCalls,1);await allPaused('tender');
 assert.equal((await supplement({kind:'licenses'})).code,'PAUSED');assert.equal(deniedCalls,1);
 stage='OPENING_DENIAL';assert.equal((await supplement({kind:'opening'})).code,'PORTAL_ERROR');assert.equal(deniedCalls,2);await allPaused('award');
 assert.equal((await supplement({kind:'opening'})).code,'PAUSED');assert.equal(deniedCalls,2);
 stage='CONCURRENT_MAIN_PAUSE';await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id LIKE 'tender-%'");
 const checkpointBefore=(await pool.query("SELECT window_end FROM ingestion_checkpoint WHERE operation_id='tender-goods'")).rows;
 let releasePage,firstRequested,mainCalls=0;
 const pageGate=new Promise(resolve=>{releasePage=resolve;}),started=new Promise(resolve=>{firstRequested=resolve;});
 const inFlight=syncPostgres({pool,operationId:'tender-goods',serviceKey:'synthetic',window:{start:'202609110000',end:'202609112359'},now,rows:1,maxRequests:3,dailyLimit:20,fetchImpl:async()=>{mainCalls++;firstRequested();await pageGate;return new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items:[{...raw,bidNtceNo:'QA-RACE-1'}],totalCount:2,pageNo:1,numOfRows:1}}}));}});
 let startTimer,pauseResult;
 try{await Promise.race([started,new Promise((_,reject)=>{startTimer=setTimeout(()=>reject(Error('MAIN_NOT_STARTED')),5000);})]);pauseResult=await supplement();}
 finally{clearTimeout(startTimer);releasePage();}
 const mainResult=await inFlight;assert.equal(pauseResult.code,'PORTAL_ERROR');assert.equal(mainResult.code,'PAUSED');assert.equal(mainCalls,1);assert.equal(mainResult.requests,1);assert.equal(deniedCalls,3);
 assert.deepEqual((await pool.query("SELECT window_end FROM ingestion_checkpoint WHERE operation_id='tender-goods'")).rows,checkpointBefore);
 assert.equal((await pool.query("SELECT count(*)::int n FROM tender WHERE notice_no='QA-RACE-1'")).rows[0].n,0);
 stage='WINNER_CONTEXT';const principal={organizationId:randomUUID(),actorId:randomUUID()},secret='ab'.repeat(32),target={principal,tenderId};
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,$2,'synthetic')",[principal.organizationId,principal.organizationId]);
 await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Admin',true)",[principal.organizationId,principal.actorId]);
 const company=createPostgresCompanyProfileRepository({pool,identitySecret:secret}),scope=createPostgresSubmissionScopeRepository({pool}),workflow=createPostgresWorkflowRepository({pool,participationEvidence:'WORKSPACE_RULES'});
 const doc=await company.registerEvidence({principal,command:{requestId:randomUUID(),sourceLabel:'synthetic',contentText:'NO_PRIVATE_NUMBER_HERE',rightsConfirmed:true}});
 await company.reviewIdentity({principal,command:{requestId:randomUUID(),expectedVersion:0,action:'APPROVE',payload:{businessRegistrationNumber:'0123456789',evidenceId:doc.id,reason:'synthetic review',validUntil:'2027-09-09T00:00:00.000Z',acknowledged:true}}});
 const send=async(type,payload={})=>workflow.execute({...target,command:{requestId:randomUUID(),expectedVersion:(await scope.get(target)).context.workflowVersion,type,payload}});
 await send('START_REVIEW');await send('APPROVE_PARTICIPATION',{reason:'synthetic',assigneeId:principal.actorId,acknowledgeUnknown:true});await send('MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'});
 // Final-winner reservations use database time, not the deterministic tick clock.
 const currentDay=(await pool.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS day")).rows[0].day;
 await setSchedulerPolicy({pool,policy:{...localPolicy(20),day:currentDay}});await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id LIKE 'award-%'");
 const opening={...raw,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'};
 assert.equal((await supplement({kind:'opening',now:()=>new Date(),fetchImpl:async()=>response([opening])})).status,'SUCCEEDED');
 const view=await scope.get(target);await scope.execute({...target,command:{requestId:randomUUID(),expectedVersion:0,type:'APPROVE',payload:{reason:'synthetic receipt',expectedWorkflowVersion:view.context.workflowVersion,sourceRevision:view.context.sourceRevision,submissionEventId:view.context.submissionEventId,openingRunId:view.context.openingRunId,evidenceId:doc.id,bidClsfcNo:'1',rbidNo:'000'}}});
 stage='WINNER_DENIAL';const collect=()=>syncFinalWinner({pool,...target,serviceKey:'synthetic',identitySecret:secret,fetchImpl:denied});
 assert.equal((await collect()).code,'PORTAL_ERROR');assert.equal(deniedCalls,4);await allPaused('award');
 assert.equal((await collect()).code,'PAUSED');assert.equal((await supplement({kind:'opening',now:()=>new Date()})).code,'PAUSED');assert.equal(deniedCalls,4);
 stage='RENEWAL_CURRENT';const policyBefore=(await pool.query('SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy')).rows[0];
 const todayNow=()=>new Date(policyBefore.day+'T01:00:00Z'),tomorrowNow=()=>new Date(+todayNow()+86400000),tomorrow=new Date(+tomorrowNow()+32400000).toISOString().slice(0,10);
 assert.equal((await renewLocalCapPolicy({pool,now:todayNow})).status,'CURRENT');
 const priorUsage=(await pool.query('SELECT service,day::text,used,budget_limit,updated_at FROM ingestion_daily_usage ORDER BY day,service')).rows;
 const operationsBefore=(await pool.query('SELECT operation_id,paused_reason FROM ingestion_scheduler_operation ORDER BY operation_id')).rows;
 const checkpointsBefore=(await pool.query('SELECT * FROM ingestion_checkpoint ORDER BY operation_id')).rows;
 // Existing future-day reservations must survive a restart/renewal.
 await pool.query("INSERT INTO ingestion_daily_usage(service,day,used,budget_limit,updated_at) VALUES('award',$1,2,20,$2)",[tomorrow,tomorrowNow().toISOString()]);
 stage='RENEWAL_BUSY';const blocker=await pool.connect();await blocker.query('SELECT pg_advisory_lock($1)',[73103200]);
 try{assert.equal((await renewLocalCapPolicy({pool,now:tomorrowNow})).code,'COORDINATOR_BUSY');}finally{await blocker.query('SELECT pg_advisory_unlock($1)',[73103200]);blocker.release();}
 assert.equal((await pool.query('SELECT day::text AS day FROM ingestion_scheduler_policy')).rows[0].day,policyBefore.day);
 stage='RENEWAL_ATOMIC_CONFLICT';await pool.query("UPDATE ingestion_daily_usage SET budget_limit=19 WHERE service='award' AND day=$1",[tomorrow]);
 await assert.rejects(renewLocalCapPolicy({pool,now:tomorrowNow}),{code:'POLICY_CONFLICT'});
 assert.equal((await pool.query("SELECT count(*)::int n FROM ingestion_daily_usage WHERE service='tender' AND day=$1",[tomorrow])).rows[0].n,0);
 assert.equal((await pool.query('SELECT day::text AS day FROM ingestion_scheduler_policy')).rows[0].day,policyBefore.day);
 assert.deepEqual((await pool.query("SELECT used,budget_limit FROM ingestion_daily_usage WHERE service='award' AND day=$1",[tomorrow])).rows[0],{used:2,budget_limit:19});
 await pool.query("UPDATE ingestion_daily_usage SET budget_limit=20 WHERE service='award' AND day=$1",[tomorrow]);
 stage='RENEWAL_ROLLOVER';assert.equal((await renewLocalCapPolicy({pool,now:tomorrowNow})).status,'RENEWED');
 assert.equal((await renewLocalCapPolicy({pool,now:tomorrowNow})).status,'CURRENT');
 assert.deepEqual((await pool.query('SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy')).rows[0],{...policyBefore,day:tomorrow});
 assert.equal((await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award' AND day=$1",[tomorrow])).rows[0].used,2);
 assert.deepEqual((await pool.query('SELECT service,day::text,used,budget_limit,updated_at FROM ingestion_daily_usage WHERE day<$1 ORDER BY day,service',[tomorrow])).rows,priorUsage);
 assert.deepEqual((await pool.query('SELECT operation_id,paused_reason FROM ingestion_scheduler_operation ORDER BY operation_id')).rows,operationsBefore);
 assert.deepEqual((await pool.query('SELECT * FROM ingestion_checkpoint ORDER BY operation_id')).rows,checkpointsBefore);
 stage='RENEWAL_COLLECTION';let renewedCalls=0;
 const renewedTick=await runIngestionTick({pool,serviceKey:'synthetic',now:tomorrowNow,maxRequests:1,fetchImpl:async url=>{renewedCalls++;return fetchImpl(url);}});
 assert.notEqual(renewedTick.code,'POLICY_EXPIRED');assert.equal(renewedCalls,1);
 stage='RENEWAL_MISSING_CURRENT_LEDGER';await pool.query("DELETE FROM ingestion_daily_usage WHERE service='contract' AND day=$1",[tomorrow]);
 await assert.rejects(renewLocalCapPolicy({pool,now:tomorrowNow}),{code:'POLICY_CONFLICT'});
 assert.equal((await pool.query("SELECT count(*)::int n FROM ingestion_daily_usage WHERE service='contract' AND day=$1",[tomorrow])).rows[0].n,0);
 stage='RENEWAL_PAUSED';await pauseScheduler({pool,now:tomorrowNow});
 const afterTomorrow=()=>new Date(+tomorrowNow()+86400000);
 assert.equal((await renewLocalCapPolicy({pool,now:afterTomorrow})).code,'PAUSED');
 assert.equal((await pool.query('SELECT day::text AS day FROM ingestion_scheduler_policy')).rows[0].day,tomorrow);
 stage='RENEWAL_LEGACY';await setSchedulerPolicy({pool,policy:{...legacy,day:tomorrow},now:tomorrowNow});
 assert.equal((await renewLocalCapPolicy({pool,now:afterTomorrow})).code,'MANUAL_POLICY');
 assert.equal((await pool.query('SELECT day::text AS day FROM ingestion_scheduler_policy')).rows[0].day,tomorrow);
 stage='QUOTA_REPLENISHMENT';await probeQuotaReplenishment({pool,now:tomorrowNow});
 verified=true;
}catch{console.error(JSON.stringify({status:'FAILED',stage,realApiRequests:0}));process.exitCode=1;}
finally{
 try{await pool?.end();if(created){await anchor.query(`DROP DATABASE "${name}"`);cleanup=true;}}catch{console.error(JSON.stringify({status:'FAILED',code:'QA_CLEANUP_UNCONFIRMED',ownedDatabase:created?name:null}));process.exitCode=1;}
 await anchor.end();
 if(verified&&cleanup)console.log(JSON.stringify({status:'VERIFIED',localCapEnforced:true,missingLedgerRemaining:null,lowerLedgerCapHonored:true,externalUsage:'UNKNOWN',portalRemaining:'UNKNOWN',portal22StopsService:true,supplementOpeningWinnerDenialStops:true,concurrentMainPauseStopsNextPage:true,partialPageNotPublished:true,expiryStopsRequests:true,legacyPolicyPreserved:true,renewalDayRollover:true,renewalPreservesUsageCapsPausesCheckpoints:true,renewalEnablesNextDayCollection:true,renewalMissingLedgerFailsClosed:true,renewalPartialConflictRollsBack:true,sameDayQuotaWakeup:true,quotaWakeupPreservesPausesBackoffUsage:true,quotaWakeupRespectsModeAndMinimumRequests:true,ownedDatabaseRemoved:true,realApiRequests:0}));
}
