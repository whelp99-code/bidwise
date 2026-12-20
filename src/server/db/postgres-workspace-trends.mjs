import { isDeepStrictEqual } from 'node:util';
import { WorkflowError } from '../../domain/workflow.mjs';
import { normalizeLiveItem } from '../ingestion/live-normalize.mjs';
import { queryInstant } from '../workspace-query.mjs';

const fail=(code='STATE_INVALID')=>{throw new WorkflowError(code);};
const day=value=>new Date(Date.parse(value)+9*3600000).toISOString().slice(0,10);
function timestamp(value){
  try{
    const text=value instanceof Date?value.toISOString():value;
    if(typeof text!=='string'||!text.includes('T'))fail();
    return queryInstant(text);
  }catch{fail();}
}
function order(candidate,current){
  const decimal=value=>typeof value==='string'&&/^\d+$/.test(value);
  if(decimal(candidate.noticeOrd)!==decimal(current.noticeOrd))return 0;
  if(decimal(candidate.noticeOrd)){
    const a=BigInt(candidate.noticeOrd),b=BigInt(current.noticeOrd);
    if(a!==b)return a>b?1:-1;
  }
  const a=candidate.revisionTime===null?null:Date.parse(candidate.revisionTime);
  const b=current.revisionTime===null?null:Date.parse(current.revisionTime);
  if(a!==null&&b!==null&&a!==b)return a>b?1:-1;
  return a!==null&&b===null?1:a===null&&b!==null?-1:0;
}

export function createWorkspaceTrends(evaluationAt){
  const at=timestamp(evaluationAt),to=day(at),end=Date.parse(`${to}T00:00:00Z`);
  const days=Array.from({length:14},(_,i)=>({date:new Date(end-(13-i)*86400000).toISOString().slice(0,10),discovered:0,amended:0,deadline:0}));
  const byDay=new Map(days.map(row=>[row.date,row]));
  const uncertainty={conflictingRevisions:0,incomparableRevisions:0,simultaneousInitialRevisions:0,futureObservations:0,missingDeadlines:0};
  let entity=null,firstAt=null,previousAt=null,highest=null,lastAmendedDay=null,initialNonConflict=0;
  return {
    addCurrent(item){
      const observed=timestamp(item.source.firstSeenAt);
      if(observed<=at){const row=byDay.get(day(observed));if(row)row.discovered++;}
      if(item.official.deadline===null)uncertainty.missingDeadlines++;
      else{const row=byDay.get(day(timestamp(item.official.deadline)));if(row)row.deadline++;}
    },
    addRevision(revision){
      const observed=timestamp(revision.firstObservedAt);
      if(typeof revision.id!=='string'||!revision.id||!['CURRENT','OLDER','CONFLICT'].includes(revision.disposition))fail();
      if(revision.noticeOrd!==null&&typeof revision.noticeOrd!=='string')fail();
      if(revision.revisionTime!==null)timestamp(revision.revisionTime);
      if(entity!==revision.id){
        if(entity!==null&&revision.id<entity)fail();
        entity=revision.id;firstAt=observed;previousAt=null;highest=null;lastAmendedDay=null;initialNonConflict=0;
      }
      if(previousAt!==null&&observed<previousAt)fail();previousAt=observed;
      if(observed>at){uncertainty.futureObservations++;return;}
      const key=day(observed),row=byDay.get(key);
      if(revision.disposition==='CONFLICT'){if(row)uncertainty.conflictingRevisions++;return;}
      if(observed===firstAt&&initialNonConflict++>0&&row)uncertainty.simultaneousInitialRevisions++;
      if(highest===null){highest=revision;return;}
      const relation=order(revision,highest);
      if(relation>0){
        if(observed>firstAt&&row&&lastAmendedDay!==key){row.amended++;lastAmendedDay=key;}
        highest=revision;
      }else if(relation===0&&row)uncertainty.incomparableRevisions++;
    },
    finish(){return structuredClone({status:'AVAILABLE',timezone:'Asia/Seoul',from:days[0].date,to,
      basis:{discovered:'FIRST_OBSERVED',amended:'OBSERVED_VERSION_ADVANCE_UNIQUE_TENDER_PER_DAY',deadline:'CURRENT_REVISION_SCHEDULE'},
      coverage:'STORED_DATASET_ONLY',historicalCompleteness:'UNKNOWN',days,uncertainty});}
  };
}

function validateHistory(row){
  const record=row.record;let canonical;
  try{canonical=normalizeLiveItem(row.raw,{operationId:row.operation_id,fetchedAt:record?.collectedAt});}catch{fail();}
  const observed=timestamp(row.first_observed_at),last=timestamp(row.last_observed_at);
  timestamp(record?.collectedAt);
  if(last<observed||row.redaction!=='ALLOWLIST_V1'||!isDeepStrictEqual(canonical,record)||!isDeepStrictEqual(row.raw,record.raw)||
    record.kind!=='tender'||record.id!==row.entity_id||record.operationId!==row.operation_id||record.payloadHash!==row.payload_hash||
    record.noticeOrd!==row.notice_ord||record.revisionTime!==(row.revision_time===null?null:timestamp(row.revision_time))||
    !Number.isFinite(record.amount??0)||(record.amount??0)<0)fail();
  return {id:row.entity_id,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition:row.disposition,firstObservedAt:observed};
}

export async function readWorkspaceTrendHistory(client,accumulator,{deadline}){
  const budget=()=>{if(!Number.isFinite(deadline)||performance.now()>deadline)fail('DB_UNAVAILABLE');};
  budget();
  // Caller owns the read-only transaction. Rollback also closes this cursor on failure.
  await client.query(`DECLARE workspace_trend_history NO SCROLL CURSOR FOR
    SELECT r.entity_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record,
      s.operation_id,s.raw,s.first_observed_at,s.last_observed_at,s.redaction
    FROM tender_revision r JOIN tender t ON t.id=r.entity_id LEFT JOIN source_record s ON s.id=r.source_record_id
    ORDER BY r.entity_id COLLATE "C",s.first_observed_at,r.id COLLATE "C"`);
  for(;;){
    budget();const {rows}=await client.query('FETCH FORWARD 100 FROM workspace_trend_history');
    for(const row of rows){budget();accumulator.addRevision(validateHistory(row));}
    if(rows.length<100)break;
  }
  budget();await client.query('CLOSE workspace_trend_history');budget();
}
