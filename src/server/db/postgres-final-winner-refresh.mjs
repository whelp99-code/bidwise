import {randomUUID} from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import {validateSubmissionScopeTarget} from '../../domain/submission-scope.mjs';
import {createCompanyIdentityCodec,companyIdentitySecretFromEnvironment} from '../company-identity-codec.mjs';
import {createPostgresSubmissionScopeRepository} from './postgres-submission-scope.mjs';
import {winnerHash} from '../ingestion/final-winner-client.mjs';
import {syncFinalWinner} from '../ingestion/postgres-final-winner.mjs';
import {validateLiveRequest} from '../ingestion/live-client.mjs';
import {supportsFinalWinner} from '../ingestion/award-contract.mjs';
const fail=code=>{throw new WorkflowError(code);};
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const codes=new Set(['INVALID_INPUT','KEY_MISSING','EVIDENCE_UNAVAILABLE','FORBIDDEN','NOT_FOUND','STATE_INVALID','DB_UNAVAILABLE','SYNC_BUSY','STALE_SOURCE','POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','PORTAL_ERROR','MALFORMED_RESPONSE','FINAL_DATE_MISSING','PAGINATION_INCONSISTENT','RUN_INTERRUPTED','REQUEST_EXPIRED']);
const stamp=v=>{if(!(v instanceof Date)||!Number.isFinite(v.getTime()))fail('STATE_INVALID');return v.toISOString();};
export const REFRESH_QUEUE_TTL_MS=30*60*1000; // Initial internal request-intent expiry.
export function validateRefreshStep(r,maxRequests=20){
if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!=='code,jobId,requests,status'||!['SUCCEEDED','FAILED','INTERRUPTED','SKIPPED'].includes(r.status)||r.jobId!==null&&!uuid(r.jobId)||!Number.isInteger(r.requests)||r.requests<0||r.requests>maxRequests||r.status==='SUCCEEDED'&&(r.code!==null||!uuid(r.jobId))||['FAILED','INTERRUPTED'].includes(r.status)&&!codes.has(r.code)||r.status==='SKIPPED'&&(!['RUN_INTERRUPTED','SYNC_BUSY','NO_DUE_WORK'].includes(r.code)||r.jobId!==null||r.requests!==0))fail('STATE_INVALID');
 return r;
}
export function finalWinnerRefreshConfig(env){
 if(![undefined,'false','true'].includes(env?.FINAL_WINNER_REFRESH_ENABLED))throw TypeError('REFRESH_CONFIG_INVALID');
 if(env?.FINAL_WINNER_REFRESH_ENABLED!=='true')return null;
 const identitySecret=companyIdentitySecretFromEnvironment(env);
 if(!createCompanyIdentityCodec(identitySecret).configured)throw TypeError('REFRESH_CONFIG_INVALID');
 validateLiveRequest({operationId:'award-service',serviceKey:env.DATA_GO_KR_SERVICE_KEY,window:{start:'202601010000',end:'202601010000'},rows:1,maxRequests:1});
 return {identitySecret};
}
function project(r){
 if(!r)return null;
 if(!uuid(r.id)||!uuid(r.request_id)||!Number.isInteger(r.workflow_version)||r.workflow_version<1||!['PENDING','RUNNING','SUCCEEDED','FAILED','INTERRUPTED'].includes(r.status)||!Number.isInteger(r.requests)||r.requests<0||r.requests>20||r.code!==null&&!codes.has(r.code)||r.run_id!==null&&!uuid(r.run_id))fail('STATE_INVALID');
 return {id:r.id,requestId:r.request_id,workflowVersion:r.workflow_version,status:r.status,queuedAt:stamp(r.queued_at),startedAt:r.started_at===null?null:stamp(r.started_at),completedAt:r.completed_at===null?null:stamp(r.completed_at),runId:r.run_id,requests:r.requests,code:r.code};
}
async function checkout(pool,work){
 let c,timer,expired=false,bad=false;const onError=()=>{bad=true;};
 const acquire=Promise.resolve().then(()=>pool.connect());acquire.then(late=>{if(expired)late.release(Error('late refresh acquire'));},()=>{});
 try{c=await Promise.race([acquire,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(Error('timeout'));},5000);})]);clearTimeout(timer);c.on('error',onError);
  const q=async(text,values=[])=>{if(bad)fail('DB_UNAVAILABLE');try{const r=await c.query({text,values,query_timeout:6000});if(bad)fail('DB_UNAVAILABLE');return r;}catch(e){bad=true;throw e;}};
  return await work(q);
 }catch(e){if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
 finally{clearTimeout(timer);if(c){c.removeListener('error',onError);c.release(bad?Error('refresh connection discarded'):undefined);}}
}
async function tx(q,work){await q('BEGIN');try{await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");const r=await work();if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');return r;}catch(e){try{await q('ROLLBACK');}catch{}throw e;}}
async function authorized(q,t,write){
 if(!(await q(`SELECT id FROM organization WHERE id=$1 ${write?'FOR UPDATE':'FOR SHARE'}`,[t.principal.organizationId])).rowCount)fail('NOT_FOUND');
 const r=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[t.principal.organizationId,t.principal.actorId])).rows[0];
 if(!r)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(r.role))fail('FORBIDDEN');
 if(!(await q('SELECT id FROM tender WHERE id=$1 FOR SHARE',[t.tenderId])).rowCount)fail('NOT_FOUND');
}
export function createPostgresFinalWinnerRefreshRepository({pool,identitySecret,enabled=false}={}){
 if(typeof pool?.connect!=='function'||typeof enabled!=='boolean')throw TypeError('REFRESH_CONFIG_INVALID');
 const codec=createCompanyIdentityCodec(identitySecret),scope=createPostgresSubmissionScopeRepository({pool});
 async function get(raw){const t=validateSubmissionScopeTarget(raw);return checkout(pool,q=>tx(q,async()=>{
  await authorized(q,t,false);const row=(await q('SELECT * FROM final_winner_refresh WHERE organization_id=$1 AND tender_id=$2 ORDER BY sequence DESC LIMIT 1',[t.principal.organizationId,t.tenderId])).rows[0];
  return {organizationId:t.principal.organizationId,tenderId:t.tenderId,asOf:stamp((await q('SELECT clock_timestamp() at')).rows[0].at),enabled:enabled&&codec.configured,job:project(row)};
 }));}
 async function enqueue({principal,tenderId,command}={}){
  const t=validateSubmissionScopeTarget({principal,tenderId});
  const ds=command&&Object.getOwnPropertyDescriptors(command);if(!ds||Object.getPrototypeOf(command)!==Object.prototype||Reflect.ownKeys(ds).length!==2||!['requestId','expectedVersion'].every(k=>ds[k]?.enumerable&&Object.hasOwn(ds[k],'value')))fail('VALIDATION_ERROR');
  const c={requestId:ds.requestId.value,expectedVersion:ds.expectedVersion.value};if(!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<1||c.expectedVersion>2147483647)fail('VALIDATION_ERROR');
  const digest=winnerHash({principal,tenderId,command:c});
  return checkout(pool,q=>tx(q,async()=>{
   await authorized(q,t,true);
   const old=(await q('SELECT * FROM final_winner_refresh WHERE organization_id=$1 AND request_id=$2',[principal.organizationId,c.requestId])).rows[0];
   if(old){if(old.command_hash!==digest)fail('IDEMPOTENCY_CONFLICT');return {job:project(old),replayed:true};}
   if(!enabled||!codec.configured)fail('EVIDENCE_UNAVAILABLE');
   const context=await scope.readOutcomeContextInTransaction({query:q},t,codec);
   if(!supportsFinalWinner(context.businessType))fail('EVIDENCE_UNAVAILABLE');
   const version=(await q('SELECT version FROM workflow_record WHERE organization_id=$1 AND tender_id=$2',[principal.organizationId,tenderId])).rows[0]?.version;
   if(version!==c.expectedVersion)fail('STALE_VERSION');
   if((await q("SELECT id FROM final_winner_refresh WHERE organization_id=$1 AND tender_id=$2 AND (status IN('PENDING','RUNNING') OR queued_at>clock_timestamp()-interval '60 seconds') LIMIT 1",[principal.organizationId,tenderId])).rowCount)fail('INVALID_TRANSITION');
   const row=(await q("INSERT INTO final_winner_refresh(id,organization_id,actor_id,tender_id,request_id,command_hash,context_hash,workflow_version,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING') RETURNING *",[randomUUID(),principal.organizationId,principal.actorId,tenderId,c.requestId,digest,winnerHash(context),version])).rows[0];
   return {job:project(row),replayed:false};
  }));
 }
 return {get,enqueue};
}
// One durable request per step. Exclusive lease permits crash recovery without
// racing a live worker. Queue rows never contain private comparison context.
export async function runFinalWinnerRefresh({pool,identitySecret,serviceKey,maxRequests=20,signal,fetchImpl=fetch}={}){
 if(typeof pool?.connect!=='function'||pool.options?.max<3||!Number.isInteger(maxRequests)||maxRequests<1||maxRequests>20||signal!==undefined&&!(signal instanceof AbortSignal)||!createCompanyIdentityCodec(identitySecret).configured||typeof serviceKey!=='string'||!serviceKey.trim())return {status:'FAILED',code:'INVALID_INPUT',jobId:null,requests:0};
 if(signal?.aborted)return {status:'SKIPPED',code:'RUN_INTERRUPTED',jobId:null,requests:0};
 return checkout(pool,async q=>{
  if(!(await q('SELECT pg_try_advisory_lock($1) acquired',[73103401])).rows[0]?.acquired)return {status:'SKIPPED',code:'SYNC_BUSY',jobId:null,requests:0};
  try{
   const row=await tx(q,async()=>{
    if(!(await q('SELECT pg_try_advisory_xact_lock($1) acquired',[73103400])).rows[0]?.acquired)return false;
    // Only exclusive collector exclusion proves linked RUNNING source runs
    // abandoned; queue-lease ownership alone is not enough after connection loss.
    await q("UPDATE final_winner_run r SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=clock_timestamp() FROM final_winner_refresh j WHERE j.status='RUNNING' AND j.run_id=r.id AND r.status='RUNNING' AND j.organization_id=r.organization_id AND j.actor_id=r.actor_id AND j.tender_id=r.tender_id AND j.context_hash=r.context_hash");
    // The collector attaches its run in the creation transaction. Reconcile
    // committed source outcomes even if the process died before queue finalize.
    await q("UPDATE final_winner_refresh j SET status=r.status,code=r.code,requests=r.requests,completed_at=clock_timestamp() FROM final_winner_run r WHERE j.status='RUNNING' AND j.run_id=r.id AND r.status IN('SUCCEEDED','FAILED','INTERRUPTED') AND j.organization_id=r.organization_id AND j.actor_id=r.actor_id AND j.tender_id=r.tender_id AND j.context_hash=r.context_hash");
    await q("UPDATE final_winner_refresh SET status='INTERRUPTED',code='RUN_INTERRUPTED',completed_at=clock_timestamp() WHERE status='RUNNING'");
    return (await q("UPDATE final_winner_refresh SET status='RUNNING',started_at=clock_timestamp() WHERE id=(SELECT id FROM final_winner_refresh WHERE status='PENDING' ORDER BY sequence LIMIT 1 FOR UPDATE) RETURNING *")).rows[0];
   });
   if(!row)return {status:'SKIPPED',code:row===false?'SYNC_BUSY':'NO_DUE_WORK',jobId:null,requests:0};
   project(row);const expired=Date.parse(stamp(row.started_at))-Date.parse(stamp(row.queued_at))>=REFRESH_QUEUE_TTL_MS;
const result=expired?{status:'FAILED',code:'REQUEST_EXPIRED',runId:null,requests:0}:await syncFinalWinner({pool,identitySecret,serviceKey,maxRequests,signal,fetchImpl,principal:{organizationId:row.organization_id,actorId:row.actor_id},tenderId:row.tender_id,expectedContextHash:row.context_hash,refreshJobId:row.id});
if(!['SUCCEEDED','FAILED','INTERRUPTED'].includes(result.status)||result.status==='SUCCEEDED'&&(result.code!==null||!uuid(result.runId))||['FAILED','INTERRUPTED'].includes(result.status)&&!codes.has(result.code)||!Number.isInteger(result.requests)||result.requests<0||result.requests>maxRequests||result.runId!==null&&!uuid(result.runId))fail('STATE_INVALID');
   const saved=await tx(q,async()=>{
    const job=(await q("SELECT * FROM final_winner_refresh WHERE id=$1 AND status='RUNNING' FOR UPDATE",[row.id])).rows[0];if(!job)fail('STATE_INVALID');
    let terminal=result;
    if(job.run_id!==null){
     const run=(await q('SELECT * FROM final_winner_run WHERE id=$1 FOR SHARE',[job.run_id])).rows[0];
     if(!run||run.organization_id!==job.organization_id||run.actor_id!==job.actor_id||run.tender_id!==job.tender_id||run.context_hash!==job.context_hash||!['SUCCEEDED','FAILED','INTERRUPTED'].includes(run.status))fail('DB_UNAVAILABLE');
     terminal={status:run.status,code:run.code,runId:run.id,requests:run.requests};
     validateRefreshStep({status:run.status,code:run.code,jobId:job.id,requests:run.requests},maxRequests);
    }else if(result.runId!==null||result.status==='SUCCEEDED')fail('DB_UNAVAILABLE');
    if((await q("UPDATE final_winner_refresh SET status=$2,code=$3,run_id=$4,requests=$5,completed_at=clock_timestamp() WHERE id=$1 AND status='RUNNING'",[row.id,terminal.status,terminal.code,terminal.runId,terminal.requests])).rowCount!==1)fail('STATE_INVALID');
    return terminal;
   });
   return {status:saved.status,code:saved.code,jobId:row.id,requests:saved.requests};
  }finally{if(!(await q('SELECT pg_advisory_unlock($1) released',[73103401])).rows[0]?.released)fail('DB_UNAVAILABLE');}
 });
}
