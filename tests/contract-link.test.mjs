import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {validateContractLinkCommand,validateContractLinkApproval} from '../src/domain/contract-link.mjs';
import {readContractLinkContext} from '../src/server/db/postgres-contract-link-context.mjs';
import {readCanonicalContractInTransaction} from '../src/server/db/postgres-contract-read.mjs';
import {QA_TARGET,createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {initialWorkflow} from '../src/domain/workflow.mjs';
const org='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222',other='33333333-3333-4333-8333-333333333333';
const at='2026-09-10T00:00:00.000Z',h='a'.repeat(64);
const command=()=>({type:'APPROVE',expectedVersion:0,requestId:randomUUID(),payload:{expectedWorkflowVersion:5,sourceRevision:'tr',winEventId:actor,contractId:h,contractRevision:'cr',evidenceId:other,reason:'계약 근거 직접 확인',acknowledged:true}});
const context=()=>({asOf:at,principal:{organizationId:org,actorId:actor},role:'Reviewer',tenderId:'t',workflowVersion:5,workflowStatus:'WON',sourceRevision:'tr',sourcePayloadHash:h,businessType:'service',tenderConflicted:false,winEventId:actor,winSourceRevision:'tr',awardId:'award',contract:{id:h,revisionId:'cr',payloadHash:h,businessType:'service',conflicted:false}});
test('strict detached command rejects hidden/getter/prototype/excess fields without reading accessors',()=>{
 const c=command(),copy=validateContractLinkCommand(c);c.payload.reason='changed';assert.equal(copy.payload.reason,'계약 근거 직접 확인');
 assert.equal(validateContractLinkCommand({type:'REVOKE',expectedVersion:1,requestId:actor,payload:{reason:'연결 해제'}}).type,'REVOKE');
 const candidates=[null,[],{...command(),extra:1},{...command(),expectedVersion:-1},{...command(),expectedVersion:2147483647},{...command(),requestId:'bad'},Object.create(command())];
 for(const change of [{acknowledged:false},{reason:' '},{reason:'x\n'},{evidenceId:null},{contractId:'bad'},{sourceRevision:' tr'},{expectedWorkflowVersion:0},{other:true}])candidates.push({...command(),payload:{...command().payload,...change}});
 let getter=0;const accessor=command();Object.defineProperty(accessor.payload,'reason',{enumerable:true,get(){getter++;throw Error('PRIVATE');}});candidates.push(accessor);
 const hidden=command();Object.defineProperty(hidden,'hidden',{value:1});candidates.push(hidden);
 const symbol=command();symbol[Symbol('x')]=1;candidates.push(symbol);
 for(const value of candidates)assert.throws(()=>validateContractLinkCommand(value),{code:'VALIDATION_ERROR'});assert.equal(getter,0);
});
test('approval compares current workflow, winning source, contract and explicit human role',()=>{
 assert.equal(validateContractLinkApproval(command(),context()).payload.acknowledged,true);
 for(const [patch,code]of [[{role:'Viewer'},'FORBIDDEN'],[{workflowVersion:6},'STALE_VERSION'],[{workflowStatus:'SUBMITTED',winEventId:null,winSourceRevision:null,awardId:null},'INVALID_TRANSITION'],[{sourceRevision:'changed'},'STALE_SOURCE'],[{winSourceRevision:'old'},'STALE_SOURCE'],[{tenderConflicted:true},'STALE_SOURCE'],[{contract:{...context().contract,conflicted:true}},'STALE_SOURCE'],[{contract:{...context().contract,revisionId:'changed'}},'STALE_SOURCE'],[{contract:{...context().contract,businessType:'goods'}},'LINK_UNCERTAIN'],[{contract:null},'LINK_UNCERTAIN']])assert.throws(()=>validateContractLinkApproval(command(),{...context(),...patch}),{code});
 assert.throws(()=>validateContractLinkApproval(command(),{...context(),businessType:undefined}),{code:'STATE_INVALID'});
});
test('invalid context target fails before DB access',async()=>{
 const client={query:async()=>{throw Error('UNEXPECTED_QUERY');}};
 for(const input of [{},{principal:{organizationId:org,actorId:actor},tenderId:'t',lock:'true'},{principal:{organizationId:org,actorId:actor},tenderId:'t',contractId:'bad'}])await assert.rejects(readContractLinkContext(client,input),{code:'VALIDATION_ERROR'});
 await assert.rejects(readCanonicalContractInTransaction(client,{contractId:'bad'}),{code:'VALIDATION_ERROR'});
});
test('owned PG: validated canonical context, permissions, audit identity and current revisions', {skip:process.env.CONTRACT_LINK_PG_TEST!=='1'},async()=>{
 const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});let owned,pool;
 try{
  owned=await createDisposableQaDatabase(anchor);pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name});await createPostgresLiveRepository({pool}).migrate();
  await pool.query("INSERT INTO organization(id,name,slug) VALUES($1,'Synthetic QA','contract-link-qa')",[org]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Reviewer',true),($1,$3,'Viewer',true)",[org,actor,other]);
  const sync=async(operationId,raw)=>syncPostgres({pool,operationId,serviceKey:'SYNTHETIC_TEST_ONLY',window:{start:'202609080000',end:'202609080100'},rows:1,maxRequests:1,dailyLimit:20,fetchImpl:async()=>Response.json({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[raw]}}})});
  const tenderRaw={bidNtceNo:'SYNTHETIC-T',bidNtceOrd:'000',bidNtceNm:'Synthetic tender',rgstDt:'2026-09-08 00:00:10'};
  const contractRaw={untyCntrctNo:'SYNTHETIC-C',cntrctNm:'Synthetic contract',ntceNo:'SYNTHETIC-T',rgstDt:'2026-09-08 00:00:10'};
  for(const [op,raw]of [['tender-service',tenderRaw],['contract-service',contractRaw]])assert.equal((await sync(op,raw)).status,'SUCCEEDED');
  const tender=(await pool.query('SELECT id,current_revision_id FROM tender')).rows[0],contract=(await pool.query('SELECT id,current_revision_id FROM contract')).rows[0];
  const winId=randomUUID(),state={...initialWorkflow(),status:'WON',version:5,submission:{submittedAt:'2026-09-08T00:00:00.000Z',confirmerId:actor,waiverReason:null},outcome:{kind:'WON',awardId:'SYNTHETIC-AWARD',reason:'Synthetic outcome'}};
  await pool.query('INSERT INTO workflow_record VALUES($1,$2,5,$3,now())',[org,tender.id,state]);
  const result={organizationId:org,tenderId:tender.id,state,auditEventId:winId};
  const detail={fromStatus:'SUBMITTED',toStatus:'WON',authorization:{requiredRole:'Reviewer',noteAuthorId:null},evidence:{revisionId:tender.current_revision_id,award:{status:'VERIFIED',awardId:state.outcome.awardId,awardRevisionId:'synthetic-award-revision',dbLinkVerified:true}}};
  await pool.query("INSERT INTO workflow_event VALUES($1,$2,$3,$4,'CONFIRM_WIN',$5,$6,$7,$8,clock_timestamp())",[winId,org,tender.id,actor,randomUUID(),h,result,detail]);
  const read=async(options={})=>{const c=await pool.connect();try{await c.query(options.lock?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');const out=await readContractLinkContext(c,{principal:{organizationId:org,actorId:actor},tenderId:tender.id,contractId:contract.id,...options});await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
  const before=await read({lock:true});assert.equal(before.winEventId,winId);assert.equal(before.contract.revisionId,contract.current_revision_id);assert.doesNotMatch(JSON.stringify(before),/Synthetic contract|Synthetic tender|SYNTHETIC-T/);
  const c={...command(),payload:{...command().payload,sourceRevision:before.sourceRevision,winEventId:winId,contractId:contract.id,contractRevision:before.contract.revisionId}};
  assert.equal(validateContractLinkApproval(c,before).payload.contractId,contract.id);
  assert.equal((await read({principal:{organizationId:org,actorId:other}})).role,'Viewer');await assert.rejects(read({lock:true,principal:{organizationId:org,actorId:other}}),{code:'FORBIDDEN'});
  await assert.rejects(read({principal:{organizationId:other,actorId:actor}}),{code:'NOT_FOUND'});
  await pool.query('UPDATE workflow_record SET state=$3 WHERE organization_id=$1 AND tender_id=$2',[org,tender.id,{...state,outcome:{...state.outcome,awardId:'WRONG'}}]);await assert.rejects(read(),{code:'STATE_INVALID'});
  await pool.query('UPDATE workflow_record SET state=$3 WHERE organization_id=$1 AND tender_id=$2',[org,tender.id,state]);
  const blocker=await pool.connect(),reader=await pool.connect();
  try{
   await blocker.query('BEGIN');await blocker.query('SELECT version FROM workflow_record WHERE organization_id=$1 AND tender_id=$2 FOR UPDATE',[org,tender.id]);
   await reader.query('BEGIN');const readerPid=(await reader.query('SELECT pg_backend_pid() pid')).rows[0].pid;
   const pending=readContractLinkContext(reader,{principal:{organizationId:org,actorId:actor},tenderId:tender.id,contractId:contract.id,lock:true});void pending.catch(()=>{});
   let waiting=false;for(let i=0;i<100;i++){if((await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[readerPid])).rows[0]?.wait_event_type==='Lock'){waiting=true;break;}await new Promise(r=>setTimeout(r,10));}assert.equal(waiting,true);
   const lateId=randomUUID(),lateState={...state,version:6};
   await blocker.query('UPDATE workflow_record SET version=6,state=$3 WHERE organization_id=$1 AND tender_id=$2',[org,tender.id,lateState]);
   await blocker.query("INSERT INTO workflow_event VALUES($1,$2,$3,$4,'CONFIRM_WIN',$5,$6,$7,$8,clock_timestamp())",[lateId,org,tender.id,actor,randomUUID(),h,{...result,state:lateState,auditEventId:lateId},detail]);
   await blocker.query('COMMIT');const afterWait=await pending;await reader.query('COMMIT');assert.equal(afterWait.winEventId,lateId);assert.equal(afterWait.workflowVersion,6);
   assert.throws(()=>validateContractLinkApproval(c,afterWait),{code:'STALE_VERSION'});c.payload.expectedWorkflowVersion=6;c.payload.winEventId=lateId;
  }finally{await blocker.query('ROLLBACK');await reader.query('ROLLBACK');blocker.release();reader.release();}
  assert.equal((await sync('contract-service',{...contractRaw,chgDt:'2026-09-08 00:30:00',cntrctNm:'Revised synthetic'})).status,'SUCCEEDED');const updated=await read();assert.throws(()=>validateContractLinkApproval(c,updated),{code:'STALE_SOURCE'});
  c.payload.contractRevision=updated.contract.revisionId;assert.equal(validateContractLinkApproval(c,updated).type,'APPROVE');
  const caseClient=await pool.connect();try{
   for(const change of [{submission:null},{outcome:null},{outcome:{...state.outcome,awardId:null}}]){
    await caseClient.query('BEGIN');try{await caseClient.query('UPDATE workflow_record SET state=$3 WHERE organization_id=$1 AND tender_id=$2',[org,tender.id,{...state,version:6,...change}]);await assert.rejects(readContractLinkContext(caseClient,{principal:{organizationId:org,actorId:actor},tenderId:tender.id,contractId:contract.id,lock:true}),{code:'STATE_INVALID'});}finally{await caseClient.query('ROLLBACK');}
   }
   for(const fault of ['future','auditCancellation','badVersion','missingHistoricalSource']){await caseClient.query('BEGIN');try{
    const eventId=randomUUID(),currentState={...state,version:7};await caseClient.query('UPDATE workflow_record SET version=7,state=$3 WHERE organization_id=$1 AND tender_id=$2',[org,tender.id,currentState]);
    const eventState={...currentState,...(fault==='auditCancellation'?{cancellation:{sourceRecordId:'synthetic-source',revisionId:'synthetic-revision'}}:fault==='badVersion'?{version:'malformed'}:{})};
    const eventDetail=fault==='missingHistoricalSource'?{...detail,evidence:{...detail.evidence,revisionId:'missing-historical-source'}}:detail;
    await caseClient.query("INSERT INTO workflow_event VALUES($1,$2,$3,$4,'CONFIRM_WIN',$5,$6,$7,$8,clock_timestamp()+($9::integer*interval '1 day'))",[eventId,org,tender.id,actor,randomUUID(),h,{...result,state:eventState,auditEventId:eventId},eventDetail,fault==='future'?1:0]);
    await assert.rejects(readContractLinkContext(caseClient,{principal:{organizationId:org,actorId:actor},tenderId:tender.id,contractId:contract.id,lock:true}),{code:'STATE_INVALID'});
   }finally{await caseClient.query('ROLLBACK');}}
  }finally{caseClient.release();}
  assert.equal((await sync('tender-service',{...tenderRaw,chgDt:'2026-09-08 00:30:00',bidNtceNm:'Changed synthetic tender'})).status,'SUCCEEDED');const changed=await read();assert.notEqual(changed.sourceRevision,changed.winSourceRevision);c.payload.sourceRevision=changed.sourceRevision;assert.throws(()=>validateContractLinkApproval(c,changed),{code:'STALE_SOURCE'});
  assert.equal((await sync('contract-service',{...contractRaw,chgDt:'2026-09-08 00:30:00',cntrctNm:'Conflicting synthetic'})).status,'SUCCEEDED');assert.equal((await read({lock:true})).contract.conflicted,true);
 }finally{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}}
});
