import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,realpath,mkdir,readFile,writeFile,readdir,rm,access} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {createHash} from 'node:crypto';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {createPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {prepareDocumentCandidates,inspectDocumentCandidates} from '../src/server/document-candidates.mjs';
const native=(name,fn)=>test(name,{skip:process.env.DOCUMENT_PG_CANDIDATES_NATIVE_TEST==='1'?false:'Explicit owned PG candidate gate',timeout:120000},fn);
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'},other='33333333-3333-4333-8333-333333333333',sha=b=>createHash('sha256').update(b).digest('hex');
const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC candidate document',rgstDt:'2026-09-12 09:00:00'};
async function ingest(pool,item){const r=await syncPostgres({pool,operationId:'tender-service',serviceKey:'SYNTHETIC_KEY',window:{start:'202609120000',end:'202609122359'},rows:1,maxRequests:1,dailyLimit:10,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[item]}}})),retryDelayMs:0});assert.equal(r.status,'SUCCEEDED');}
async function fixture(t){
 assert.equal(process.platform,'linux');const db=await createOwnedWorkspaceDatabase();t.after(()=>db.dispose());await createPostgresLiveRepository({pool:db.pool}).migrate();await ingest(db.pool,upstream);
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'pg-candidates-native-')));t.after(()=>rm(cwd,{recursive:true,force:true}));
 await db.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'pg-candidates-qa','SYNTHETIC')",[principal.organizationId]);await db.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[principal.organizationId,principal.actorId]);
 const record=(await db.pool.query('SELECT record FROM tender')).rows[0].record,source=createPostgresDocumentSource({pool:db.pool,principal}),snapshot=await source.read(record.id),now=new Date();
 const bytes=Buffer.from('%PDF-1.7 SYNTHETIC fixture only'),manifest=buildDocumentManifest({record,upstream:{...upstream,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:'SYNTHETIC_KEY',observedAt:now.toISOString()}),saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,download:async()=>({bytes,size:bytes.length,sha256:sha(bytes),mime:'application/pdf',status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN'})});
 const documentId=manifest.documents[0].id,processingRun='run-synthetic',pdir=path.join(cwd,'.runtime/private-document-analysis',processingRun);await mkdir(pdir,{recursive:true,mode:0o700});
 const extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:[{text:'입찰 참가 신청서',blockPath:'blocks.0.text',pageNumber:1}]},{documentId,revisionId:snapshot.integrity.revisionId,sourceSha256:sha(bytes)}),data=JSON.stringify(extraction);
 const receipt={schemaVersion:2,processingRun,tenderId:record.id,revisionId:snapshot.integrity.revisionId,observedAt:now.toISOString(),quarantineRun:path.basename(saved.directory),sourceIntegrity:{...snapshot.integrity,unchanged:true},analysisReady:false,externalAITransfer:false,results:[{documentId,sha256:sha(bytes),extractionSha256:sha(data),status:extraction.status,segments:1,format:extraction.format,pageMode:extraction.pageMode,pageCount:1,warningCount:0,needsOcr:false,scan:{status:'NO_THREATS_DETECTED',observedAt:now.toISOString(),daily:{builtAt:now.toISOString()}}}]};
 const receiptPath=path.join(pdir,'receipt.json');await writeFile(receiptPath,JSON.stringify(receipt),{mode:0o600});await writeFile(path.join(pdir,documentId+'.json'),data,{mode:0o600});
 return {pool:db.pool,cwd,documentSource:source,processingRun,documentId,record,receipt,receiptPath,now};
}
async function empty(f){assert.deepEqual(await readdir(path.join(f.cwd,'.runtime/private-document-candidates')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);await assert.rejects(access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});}
native('actual PG current reviewer may inspect same-organization processing from another actor; no business DML',async t=>{
 const f=await fixture(t);f.receipt.sourceIntegrity.actorId=other;await writeFile(f.receiptPath,JSON.stringify(f.receipt));
 const before=await f.pool.query('SELECT used FROM ingestion_daily_usage'),r=await prepareDocumentCandidates(f),view=await inspectDocumentCandidates(f);assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(view.documents[0].candidates[0].text,'입찰 참가 신청서');assert.equal(r.externalAITransfer,false);assert.deepEqual((await f.pool.query('SELECT used FROM ingestion_daily_usage')).rows,before.rows);
 const receiptBytes=await readFile(f.receiptPath);assert.equal(JSON.parse(receiptBytes).sourceIntegrity.actorId,other);await assert.rejects(access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});
});
native('actual PG membership and processing-organization boundaries reject foreign or inactive readers',async t=>{
 const f=await fixture(t);await f.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'pg-candidates-other','SYNTHETIC')",[other]);await f.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Admin',true)",[other,principal.actorId]);
 await assert.rejects(prepareDocumentCandidates({...f,documentSource:createPostgresDocumentSource({pool:f.pool,principal:{...principal,organizationId:other}})}),{code:'NOT_FOUND'});
 await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1",[principal.organizationId]);await assert.rejects(prepareDocumentCandidates(f),{code:'FORBIDDEN'});
 await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1',[principal.organizationId]);await assert.rejects(prepareDocumentCandidates(f),{code:'NOT_FOUND'});await empty(f);
});
native('actual PG valid revision change and final membership revocation remove unpublished candidates',async t=>{
 for(const kind of ['revision','finalMember']){
  const f=await fixture(t);let count=0;
  const pool={connect:async()=>{const client=await f.pool.connect();return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...args)=>{const q=args[0].text??args[0];if(q.includes('document-source:member')&&++count===(kind==='revision'?2:3)){if(kind==='revision')await ingest(f.pool,{...upstream,bidNtceNm:'SYNTHETIC revised',rgstDt:'2026-09-12 10:00:00'});else await f.pool.query('UPDATE workflow_member SET active=false');}return client.query(...args);}};}};
  await assert.rejects(prepareDocumentCandidates({...f,documentSource:createPostgresDocumentSource({pool,principal})}),{code:kind==='revision'?'SOURCE_CHANGED':'NOT_FOUND'});assert.equal(count,kind==='revision'?2:3);await empty(f);
 }
});
native('actual final member row lock blocks revocation until the candidate receipt transaction commits',async t=>{
 const f=await fixture(t),otherClient=await f.pool.connect();let pending,observed=false;
 try{
  const pid=(await otherClient.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  const pool={connect:async()=>{const client=await f.pool.connect();let final=false;return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...args)=>{const q=args[0].text??args[0];if(q.includes('pg_advisory_xact_lock_shared'))final=true;const r=await client.query(...args);
   if(final&&q.includes('document-source:row')){pending=otherClient.query('UPDATE workflow_member SET active=false');void pending.catch(()=>{});for(let i=0;i<100;i++){if((await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'",[pid])).rowCount===1){observed=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}assert.equal(observed,true);}
   return r;}};}};
  const r=await prepareDocumentCandidates({...f,documentSource:createPostgresDocumentSource({pool,principal})});assert.equal(r.status,'REVIEW_REQUIRED');await pending;assert.equal(observed,true);await assert.rejects(inspectDocumentCandidates(f),{code:'NOT_FOUND'});
 }finally{if(pending)await pending.catch(()=>{});otherClient.release();}
});
native('private extraction replacement after real PG final row locks cannot publish or return candidates',async t=>{
 for(const inspect of [prepareDocumentCandidates,inspectDocumentCandidates]){
  const f=await fixture(t);let changed=false;
  const pool={connect:async()=>{const client=await f.pool.connect();let final=false;return {on:(...a)=>client.on(...a),removeListener:(...a)=>client.removeListener(...a),release:(...a)=>client.release(...a),query:async(...args)=>{const q=args[0].text??args[0];if(q.includes('pg_advisory_xact_lock_shared'))final=true;const r=await client.query(...args);if(final&&q.includes('document-source:row')){await writeFile(path.join(f.cwd,'.runtime/private-document-analysis',f.processingRun,f.documentId+'.json'),'SYNTHETIC_CHANGED');changed=true;}return r;}};}};
  await assert.rejects(inspect({...f,documentSource:createPostgresDocumentSource({pool,principal})}),{code:'DB_UNAVAILABLE'});assert.equal(changed,true);await empty(f);
 }
});
