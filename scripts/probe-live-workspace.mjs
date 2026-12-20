import pg from 'pg';
import assert from 'node:assert/strict';
import {readFile,open,lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {QA_TARGET,createDisposableQaDatabase} from './lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {ENDPOINTS} from '../src/server/ingestion/live-client.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const OPERATIONS=Object.freeze(['tender-service','award-service','contract-service']);
const sha=value=>createHash('sha256').update(value).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};

// Portal timestamps have KST wall-clock semantics. Format without host timezone.
export function minuteWindow(value){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value))fail('SEED_INVALID');
  const d=new Date(value.replace(' ','T')+'Z');
  if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,19)!==value.replace(' ','T'))fail('SEED_INVALID');
  d.setUTCSeconds(0,0);
  const compact=ms=>new Date(ms).toISOString().slice(0,16).replaceAll(/[-T:]/g,'');
  return {start:compact(d.getTime()),end:compact(d.getTime()+60000)};
}

export function selectWindows(seed){
  if(!Array.isArray(seed?.pages))fail('SEED_INVALID');
  return OPERATIONS.map(operationId=>{
    const pages=seed.pages.filter(p=>p.operationId===operationId);
    if(pages.length!==1||!Array.isArray(pages[0].items)||!pages[0].items.length)fail('SEED_INVALID');
    return {operationId,window:minuteWindow(pages[0].items[0].rgstDt)};
  });
}

export function boundedFetch(limit,fetchImpl=fetch){
  if(!Number.isInteger(limit)||limit<1||limit>20)fail('INVALID_BUDGET');
  let used=0;
  return {get used(){return used;},async fetch(url,options){
    const u=new URL(url);
    if(!OPERATIONS.some(op=>u.origin+u.pathname===ENDPOINTS[op].url))fail('ENDPOINT_NOT_ALLOWED');
    if(options?.body!==undefined||(options?.method!==undefined&&options.method!=='GET'))fail('REQUEST_OPTIONS_INVALID');
    if(used>=limit)fail('REQUEST_BUDGET_EXCEEDED');
    used++;
    // Do not propagate transport messages: they may contain the keyed URL.
    try{return await fetchImpl(url,{...options,method:'GET',redirect:'error'});}catch{fail('NETWORK_ERROR');}
  }};
}

export async function cleanupOwned(pool,owned){
  let endFailure,timer;
  try{if(pool)await Promise.race([pool.end(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('POOL_END_TIMEOUT')),5000);})]);}
  catch{endFailure=true;}
  finally{clearTimeout(timer);}
  try{if(owned)await owned.drop();}
  catch{throw Object.assign(new Error('QA_DATABASE_CLEANUP_FAILED'),{recovery:{database:owned.name,created:true}});}
  if(endFailure)fail('POOL_END_FAILED');
  return Boolean(owned);
}

async function semanticSnapshot(pool,operationId){
  if(!OPERATIONS.includes(operationId))fail('OPERATION_NOT_ALLOWED');
  const table=operationId.split('-')[0];
  const currents=(await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY id`)).rows;
  const revisions=(await pool.query(`SELECT to_jsonb(r) AS row FROM ${table}_revision r ORDER BY id`)).rows;
  // last_observed_at and checkpoint.completed_at intentionally advance on re-observation.
  const sources=(await pool.query('SELECT id,operation_id,raw,redaction,first_observed_at FROM source_record WHERE operation_id=$1 ORDER BY id',[operationId])).rows;
  const checkpoints=(await pool.query('SELECT operation_id,window_end FROM ingestion_checkpoint WHERE operation_id=$1',[operationId])).rows;
  return {currentRows:currents.length,revisionRows:revisions.length,sourceRows:sources.length,
    currentHash:sha(JSON.stringify(currents)),revisionHash:sha(JSON.stringify(revisions)),sourceHash:sha(JSON.stringify(sources)),checkpoints};
}

export function summarizeRecords(records){
  const missing={};
  for(const field of ['naturalKey','noticeNo','title','agency','amount','sourceAsOf','revisionTime'])
    missing[field]=records.filter(r=>r[field]===null||r[field]===undefined||r[field]==='').length;
  return {rows:records.length,duplicateNaturalKeys:records.length-new Set(records.map(r=>r.naturalKey)).size,
    missing,invalidAmounts:records.filter(r=>r.amount!==null&&(!Number.isFinite(r.amount)||r.amount<0)).length,
    quality:'BOUNDED_CURRENT_ROWS_ONLY',populationQuality:'UNKNOWN'};
}

async function anchorSnapshot(pool){
  const rows=(await pool.query('SELECT to_jsonb(t) AS row FROM tender t ORDER BY id')).rows.map(r=>r.row);
  return {tenderRows:rows.length,tenderSha256:sha(JSON.stringify(rows)),
    canonicalSha256:sha(await readFile(path.join(ROOT,'.runtime/live/ingestion.json')))};
}

export async function runLiveProbe({seedPath,maxRequests=17,serviceKey,progress=()=>{}}){
  if(!serviceKey?.trim())fail('KEY_MISSING');
  const seedFile=path.resolve(seedPath),runtime=await realpath(path.join(ROOT,'.runtime'));
  const s=await lstat(seedFile);
  if(!s.isFile()||s.isSymbolicLink()||(s.mode&0o077)||(await realpath(seedFile))!==seedFile||!seedFile.startsWith(runtime+path.sep))fail('SEED_PATH_UNSAFE');
  const windows=selectWindows(JSON.parse(await readFile(seedFile,'utf8')));
  const budget=boundedFetch(maxRequests);
  const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000,statement_timeout:10000});
  anchor.on('error',()=>{});
  const report={schemaVersion:1,startedAt:new Date().toISOString(),scope:'OWNED_QA_DATABASE_REAL_SERVICE_APIS',maxRequests,
    seed: path.relative(ROOT,seedFile),operations:[],limits:['service operations only; goods/construction/foreign not exercised','minute query boundaries are requested, not assumed to be honored by each upstream operation','not population quality, cross-service linkage, SESSION HTTP, deployment, AI or UAT proof'],status:'INCOMPLETE'};
  report.codeHashes={};
  for(const file of ['scripts/probe-live-workspace.mjs','tests/live-workspace-probe.test.mjs','src/server/ingestion/postgres-sync.mjs','src/server/db/postgres-workspace.mjs'])report.codeHashes[file]=sha(await readFile(path.join(ROOT,file)));
  let pool,owned,failure;
  try{
    report.before=await anchorSnapshot(anchor);
    owned=await createDisposableQaDatabase(anchor);
    const user=(await anchor.query('SELECT current_user AS name')).rows[0].name;
    pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name,user,connectionTimeoutMillis:3000,statement_timeout:10000});
    pool.on('error',()=>{});
    await createPostgresLiveRepository({pool}).migrate();
    report.migrations=Number((await pool.query('SELECT count(*) n FROM schema_migration')).rows[0].n);
    for(const {operationId,window} of windows){
      const entry={operationId,window,runs:[],snapshots:[]};report.operations.push(entry);
      for(let pass=1;pass<=2;pass++){
        const remaining=maxRequests-budget.used;
        if(remaining<1)fail('REQUEST_BUDGET_EXCEEDED');
        const run=await syncPostgres({pool,operationId,window,serviceKey,rows:100,maxRequests:Math.min(6,remaining),dailyLimit:maxRequests,fetchImpl:budget.fetch});
        entry.runs.push(run);progress({operationId,pass,status:run.status,code:run.code,received:run.received,inserted:run.inserted,revisionsAdded:run.revisionsAdded,requests:budget.used});
        if(run.status!=='SUCCEEDED')fail('SYNC_FAILED');
        if(run.received===0)fail('EMPTY_WINDOW');
        const snapshot=await semanticSnapshot(pool,operationId);entry.snapshots.push(snapshot);
        assert.deepEqual(snapshot.checkpoints,[{operation_id:operationId,window_end:window.end}]);
        const table=operationId.split('-')[0];
        const mapped=(await pool.query(`SELECT count(*) n,count(r.id) matched FROM ingestion_run_record rr LEFT JOIN ${table}_revision r ON r.source_record_id=rr.source_record_id WHERE rr.run_id=$1`,[run.runId])).rows[0];
        assert.equal(Number(mapped.n),run.received);assert.equal(Number(mapped.matched),run.received);
        assert.ok(snapshot.currentRows>0);assert.ok(snapshot.revisionRows>0);
        if(pass===1){assert.equal(snapshot.currentRows,run.inserted);assert.equal(snapshot.revisionRows,run.revisionsAdded);}
      }
      entry.idempotent=entry.runs[1].inserted===0&&entry.runs[1].revisionsAdded===0&&entry.runs[1].received===entry.runs[0].received;
      if(!entry.idempotent)fail('UPSTREAM_CHANGED_OR_NOT_IDEMPOTENT');
      assert.deepEqual(entry.snapshots[1],entry.snapshots[0]);entry.persistedStateUnchanged=true;
      const table=operationId.split('-')[0]; // only the fixed operation allowlist above
      const records=(await pool.query(`SELECT record FROM ${table} ORDER BY id`)).rows.map(r=>r.record);
      entry.profile=summarizeRecords(records);
      const integrity=(await pool.query(`SELECT count(*) n FROM ${table} t LEFT JOIN ${table}_revision r ON r.id=t.current_revision_id AND r.entity_id=t.id LEFT JOIN source_record s ON s.id=r.source_record_id WHERE r.id IS NULL OR r.disposition<>'CURRENT' OR s.id IS NULL OR r.record IS DISTINCT FROM t.record OR s.raw IS DISTINCT FROM t.record->'raw'`)).rows[0];
      entry.lineageViolations=Number(integrity.n);assert.equal(entry.lineageViolations,0);
    }
    const principal={organizationId:randomUUID(),actorId:randomUUID()};
    await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'live-probe','Synthetic QA organization')",[principal.organizationId]);
    await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role) VALUES($1,$2,'Reviewer')",[principal.organizationId,principal.actorId]);
    const workspace=createPostgresWorkspaceRepository({pool});
    const dashboard=await workspace.dashboard({principal});
    const expected=Number((await pool.query('SELECT count(*) n FROM tender')).rows[0].n);
    assert.equal(dashboard.total,expected);assert.equal(dashboard.aggregate.total,expected);
    const first=dashboard.items[0];assert.ok(first);
    const search=await workspace.search({principal,filters:{keyword:first.official.noticeNumber}});
    assert.ok(search.items.some(t=>t.id===first.id));
    const detail=await workspace.get({principal,tenderId:first.id});
    assert.equal(detail.tender.official.isSynthetic,false);
    assert.equal(detail.tender.official.sourceClass,'DATA_GO_KR');
    await assert.rejects(workspace.get({principal:{...principal,organizationId:randomUUID()},tenderId:first.id}),e=>e.code==='NOT_FOUND');
    report.workspace={boundary:'POSTGRES_REPOSITORY_NOT_HTTP',total:dashboard.total,searchFound:true,detailProvenance:'DATA_GO_KR',crossOrganizationDenied:true,
      sourceHealth:dashboard.sourceHealth.status,affectedMetrics:dashboard.sourceHealth.affectedMetrics,
      cards:dashboard.aggregate.cards,asOf:dashboard.asOf};
    report.status='BOUNDED_PASS';
  }catch(e){failure=e;report.status='FAILED';report.code=['SYNC_FAILED','EMPTY_WINDOW','REQUEST_BUDGET_EXCEEDED','UPSTREAM_CHANGED_OR_NOT_IDEMPOTENT'].includes(e.code)?e.code:'PROBE_CHECK_FAILED';}
  finally{
    report.actualRequests=budget.used;
    try{report.ownedDatabaseDropped=await cleanupOwned(pool,owned);}
    catch(e){report.status='FAILED';report.cleanup='QA_DATABASE_CLEANUP_FAILED';if(e.recovery)report.recovery=e.recovery;failure=e;}
    try{report.after=await anchorSnapshot(anchor);report.anchorPreserved=JSON.stringify(report.before)===JSON.stringify(report.after);if(!report.anchorPreserved){report.status='FAILED';failure=new Error('ANCHOR_CHANGED');}}
    catch{report.status='FAILED';report.anchorPreserved='UNKNOWN';failure=new Error('POSTFLIGHT_FAILED');}
    await anchor.end();
  }
  report.completedAt=new Date().toISOString();
  return {report,ok:!failure&&report.status==='BOUNDED_PASS'};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  let outputFile;
  try{
    if(process.env.LIVE_WORKSPACE_PROBE!=='1'||process.argv.length!==4)fail('EXPLICIT_PROBE_REQUIRED');
    const output=path.resolve(process.argv[3]);
    if(path.dirname(output)!==await realpath(path.join(ROOT,'artifacts')))fail('OUTPUT_PATH_UNSAFE');
    // Reserve evidence before any network/DB action; an existing report is never overwritten.
    outputFile=await open(output,'wx',0o600);
    const {report,ok}=await runLiveProbe({seedPath:process.argv[2],serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,progress:p=>console.log(JSON.stringify(p))});
    await outputFile.writeFile(JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify({status:report.status,actualRequests:report.actualRequests,anchorPreserved:report.anchorPreserved,ownedDatabaseDropped:report.ownedDatabaseDropped,report:path.relative(ROOT,output)}));
    if(!ok)process.exitCode=1;
  }catch{console.error('LIVE_PROBE_FAILED_CLOSED');process.exitCode=1;}
  finally{if(outputFile)await outputFile.close();}
}
