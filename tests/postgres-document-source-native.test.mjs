import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,readFile,rm,readdir,cp,lstat,access} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {syncLive} from '../src/server/ingestion/live-sync.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
import {processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
import {runtimeRoot} from '../src/server/ingestion/document-runtime.mjs';

// Opt-in means prerequisites are required, not a reason to silently skip.
const native=(name,fn)=>test(name,{skip:process.env.DOCUMENT_PG_NATIVE_TEST==='1'?false:'Explicit owned PostgreSQL/Linux runtime gate',timeout:120000},fn);
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'};
const other='33333333-3333-4333-8333-333333333333',sha=b=>createHash('sha256').update(b).digest('hex');
const at='2026-09-12T00:00:00.000Z',window={start:'202609120000',end:'202609122359'},key='SYNTHETIC_ONLY';
const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC PG procurement',rgstDt:'2026-09-12 09:00:00'};
const fetchFor=item=>async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[item]}}}));
const SENTENCE='SYNTHETIC procurement document. Submit the signed bid form before the deadline.';
// Deterministic parser fixture, not a user-facing authored document.
function pdf(){const text=`BT /F1 12 Tf 36 720 Td (${SENTENCE}) Tj ET`,objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`];let s='%PDF-1.4\n',offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(s));s+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}const start=Buffer.byteLength(s);s+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return Buffer.from(s);}

async function fixture(t){
 assert.equal(process.platform,'linux','Explicit native gate requires Linux');
 const db=await createOwnedWorkspaceDatabase();t.after(()=>db.dispose());
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-document-pg-')));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const sourcePath=path.join(cwd,'.runtime/live/ingestion.json');await mkdir(path.dirname(sourcePath),{recursive:true,mode:0o700});
 await syncLive({statePath:sourcePath,operationId:'tender-service',serviceKey:key,window,rows:1,fetchImpl:fetchFor(upstream),now:()=>new Date(at)});
 const state=JSON.parse(await readFile(sourcePath)),record=Object.values(state.current.tenders)[0];assert.ok(record);
 const repository=createPostgresLiveRepository({pool:db.pool});await repository.migrate();await repository.importState(state);
 await rm(sourcePath);await assert.rejects(access(sourcePath),{code:'ENOENT'});
 await db.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'document-qa','SYNTHETIC')",[principal.organizationId]);
 await db.pool.query('INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,true)',[principal.organizationId,principal.actorId,'Reviewer']);
 return {...db,cwd,sourcePath,record,repository,documentSource:createPostgresDocumentSource({pool:db.pool,principal})};
}
async function allRejected(f,snapshot,code){let callbacks=0;await assert.rejects(f.documentSource.read(f.record.id),{code});await assert.rejects(f.documentSource.check(snapshot),{code});await assert.rejects(f.documentSource.publish(snapshot,()=>{callbacks++;}),{code});assert.equal(callbacks,0);}
async function sync(f,item){const r=await syncPostgres({pool:f.pool,operationId:'tender-service',serviceKey:key,window,rows:1,maxRequests:1,dailyLimit:10,now:()=>new Date(at),fetchImpl:fetchFor(item),retryDelayMs:0});assert.equal(r.status,'SUCCEEDED',JSON.stringify(r));}

native('PG canonical chain is read without a JSON file and rejects permission/row corruption',async t=>{
 const f=await fixture(t),snapshot=await f.documentSource.read(f.record.id);
 assert.deepEqual(snapshot.record,f.record);assert.equal(snapshot.integrity.kind,'POSTGRESQL');await f.documentSource.check(snapshot);
 const before=await f.repository.readState();await f.documentSource.publish(snapshot,async()=>{});assert.deepEqual(await f.repository.readState(),before);
 await assert.rejects(createPostgresDocumentSource({pool:f.pool,principal:{...principal,organizationId:other}}).read(f.record.id),{code:'NOT_FOUND'});
 for(const role of ['Viewer','Analyst']){await f.pool.query('UPDATE workflow_member SET role=$1',[role]);await allRejected(f,snapshot,'FORBIDDEN');}
 await f.pool.query("UPDATE workflow_member SET role='Reviewer',active=false");await allRejected(f,snapshot,'NOT_FOUND');
 await f.pool.query("UPDATE workflow_member SET active=true,role='Admin'");await assert.rejects(f.documentSource.check(snapshot),{code:'SOURCE_CHANGED'});
 await f.pool.query("UPDATE workflow_member SET role='Reviewer'");
 await f.pool.query("UPDATE tender SET title='SYNTHETIC TAMPER' WHERE id=$1",[f.record.id]);await allRejected(f,snapshot,'STATE_INVALID');
 await f.pool.query('UPDATE tender SET title=$2 WHERE id=$1',[f.record.id,f.record.title]);
 const raw=(await f.pool.query('SELECT raw FROM source_record WHERE id=$1',[snapshot.integrity.sourceRecordId])).rows[0].raw;
 for(const replacement of [{...raw,bidNtceNm:'SYNTHETIC RAW TAMPER'},{oversized:'x'.repeat(1024*1024)}]){
  await f.pool.query('UPDATE source_record SET raw=$2 WHERE id=$1',[snapshot.integrity.sourceRecordId,replacement]);await allRejected(f,snapshot,'STATE_INVALID');
 }
 await f.pool.query('UPDATE source_record SET raw=$2 WHERE id=$1',[snapshot.integrity.sourceRecordId,raw]);await f.documentSource.check(snapshot);
 await assert.rejects(access(f.sourcePath),{code:'ENOENT'});
});

native('PG changed canonical revision and conflicting source prevent receipt publication',async t=>{
 const f=await fixture(t),snapshot=await f.documentSource.read(f.record.id);let callbacks=0;
 await sync(f,{...upstream,bidNtceNm:'SYNTHETIC changed revision',rgstDt:'2026-09-12 10:00:00'});
 await assert.rejects(f.documentSource.check(snapshot),{code:'SOURCE_CHANGED'});await assert.rejects(f.documentSource.publish(snapshot,()=>{callbacks++;}),{code:'SOURCE_CHANGED'});assert.equal(callbacks,0);
 const next=await f.documentSource.read(f.record.id);assert.notEqual(next.integrity.revisionId,snapshot.integrity.revisionId);
 await sync(f,{...upstream,bidNtceNm:'SYNTHETIC conflicting revision',rgstDt:'2026-09-12 10:00:00'});await allRejected(f,next,'SOURCE_CONFLICT');
});

async function observeLock(pool,pid){
 const deadline=Date.now()+1500;
 while(Date.now()<deadline){const r=(await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[pid])).rows[0];if(r?.wait_event_type==='Lock')return;await new Promise(r=>setTimeout(r,25));}
 assert.fail('Separate writer was not observed waiting on a real PostgreSQL Lock');
}
native('final PG publication blocks canonical and membership writers only until commit',async t=>{
 const f=await fixture(t);
 for(const kind of ['canonical','membership']){
  const snapshot=await f.documentSource.read(f.record.id),writer=await f.pool.connect();let task,done=false,writerError;
  try{
   const pid=(await writer.query('SELECT pg_backend_pid() pid')).rows[0].pid;
   await f.documentSource.publish(snapshot,async()=>{
    task=(async()=>{await writer.query('BEGIN');await writer.query("SET LOCAL statement_timeout='5s'");
     if(kind==='canonical'){await writer.query('SELECT pg_advisory_xact_lock($1)',[73103002]);await writer.query('UPDATE tender SET title=title WHERE id=$1',[f.record.id]);}
     else await writer.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[principal.organizationId,principal.actorId]);
     await writer.query('COMMIT');done=true;
    })().catch(e=>{writerError=e;});
    await observeLock(f.pool,pid);assert.equal(done,false);assert.equal(writerError,undefined);
   });
   await task;assert.equal(writerError,undefined);assert.equal(done,true);
   if(kind==='membership')await allRejected(f,snapshot,'NOT_FOUND');
  }finally{await task;try{await writer.query('ROLLBACK');}finally{writer.release();}}
 }
});

native('real PG to pinned Linux scanner/PDF extraction preserves hashes and stays unapproved',async t=>{
 const f=await fixture(t),scanner=path.join(f.cwd,'.runtime/document-scanner');await mkdir(scanner,{mode:0o700});
 await cp(runtimeRoot(process.cwd()),runtimeRoot(f.cwd),{recursive:true,errorOnExist:true,force:false});
 await cp(path.resolve('.runtime/document-scanner/signatures'),path.join(scanner,'signatures'),{recursive:true,errorOnExist:true,force:false});
 const bytes=pdf(),manifest=buildDocumentManifest({record:f.record,upstream:{...upstream,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:key,observedAt:at});
 const saved=await quarantineTenderDocuments({root:path.join(f.cwd,'.runtime/private-documents'),record:f.record,manifest,download:async()=>({bytes,size:bytes.length,sha256:sha(bytes),status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 const before=await f.repository.readState(),r=await processQuarantinedRun({cwd:f.cwd,run:path.basename(saved.directory),documentSource:f.documentSource}),item=r.results[0];
 assert.equal(item.status,'EXTRACTED_UNREVIEWED',JSON.stringify({code:item.code,scan:item.scan.status}));assert.equal(item.scan.status,'NO_THREATS_DETECTED');assert.equal(item.pageCount,1);assert.equal(item.needsOcr,false);
 assert.equal(r.isolation,'LINUX_NAMESPACES_CGROUP_V1');assert.equal(r.productionIsolation,'NOT_VERIFIED');assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.sourceIntegrity.unchanged,true);
 const out=path.join(f.cwd,'.runtime/private-document-analysis',r.processingRun),extractionBytes=await readFile(path.join(out,item.documentId+'.json')),extracted=JSON.parse(extractionBytes),receiptPath=path.join(out,'receipt.json');
 assert.equal(sha(extractionBytes),item.extractionSha256);assert.ok(extracted.segments[0].text.includes(SENTENCE));assert.equal(extracted.segments[0].source.sha256,sha(bytes));assert.equal(extracted.segments[0].source.page,1);assert.equal(extracted.segments[0].source.revisionId,r.revisionId);
 assert.equal(extracted.externalAITransfer,false);assert.equal(extracted.analysisReady,false);assert.deepEqual(JSON.parse(await readFile(receiptPath)),r);
 assert.equal((await lstat(out)).mode&0o777,0o700);assert.equal((await lstat(receiptPath)).mode&0o777,0o600);assert.equal((await lstat(path.join(out,item.documentId+'.json'))).mode&0o777,0o600);
 assert.equal(sha(await readFile(path.join(saved.directory,saved.receipt.results[0].blob))),sha(bytes));assert.deepEqual(await f.repository.readState(),before);
 assert.deepEqual((await readdir(out)).sort(),[item.documentId+'.json','receipt.json'].sort());await assert.rejects(access(f.sourcePath),{code:'ENOENT'});await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
