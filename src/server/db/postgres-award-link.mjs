import { WorkflowError } from '../../domain/workflow.mjs';
import { normalizeLiveItem } from '../ingestion/live-normalize.mjs';
import { entityTable } from '../ingestion/entity-tables.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const fields=['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo'];
function scope(row,kind){
 const values=fields.map(k=>row.source_raw?.[k]);
 if(values.some(v=>typeof v!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(v)))fail('LINK_UNCERTAIN');
 const r=row.record;
 if(!r||row.current_revision_id!==row.revision_id||row.disposition!=='CURRENT'||row.redaction!=='ALLOWLIST_V1'||!same(r,row.revision_record)||!same(r.raw,row.source_raw)||r.operationId!==row.source_operation_id||r.payloadHash!==row.payload_hash)fail('STATE_INVALID');
 let canonical;try{canonical=normalizeLiveItem(row.source_raw,{operationId:row.source_operation_id,fetchedAt:r.collectedAt});}catch{fail('STATE_INVALID');}
 if(!same(canonical,r)||r.kind!==kind||r.id!==row.id||r.businessType!==row.business_type||r.noticeNo!==row.notice_no||r.noticeOrd!==row.notice_ord||r.naturalKey!==row.natural_key||r.source!==row.source||typeof row.conflicted!=='boolean')fail('STATE_INVALID');
 if(row.conflicted)fail('LINK_UNCERTAIN');
 return [row.business_type,...values];
}
// Structural linkage only, NOT company identity verification. The caller's trusted
// outcome provider remains mandatory. Caller owns transaction/current tender locks.
// Acquire award/source locks too; ingestion current-row writers cannot promote or
// introduce a conflicting revision until this decision has committed.
export async function readAwardScopeLink(client,{tenderId,revisionId,awardId}){
 const records=[];
 for(const [kind,id] of [['tender',tenderId],['award',awardId]]){
  const table=entityTable(kind);
  const rows=(await client.query(`SELECT e.*,r.id revision_id,r.source_record_id,r.payload_hash,r.notice_ord,r.disposition,r.record revision_record,
   s.raw source_raw,s.operation_id source_operation_id,s.redaction,
   EXISTS(SELECT 1 FROM ${table}_revision x WHERE x.entity_id=e.id AND x.disposition='CONFLICT') conflicted
   FROM ${table} e JOIN ${table}_revision r ON r.entity_id=e.id AND r.id=e.current_revision_id
   JOIN source_record s ON s.id=r.source_record_id WHERE e.id=$1 FOR SHARE OF e,r,s`,[id])).rows;
  if(rows.length!==1)fail('LINK_UNCERTAIN');
  // READ COMMITTED snapshots precede lock waits. Re-read conflicts after the
  // entity lock is actually acquired, so a just-committed conflict is visible.
  const conflict=(await client.query(`SELECT EXISTS(SELECT 1 FROM ${table}_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted`,[id])).rows[0]?.conflicted;
  rows[0].conflicted=conflict;records.push(rows[0]);
 }
 if(records[0].revision_id!==revisionId)fail('STALE_SOURCE');
 if(!same(scope(records[0],'tender'),scope(records[1],'award')))fail('LINK_UNCERTAIN');
 return {awardRevisionId:records[1].revision_id};
}

// Separate trusted submitted-scope path. It does not infer classification/rebid
// from the tender raw and does not relax the legacy provider's structural check.
export async function readApprovedScopeAwardLink(client,{context,awardId,payloadHash}){
 const rows=(await client.query(`SELECT e.*,r.id revision_id,r.source_record_id,r.payload_hash,r.notice_ord,r.disposition,r.record revision_record,
  s.raw source_raw,s.operation_id source_operation_id,s.redaction,
  EXISTS(SELECT 1 FROM award_revision x WHERE x.entity_id=e.id AND x.disposition='CONFLICT') conflicted
  FROM award e JOIN award_revision r ON r.entity_id=e.id AND r.id=e.current_revision_id
  JOIN source_record s ON s.id=r.source_record_id WHERE e.id=$1 FOR SHARE OF e,r,s`,[awardId])).rows;
 if(rows.length!==1)fail('LINK_UNCERTAIN');
 const row=rows[0];row.conflicted=(await client.query("SELECT EXISTS(SELECT 1 FROM award_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[awardId])).rows[0]?.conflicted;
 if(!same(scope(row,'award'),[context.businessType,context.noticeNo,context.noticeOrd,context.bidClsfcNo,context.rbidNo])||row.payload_hash!==payloadHash)fail('LINK_UNCERTAIN');
 return {awardRevisionId:row.revision_id};
}
