import { randomUUID } from 'node:crypto';
import { normalizeLiveItem } from '../../src/server/ingestion/live-normalize.mjs';

export async function insertContract(pool,noticeNo,{legacy=false,raw:extra={}}={}) {
  const raw={untyCntrctNo:randomUUID(),ntceNo:noticeNo,cntrctNm:'계약 참고자료',cntrctInsttNm:'발주기관',totCntrctAmt:'1000',rgstDt:'2026-09-01 09:00:00',...extra};
  const record=normalizeLiveItem(raw,{operationId:'contract-service',fetchedAt:'2026-09-03T00:00:00.000Z'});
  if(legacy)record.noticeNo=raw.bidNtceNo?String(raw.bidNtceNo):null;
  const sourceId=randomUUID(),revisionId=randomUUID(),client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("INSERT INTO source_record VALUES($1,'contract-service',$2,$3,$3,'ALLOWLIST_V1')",[sourceId,raw,record.collectedAt]);
    await client.query('INSERT INTO contract(id,source,business_type,natural_key,notice_no,current_revision_id,title,amount,deadline,source_as_of,collected_at,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[record.id,record.source,record.businessType,record.naturalKey,record.noticeNo,revisionId,record.title,record.amount,record.deadline,record.sourceAsOf,record.collectedAt,record]);
    await client.query("INSERT INTO contract_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) VALUES($1,$2,$3,$4,$5,$6,'CURRENT',$7)",[revisionId,record.id,sourceId,record.payloadHash,record.noticeOrd,record.revisionTime,record]);
    await client.query('COMMIT');return {record,sourceId,revisionId};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
