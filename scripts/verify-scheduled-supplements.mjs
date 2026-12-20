// Explicit, bounded QA verifier. Never starts a production watcher or writes key/raw-response files.
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { normalizeLiveItem, sanitizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { createPostgresWorkspaceRepository } from '../src/server/db/postgres-workspace.mjs';
import { setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';
import { runIngestionWorker, readSchedulerStatus } from '../src/server/ingestion/ingestion-worker.mjs';
import {LIVE_OPERATION_IDS} from '../src/server/ingestion/live-client.mjs';

const ROOT=new URL('../',import.meta.url);
const BASE='https://apis.data.go.kr/1230000/ad/BidPublicInfoService/';
const CANONICAL='126f3de8b0153dba8802cce4a73d14171f5eadbc9b3e98a8e78169ab05876e89';
const BODY={construction:'getBidPblancListInfoCnstwk',service:'getBidPblancListInfoServc',goods:'getBidPblancListInfoThng',foreign:'getBidPblancListInfoFrgcpt'};
const SUPPLEMENT={regions:'getBidPblancListInfoPrtcptPsblRgn',licenses:'getBidPblancListInfoLicenseLimit'};
const TYPES={'공사':'construction','용역':'service','물품':'goods','외자':'foreign'};
const OPERATIONS=LIVE_OPERATION_IDS;
const sha=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;
const digest=value=>sha(JSON.stringify(stable(value)));
const die=code=>{throw Object.assign(new Error(code),{code});};
const SAFE=new Set(['BOUNDARY_REJECTED','RESPONSE_CONTRACT','NO_POSITIVE_TARGET','BODY_NOT_UNIQUE','BODY_CHANGED','BODY_LIMIT','HTTP_FAILURE','KEY_MISSING','SOURCE_DRIFT','REDACTION_FAILED']);
const safeCode=error=>SAFE.has(error?.code)?error.code:error?.code==='ERR_ASSERTION'?'VERIFICATION_ASSERTION_FAILED':'VERIFICATION_FAILED';
function target(row){
  if(!row||typeof row.bidNtceNo!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(row.bidNtceNo)||typeof row.bidNtceOrd!=='string'||!/^\d{3}$/.test(row.bidNtceOrd)||!Object.hasOwn(TYPES,row.bsnsDivNm))return null;
  return {noticeNo:row.bidNtceNo,noticeOrd:row.bidNtceOrd,businessType:TYPES[row.bsnsDivNm]};
}
function envelope(value,rows){
  const e=value?.response??value,b=e?.body;
  const count=v=>(typeof v==='number'||typeof v==='string'&&/^\d+$/.test(v))&&Number.isSafeInteger(Number(v))&&Number(v)>=0?Number(v):null;
  const total=count(b?.totalCount),raw=b?.items;
  const items=Array.isArray(raw)?raw:Array.isArray(raw?.item)?raw.item:raw?.item&&typeof raw.item==='object'?[raw.item]:total===0&&(raw==null||raw==='')?[]:null;
  if(![0,'0','00','0000'].includes(e?.header?.resultCode)||count(b?.pageNo)!==1||count(b?.numOfRows)!==rows||total===null||!items||items.length>rows||items.length>total||items.some(x=>!x||typeof x!=='object'||Array.isArray(x)))die('RESPONSE_CONTRACT');
  return {items,total};
}
function requestAllowed(url,options,used,onlySupplements=false){
  const u=new URL(url),allowed=onlySupplements?Object.values(SUPPLEMENT):[...Object.values(BODY),...Object.values(SUPPLEMENT)];
  if(u.origin!=='https://apis.data.go.kr'||!allowed.some(p=>u.pathname===new URL(p,BASE).pathname)||u.username||u.password||options?.redirect!=='error'||!['GET',undefined].includes(options?.method)||used>=12)die('BOUNDARY_REJECTED');
  return u;
}
function redacted(value,key){
  const text=JSON.stringify(value);
  for(const form of new Set([key,decodeURIComponent(key),encodeURIComponent(decodeURIComponent(key))]))if(form&&text.includes(form))die('REDACTION_FAILED');
  return text;
}
function addRecord(state,record){
  const existing=state.revisions.find(x=>x.entityId===record.id);
  if(existing){if(existing.payloadHash!==record.payloadHash)die('BODY_CHANGED');return existing.id;}
  const sourceId=digest({operationId:record.operationId,raw:record.raw});
  const id=digest({entityId:record.id,payloadHash:record.payloadHash,sourceId});
  state.sourceRecords.push({id:sourceId,operationId:record.operationId,raw:record.raw,firstObservedAt:record.collectedAt,lastObservedAt:record.collectedAt,redaction:'ALLOWLIST_V1'});
  state.revisions.push({id,entityId:record.id,sourceRecordId:sourceId,payloadHash:record.payloadHash,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition:'CURRENT',record});
  state.current.tenders[record.id]=record;return id;
}
async function run(){
  const key=process.env.DATA_GO_KR_SERVICE_KEY?.trim();
  if(!key||/^(KEY_MISSING|REPLACE_ME|CHANGE_ME)$/i.test(key))die('KEY_MISSING');
  const gate=JSON.parse(await readFile(new URL('artifacts/product01b2-v2-03b2-s2-2026-09-08.json',ROOT),'utf8'));
  assert.equal(gate.status,'PASS_LOCAL_SCHEDULER_WORKER_INTEGRATION');assert.equal(gate.verification.full.exitCode,0);assert.equal(gate.verification.full.skipped,0);
  for(const [path,hash]of Object.entries(gate.sourceSha256)){if(!/^(src|tests)\//.test(path)||path.includes('..')||sha(await readFile(new URL(path,ROOT)))!==hash)die('SOURCE_DRIFT');}
  assert.equal((await stat(new URL('.env.local',ROOT))).mode&0o777,0o600);
  assert.equal(sha(await readFile(new URL('.runtime/live/ingestion.json',ROOT))),CANONICAL);
  const report={scope:'LIVE_PORTAL_AUTOMATIC_SUPPLEMENT_WORKER_PG_GET',observedAt:new Date().toISOString(),maxRequests:12,requests:0,stage:'PREFLIGHT',verdict:'NOT_RUN',samples:[],wholeGoal:'ACTIVE_INCOMPLETE'};
  let pool,principal,used=0,ownsDatabase=false;const stop=new AbortController();const onStop=()=>stop.abort();process.once('SIGINT',onStop);process.once('SIGTERM',onStop);
  const countedFetch=async(url,options,only=false)=>{const u=requestAllowed(url,options,used,only);if(stop.signal.aborted)die('BOUNDARY_REJECTED');used++;return fetch(u,{...options,signal:AbortSignal.any([stop.signal,options.signal])});};
  async function metadata(operation,params,rows){
    const u=new URL(operation,BASE);for(const [k,v]of Object.entries({serviceKey:decodeURIComponent(key),type:'json',pageNo:1,numOfRows:rows,...params}))u.searchParams.set(k,String(v));
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);let reader;
    try {const response=await countedFetch(u,{method:'GET',redirect:'error',signal:controller.signal});if(!response.ok||!response.body)die('HTTP_FAILURE');reader=response.body.getReader();const chunks=[];let size=0;for(;;){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;if(size>1048576)die('BODY_LIMIT');chunks.push(r.value);}return envelope(JSON.parse(Buffer.concat(chunks).toString('utf8')),rows);}
    finally {clearTimeout(timer);controller.abort();if(reader){reader.cancel().catch(()=>{});reader.releaseLock();}}
  }
  try {
    // The only mutable target is the previously approved disposable E database.
    pool=new pg.Pool({host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test',max:1});
    assert.deepEqual((await pool.query('SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers')).rows[0],{name:'bidwise_product01_test',peers:0});
    const state={version:1,sourceRecords:[],current:{tenders:{},awards:{},contracts:{}},revisions:[],checkpoints:{},fetches:[]},selected=[];
    const end=new Date(Date.now()+9*3600000),start=new Date(+end-6*86400000),compact=d=>d.toISOString().slice(0,16).replace(/[-T:]/g,'');
    for(const kind of ['regions','licenses']){
      report.stage=`SAMPLE_${kind.toUpperCase()}`;
      const sample=await metadata(SUPPLEMENT[kind],{inqryDiv:1,inqryBgnDt:compact(start).slice(0,8)+'0000',inqryEndDt:compact(end)},20);
      const chosen=sample.items.map(target).find(Boolean);if(!chosen)die('NO_POSITIVE_TARGET');
      const body=await metadata(BODY[chosen.businessType],{inqryDiv:2,bidNtceNo:chosen.noticeNo},100);
      if(body.total!==1||body.items.length!==1||body.items[0].bidNtceNo!==chosen.noticeNo||body.items[0].bidNtceOrd!==chosen.noticeOrd)die('BODY_NOT_UNIQUE');
      const record=normalizeLiveItem(sanitizeLiveItem(body.items[0],{serviceKey:key}),{operationId:`tender-${chosen.businessType}`,fetchedAt:new Date().toISOString()});
      selected.push({kind,target:chosen,record,revisionId:addRecord(state,record)});
    }
    report.stage='IMPORT_ACTUAL_BODY';
    assert.deepEqual((await pool.query('SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers')).rows[0],{name:'bidwise_product01_test',peers:0});
    ownsDatabase=true;await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');const live=createPostgresLiveRepository({pool});await live.migrate();await live.importState(state);
    const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    await setSchedulerPolicy({pool,policy:{version:1,day,enabled:true,services:{tender:{limit:12,externalUsed:used},award:{limit:1,externalUsed:0},contract:{limit:1,externalUsed:0}}}});
    // Defer body jobs solely to isolate the new automatic supplement boundary. All body data above is actual portal data.
    for(const operation of OPERATIONS)await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,$2,'incremental',$3,$3,'once','PENDING',$4)",[randomUUID(),operation,day.replaceAll('-','')+'0000',new Date(Date.now()+86400000)]);
    principal={organizationId:randomUUID(),actorId:randomUUID()};await pool.query('INSERT INTO organization(id,slug,name) VALUES($1,$2,$3)',[principal.organizationId,`qa-${principal.organizationId}`,'Isolated scheduler QA']);await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Viewer',true)",[principal.organizationId,principal.actorId]);
    async function once(){const controller=new AbortController();let tick;const result=await runIngestionWorker({pool,serviceKey:key,signal:controller.signal,fetchImpl:(url,options)=>countedFetch(url,options,true),onTick:value=>{tick=value;controller.abort();},sleep:async()=>assert.fail('unexpected wait')});assert.equal(result.status,'STOPPED');assert.equal(result.ticks,1);return tick;}
    report.stage='AUTOMATIC_WORKER';const before=used,tick=await once();assert.ok(tick.supplements?.length);assert.ok(tick.supplements.every(x=>x.status==='SUCCEEDED'));assert.equal(tick.requests,used-before);report.automaticRequests=tick.requests;
    const workspace=createPostgresWorkspaceRepository({pool});
    for(const x of selected){const detail=await workspace.get({principal,tenderId:x.record.id}),entry=detail.tender.supplements[x.kind];assert.equal(entry.status,'READY');assert.equal(entry.snapshot.revisionId,x.revisionId);assert.equal(entry.snapshot.noticeNo,x.target.noticeNo);assert.equal(entry.snapshot.noticeOrd,x.target.noticeOrd);assert.ok(entry.snapshot.items.length>0);assert.ok(tick.supplements.some(s=>s.runId===entry.lastAttempt.id&&s.kind===x.kind));report.samples.push({kind:x.kind,targetFingerprint:digest(x.target),rows:entry.snapshot.items.length,status:'PASS_CURRENT_REVISION_AUTHORIZED_GET'});}
    const status=await readSchedulerStatus({pool});assert.equal(status.supplements.dueCandidates.length,0);assert.equal(status.quota.find(x=>x.service==='tender').used,tick.requests);
    report.stage='SECOND_WORKER';const secondStart=used,second=await once();assert.equal(second.requests,0);assert.equal(used,secondStart);report.secondWorkerRequests=0;
    await pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[principal.organizationId,principal.actorId]);await assert.rejects(workspace.get({principal,tenderId:selected[0].record.id}),{code:'NOT_FOUND'});report.revokedMember='DENIED';report.verdict='PASS_BOUNDED_LIVE_AUTOMATIC_SUPPLEMENTS';report.stage='COMPLETE';
  } catch(error){report.verdict='FAILED_REDACTED';report.failureCode=safeCode(error);process.exitCode=1;}
  finally {
    if(pool){if(ownsDatabase)try{if(principal)await pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[principal.organizationId]);await pool.query('UPDATE ingestion_scheduler_policy SET enabled=false');report.cleanup='PAUSED_AND_MEMBERS_REVOKED';}catch{report.cleanup='FAILED';report.verdict='FAILED_REDACTED';process.exitCode=1;}await pool.end();}
    process.removeListener('SIGINT',onStop);process.removeListener('SIGTERM',onStop);report.requests=used;report.canonicalPreserved=sha(await readFile(new URL('.runtime/live/ingestion.json',ROOT)))===CANONICAL;if(!report.canonicalPreserved){report.verdict='FAILED_REDACTED';process.exitCode=1;}
    report.limitations=['Two sampled notices at most, not nationwide quality or legal eligibility','Actual bodies imported; body jobs deferred in disposable QA to isolate supplement scheduling','No production watch, deployment or automatic daily policy renewal'];console.log(redacted(report,key));
  }
}
function selfTest(){
  const good={bidNtceNo:'QA-1',bidNtceOrd:'001',bsnsDivNm:'공사'};assert.equal(target(good).businessType,'construction');assert.equal(target({...good,bidNtceOrd:'1'}),null);
  const p={response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:0,items:[]}}};assert.deepEqual(envelope(p,1),{items:[],total:0});assert.throws(()=>envelope({...p,response:{...p.response,header:{resultCode:''}}},1));
  const url=new URL(SUPPLEMENT.regions,BASE),options={redirect:'error',method:'GET'};assert.equal(requestAllowed(url,options,11,true).origin,url.origin);
  for(const [u,o,n,s]of [['https://example.com',options,0,false],[url,{redirect:'follow'},0,false],[url,options,12,false],[new URL(BODY.goods,BASE),options,0,true]])assert.throws(()=>requestAllowed(u,o,n,s),{code:'BOUNDARY_REJECTED'});
  assert.throws(()=>redacted({value:'private-key'},'private-key'),{code:'REDACTION_FAILED'});assert.equal(safeCode({code:'secret'}),'VERIFICATION_FAILED');console.log('SCHEDULED_LIVE_VERIFIER_SELFTEST_PASS; externalRequests=0; databaseConnections=0');
}
if(process.argv.length===3&&process.argv[2]==='--self-test')selfTest();
else if(process.argv.length===3&&process.argv[2]==='--run-disposable-e')await run().catch(error=>{console.error(JSON.stringify({verdict:'PRECHECK_FAILED_REDACTED',code:safeCode(error)}));process.exitCode=1;});
else {console.error('Explicit --self-test or --run-disposable-e required');process.exitCode=2;}
