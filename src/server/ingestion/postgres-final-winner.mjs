import {pauseCollectionService} from './portal-denial.mjs';
import {collectionQuota} from './collection-quota.mjs';
import { randomUUID } from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import { createPostgresSubmissionScopeRepository } from '../db/postgres-submission-scope.mjs';
import { createCompanyIdentityCodec } from '../company-identity-codec.mjs';
import { validateSubmissionScopeTarget } from '../../domain/submission-scope.mjs';
import { fetchFinalWinners, winnerHash } from './final-winner-client.mjs';
import { AWARD_CONTRACTS, supportsFinalWinner } from './award-contract.mjs';

const collectorLock=73103400;
const safeCodes=new Set(['INVALID_INPUT','KEY_MISSING','EVIDENCE_UNAVAILABLE','FORBIDDEN','NOT_FOUND','STATE_INVALID','DB_UNAVAILABLE','SYNC_BUSY','STALE_SOURCE','POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','PORTAL_ERROR','MALFORMED_RESPONSE','FINAL_DATE_MISSING','PAGINATION_INCONSISTENT']);
const fail=code=>{const e=Error(code);e.code=code;throw e;};
safeCodes.add('RUN_INTERRUPTED');
const output=(status,code,runId,requests)=>({status,code,runId,requests});
const dbTime=async q=>{const at=(await q('SELECT clock_timestamp() at')).rows[0]?.at;if(!(at instanceof Date)||!Number.isFinite(at.getTime()))fail('STATE_INVALID');return at.toISOString();};

// Per-page reservation shares exactly the existing AWARD daily policy and pause
// state. Never reserve under a separate quota that could bypass the account cap.
async function reserve(q,runId,businessType){
 if(!supportsFinalWinner(businessType))fail('EVIDENCE_UNAVAILABLE');
 await q('SELECT pg_advisory_xact_lock($1)',[73103002]);
 const at=await dbTime(q),day=new Date(Date.parse(at)+32400000).toISOString().slice(0,10);
 const policy=(await q('SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true')).rows[0];
 if(!policy)fail('POLICY_MISSING');if(policy.day!==day)fail('POLICY_EXPIRED');if(!policy.enabled)fail('PAUSED');
 const s=policy.services?.award;let quota;try{quota=collectionQuota(s);}catch{fail('STATE_INVALID');}
 // Retain the existing shared private-collection control and honor the selected
 // business operation too. Adding a business must never bypass either pause.
 const operationIds=[...new Set(['award-service',AWARD_CONTRACTS[businessType].operationId])];
 const op=(await q('SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id=ANY($1)',[operationIds])).rows;
 if(op.length!==operationIds.length)fail('STATE_INVALID');if(op.some(row=>row.paused_reason))fail('PAUSED');
 const usage=(await q("SELECT used,budget_limit FROM ingestion_daily_usage WHERE service='award' AND day=$1 FOR UPDATE",[day])).rows[0];
 if(!usage)fail('POLICY_MISSING');if(!Number.isInteger(usage.used)||usage.used<0||!Number.isInteger(usage.budget_limit)||usage.budget_limit<1||usage.budget_limit>1000)fail('STATE_INVALID');
 if(usage.used>=Math.min(usage.budget_limit,quota.allowance))fail('DAILY_BUDGET_EXCEEDED');
 await q("UPDATE ingestion_daily_usage SET used=used+1,updated_at=$2 WHERE service='award' AND day=$1",[day,at]);
 const r=(await q("UPDATE final_winner_run SET requests=requests+1 WHERE id=$1 AND status='RUNNING' RETURNING requests",[runId])).rows[0];if(!r)fail('STATE_INVALID');return r.requests;
}

// Operator-triggered refresh, not a WIN command. Real source is bound twice to
// current approved identity and actual submission, with no DB locks during HTTP.
// Requires a pool with at least two connections (collector lease + transactions).
export async function syncFinalWinner(input={}){
 let lease,timer,expired=false,locked=false,poisoned=false,runId=null,requests=0,committedRun=false;
 const onError=()=>{poisoned=true;};
 try{
  const target=validateSubmissionScopeTarget({principal:input.principal,tenderId:input.tenderId});
  if(input.expectedContextHash!==undefined&&(typeof input.expectedContextHash!=='string'||!/^[a-f0-9]{64}$/.test(input.expectedContextHash))||input.signal!==undefined&&!(input.signal instanceof AbortSignal))fail('INVALID_INPUT');
  if(input.signal?.aborted)fail('RUN_INTERRUPTED');
  if(input.refreshJobId!==undefined&&(typeof input.refreshJobId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.refreshJobId)))fail('INVALID_INPUT');
  if(typeof input.pool?.connect!=='function'||input.pool.options?.max<2||typeof input.serviceKey!=='string'||!input.serviceKey.trim())fail('INVALID_INPUT');
  const codec=createCompanyIdentityCodec(input.identitySecret);if(!codec.configured)fail('EVIDENCE_UNAVAILABLE');
  if(!Number.isInteger(input.maxRequests??20)||(input.maxRequests??20)<1||(input.maxRequests??20)>20||!Number.isInteger(input.rows??100)||(input.rows??100)<1||(input.rows??100)>100||!Number.isInteger(input.timeoutMs??20000)||(input.timeoutMs??20000)<1||(input.timeoutMs??20000)>20000||typeof(input.fetchImpl??fetch)!=='function')fail('INVALID_INPUT');
  const acquiring=Promise.resolve().then(()=>input.pool.connect());acquiring.then(c=>{if(expired)c.release(Error('late winner acquire'));},()=>{});
  lease=await Promise.race([acquiring,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(Error('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);lease.on('error',onError);
  const q=(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');return lease.query({text,values,query_timeout:6000});};
  locked=(await q('SELECT pg_try_advisory_lock($1) acquired',[collectorLock])).rows[0]?.acquired===true;if(!locked)fail('SYNC_BUSY');
  const tx=async work=>{await q('BEGIN');try{await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");const r=await work();if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');return r;}catch(e){try{await q('ROLLBACK');}catch{poisoned=true;}throw e;}};
  // Holding this exclusive lease proves previous RUNNING rows are abandoned.
  await tx(()=>q("UPDATE final_winner_run SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=clock_timestamp() WHERE status='RUNNING'"));
  const scope=createPostgresSubmissionScopeRepository({pool:input.pool});
  const context=await scope.withOutcomeContext(target,codec,async(q,c)=>{
   if(!supportsFinalWinner(c.businessType))fail('EVIDENCE_UNAVAILABLE');
   if(input.expectedContextHash!==undefined&&winnerHash(c)!==input.expectedContextHash)throw new WorkflowError('STALE_SOURCE');
   runId=randomUUID();const at=await dbTime(q);
   await q("INSERT INTO final_winner_run(id,organization_id,actor_id,tender_id,revision_id,context_hash,started_at,status) VALUES($1,$2,$3,$4,$5,$6,$7,'RUNNING')",[runId,c.organizationId,target.principal.actorId,c.tenderId,c.revisionId,winnerHash(c),at]);
   if(input.refreshJobId!==undefined&&(await q("UPDATE final_winner_refresh SET run_id=$2 WHERE id=$1 AND status='RUNNING' AND run_id IS NULL AND organization_id=$3 AND actor_id=$4 AND tender_id=$5 AND context_hash=$6",[input.refreshJobId,runId,c.organizationId,target.principal.actorId,c.tenderId,winnerHash(c)])).rowCount!==1)throw new WorkflowError('STALE_SOURCE');
   return {value:c,observedAt:at};
  });
  committedRun=true;
  try{
const result=await fetchFinalWinners({target:context.value,organizationId:target.principal.organizationId,codec,serviceKey:input.serviceKey,observedAt:context.observedAt,rows:input.rows??100,maxRequests:input.maxRequests??20,timeoutMs:input.timeoutMs??20000,fetchImpl:input.fetchImpl,beforeRequest:async()=>{if(input.signal?.aborted)fail('RUN_INTERRUPTED');requests=await tx(()=>reserve(q,runId,context.value.businessType));if(input.signal?.aborted)fail('RUN_INTERRUPTED');}});
   await scope.withOutcomeContext(target,codec,async(q,current)=>{
    if(input.signal?.aborted)throw new WorkflowError('RUN_INTERRUPTED');
    if(winnerHash(current)!==winnerHash(context.value))fail('STALE_SOURCE');
    const completedAt=await dbTime(q);
    // Count all notice rows before filtering exact approved order/class/rebid.
    const items=result.items.filter(i=>i.record.noticeOrd===current.noticeOrd&&i.record.raw.bidClsfcNo===current.bidClsfcNo&&i.record.raw.rbidNo===current.rbidNo);
    if(items.length>1)fail('PAGINATION_INCONSISTENT');
    const payload={version:1,source:'DATA_GO_KR_FINAL_WINNER_LIST',context:current,observedAt:context.observedAt,completedAt,totalCount:result.totalCount,items};
    const r=await q("UPDATE final_winner_run SET status='SUCCEEDED',completed_at=$2,payload=$3,payload_hash=$4 WHERE id=$1 AND status='RUNNING'",[runId,completedAt,payload,winnerHash(payload)]);if(r.rowCount!==1)fail('STATE_INVALID');
   });
   return output('SUCCEEDED',null,runId,requests);
  }catch(e){
   const code=safeCodes.has(e?.code)?e.code:'DB_UNAVAILABLE';
   const status=code==='RUN_INTERRUPTED'?'INTERRUPTED':'FAILED';
   await tx(async()=>{if(e?.serviceDenied===true)await pauseCollectionService(q,'award');return q("UPDATE final_winner_run SET status=$3,code=$2,completed_at=clock_timestamp() WHERE id=$1 AND status='RUNNING'",[runId,code,status]);});
   return output(status,code,runId,requests);
  }
 }catch(e){return output('FAILED',safeCodes.has(e?.code)?e.code:'DB_UNAVAILABLE',committedRun?runId:null,requests);}
 finally{clearTimeout(timer);if(lease){if(locked)try{if(!(await lease.query({text:'SELECT pg_advisory_unlock($1) unlocked',values:[collectorLock],query_timeout:6000})).rows[0]?.unlocked)poisoned=true;}catch{poisoned=true;}lease.removeListener('error',onError);lease.release(poisoned?Error('winner lease discarded'):undefined);}}
}
