import { reconcileWorkflowCancellations } from './workflow-cancellations.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const safeCodes=new Set(['NOT_FOUND','FORBIDDEN','STALE_VERSION','INVALID_TRANSITION','LINK_UNCERTAIN','STALE_SOURCE','STATE_INVALID','DB_UNAVAILABLE','IDEMPOTENCY_CONFLICT']);
const allowedTickCodes=new Set([null,'NO_DUE_WORK','WAITING','QUOTA_EXHAUSTED','RETRY_SCHEDULED']);
const invalid=()=>{throw Object.assign(new Error('INVALID_INPUT'),{code:'INVALID_INPUT'});};
export function validateCancellationPrincipal(value){
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).sort().join(',')!=='actorId,organizationId'||typeof value.actorId!=='string'||typeof value.organizationId!=='string'||!UUID.test(value.actorId)||!UUID.test(value.organizationId))invalid();
 return Object.freeze({organizationId:value.organizationId,actorId:value.actorId});
}
export function cancellationWorkerConfig(env){
 const enabled=env.WORKFLOW_CANCELLATIONS_ENABLED;
 if(enabled===undefined||enabled===''||enabled==='false')return null;
 if(enabled!=='true')invalid();
 return validateCancellationPrincipal({organizationId:env.WORKFLOW_SYSTEM_ORGANIZATION_ID,actorId:env.WORKFLOW_SYSTEM_ACTOR_ID});
}

// A bounded page after a healthy ingestion cycle. Cursor is process-local:
// restart begins a new sweep, completed/failed pages never hide failed rows forever.
// Existing repository transactions recheck the active System member, source and CAS.
export function createCancellationWorkerStep({pool,principal,reconcile=reconcileWorkflowCancellations}){
 principal=validateCancellationPrincipal(principal);
 let afterId=null;
 return async tick=>{
  if(tick.status==='FAILED'||!allowedTickCodes.has(tick.code))return {status:'SKIPPED',code:'INGESTION_NOT_READY',applied:0,failed:0,hasMore:afterId!==null,retryFromStart:false};
  try{
   const result=await reconcile({pool,principal,afterId,limit:5});
   if(!result||!['SUCCEEDED','PARTIAL'].includes(result.status)||!Array.isArray(result.results)||result.results.length>5||
    result.nextAfterId!==null&&(typeof result.nextAfterId!=='string'||!result.nextAfterId||result.nextAfterId.length>200||result.nextAfterId<= (afterId??''))||typeof result.retryFromStart!=='boolean')throw Error('invalid cancellation result');
   let applied=0,failed=0;
   for(const row of result.results){
    if(row.status==='CANCELLED'&&row.code===null)applied++;
    else if(row.status==='NOT_APPLIED'&&safeCodes.has(row.code))failed++;
    else throw Error('invalid cancellation row');
   }
   if((failed>0)!==result.retryFromStart||(failed>0?'PARTIAL':'SUCCEEDED')!==result.status)throw Error('inconsistent cancellation result');
   afterId=result.nextAfterId;
   return {status:result.status,code:failed?'RETRY_REQUIRED':null,applied,failed,hasMore:afterId!==null,retryFromStart:result.retryFromStart};
  }catch{
   // Do not expose database text, principal identifiers, tender IDs or raw rows.
   afterId=null;
   return {status:'FAILED',code:'WORKFLOW_CANCELLATION_FAILED',applied:0,failed:0,hasMore:false,retryFromStart:true};
  }
 };
}
