import {normalizeLiveItem} from '../../src/server/ingestion/live-normalize.mjs';
import {contractNoticeReference} from '../../src/server/ingestion/contract-reference.mjs';

export const kinds=Object.freeze(['tender','award','contract']);
const businesses=['service','goods','construction','foreign'];
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const missing=v=>v===null||v===undefined||v==='';
const iso=v=>v==null?null:new Date(v).toISOString();
const key=(...values)=>JSON.stringify(values);
const fail=code=>{throw Error(code);};
const checks=['chainMismatch','canonicalMismatch','columnMismatch','duplicateNaturalKey','negativeAmount','futureCollectedAt','missingTitle','missingAmount','missingSourceAsOf','missingSourceUrl','missingDeadline','missingBothContractDates','legacyNoticeProjection'];
const referenceBuckets=['NO_STORED_NOTICE','SINGLE_NOTICE_REFERENCE','MULTIPLE_NOTICE_REFERENCES','EXACT_NOTICE_ORDER_REFERENCE','ORDER_MISMATCH','ORDER_UNKNOWN','MISSING_REFERENCE','INVALID_REFERENCE','CONFLICTING_REFERENCE','INVALID_SOURCE','INVALID_TENDER_SOURCE'];

export function storedDataQuery(kind){
 if(!kinds.includes(kind))fail('QUALITY_KIND_INVALID');
 return `SELECT '${kind}' AS kind,c.*,r.id revision_id,r.entity_id revision_entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,(c.record=r.record) revision_record_matches,
 s.raw source_raw,s.operation_id source_operation_id,s.redaction
 FROM ${kind} c LEFT JOIN ${kind}_revision r ON r.entity_id=c.id AND r.id=c.current_revision_id
 LEFT JOIN source_record s ON s.id=r.source_record_id
 WHERE ($2::text IS NULL OR c.id COLLATE "C">$2 COLLATE "C") ORDER BY c.id COLLATE "C" LIMIT $1`;
}

// Offline, aggregate-only diagnostics. Missing optional fields are observations,
// never an automatic invalid-row or national-quality verdict.
export function summarizeStoredData(rows,asOf){
 if(!Array.isArray(rows)||rows.length>50000||typeof asOf!=='string'||iso(asOf)!==asOf)fail('QUALITY_INPUT_INVALID');
 const groups=new Map(kinds.flatMap(kind=>businesses.map(business=>[`${kind}-${business}`,{operationId:`${kind}-${business}`,kind,business,rows:0,structuralIssueRows:0,checks:Object.fromEntries(checks.map(k=>[k,0])),references:Object.fromEntries(referenceBuckets.map(k=>[k,0])),minCollectedAt:null,maxCollectedAt:null,minSourceAsOf:null,maxSourceAsOf:null}])));
 const notices=new Map(),seen=new Set(),issues=new Map();
 for(const row of rows){
  if(!row||!kinds.includes(row.kind)||!businesses.includes(row.business_type))fail('QUALITY_ROW_SCOPE_INVALID');
  if(row.kind==='tender'){const k=key(row.business_type,row.notice_no),list=notices.get(k)??[];list.push(row);notices.set(k,list);}
 }
 for(const row of rows){
  const g=groups.get(`${row.kind}-${row.business_type}`),r=row.record??{},raw=row.source_raw,flags={};g.rows++;
  flags.chainMismatch=row.revision_id!==row.current_revision_id||row.revision_entity_id!==row.id||row.disposition!=='CURRENT'||row.redaction!=='ALLOWLIST_V1'||row.revision_record_matches!==true||!same(r.raw,raw)||row.source_operation_id!==r.operationId||row.payload_hash!==r.payloadHash;
  try{
   const canonical=normalizeLiveItem(raw,{operationId:row.source_operation_id,fetchedAt:r.collectedAt});
   const legacy={...canonical,noticeNo:raw?.bidNtceNo?String(raw.bidNtceNo):null};
   flags.legacyNoticeProjection=row.kind==='contract'&&!same(canonical,r)&&same(legacy,r);
   flags.canonicalMismatch=!same(canonical,r)&&!flags.legacyNoticeProjection;
   flags.columnMismatch=r.kind!==row.kind||r.id!==row.id||r.source!==row.source||r.businessType!==row.business_type||r.naturalKey!==row.natural_key||r.noticeNo!==row.notice_no||r.title!==row.title||r.amount!==(row.amount===null?null:Number(row.amount))||r.deadline!==iso(row.deadline)||r.sourceAsOf!==iso(row.source_as_of)||r.collectedAt!==iso(row.collected_at)||r.noticeOrd!==row.notice_ord||r.revisionTime!==iso(row.revision_time);
  }catch{flags.canonicalMismatch=true;}
  const natural=key(row.kind,row.source,row.business_type,row.natural_key);flags.duplicateNaturalKey=seen.has(natural);seen.add(natural);
  flags.negativeAmount=row.amount!==null&&(!Number.isFinite(Number(row.amount))||Number(row.amount)<0);
  const collected=iso(row.collected_at),source=iso(row.source_as_of);
  flags.futureCollectedAt=collected!==null&&collected>asOf;
  flags.missingTitle=missing(row.title);flags.missingAmount=row.amount===null;flags.missingSourceAsOf=source===null;flags.missingSourceUrl=missing(r.sourceUrl);
  flags.missingDeadline=row.kind==='tender'&&row.deadline===null;
  flags.missingBothContractDates=row.kind==='contract'&&missing(raw?.cntrctCnclsDate)&&missing(raw?.cntrctDate);
  for(const name of checks)g.checks[name]+=Number(Boolean(flags[name]));
  const structuralIssue=['chainMismatch','canonicalMismatch','columnMismatch','duplicateNaturalKey','negativeAmount','futureCollectedAt'].some(name=>flags[name]);
  issues.set(row,structuralIssue);if(structuralIssue)g.structuralIssueRows++;
  for(const [field,value]of [['CollectedAt',collected],['SourceAsOf',source]])if(value!==null){g[`min${field}`]=g[`min${field}`]===null||value<g[`min${field}`]?value:g[`min${field}`];g[`max${field}`]=g[`max${field}`]===null||value>g[`max${field}`]?value:g[`max${field}`];}
 }
 for(const row of rows){
  if(row.kind!=='tender'){
   const g=groups.get(`${row.kind}-${row.business_type}`),r=row.record??{},raw=row.source_raw;
   const ref=row.kind==='contract'?contractNoticeReference(raw):{status:missing(r.noticeNo)?'UNKNOWN':'REFERENCE_ONLY',noticeNo:r.noticeNo};
   const matches=notices.get(key(row.business_type,ref.noticeNo))??[];
   const bucket=issues.get(row)?'INVALID_SOURCE':ref.status==='UNKNOWN'?'MISSING_REFERENCE':ref.status==='INVALID'?'INVALID_REFERENCE':ref.status==='CONFLICT'?'CONFLICTING_REFERENCE':matches.length===0?'NO_STORED_NOTICE':matches.some(t=>issues.get(t))?'INVALID_TENDER_SOURCE':row.kind==='contract'?(matches.length===1?'SINGLE_NOTICE_REFERENCE':'MULTIPLE_NOTICE_REFERENCES'):missing(r.noticeOrd)?'ORDER_UNKNOWN':matches.some(t=>t.record?.noticeOrd===r.noticeOrd)?'EXACT_NOTICE_ORDER_REFERENCE':'ORDER_MISMATCH';
   g.references[bucket]++;
  }
 }
 const segments=[...groups.values()].map(g=>({...g,checks:Object.fromEntries(Object.entries(g.checks).map(([name,count])=>[name,{count,denominator:name==='missingDeadline'&&g.kind!=='tender'||name==='missingBothContractDates'&&g.kind!=='contract'?0:g.rows,rate:name==='missingDeadline'&&g.kind!=='tender'||name==='missingBothContractDates'&&g.kind!=='contract'||g.rows===0?null:count/g.rows}]))}));
 return {status:'AVAILABLE',scope:'ALL_STORED_CURRENT_ROWS_AT_SNAPSHOT',asOf,totalRows:rows.length,structuralIssueRows:segments.reduce((n,g)=>n+g.structuralIssueRows,0),segments,populationQuality:'UNKNOWN',nationalCoverage:'UNKNOWN',companyWin:'UNKNOWN',referenceMeaning:'IDENTIFIER_COMPARISON_ONLY_NOT_LEGAL_OR_COMPANY_OUTCOME'};
}

export async function auditStoredData(pool){
 const client=await pool.connect();
 const deadline=performance.now()+30000;
 const check=()=>{if(performance.now()>deadline)fail('QUALITY_TIME_LIMIT_EXCEEDED');};
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout='10000ms'");
  const identity=(await client.query("SELECT current_database() database,current_user db_user,current_setting('port') port,current_setting('transaction_read_only') read_only,transaction_timestamp() as_of")).rows[0];
  if(identity?.database!=='bidwise_internal'||identity.db_user!=='exampleuser'||identity.port!=='55439'||identity.read_only!=='on')fail('QUALITY_TARGET_REJECTED');
  const totals=(await client.query("SELECT 'tender' kind,count(*)::int n FROM tender UNION ALL SELECT 'award',count(*)::int FROM award UNION ALL SELECT 'contract',count(*)::int FROM contract")).rows;
  if(totals.length!==3||new Set(totals.map(r=>r.kind)).size!==3||totals.some(r=>!kinds.includes(r.kind)||!Number.isSafeInteger(r.n)||r.n<0))fail('QUALITY_COUNTS_INVALID');
  if(totals.reduce((n,r)=>n+r.n,0)>50000)fail('QUALITY_LIMIT_EXCEEDED');
  const rows=[];let bytes=0;
  for(const kind of kinds){let after=null,scanned=0;const expected=totals.find(r=>r.kind===kind).n;
   while(scanned<expected){check();const selected=(await client.query(storedDataQuery(kind),[Math.min(1000,expected-scanned),after])).rows;
    if(selected.length===0||selected.length>Math.min(1000,expected-scanned)||selected.some((r,i)=>typeof r.id!=='string'||(i?selected[i-1].id:after)!==null&&r.id<=(i?selected[i-1].id:after)))fail('QUALITY_SCAN_INCONSISTENT');
    bytes+=Buffer.byteLength(JSON.stringify(selected));if(bytes>128*1024*1024)fail('QUALITY_BYTES_LIMIT_EXCEEDED');
    rows.push(...selected);scanned+=selected.length;after=selected.at(-1).id;
   }
  }
  check();
  const output=summarizeStoredData(rows,iso(identity.as_of));
  check();output.scan={maxRows:50000,batchRows:1000,maxBytes:128*1024*1024,bytes,maxDurationMs:30000};
  await client.query('COMMIT');return output;
 }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}
 finally{client.release();}
}
