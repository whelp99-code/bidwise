import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,readFile,rm,readdir,cp,access,lstat} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {collectPostgresTenderDocuments} from '../scripts/deployment/collect-postgres-documents.mjs';
import {discoverTenderDocuments,downloadTenderDocument} from '../src/server/ingestion/tender-documents.mjs';
import {processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
import {runtimeRoot} from '../src/server/ingestion/document-runtime.mjs';
import {prepareDocumentCandidates,inspectDocumentCandidates} from '../src/server/document-candidates.mjs';
const native=(name,fn)=>test(name,{skip:process.env.DOCUMENT_PG_COLLECTION_NATIVE_TEST==='1'?false:'Explicit owned PG collection gate',timeout:120000},fn);
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'},key='SYNTHETIC_COLLECTION_ONLY';
const sha=b=>createHash('sha256').update(b).digest('hex'),day=()=>new Date(Date.now()+32400000).toISOString().slice(0,10);
const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC collected document',rgstDt:'2026-09-12 09:00:00'},window={start:'202609120000',end:'202609122359'};
const url=seq=>'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq='+seq+'&prcmBsneSeCd=03';
const envelope=(item,rows=100,code='00')=>new Response(JSON.stringify({response:{header:{resultCode:code},body:{pageNo:1,numOfRows:rows,totalCount:1,items:[item]}}}));
const SENTENCE='SYNTHETIC procurement document. Submit the signed bid form before the deadline.';
function pdf(){const text=`BT /F1 12 Tf 36 720 Td (${SENTENCE}) Tj ET`,objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`];let s='%PDF-1.4\n',offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(s));s+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}const start=Buffer.byteLength(s);s+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return Buffer.from(s);}
function transport(bytes,status=200){return(u,o,callback)=>{const req=new EventEmitter();req.destroy=()=>{req.destroyed=true;};req.end=()=>queueMicrotask(()=>{if(req.destroyed)return;const response=new PassThrough();response.statusCode=status;response.headers={'content-type':'application/pdf'};callback(response);if(!response.destroyed)response.end(bytes);});return req;};}
const download=(args,status=200)=>downloadTenderDocument({...args,lookupImpl:async()=>[{address:'8.8.8.8',family:4}],requestImpl:transport(pdf(),status)});
async function cwd(t){const p=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-pg-collection-')));await mkdir(path.join(p,'.runtime'),{mode:0o700});t.after(()=>rm(p,{recursive:true,force:true}));return p;}
async function ingest(pool,item){const result=await syncPostgres({pool,operationId:'tender-service',serviceKey:key,window,rows:1,maxRequests:1,dailyLimit:10,fetchImpl:async()=>envelope(item,1),retryDelayMs:0});assert.equal(result.status,'SUCCEEDED',JSON.stringify(result));}
async function fixture(t){
 assert.equal(process.platform,'linux');const db=await createOwnedWorkspaceDatabase();t.after(()=>db.dispose());const directory=await cwd(t),repository=createPostgresLiveRepository({pool:db.pool});await repository.migrate();await ingest(db.pool,upstream);
 const tender=(await db.pool.query('SELECT id,record FROM tender')).rows[0];assert.ok(tender);
 await db.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'document-collection-qa','SYNTHETIC')",[principal.organizationId]);await db.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[principal.organizationId,principal.actorId]);
 const service={basis:'LOCAL_CAP',limit:3,externalUsed:null};await db.pool.query('INSERT INTO ingestion_scheduler_policy(singleton,day,enabled,services,updated_at) VALUES(true,$1,true,$2,now())',[day(),{tender:service,award:service,contract:service}]);await db.pool.query("UPDATE ingestion_daily_usage SET used=0,budget_limit=3 WHERE day=$1 AND service='tender'",[day()]);
 // Observe closed SQLSTATE + fixed query marker only, never SQL values/errors.
 const sqlErrors=[],observedPool={connect:async()=>{const client=await db.pool.connect();return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...args)=>{const input=args[0];try{return await client.query(...args);}catch(e){const safe={sqlstate:/^[0-9A-Z]{5}$/.test(e.code)?e.code:'UNKNOWN',phase:(input.text??input).match(/document-source:[a-z]+/)?.[0]??'transaction'};sqlErrors.push(safe);t.diagnostic(JSON.stringify(safe));throw e;}}};}};
 let api=0,documents=0;const f={...db,pool:observedPool,rawPool:db.pool,sqlErrors,cwd:directory,principal,serviceKey:key,tenderId:tender.id,record:tender.record,counts:()=>({api,documents}),fetchImpl:async()=>{api++;assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE day=$1 AND service='tender'",[day()])).rows[0].used,1);return envelope({...upstream,stdNtceDocUrl:url(1)});},download:async args=>{documents++;return download(args);}};
 observedPool.query=(...args)=>db.pool.query(...args);
 await assert.rejects(access(path.join(directory,'.runtime/live/ingestion.json')),{code:'ENOENT'});return f;
}
async function used(f){return (await f.pool.query("SELECT used FROM ingestion_daily_usage WHERE day=$1 AND service='tender'",[day()])).rows[0]?.used;}
async function empty(f){const entries=await readdir(path.join(f.cwd,'.runtime/private-documents')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});assert.deepEqual(entries,[]);}

native('PG collection reserves before one request and preserves canonical rows with private evidence',async t=>{
 const f=await fixture(t),record=structuredClone(f.record),r=await collectPostgresTenderDocuments(f);assert.deepEqual(f.counts(),{api:1,documents:1});assert.equal(await used(f),1);assert.equal(r.status,'QUARANTINED');assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.reservation.day,day());assert.equal(r.reservation.externalUsed,null);
 assert.deepEqual((await f.pool.query('SELECT record FROM tender WHERE id=$1',[f.tenderId])).rows[0].record,record);
 const directory=path.join(f.cwd,'.runtime/private-documents',r.quarantineRun);assert.deepEqual(JSON.parse(await readFile(path.join(directory,'collection.json'))),r);assert.equal((await lstat(directory)).mode&0o777,0o700);assert.equal((await lstat(path.join(directory,'collection.json'))).mode&0o777,0o600);assert.ok(!JSON.stringify(r).includes(key));assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);
});
native('real quota row serializes two collectors for one remaining request',async t=>{
 const f=await fixture(t),secondCwd=await cwd(t);await f.pool.query("UPDATE ingestion_daily_usage SET budget_limit=1 WHERE service='tender'");
 let first=true,secondPid,signalSecond,observed=false;const secondStarted=new Promise(r=>{signalSecond=r;});
 const pool={connect:async()=>{const client=await f.pool.connect(),pid=(await client.query('SELECT pg_backend_pid() pid')).rows[0].pid;return {...client,query:async(...args)=>{const text=args[0].text??args[0];if(!text.includes('document-source:usage'))return client.query(...args);
   if(first){first=false;const row=await client.query(...args);let timer;try{await Promise.race([secondStarted,new Promise((_,j)=>{timer=setTimeout(()=>j(Error('NO_SECOND_WRITER')),1500);})]);}finally{clearTimeout(timer);}const end=Date.now()+1500;while(Date.now()<end){const state=(await f.rawPool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[secondPid])).rows[0];if(state?.wait_event_type==='Lock'){observed=true;break;}await new Promise(r=>setTimeout(r,10));}assert.equal(observed,true);return row;}
   secondPid=pid;signalSecond();return client.query(...args);
  }};}};
 const values=await Promise.allSettled([collectPostgresTenderDocuments({...f,pool}),collectPostgresTenderDocuments({...f,pool,cwd:secondCwd})]);assert.equal(observed,true);assert.equal(values.filter(x=>x.status==='fulfilled').length,1);assert.equal(values.find(x=>x.status==='rejected').reason.code,'DAILY_BUDGET_EXCEEDED');assert.equal(await used(f),1);assert.deepEqual(f.counts(),{api:1,documents:1});
});
native('missing expired paused exhausted and unauthorized PG gates issue no API calls',async t=>{
 for(const [query,code] of [["DELETE FROM ingestion_scheduler_policy",'POLICY_MISSING'],["UPDATE ingestion_scheduler_policy SET day='2000-01-01'",'POLICY_EXPIRED'],["UPDATE ingestion_scheduler_policy SET enabled=false",'PAUSED'],["UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='tender-service'",'PAUSED'],["UPDATE ingestion_daily_usage SET used=budget_limit",'DAILY_BUDGET_EXCEEDED'],["UPDATE workflow_member SET active=false",'NOT_FOUND'],["UPDATE workflow_member SET role='Viewer'",'FORBIDDEN']]){
  const f=await fixture(t);await f.pool.query(query);const initial=await used(f);await assert.rejects(collectPostgresTenderDocuments(f),{code});assert.deepEqual(f.counts(),{api:0,documents:0});assert.equal(await used(f),initial);await empty(f);
 }
});
native('discovery API denial pauses all tender operations, but an attachment 403 stays a document failure',async t=>{
 for(const http of [true,false]){const f=await fixture(t);let calls=0;f.fetchImpl=async()=>{calls++;return http?new Response('SYNTHETIC PRIVATE',{status:403}):envelope(upstream,100,'30');};await assert.rejects(collectPostgresTenderDocuments(f),{code:http?'HTTP_ERROR':'RESPONSE_INVALID'});assert.equal(calls,1);assert.equal(await used(f),1);assert.equal((await f.pool.query("SELECT count(*)::int n FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%' AND paused_reason='PERMANENT_UPSTREAM'")).rows[0].n,4);await empty(f);}
 const f=await fixture(t);let attempts=0;f.fetchImpl=async()=>envelope({...upstream,stdNtceDocUrl:url(1),ntceSpecDocUrl1:url(2)});f.download=async args=>download(args,++attempts===1?403:200);
 const r=await collectPostgresTenderDocuments({...f,limit:2});assert.equal(r.status,'PARTIAL');assert.equal(attempts,2);assert.equal(r.results.filter(x=>x.status==='QUARANTINED').length,1);assert.equal(r.results[0].code,'HTTP_ERROR');assert.equal(await used(f),1);assert.equal((await f.pool.query("SELECT count(*)::int n FROM ingestion_scheduler_operation WHERE paused_reason IS NOT NULL")).rows[0].n,0);
});
native('real source revision and membership changes during download discard unpublished quarantine',async t=>{
 for(const kind of ['revision','membership']){const f=await fixture(t);f.download=async args=>{const r=await download(args);if(kind==='revision')await ingest(f.pool,{...upstream,bidNtceNm:'SYNTHETIC newer document',rgstDt:'2026-09-12 10:00:00'});else await f.pool.query('UPDATE workflow_member SET active=false');return r;};await assert.rejects(collectPostgresTenderDocuments(f),{code:kind==='revision'?'SOURCE_CHANGED':'NOT_FOUND'});assert.equal(await used(f),kind==='revision'?2:1);await empty(f);}
});
native('actual PostgreSQL quota lock timeout rolls back reservation before any network',async t=>{
 const f=await fixture(t),blocker=await f.pool.connect();
 try{await blocker.query('BEGIN');await blocker.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' FOR UPDATE");const started=performance.now();await assert.rejects(collectPostgresTenderDocuments(f),{code:'DB_UNAVAILABLE'});assert.ok(performance.now()-started<8000);assert.deepEqual(f.counts(),{api:0,documents:0});}
 finally{try{await blocker.query('ROLLBACK');}finally{blocker.release();}}
 assert.equal(await used(f),0);assert.ok(f.sqlErrors.some(e=>e.sqlstate==='55P03'&&e.phase==='document-source:usage'));await empty(f);
});
native('real reservation cancellation and lost COMMIT acknowledgement never fetch or refund',async t=>{
 for(const phase of ['afterUsage','afterUpdate','lostCommit','cancelAfterCommit']){
  const f=await fixture(t),controller=new AbortController();let leased=0,calls=0;
  const pool={connect:async()=>{const client=await f.pool.connect();leased++;let reservation=false;return {...client,release:(...a)=>{leased--;return client.release(...a);},query:async(...args)=>{
   const text=args[0].text??args[0];if(text.startsWith('BEGIN'))reservation=false;if(text.includes('document-source:reserve'))reservation=true;
   const r=await client.query(...args);
   if(phase==='afterUsage'&&text.includes('document-source:usage')||phase==='afterUpdate'&&text.includes('document-source:reserve')||phase==='cancelAfterCommit'&&text==='COMMIT'&&reservation)controller.abort();
   if(phase==='lostCommit'&&text==='COMMIT'&&reservation)throw Error('SYNTHETIC_RESPONSE_LOSS_AFTER_REAL_COMMIT');return r;
  }};}};
  if(phase==='lostCommit')await assert.rejects(collectPostgresTenderDocuments({...f,pool,fetchImpl:async()=>{calls++;return envelope(upstream);}}),{code:'DB_UNAVAILABLE'});
  else{const source=createPostgresDocumentSource({pool,principal}),snapshot=await source.read(f.tenderId);await assert.rejects(discoverTenderDocuments({record:snapshot.record,serviceKey:key,beforeRequest:({signal})=>source.reserveRequest(snapshot,{signal:AbortSignal.any([signal,controller.signal])}),fetchImpl:async()=>{calls++;return envelope(upstream);}}),{code:'TIMEOUT'});}
  assert.equal(calls,0);assert.equal(leased,0);assert.equal(await used(f),['lostCommit','cancelAfterCommit'].includes(phase)?1:0);await empty(f);
 }
});
native('PG collection connects directly to real Linux scanner/PDF extraction without JSON canonical',async t=>{
 const f=await fixture(t),scanner=path.join(f.cwd,'.runtime/document-scanner');await mkdir(scanner,{mode:0o700});await cp(runtimeRoot(process.cwd()),runtimeRoot(f.cwd),{recursive:true,errorOnExist:true,force:false});await cp(path.resolve('.runtime/document-scanner/signatures'),path.join(scanner,'signatures'),{recursive:true,errorOnExist:true,force:false});
 const collected=await collectPostgresTenderDocuments(f),source=createPostgresDocumentSource({pool:f.pool,principal}),r=await processQuarantinedRun({cwd:f.cwd,run:collected.quarantineRun,documentSource:source}),item=r.results[0];
 assert.equal(item.status,'EXTRACTED_UNREVIEWED',JSON.stringify({code:item.code,scan:item.scan.status}));assert.equal(item.scan.status,'NO_THREATS_DETECTED');assert.equal(item.pageCount,1);assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.revisionId,collected.revisionId);assert.equal(r.sourceIntegrity.sha256,collected.sourceIntegrity.sha256);assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);assert.equal(r.productionIsolation,'NOT_VERIFIED');
 const extractionBytes=await readFile(path.join(f.cwd,'.runtime/private-document-analysis',r.processingRun,item.documentId+'.json')),extracted=JSON.parse(extractionBytes);assert.equal(sha(extractionBytes),item.extractionSha256);assert.equal(extracted.segments.map(s=>s.text).join(' ').replace(/\s+/gu,' ').trim(),SENTENCE);assert.equal(extracted.segments[0].source.sha256,sha(pdf()));assert.equal(extracted.segments[0].source.page,1);assert.equal(await used(f),1);assert.deepEqual(f.counts(),{api:1,documents:1});await assert.rejects(access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});
 const candidateOptions={cwd:f.cwd,processingRun:r.processingRun,documentId:item.documentId,documentSource:source},prepared=await prepareDocumentCandidates(candidateOptions),view=await inspectDocumentCandidates(candidateOptions),candidates=view.documents[0].candidates;
 assert.equal(prepared.sourceIntegrity.kind,'POSTGRESQL');assert.equal(prepared.revisionId,r.revisionId);assert.ok(candidates.length>0);assert.equal(candidates.map(c=>c.text).join(' ').replace(/\s+/gu,' ').trim(),SENTENCE);
 for(const c of candidates){assert.equal(c.quoteHash,sha(c.text));assert.equal(c.citation.page,1);assert.equal(c.citation.extractionSha256,item.extractionSha256);assert.equal(c.citation.sourceSha256,sha(pdf()));}
 assert.equal(prepared.analysisReady,false);assert.equal(prepared.publicationAllowed,false);assert.equal(view.externalAITransfer,false);assert.equal(view.documents[0].semanticPrivacyReview,'NOT_RUN');assert.equal(await used(f),1);assert.deepEqual(f.counts(),{api:1,documents:1});await assert.rejects(access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});
});
