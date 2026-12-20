import { WorkflowError } from '../../domain/workflow.mjs';
import { normalizeLiveItem } from '../ingestion/live-normalize.mjs';
import { contractNoticeReference } from '../ingestion/contract-reference.mjs';
import { contractAmounts } from '../ingestion/contract-contract.mjs';

const fail=()=>{throw new WorkflowError('STATE_INVALID');};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const iso=v=>v===null?null:v instanceof Date&&Number.isFinite(+v)?v.toISOString():fail();
function currentContract(row) {
  const record=row.record;
  if(!record || row.revision_id!==row.current_revision_id || row.revision_entity_id!==row.id || row.disposition!=='CURRENT' || row.redaction!=='ALLOWLIST_V1' || !same(record,row.revision_record) || !same(record.raw,row.source_raw) || row.source_operation_id!==record.operationId || row.payload_hash!==record.payloadHash)fail();
  let canonical;
  try{canonical=normalizeLiveItem(row.source_raw,{operationId:row.source_operation_id,fetchedAt:record.collectedAt});}catch{fail();}
  // Old immutable revisions used bidNtceNo only. Accept exactly that historical
  // projection, not arbitrary corrupt fields; return a corrected read view only.
  const legacy={...canonical,noticeNo:row.source_raw.bidNtceNo?String(row.source_raw.bidNtceNo):null};
  if(!same(canonical,record)&&!same(legacy,record))fail();
  if(canonical.kind!=='contract'||canonical.id!==row.id||canonical.source!==row.source||canonical.businessType!==row.business_type||canonical.naturalKey!==row.natural_key||record.noticeNo!==row.notice_no||record.noticeOrd!==row.notice_ord||record.revisionTime!==iso(row.revision_time)||canonical.title!==row.title||canonical.amount!==(row.amount===null?null:Number(row.amount))||canonical.deadline!==iso(row.deadline)||canonical.sourceAsOf!==iso(row.source_as_of)||canonical.collectedAt!==iso(row.collected_at)||!Number.isFinite(canonical.amount??0)||(canonical.amount??0)<0||typeof row.conflicted!=='boolean')fail();
  const text=v=>v===null||typeof v==='string';
  if(!text(canonical.title)||!text(canonical.agency)||!text(canonical.sourceUrl))fail();
  return canonical;
}
function project(row,target) {
  const canonical=currentContract(row),reference=contractNoticeReference(row.source_raw);
  if(reference.status!=='REFERENCE_ONLY'||reference.noticeNo!==target.noticeNo||canonical.businessType!==target.businessType) return null;
  return {id:row.id,title:canonical.title,agency:canonical.agency,amount:canonical.amount,money:contractAmounts(row.source_raw,canonical.businessType),noticeNo:reference.noticeNo,
    noticeOrd:canonical.noticeOrd,referenceField:reference.sourceField,linkage:'REFERENCE_ONLY',
    source:{revisionId:row.revision_id,sourceRecordId:row.source_record_id,payloadHash:canonical.payloadHash,status:row.conflicted?'CONFLICT':'CURRENT',collectedAt:canonical.collectedAt},
    sourceUrl:canonical.sourceUrl};
}

// Trusted caller owns the transaction. Prelock then read on a new statement:
// READ COMMITTED lock wait snapshots must not hide a just-committed conflict.
export async function readCanonicalContractInTransaction(client,{contractId,lock=false}={}){
  if(typeof contractId!=='string'||!/^[a-f0-9]{64}$/.test(contractId)||typeof lock!=='boolean')throw new WorkflowError('VALIDATION_ERROR');
  if(lock&&!(await client.query('SELECT id FROM contract WHERE id=$1 FOR SHARE',[contractId])).rows.length)throw new WorkflowError('NOT_FOUND');
  const rows=(await client.query(`SELECT c.*,r.id revision_id,r.entity_id revision_entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record revision_record,
    s.raw source_raw,s.operation_id source_operation_id,s.redaction,
    EXISTS(SELECT 1 FROM contract_revision cr WHERE cr.entity_id=c.id AND cr.disposition='CONFLICT') conflicted
    FROM contract c LEFT JOIN contract_revision r ON r.entity_id=c.id AND r.id=c.current_revision_id
    LEFT JOIN source_record s ON s.id=r.source_record_id WHERE c.id=$1`,[contractId])).rows;
  if(rows.length!==1)throw new WorkflowError('NOT_FOUND');const row=rows[0];
  return {record:currentContract(row),revisionId:row.revision_id,sourceRecordId:row.source_record_id,conflicted:row.conflicted};
}

const REFERENCE_BUCKETS=['SINGLE_NOTICE_MATCH','MULTIPLE_NOTICE_MATCHES','NO_STORED_NOTICE','MISSING_REFERENCE','INVALID_REFERENCE','CONFLICTING_REFERENCE','SOURCE_CONFLICT','INVALID_SOURCE'];
const REFERENCE_LIMIT=1000;
export function validateContractReferenceCoverage(value){
  if(!value||value.status!=='AVAILABLE'||value.scope!=='STORED_CONTRACT_REFERENCE_SAMPLE'||value.limit!==REFERENCE_LIMIT||!Number.isSafeInteger(value.scanned)||value.scanned<0||value.scanned>REFERENCE_LIMIT||typeof value.hasMore!=='boolean'||value.hasMore&&value.scanned!==REFERENCE_LIMIT||!value.counts||Object.keys(value.counts).sort().join(',')!==[...REFERENCE_BUCKETS].sort().join(','))fail();
  if(!REFERENCE_BUCKETS.every(k=>Number.isSafeInteger(value.counts[k])&&value.counts[k]>=0&&value.counts[k]<=value.scanned)||Object.values(value.counts).reduce((a,b)=>a+b,0)!==value.scanned)fail();
  return {status:value.status,scope:value.scope,limit:value.limit,scanned:value.scanned,hasMore:value.hasMore,counts:Object.fromEntries(REFERENCE_BUCKETS.map(k=>[k,value.counts[k]]))};
}

// Diagnostic only: validate contract provenance, then compare stored tender
// identifiers. This does NOT validate the matching tender's full source chain,
// notice order/rebid, national coverage, or our company's award outcome.
// Caller owns membership and a repeatable-read snapshot. query enforces deadline.
export async function readContractReferenceCoverage(query){
  const rows=await query(`WITH selected AS MATERIALIZED (
    SELECT * FROM contract ORDER BY id COLLATE "C" LIMIT $1
  ), notice_matches AS MATERIALIZED (
    SELECT business_type,notice_no,least(count(*),2)::int matching_tenders
    FROM tender GROUP BY business_type,notice_no
  ) SELECT c.*,r.id revision_id,r.entity_id revision_entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record revision_record,
    s.raw source_raw,s.operation_id source_operation_id,s.redaction,
    EXISTS(SELECT 1 FROM contract_revision cr WHERE cr.entity_id=c.id AND cr.disposition='CONFLICT') conflicted,
    coalesce(m.matching_tenders,0)::int matching_tenders
    FROM selected c LEFT JOIN contract_revision r ON r.entity_id=c.id AND r.id=c.current_revision_id
    LEFT JOIN source_record s ON s.id=r.source_record_id
    LEFT JOIN notice_matches m ON m.business_type=c.business_type AND m.notice_no=coalesce(nullif(s.raw->>'ntceNo',''),s.raw->>'bidNtceNo')
    ORDER BY c.id COLLATE "C"`,[REFERENCE_LIMIT+1]);
  const counts=Object.fromEntries(REFERENCE_BUCKETS.map(k=>[k,0]));
  for(const row of rows.slice(0,REFERENCE_LIMIT)){
    let bucket;
    try{
      currentContract(row);
      const ref=contractNoticeReference(row.source_raw);
      if(!Number.isInteger(row.matching_tenders)||row.matching_tenders<0||row.matching_tenders>2)fail();
      bucket=row.conflicted?'SOURCE_CONFLICT':ref.status==='UNKNOWN'?'MISSING_REFERENCE':ref.status==='INVALID'?'INVALID_REFERENCE':ref.status==='CONFLICT'?'CONFLICTING_REFERENCE':row.matching_tenders===0?'NO_STORED_NOTICE':row.matching_tenders===1?'SINGLE_NOTICE_MATCH':'MULTIPLE_NOTICE_MATCHES';
    }catch(error){if(error?.code!=='STATE_INVALID')throw error;bucket='INVALID_SOURCE';}
    counts[bucket]++;
  }
  return validateContractReferenceCoverage({status:'AVAILABLE',scope:'STORED_CONTRACT_REFERENCE_SAMPLE',limit:REFERENCE_LIMIT,scanned:Math.min(rows.length,REFERENCE_LIMIT),hasMore:rows.length>REFERENCE_LIMIT,counts});
}
// Caller owns authenticated membership and RR snapshot, including current tender.
export async function readRelatedContracts(client,{noticeNo,businessType,afterId=null,limit=20}) {
  const rows=(await client.query(`SELECT c.*,r.id revision_id,r.entity_id revision_entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record revision_record,
    s.raw source_raw,s.operation_id source_operation_id,s.redaction,
    EXISTS(SELECT 1 FROM contract_revision cr WHERE cr.entity_id=c.id AND cr.disposition='CONFLICT') conflicted
    FROM contract c LEFT JOIN contract_revision r ON r.entity_id=c.id AND r.id=c.current_revision_id
    LEFT JOIN source_record s ON s.id=r.source_record_id
    WHERE c.business_type=$1 AND (s.raw->>'ntceNo'=$2 OR s.raw->>'bidNtceNo'=$2)
    AND ($3::text IS NULL OR c.id COLLATE "C">$3 COLLATE "C") ORDER BY c.id COLLATE "C" LIMIT $4`,[businessType,noticeNo,afterId,limit+1])).rows;
  const selected=rows.slice(0,limit),items=selected.map(r=>project(r,{noticeNo,businessType})).filter(Boolean);
  return {items,nextAfterId:rows.length>limit?selected.at(-1).id:null,scanned:selected.length,
    linkage:'REFERENCE_ONLY',scope:'STORED_CURRENT_CONTRACTS_SAME_BUSINESS_AND_EXACT_NOTICE',
    notice:'공고번호 일치 참고자료입니다. 공고차수·재입찰·우리 회사 낙찰 여부는 확인되지 않았습니다.'};
}
