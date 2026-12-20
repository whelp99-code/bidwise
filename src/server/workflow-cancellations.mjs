import { createHash } from 'node:crypto';
import { WorkflowError } from '../domain/workflow.mjs';
import { createPostgresWorkflowRepository } from './db/postgres-workflow.mjs';

const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const identifier = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !v.includes('\0');
const closed = new Set(['NOT_FOUND','FORBIDDEN','STALE_VERSION','INVALID_TRANSITION','LINK_UNCERTAIN','STALE_SOURCE','STATE_INVALID','DB_UNAVAILABLE','IDEMPOTENCY_CONFLICT']);
async function acquire(pool) {
  let expired=false,timer;
  const connected=Promise.resolve().then(()=>pool.connect());
  void connected.then(client=>{if(expired){try{client.release(new Error('late cancellation acquire'));}catch{}}},()=>{}).catch(()=>{});
  try {
    return await Promise.race([connected,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);
  } finally {clearTimeout(timer);}
}
function requestId(principal, row) {
  const h = createHash('sha256').update(JSON.stringify([principal.organizationId,principal.actorId,row.id,row.current_revision_id,row.version])).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
}

// One bounded page of already tracked workflows. No provisioning, API requests,
// migrations, or user-supplied VERIFIED evidence. Re-run from null on a new sweep
// to revisit conflicts/races; each command rechecks current source and membership.
export async function reconcileWorkflowCancellations({pool,principal,afterId=null,limit=25} = {}) {
  if (!pool?.connect || !principal || Object.keys(principal).sort().join(',') !== 'actorId,organizationId' || !uuid(principal.actorId) || !uuid(principal.organizationId) || afterId !== null && !identifier(afterId) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new WorkflowError('VALIDATION_ERROR');
  principal = Object.freeze({organizationId:principal.organizationId,actorId:principal.actorId});
  let client, rows, poisoned=false;
  const onError=()=>{poisoned=true;};
  const query=async(sql,args)=>{
    if(poisoned)throw new WorkflowError('DB_UNAVAILABLE');
    try { const result=await client.query(sql,args);if(poisoned)throw new WorkflowError('DB_UNAVAILABLE');return result; }
    catch(error){poisoned=true;throw error;}
  };
  try {
    client = await acquire(pool);
    client.on('error',onError);
    await query('BEGIN READ ONLY');
    await query("SET LOCAL statement_timeout='5s'");
    const member = (await query('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true',[principal.organizationId,principal.actorId])).rows[0];
    if (!member) throw new WorkflowError('NOT_FOUND');
    if (member.role !== 'System') throw new WorkflowError('FORBIDDEN');
    rows = (await query(`SELECT t.id,t.current_revision_id,r.source_record_id,w.version
      FROM workflow_record w JOIN tender t ON t.id=w.tender_id
      JOIN tender_revision r ON r.entity_id=t.id AND r.id=t.current_revision_id
      JOIN source_record s ON s.id=r.source_record_id
      WHERE w.organization_id=$1 AND ($2::text IS NULL OR t.id COLLATE "C">$2 COLLATE "C")
      AND w.state->>'status' IN ('NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','SUBMITTED')
      AND s.raw->>'ntceKindNm'='취소공고'
      ORDER BY t.id COLLATE "C" LIMIT $3`,[principal.organizationId,afterId,limit+1])).rows;
    await query('COMMIT');
  } catch (error) {
    if (client && !poisoned) { try { await query('ROLLBACK'); } catch {poisoned=true;} }
    throw new WorkflowError(closed.has(error?.code) ? error.code : 'DB_UNAVAILABLE');
  } finally {
    if(client){client.removeListener('error',onError);try{client.release(poisoned?new Error('cancellation scan discarded'):undefined);}catch{throw new WorkflowError('DB_UNAVAILABLE');}}
  }
  const workflow = createPostgresWorkflowRepository({pool:{connect:()=>acquire(pool)},cancellationEvidence:'CANONICAL_SOURCE'});
  const results = [];
  for (const row of rows.slice(0,limit)) {
    try {
      const result = await workflow.execute({principal,tenderId:row.id,command:{type:'SOURCE_CANCELLED',payload:{sourceRecordId:row.source_record_id},expectedVersion:row.version,requestId:requestId(principal,row)}});
      results.push({tenderId:row.id,status:'CANCELLED',auditEventId:result.auditEventId,code:null});
    } catch (error) {
      results.push({tenderId:row.id,status:'NOT_APPLIED',auditEventId:null,code:closed.has(error?.code)?error.code:'DB_UNAVAILABLE'});
    }
  }
  const retryFromStart=results.some(r=>r.status==='NOT_APPLIED');
  return {status:retryFromStart?'PARTIAL':'SUCCEEDED',results,nextAfterId:rows.length>limit?rows[limit-1].id:null,
    retryFromStart,retryInstruction:retryFromStart?'실패 항목은 --after 없이 새 sweep에서 재시도하세요.':null};
}
