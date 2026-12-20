import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {selectDocumentRecord} from '../ingestion/tender-documents.mjs';
import {collectionQuota} from '../ingestion/collection-quota.mjs';
import {pauseCollectionService} from '../ingestion/portal-denial.mjs';

const providers=new WeakSet(),UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,HASH=/^[a-f0-9]{64}$/;
const CODES=new Set(['INVALID_INPUT','DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','STATE_INVALID','SOURCE_CHANGED','SOURCE_CONFLICT']);
for(const code of ['POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED','TIMEOUT'])CODES.add(code);
export class DocumentSourceError extends Error{constructor(code){super(CODES.has(code)?code:'DB_UNAVAILABLE');this.code=this.message;}}
const fail=code=>{throw new DocumentSourceError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const freeze=v=>{if(v&&typeof v==='object'){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
const iso=v=>v==null?null:v instanceof Date&&Number.isFinite(+v)?v.toISOString():fail('STATE_INVALID');
const kstDay=()=>new Date(Date.now()+32400000).toISOString().slice(0,10);
export const isPostgresDocumentSource=value=>providers.has(value);

// Internal OS-operator capability, not authentication by caller-provided IDs.
// No HTTP caller supplies this pool/principal. No canonical file is exported.
export function createPostgresDocumentSource({pool,principal}={}){
 if(typeof pool?.connect!=='function'||!principal||Object.keys(principal).sort().join(',')!=='actorId,organizationId'||!UUID.test(principal.organizationId)||!UUID.test(principal.actorId))fail('INVALID_INPUT');
 const p=Object.freeze({...principal}),snapshots=new WeakMap();
 async function transaction(lock,work){
  let client,timer,late=false,bad=false,begun=false;const onError=()=>{bad=true;};
  const connected=Promise.resolve().then(()=>pool.connect());void connected.then(c=>{if(late)try{c.release(Error('late document source acquire'));}catch{}},()=>{});
  try{
   client=await Promise.race([connected,new Promise((_,reject)=>{timer=setTimeout(()=>{late=true;reject(new DocumentSourceError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(bad)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(bad)fail('DB_UNAVAILABLE');return r;}catch(e){bad=true;throw e;}};
   await q(lock?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;
   await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='15s'");
   if(lock)await q(lock==='exclusive'?'SELECT pg_advisory_xact_lock($1)':'SELECT pg_advisory_xact_lock_shared($1)',[73103002]);
   const value=await work(q);if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');begun=false;return value;
  }catch(e){if(client&&begun)try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{bad=true;e=new DocumentSourceError('DB_UNAVAILABLE');}if(e instanceof DocumentSourceError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(bad?Error('document source discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function load(q,tenderId,lock){
  if(!HASH.test(tenderId))fail('INVALID_INPUT');
  const members=(await q(`/* document-source:member */ SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${lock?' FOR SHARE':''}`,[p.organizationId,p.actorId])).rows;
  if(members.length!==1)fail('NOT_FOUND');const role=members[0].role;if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
  if(lock){
   if((await q('SELECT id FROM tender WHERE id=$1 FOR SHARE',[tenderId])).rows.length!==1)fail('NOT_FOUND');
   if((await q('SELECT r.id FROM tender t JOIN tender_revision r ON r.id=t.current_revision_id AND r.entity_id=t.id JOIN source_record s ON s.id=r.source_record_id WHERE t.id=$1 FOR SHARE OF r,s',[tenderId])).rows.length!==1)fail('STATE_INVALID');
  }
  const sizes=(await q(`/* document-source:sizes */ SELECT octet_length(t.record::text) t_bytes,octet_length(r.record::text) r_bytes,octet_length(s.raw::text) s_bytes
   FROM tender t LEFT JOIN tender_revision r ON r.id=t.current_revision_id AND r.entity_id=t.id LEFT JOIN source_record s ON s.id=r.source_record_id WHERE t.id=$1`,[tenderId])).rows;
  if(sizes.length!==1)fail('NOT_FOUND');if(Object.values(sizes[0]).length!==3||Object.values(sizes[0]).some(n=>!Number.isSafeInteger(n)||n<1||n>1024*1024))fail('STATE_INVALID');
  const history=(await q("/* document-source:history */ SELECT count(*) FILTER(WHERE disposition='CURRENT')::int current_count,coalesce(bool_or(disposition='CONFLICT'),false) conflict FROM tender_revision WHERE entity_id=$1",[tenderId])).rows[0];
  if(history?.conflict===true)fail('SOURCE_CONFLICT');if(history?.conflict!==false||history.current_count!==1)fail('STATE_INVALID');
  const rows=(await q(`/* document-source:row */ SELECT t.id,t.source,t.business_type,t.natural_key,t.notice_no,t.title,t.amount,t.deadline,t.source_as_of,t.collected_at,t.record,
   r.id revision_id,r.entity_id,r.source_record_id,r.payload_hash,r.notice_ord,r.revision_time,r.disposition,r.record revision_record,
   s.operation_id,s.raw,s.redaction FROM tender t JOIN tender_revision r ON r.id=t.current_revision_id AND r.entity_id=t.id JOIN source_record s ON s.id=r.source_record_id WHERE t.id=$1`,[tenderId])).rows;
  if(rows.length!==1)fail('STATE_INVALID');const r=rows[0],record=r.record;
  try{selectDocumentRecord({current:{tenders:{[tenderId]:record}},revisions:[{id:r.revision_id,entityId:r.entity_id,sourceRecordId:r.source_record_id,payloadHash:r.payload_hash,noticeOrd:r.notice_ord,revisionTime:iso(r.revision_time),disposition:r.disposition,record:r.revision_record}],sourceRecords:[{id:r.source_record_id,operationId:r.operation_id,raw:r.raw,redaction:r.redaction}]},tenderId);}catch(e){fail(e.code==='SOURCE_CONFLICT'?e.code:'STATE_INVALID');}
  const columns={id:r.id,source:r.source,businessType:r.business_type,naturalKey:r.natural_key,noticeNo:r.notice_no,title:r.title,amount:r.amount===null?null:Number(r.amount),deadline:iso(r.deadline),sourceAsOf:iso(r.source_as_of),collectedAt:iso(r.collected_at)};
  if(!isDeepStrictEqual(columns,Object.fromEntries(Object.keys(columns).map(k=>[k,record[k]]))))fail('STATE_INVALID');
  const integrity={kind:'POSTGRESQL',revisionId:r.revision_id,sourceRecordId:r.source_record_id,...p};
  integrity.sha256=digest({record,integrity,role});return freeze({record:structuredClone(record),integrity});
 }
 function expected(snapshot){const entry=snapshots.get(snapshot);if(!entry)fail('INVALID_INPUT');if(Date.now()>entry.expiresAt)fail('SOURCE_CHANGED');return entry;}
 const same=(entry,next)=>{if(entry.sha256!==next.integrity.sha256)fail('SOURCE_CHANGED');};
 const source=Object.freeze({
  read:async tenderId=>{if(typeof tenderId!=='string'||!HASH.test(tenderId))fail('INVALID_INPUT');const value=await transaction(false,q=>load(q,tenderId,false));snapshots.set(value,{tenderId,sha256:value.integrity.sha256,expiresAt:Date.now()+600000});return value;},
  check:async snapshot=>{const entry=expected(snapshot);const next=await transaction(false,q=>load(q,entry.tenderId,false));expected(snapshot);same(entry,next);},
  publish:async(snapshot,writeReceipt)=>{const entry=expected(snapshot);if(typeof writeReceipt!=='function')fail('INVALID_INPUT');return transaction(true,async q=>{const next=await load(q,entry.tenderId,true);expected(snapshot);same(entry,next);return writeReceipt();});},
  // Explicit accounting write; read/check/publish remain free of business DML.
  reserveRequest:async(snapshot,options={})=>{
   const entry=expected(snapshot);if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>k!=='signal'))fail('INVALID_INPUT');const {signal}=options;if(signal!==undefined&&!(signal instanceof AbortSignal))fail('INVALID_INPUT');
   const cancelled=()=>{if(signal?.aborted)fail('TIMEOUT');};cancelled();
   if(entry.reservationAttempted)fail('REQUEST_BUDGET_EXCEEDED');entry.reservationAttempted=true;
   const receipt=await transaction(true,async query=>{
    const q=async(...args)=>{cancelled();const result=await query(...args);cancelled();return result;};
    const next=await load(q,entry.tenderId,true);expected(snapshot);same(entry,next);
    const day=kstDay();
    const policies=(await q("/* document-source:policy */ SELECT day::text AS day,enabled,CASE WHEN octet_length(services::text)<=16384 THEN services ELSE NULL END AS services FROM ingestion_scheduler_policy WHERE singleton=true FOR SHARE")).rows;
    if(policies.length!==1)fail('POLICY_MISSING');const policy=policies[0];if(policy.day!==day)fail('POLICY_EXPIRED');if(policy.enabled!==true)fail(policy.enabled===false?'PAUSED':'STATE_INVALID');
    let quota;try{quota=collectionQuota(policy.services?.tender);}catch{fail('STATE_INVALID');}
    const operations=(await q("/* document-source:operations */ SELECT operation_id,paused_reason FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%' FOR SHARE")).rows;
    if(operations.map(r=>r.operation_id).sort().join(',')!=='tender-construction,tender-foreign,tender-goods,tender-service')fail('STATE_INVALID');
    if(operations.some(r=>r.paused_reason!==null))fail('PAUSED');
    const rows=(await q("/* document-source:usage */ SELECT used,budget_limit FROM ingestion_daily_usage WHERE day=$1 AND service='tender' FOR UPDATE",[day])).rows;
    if(rows.length!==1)fail('POLICY_MISSING');const usage=rows[0];
    if(!Number.isSafeInteger(usage.used)||!Number.isSafeInteger(usage.budget_limit)||usage.used<0||usage.budget_limit<1||usage.budget_limit>1000||usage.used>usage.budget_limit)fail('STATE_INVALID');
    const localLimit=Math.min(usage.budget_limit,quota.allowance);if(usage.used>=localLimit)fail('DAILY_BUDGET_EXCEEDED');
    const updated=await q("/* document-source:reserve */ UPDATE ingestion_daily_usage SET used=used+1,updated_at=$2 WHERE day=$1 AND service='tender' RETURNING used",[day,new Date().toISOString()]);
    if(updated.rows.length!==1||updated.rows[0].used!==usage.used+1)fail('STATE_INVALID');if(kstDay()!==day)fail('POLICY_EXPIRED');cancelled();
    return {day,service:'tender',reserved:1,usedAfter:updated.rows[0].used,localLimit,basis:quota.basis,externalUsed:quota.externalUsed};
   });
   entry.reservation=receipt;cancelled();return Object.freeze(receipt);
  },
  pauseDenied:async snapshot=>{const entry=expected(snapshot);if(!entry.reservation)fail('INVALID_INPUT');await transaction('exclusive',q=>pauseCollectionService(q,'tender'));}
 });providers.add(source);return source;
}
