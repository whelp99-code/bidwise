import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';import {createHash} from 'node:crypto';import os from 'node:os';import path from 'node:path';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {createPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {prepareDocumentCandidates,inspectDocumentCandidates,inspectDocumentChunks,inspectDocumentRedaction,inspectDocumentOriginals} from '../src/server/document-candidates.mjs';
import {parsePostgresCandidateArguments} from '../scripts/deployment/prepare-postgres-document-candidates.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'};
const sha=b=>createHash('sha256').update(b).digest('hex'),stable=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
async function fixture(t){
 const cwd=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pg-candidates-')));t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
 const now=new Date(),record=normalizeLiveItem({bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC candidate source',rgstDt:'2026-09-12 09:00:00'},{operationId:'tender-service',fetchedAt:now.toISOString()});
 const revision=sha(record.id+record.payloadHash),sourceId=sha(JSON.stringify(stable({operationId:record.operationId,raw:record.raw}))),date=v=>v?new Date(v):null;
 const row={id:record.id,source:record.source,business_type:record.businessType,natural_key:record.naturalKey,notice_no:record.noticeNo,title:record.title,amount:record.amount,deadline:date(record.deadline),source_as_of:date(record.sourceAsOf),collected_at:date(record.collectedAt),record,revision_id:revision,entity_id:record.id,source_record_id:sourceId,payload_hash:record.payloadHash,notice_ord:record.noticeOrd,revision_time:date(record.revisionTime),disposition:'CURRENT',revision_record:record,operation_id:record.operationId,raw:record.raw,redaction:'ALLOWLIST_V1'};
 const state={row,role:'Reviewer',connections:0,releases:0,queries:[],fail:null,memberRead:0,onMember:null};
 class Client extends EventEmitter{
  constructor(){super();state.connections++;this.final=false;}
  async query(input){const q=input.text??input;state.queries.push(q);if(q.includes('pg_advisory_xact_lock_shared'))this.final=true;
   if(q.includes('document-source:member')){state.memberRead++;await state.onMember?.(state);return {rows:state.role===null?[]:[{role:state.role}]};}
   if(q.includes('document-source:sizes'))return {rows:[{t_bytes:1000,r_bytes:1000,s_bytes:500}]};
   if(q.includes('document-source:history'))return {rows:[{current_count:1,conflict:false}]};
   if(q.includes('document-source:row'))return {rows:[state.row]};
   if(q==='COMMIT'&&this.final&&state.fail==='commit')return {command:'ROLLBACK'};
   return {rows:[{id:record.id}],command:q.split(' ')[0]};
  }
  release(){state.releases++;if(this.final&&state.fail==='release')throw Error('SYNTHETIC_PRIVATE_RELEASE');}
 }
 const pool={connect:async()=>new Client()},documentSource=createPostgresDocumentSource({pool,principal}),snapshot=await documentSource.read(record.id);
 const manifest=buildDocumentManifest({record,upstream:{...record.raw,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:'SYNTHETIC_KEY',observedAt:now.toISOString()});
 const bytes=Buffer.from('%PDF-1.7 synthetic artifact'),rawHash=sha(bytes),saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,download:async()=>({bytes,size:bytes.length,sha256:rawHash,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 const documentId=manifest.documents[0].id,processingRun='run-synthetic',pdir=path.join(cwd,'.runtime/private-document-analysis',processingRun);await fs.mkdir(pdir,{recursive:true,mode:0o700});
 const extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:[{text:'입찰 참가 신청서',blockPath:'blocks.0.text',pageNumber:1}]},{documentId,revisionId:revision,sourceSha256:rawHash});const data=JSON.stringify(extraction);
 const receipt={schemaVersion:2,processingRun,tenderId:record.id,revisionId:revision,observedAt:now.toISOString(),quarantineRun:path.basename(saved.directory),sourceIntegrity:{...snapshot.integrity,unchanged:true},analysisReady:false,externalAITransfer:false,results:[{documentId,sha256:rawHash,extractionSha256:sha(data),status:extraction.status,segments:extraction.segments.length,format:extraction.format,pageMode:extraction.pageMode,pageCount:extraction.pageCount,warningCount:0,needsOcr:false,scan:{status:'NO_THREATS_DETECTED',observedAt:now.toISOString(),daily:{builtAt:now.toISOString()}}}]};
 const receiptPath=path.join(pdir,'receipt.json'),extractionPath=path.join(pdir,documentId+'.json');const save=()=>fs.writeFile(receiptPath,JSON.stringify(receipt),{mode:0o600});await save();await fs.writeFile(extractionPath,data,{mode:0o600});state.memberRead=0;
 return {cwd,now,record,pool,state,documentSource,processingRun,documentId,receipt,save,receiptPath,extractionPath,bytes,blob:path.join(saved.directory,saved.receipt.results[0].blob)};
}
async function empty(f){assert.deepEqual(await fs.readdir(path.join(f.cwd,'.runtime/private-document-candidates')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);assert.deepEqual(await fs.readFile(f.blob),f.bytes);await assert.rejects(fs.access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});}
test('PG candidates preserve exact citations, private modes and all non-publication flags without JSON',async t=>{
 const f=await fixture(t),before=await fs.readFile(f.receiptPath),r=await prepareDocumentCandidates(f),dir=path.join(f.cwd,'.runtime/private-document-candidates',r.candidateRun),doc=JSON.parse(await fs.readFile(path.join(dir,f.documentId+'.json')));
 assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.sourceIntegrity.organizationId,principal.organizationId);assert.equal(doc.candidates[0].text,'입찰 참가 신청서');assert.equal(doc.candidates[0].quoteHash,sha('입찰 참가 신청서'));assert.equal(doc.candidates[0].citation.section,1);
 for(const k of ['publicationAllowed','analysisReady','externalAITransfer'])assert.equal(r[k],false);assert.equal(doc.semanticPrivacyReview,'NOT_RUN');assert.equal((await fs.stat(dir)).mode&0o777,0o700);assert.equal((await fs.stat(path.join(dir,'receipt.json'))).mode&0o777,0o600);
 assert.deepEqual(await fs.readFile(f.receiptPath),before);await assert.rejects(fs.access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});assert.equal(f.state.connections,f.state.releases);assert.ok(f.state.queries.every(q=>!/^(INSERT|UPDATE|DELETE)/.test(q)));
});
test('all direct read-only representations use PG and permit a different processing actor in the same organization',async t=>{
 const f=await fixture(t);f.receipt.sourceIntegrity.actorId='33333333-3333-4333-8333-333333333333';f.receipt.sourceIntegrity.sha256='a'.repeat(64);await f.save();const before=await fs.readdir(path.join(f.cwd,'.runtime'));
 for(const inspect of [inspectDocumentCandidates,inspectDocumentChunks,inspectDocumentRedaction,inspectDocumentOriginals]){const r=await inspect(f);assert.equal(r.documents.length,1);assert.equal(r.sourceIntegrity.actorId,principal.actorId);assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.candidateRun,null);assert.equal(r.externalAITransfer,false);}
 assert.deepEqual(await fs.readdir(path.join(f.cwd,'.runtime')),before);await empty(f);
});
test('PG inspection retains credential screening across candidate, chunk, redaction and human-original representations',async t=>{
 const f=await fixture(t),old=JSON.parse(await fs.readFile(f.extractionPath));
 const extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:[{text:'password: SYNTHETIC_PRIVATE_SENTINEL',blockPath:'blocks.0.text',pageNumber:1}]},{documentId:f.documentId,revisionId:f.receipt.revisionId,sourceSha256:old.segments[0].source.sha256}),data=JSON.stringify(extraction);
 await fs.writeFile(f.extractionPath,data);f.receipt.results[0].extractionSha256=sha(data);await f.save();
 for(const inspect of [inspectDocumentCandidates,inspectDocumentChunks,inspectDocumentRedaction,inspectDocumentOriginals]){const r=await inspect(f);assert.ok(!JSON.stringify(r).includes('SYNTHETIC_PRIVATE_SENTINEL'));assert.equal(r.externalAITransfer,false);assert.equal(r.analysisReady,false);}
 assert.equal((await inspectDocumentCandidates(f)).documents[0].candidates.length,0);await empty(f);
});
test('PG provenance rejects cross-organization, malformed and mismatched receipts; PG receipt cannot use JSON mode',async t=>{
 for(const [change,code] of [[r=>r.sourceIntegrity.organizationId='33333333-3333-4333-8333-333333333333','NOT_FOUND'],[r=>delete r.sourceIntegrity,'STATE_INVALID'],[r=>r.sourceIntegrity.extra=true,'STATE_INVALID'],[r=>r.sourceIntegrity.unchanged=false,'STATE_INVALID'],[r=>r.sourceIntegrity.actorId='bad','STATE_INVALID'],[r=>r.sourceIntegrity.revisionId='f'.repeat(64),'SOURCE_CHANGED'],[r=>r.sourceIntegrity.sourceRecordId='f'.repeat(64),'SOURCE_CHANGED']]){
  const f=await fixture(t);change(f.receipt);await f.save();await assert.rejects(prepareDocumentCandidates(f),{code});await empty(f);
 }
 const f=await fixture(t);await assert.rejects(inspectDocumentCandidates({...f,documentSource:undefined}),{code:'STATE_INVALID'});await assert.rejects(prepareDocumentCandidates({...f,documentSource:{read:()=>({})}}),{code:'INVALID_INPUT'});await empty(f);
});
test('PG membership is checked at read, each document and final gate without fallback or partial output',async t=>{
 for(const phase of [1,2,3])for(const role of [null,'Viewer','Admin']){
  const f=await fixture(t);f.state.onMember=s=>{if(s.memberRead===phase)s.role=role;};
  if(phase===1&&role==='Admin'){assert.equal((await prepareDocumentCandidates(f)).status,'REVIEW_REQUIRED');continue;}
  await assert.rejects(prepareDocumentCandidates(f),{code:role===null?'NOT_FOUND':role==='Viewer'?'FORBIDDEN':'SOURCE_CHANGED'});await empty(f);assert.equal(f.state.connections,f.state.releases);
 }
});
test('stale scan, changed extraction and final DB errors clean only this candidate attempt',async t=>{
 for(const [change,code] of [[async f=>{f.receipt.results[0].scan.daily.builtAt='2026-01-01T00:00:00.000Z';await f.save();},'SCAN_STALE'],[f=>fs.writeFile(f.extractionPath,'{}'),'EXTRACTION_CHANGED'],[f=>{f.state.fail='commit';},'DB_UNAVAILABLE'],[f=>{f.state.fail='release';},'DB_UNAVAILABLE']]){
  const f=await fixture(t);const root=path.join(f.cwd,'.runtime/private-document-candidates');await fs.mkdir(root,{mode:0o700});await fs.mkdir(path.join(root,'run-existing'),{mode:0o700});await change(f);await assert.rejects(prepareDocumentCandidates(f),{code});assert.deepEqual(await fs.readdir(root),['run-existing']);assert.deepEqual(await fs.readFile(f.blob),f.bytes);
 }
});
test('artifact mutation while entering the final PG publication gate is rejected before output or inspection returns',async t=>{
 for(const inspect of [prepareDocumentCandidates,inspectDocumentCandidates])for(const kind of ['extraction','receipt','blob']){
  const f=await fixture(t);f.state.onMember=async s=>{if(s.memberRead===3)await fs.writeFile(kind==='extraction'?f.extractionPath:kind==='receipt'?f.receiptPath:f.blob,'SYNTHETIC_CHANGED');};
  await assert.rejects(inspect(f),{code:'DB_UNAVAILABLE'});assert.deepEqual(await fs.readdir(path.join(f.cwd,'.runtime/private-document-candidates')).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);
 }
});
test('partial receipt and generation-lock release failures retain cleanup uncertainty and leave no candidate output',async t=>{
 for(const kind of ['receipt','lock','double','cleanup']){
  const f=await fixture(t),lock=path.join(f.cwd,'.runtime/document-generation.lock'),originalWrite=fs.writeFile,originalRm=fs.rm,originalRmdir=fs.rmdir;
  if(['double','cleanup'].includes(kind))f.state.fail='commit';
  const write=t.mock.method(fs,'writeFile',async function(file,...args){if(kind==='receipt'&&file.includes('/private-document-candidates/')&&file.endsWith('/receipt.json')){await originalWrite.call(this,file,'PARTIAL',{mode:0o600});throw Error('SYNTHETIC_PRIVATE_WRITE');}return originalWrite.call(this,file,...args);});
  const rmdir=t.mock.method(fs,'rmdir',async function(file,...args){if(['lock','double'].includes(kind)&&file===lock)throw Error('SYNTHETIC_LOCK_CLEANUP');return originalRmdir.call(this,file,...args);});
  const rm=t.mock.method(fs,'rm',async function(file,...args){if(kind==='cleanup'&&file.includes('/private-document-candidates/'))throw Error('SYNTHETIC_REMOVE_FAILED');return originalRm.call(this,file,...args);});syncBuiltinESMExports();
  try{await assert.rejects(prepareDocumentCandidates(f),{code:kind==='receipt'?'DB_UNAVAILABLE':'CLEANUP_FAILED'});if(kind!=='cleanup')await empty(f);else assert.equal((await fs.readdir(path.join(f.cwd,'.runtime/private-document-candidates'))).length,1);if(['lock','double'].includes(kind))assert.equal((await fs.stat(lock)).isDirectory(),true);}
  finally{write.mock.restore();rmdir.mock.restore();rm.mock.restore();syncBuiltinESMExports();}
 }
});
test('CLI help and invalid inputs perform no database or key access and print no private argument',async()=>{
 const args=['--run','--processing','run-synthetic','--organization',principal.organizationId,'--actor',principal.actorId];assert.equal(parsePostgresCandidateArguments(args).processingRun,'run-synthetic');assert.equal(parsePostgresCandidateArguments([...args,'--document','a'.repeat(64)]).documentId,'a'.repeat(64));
 for(const a of [['--run'],['--help','extra'],[...args,'--key','PRIVATE_SENTINEL'],[...args.slice(0,2),'../bad',...args.slice(3)]])assert.throws(()=>parsePostgresCandidateArguments(a),{code:'INVALID_INPUT'});
 const run=(a,env={})=>promisify(execFile)(process.execPath,['scripts/deployment/prepare-postgres-document-candidates.mjs',...a],{timeout:3000,env:{...process.env,...env}});
 for(const a of [[],['--help']]){const r=await run(a,{PGHOST:'/does-not-exist',DATA_GO_KR_SERVICE_KEY:'PRIVATE_SENTINEL'});assert.match(r.stdout,/Trusted internal operator/);assert.equal(r.stderr,'');assert.ok(!r.stdout.includes('PRIVATE_SENTINEL'));}
 await assert.rejects(run(args,{PGHOST:'/does-not-exist',DATA_GO_KR_SERVICE_KEY:'PRIVATE_SENTINEL'}),e=>e.code===1&&e.stderr.trim()==='INVALID_INPUT'&&e.stdout==='');
});
