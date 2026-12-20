import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import pg from 'pg';
import { normalizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { buildSupplementSnapshot } from '../src/server/ingestion/supplement-normalize.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { createPostgresWorkspaceRepository } from '../src/server/db/postgres-workspace.mjs';
import { initialWorkflow } from '../src/domain/workflow.mjs';

const ROOT='/Users/exampleuser/Documents/Codex/2026-07-15/bidwise';
const DB={host:'/tmp/bidwise-pg-live03-socket',port:55437,database:'bidwise_product01_test'};
const ids={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'33333333-3333-4333-8333-333333333333'},other='22222222-2222-4222-8222-222222222222';
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
const kst=v=>new Date(Date.parse(v)+9*3600000).toISOString().slice(0,19).replace('T',' ');
const safeCode=e=>/^[A-Z0-9_]{1,60}$/.test(e?.code??'')?e.code:'MEASUREMENT_FAILED';
export function scaleOptions(args,{cwd=process.cwd(),key=process.env.DATA_GO_KR_SERVICE_KEY}={}){
  if(cwd!==ROOT)throw Object.assign(new Error('WRONG_WORKSPACE'),{code:'WRONG_WORKSPACE'});
  if(typeof key==='string'&&key.trim())throw Object.assign(new Error('KEY_MUST_NOT_BE_LOADED'),{code:'KEY_MUST_NOT_BE_LOADED'});
  if(args.filter(a=>a==='--run-disposable-e').length!==1)throw Object.assign(new Error('EXPLICIT_GATE_REQUIRED'),{code:'EXPLICIT_GATE_REQUIRED'});
  const sizesArg=args.filter(a=>a.startsWith('--sizes='));
  if(sizesArg.length>1||args.some(a=>a!=='--run-disposable-e'&&!a.startsWith('--sizes=')))throw Object.assign(new Error('INVALID_INPUT'),{code:'INVALID_INPUT'});
  const raw=sizesArg[0]?.slice(8)??'121,1000,10000';
  if(!/^\d+(,\d+){0,2}$/.test(raw))throw Object.assign(new Error('INVALID_INPUT'),{code:'INVALID_INPUT'});
  const sizes=raw.split(',').map(Number);if(sizes.some((n,i)=>n<101||n>10000||i>0&&n<=sizes[i-1]))throw Object.assign(new Error('INVALID_INPUT'),{code:'INVALID_INPUT'});
  return {sizes};
}
async function guard(pool){assert.deepEqual((await pool.query('SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers')).rows[0],{name:DB.database,peers:0});}
async function appendFixtures(pool,from,to,at){
  const prior=new Date(Date.parse(at)-2*86400000).toISOString();let lastId;
  for(let begin=from;begin<to;begin+=1000){
    const revisions=[],snapshots=[];
    for(let i=begin;i<Math.min(begin+1000,to);i++){
      for(const ordinal of ['001','002']){
        const observed=ordinal==='001'?prior:at;
        const raw={bidNtceNo:`SCALE-${i}`,bidNtceOrd:ordinal,bidNtceNm:i%2===0?'서울 CCTV 성능 검증':'서버 공급 성능 검증',ntceInsttNm:'합성 검증기관',bidNtceDt:kst(prior),rgstDt:kst(observed),bidClseDt:kst(new Date(Date.parse(at)+(i%10-5)*86400000).toISOString()),presmptPrce:String(1000000+i)};
        const record=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:observed}),sourceId=hash(JSON.stringify({operationId:record.operationId,raw})),revisionId=hash(record.id+record.payloadHash);
        revisions.push({sourceId,revisionId,record,observed,disposition:ordinal==='001'?'OLDER':'CURRENT'});lastId=record.id;
        if(ordinal==='002'&&i%5<2){
          const target={tenderId:record.id,revisionId,noticeNo:record.noticeNo,noticeOrd:ordinal,businessType:'service'};
          const items=i%5===0?[{bidNtceNo:record.noticeNo,bidNtceOrd:ordinal,bsnsDivNm:'용역',rgstDt:kst(at),lmtSno:'1',prtcptPsblRgnNm:'서울특별시'}]:[];
          const built=buildSupplementSnapshot({kind:'regions',target,items});snapshots.push({id:built.id,payload:built.payload,runId:crypto.randomUUID(),target});
        }
      }
    }
    await pool.query('BEGIN');
    try{
      const data=JSON.stringify(revisions);
      await pool.query("INSERT INTO source_record SELECT v->>'sourceId',v->'record'->>'operationId',v->'record'->'raw',(v->>'observed')::timestamptz,(v->>'observed')::timestamptz,'ALLOWLIST_V1' FROM jsonb_array_elements($1::jsonb) v",[data]);
      await pool.query(`INSERT INTO tender SELECT r->>'id',r->>'source',r->>'businessType',r->>'naturalKey',r->>'noticeNo',v->>'revisionId',r->>'title',(r->>'amount')::numeric,(r->>'deadline')::timestamptz,(r->>'sourceAsOf')::timestamptz,(r->>'collectedAt')::timestamptz,r FROM jsonb_array_elements($1::jsonb) v CROSS JOIN LATERAL (SELECT v->'record' r) x WHERE v->>'disposition'='CURRENT'`,[data]);
      await pool.query("INSERT INTO tender_revision SELECT v->>'revisionId',v->'record'->>'id',v->>'sourceId',v->'record'->>'payloadHash',v->'record'->>'noticeOrd',(v->'record'->>'revisionTime')::timestamptz,v->>'disposition',v->'record' FROM jsonb_array_elements($1::jsonb) v",[data]);
      if(snapshots.length){
        const data=JSON.stringify(snapshots);
        await pool.query("INSERT INTO tender_supplement_snapshot SELECT v->>'id',v->'target'->>'tenderId',v->'target'->>'revisionId','regions',v->'payload',$2::timestamptz FROM jsonb_array_elements($1::jsonb) v",[data,at]);
        await pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,requests,snapshot_id) SELECT (v->>'runId')::uuid,v->'target'->>'tenderId',v->'target'->>'revisionId','regions','SUCCEEDED',$2::timestamptz,$2::timestamptz,1,v->>'id' FROM jsonb_array_elements($1::jsonb) v",[data,at]);
      }
      await pool.query('COMMIT');
    }catch(e){await pool.query('ROLLBACK');throw e;}
  }
  return lastId;
}
export const scaleQueryKind=sql=>sql.startsWith('DECLARE workspace_current_scan ')?'currentDeclare':sql==='FETCH FORWARD 50 FROM workspace_current_scan'?'currentFetch':sql.includes('SELECT t.id,t.source')?'current':sql.startsWith('WITH batch_targets')?'supplementMetadata':sql.startsWith('SELECT id,payload FROM tender_supplement_snapshot')?'supplementPayload':sql.includes('WITH latest AS')?'supplement':sql.startsWith('FETCH')?'historyFetch':sql.startsWith('DECLARE')?'historyDeclare':sql.startsWith('WITH events')?'healthEvents':sql.startsWith('WITH current_runs')?'healthSupplements':'other';
export function scaleExplainSample(sql,args){
  const prefix='DECLARE workspace_current_scan NO SCROLL CURSOR FOR ';
  return {sql:sql.startsWith(prefix)?sql.slice(prefix.length):sql,args,basis:sql.startsWith(prefix)?'EQUIVALENT_SELECT_NOT_CURSOR_PLAN':'OBSERVED_SELECT'};
}
export function scaleCursorSample(sql,args){
  return /^DECLARE workspace_(current_scan|trend_history) NO SCROLL CURSOR FOR\s/.test(sql)?{sql,args,basis:'OBSERVED_CURSOR'}:null;
}
export async function measureScale(options){
  const canonical=hash(await readFile(`${ROOT}/.runtime/live/ingestion.json`));assert.equal(canonical,'126f3de8b0153dba8802cce4a73d14171f5eadbc9b3e98a8e78169ab05876e89');
  const pool=new pg.Pool({...DB,max:1,connectionTimeoutMillis:5000,statement_timeout:5000});const pids=new Set();pool.on('connect',c=>pids.add(c.processID));
  const report={scope:'SYNTHETIC_CAPACITY_FIXTURE',node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model,concurrency:1,fixture:{revisionsPerTender:2,regions:'20% positive/20% empty/60% missing',businessType:'service'},sourceHashes:{},results:[],churn:[],explain:[]};
  for(const f of ['src/server/db/postgres-workspace.mjs','src/server/db/postgres-supplement-read.mjs','src/server/workspace-query.mjs','src/server/db/postgres-workspace-trends.mjs','src/server/db/postgres-source-health.mjs'])report.sourceHashes[f]=hash(await readFile(`${ROOT}/${f}`));
  let metrics,samples={};
  const tracked={connect:async()=>{const c=await pool.connect();return {on:(...a)=>c.on(...a),removeListener:(...a)=>c.removeListener(...a),release:(...a)=>c.release(...a),query:async(sql,args)=>{
    const start=performance.now(),kind=scaleQueryKind(sql);try{const r=await c.query(sql,args);if(['current','currentDeclare'].includes(kind)&&!samples.current)samples.current=scaleExplainSample(sql,args);if(['supplement','supplementMetadata','supplementPayload'].includes(kind)&&r.rows.length&&!samples[kind])samples[kind]=scaleExplainSample(sql,args);const cursor=scaleCursorSample(sql,args),cursorName=kind==='currentDeclare'?'currentCursor':'historyCursor';if(cursor&&!samples[cursorName])samples[cursorName]=cursor;return r;}finally{if(metrics){metrics.queries++;metrics.queryAwaitMs+=performance.now()-start;metrics.byKind[kind]=(metrics.byKind[kind]??0)+1;}}
  }};}};
  const repo=createPostgresWorkspaceRepository({pool:tracked});
  async function measure(size,name,repetition,work){
    metrics={size,name,repetition,queries:0,queryAwaitMs:0,byKind:{},rssBefore:process.memoryUsage().rss,loadAverage1m:os.loadavg()[0]};const cpuStart=process.cpuUsage(),start=performance.now();let value;
    try{value=await work();metrics.status='PASS';}catch(e){if(e.code==='ERR_ASSERTION')throw e;metrics.status='ERROR';metrics.code=safeCode(e);}
    metrics.elapsedMs=performance.now()-start;metrics.rssAfter=process.memoryUsage().rss;metrics.queryAwaitMs=Math.round(metrics.queryAwaitMs*100)/100;metrics.elapsedMs=Math.round(metrics.elapsedMs*100)/100;
    const cpu=process.cpuUsage(cpuStart);metrics.cpuUserMs=cpu.user/1000;metrics.cpuSystemMs=cpu.system/1000;metrics.nonQueryWallMs=Math.round(Math.max(0,metrics.elapsedMs-metrics.queryAwaitMs)*100)/100;
    report.results.push(metrics);console.log(JSON.stringify({measurement:metrics}));metrics=null;return value;
  }
  try{
    await guard(pool);await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');await createPostgresLiveRepository({pool}).migrate();
    await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'scale-one','Scale One'),($2,'scale-two','Scale Two')",[ids.organizationId,other]);
    for(const org of [ids.organizationId,other])await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Viewer',true)",[org,ids.actorId]);
    const at=new Date().toISOString();let size=0,lastId;
    for(const target of options.sizes){
      await guard(pool);lastId=await appendFixtures(pool,size,target,at);size=target;await pool.query('ANALYZE');
      assert.deepEqual((await pool.query('SELECT (SELECT count(*)::int FROM tender) tenders,(SELECT count(*)::int FROM tender_revision) revisions')).rows[0],{tenders:size,revisions:size*2});
      console.log(JSON.stringify({fixtureReady:size}));const failed=new Set();
      for(let repetition=1;repetition<=3;repetition++){
        let first;
        if(!failed.has('first')){first=await measure(size,'first',repetition,async()=>{const r=await repo.search({principal:ids});assert.equal(r.total,size);assert.equal(r.items.length,50);return r;});if(!first)failed.add('first');}
        if(first&&!failed.has('next')){const r=await measure(size,'next',repetition,async()=>{const r=await repo.search({principal:ids,continuation:{fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:first.nextAnchor}});assert.equal(r.total,size);assert.equal(r.items.some(x=>first.items.some(y=>x.id===y.id)),false);return r;});if(!r)failed.add('next');}
        if(!failed.has('region')){const r=await measure(size,'region',repetition,async()=>{const r=await repo.search({principal:ids,filters:{region:'서울'}});assert.equal(r.total,Math.ceil(size/5));return r;});if(!r)failed.add('region');}
        if(!failed.has('dashboard')){const r=await measure(size,'dashboard',repetition,async()=>{const r=await repo.dashboard({principal:ids});assert.equal(r.aggregate.total,size);assert.equal(r.trends.days.reduce((n,d)=>n+d.discovered,0),size);assert.equal(r.trends.days.at(-1).amended,size);return r;});if(!r)failed.add('dashboard');}
      }
    }
    for(const [i,change]of ['NONE','OWN','OTHER','NONE','OWN','OTHER'].entries()){
      const first=await repo.search({principal:ids});
      if(change!=='NONE'){const state={...initialWorkflow(),version:i+1,favorite:i%2===0};await pool.query('INSERT INTO workflow_record VALUES($1,$2,$3,$4,now()) ON CONFLICT(organization_id,tender_id) DO UPDATE SET version=EXCLUDED.version,state=EXCLUDED.state,updated_at=EXCLUDED.updated_at',[change==='OWN'?ids.organizationId:other,lastId,state.version,state]);}
      let outcome='PASS';try{await repo.search({principal:ids,continuation:{fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:first.nextAnchor}});}catch(e){outcome=safeCode(e);}
      assert.equal(outcome,change==='OWN'?'STALE_SOURCE':'PASS');const refreshed=await repo.search({principal:ids});assert.equal(refreshed.total,size);report.churn.push({change,outcome,refreshTotal:refreshed.total});
    }
    await pool.query('BEGIN READ ONLY');try{for(const [kind,sample]of Object.entries(samples)){
      const plan=(await pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sample.sql}`,sample.args)).rows[0]['QUERY PLAN'][0];
      const nodes=[];const walk=p=>{nodes.push({type:p['Node Type'],relation:p['Relation Name']??null,rows:p['Actual Rows'],loops:p['Actual Loops'],strategy:p.Strategy??null,groupKeys:p['Group Key']??null});for(const child of p.Plans??[])walk(child);};walk(plan.Plan);
      report.explain.push({kind,basis:sample.basis,executionMs:plan['Execution Time'],planningMs:plan['Planning Time'],sharedHitBlocks:plan.Plan['Shared Hit Blocks'],sharedReadBlocks:plan.Plan['Shared Read Blocks'],nodes});
    }}finally{await pool.query('ROLLBACK');}
    await guard(pool);report.canonicalPreserved=hash(await readFile(`${ROOT}/.runtime/live/ingestion.json`))===canonical;assert.equal(report.canonicalPreserved,true);report.status='MEASUREMENT_COMPLETE';return report;
  }finally{
    await pool.end();const probe=new pg.Client({...DB,database:'postgres',connectionTimeoutMillis:5000});try{await probe.connect();const end=performance.now()+5000;for(;;){const n=(await probe.query('SELECT count(*)::int n FROM pg_stat_activity WHERE pid=ANY($1::int[])',[[...pids]])).rows[0].n;if(n===0)break;assert.ok(performance.now()<end,'owned session drain timeout');await new Promise(r=>setTimeout(r,25));}}finally{await probe.end();}
  }
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  try{const options=scaleOptions(process.argv.slice(2));console.log(JSON.stringify(await measureScale(options)));}
  catch(e){console.error(JSON.stringify({status:'MEASUREMENT_FAILED',code:safeCode(e)}));process.exitCode=1;}
}
