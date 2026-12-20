import { selectSupplementCandidates } from './supplement-schedule.mjs';
import { syncTenderSupplement } from './postgres-supplement.mjs';

// Caller holds scheduler coordinator and supplies its leased connection and shared tick budget.
export async function collectScheduledSupplements({client,pool,serviceKey,now,rows,remaining,reserve,fetchImpl,signal,onOutcome=()=>{}}) {
  const outcomes=[];
  if(signal.aborted || remaining()<1) return outcomes;
  // Opening shares award-service, not the tender family's pause/quota state.
  const operations=(await client.query("SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%' OR operation_id='award-service'")).rows;
  const expected=['tender-service','tender-goods','tender-construction','tender-foreign','award-service'];
  if(operations.length!==5||expected.some(id=>operations.filter(row=>row.operation_id===id).length!==1)) throw Object.assign(new Error('STATE_INVALID'),{code:'STATE_INVALID'});
  const tenderPaused=operations.filter(row=>row.operation_id.startsWith('tender-')).some(row=>row.paused_reason);
  const openingPaused=Boolean(operations.find(row=>row.operation_id==='award-service').paused_reason);
  const kinds=[...(tenderPaused?[]:['regions','licenses']),...(openingPaused?[]:['opening'])];
  if(!kinds.length)return outcomes;
  // Transaction-local timeout avoids leaking session settings through the leased pool.
  let candidates;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL statement_timeout='5s'");
    candidates=await selectSupplementCandidates(client,{now:now(),limit:10,kinds});
    await client.query('COMMIT');
  } catch(error) {
    try { await client.query('ROLLBACK'); } catch { /* guarded caller poisons failed rollback */ }
    throw error;
  }
  const blocked=new Set();
  for(const candidate of candidates) {
    if(signal.aborted || remaining()<1) break;
    const family=candidate.kind==='opening'?'award':'tender';if(blocked.has(family))continue;
    const current=(await client.query('SELECT current_revision_id FROM tender WHERE id=$1',[candidate.tenderId])).rows[0];
    if(current?.current_revision_id!==candidate.revisionId) continue;
    const result=await syncTenderSupplement({pool,tenderId:candidate.tenderId,expectedRevisionId:candidate.revisionId,kind:candidate.kind,serviceKey,rows,maxRequests:remaining(),now,signal,
      fetchImpl:async(url,options)=>{
        if(signal.aborted) throw Object.assign(new Error('RUN_INTERRUPTED'),{code:'RUN_INTERRUPTED'});
        await reserve();
        if(signal.aborted) throw Object.assign(new Error('RUN_INTERRUPTED'),{code:'RUN_INTERRUPTED'});
        return fetchImpl(url,{...options,signal:AbortSignal.any([signal,options.signal])});
      }});
    const outcome={runId:result.runId,tenderId:candidate.tenderId,kind:candidate.kind,status:result.status,code:result.code,requests:result.requests,received:result.received};
    outcomes.push(outcome);
    onOutcome(outcome);
    if(result.code==='DB_UNAVAILABLE') throw Object.assign(new Error('DB_UNAVAILABLE'),{code:'DB_UNAVAILABLE'});
    if(['SYNC_BUSY','POLICY_MISSING','POLICY_EXPIRED'].includes(result.code)) break;
    if(['PAUSED','DAILY_BUDGET_EXCEEDED'].includes(result.code))blocked.add(family);
  }
  return outcomes;
}
