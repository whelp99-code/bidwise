import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,writeFile,readFile,rm,chmod,symlink,mkdir,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {classifyMalwareScan,validateExtraction,readPrivateDocument,scanDocument,pdfTextExtraction,validateDailySignatureInfo,processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
import {syncLive} from '../src/server/ingestion/live-sync.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
const clean={exitCode:0,signal:null,stderr:'',stdout:'/private/job/input.bin: OK\nKnown viruses: 3642756\nScanned files: 1\nInfected files: 0\n'};
test('scan verdict requires positive scan evidence, not merely exit zero',()=>{
 assert.equal(classifyMalwareScan(clean),'NO_THREATS_DETECTED');
 for(const r of [{...clean,stdout:''},{...clean,stdout:clean.stdout.replace('Scanned files: 1','Scanned files: 0')},{...clean,exitCode:2},{...clean,stderr:'private error'},{...clean,signal:'SIGKILL'}])assert.equal(classifyMalwareScan(r),'FAILED');
 assert.equal(classifyMalwareScan({...clean,exitCode:1}),'BLOCKED');
});
const binding={documentId:'a'.repeat(64),revisionId:'b'.repeat(64),sourceSha256:'c'.repeat(64)};
test('signature freshness uses verified daily build time and refuses stale/future/bad signatures',()=>{
 const now=Date.parse('2026-09-09T08:00:00Z'),r={exitCode:0,signal:null,stderr:'',stdout:'Build time: 09 Sep 2026 06:24 +0000\nVersion: 28118\nVerification OK.\n'};
 assert.equal(validateDailySignatureInfo(r,now).version,28118);
 for(const bad of [{...r,exitCode:2},{...r,stdout:r.stdout.replace('Verification OK.','bad')},{...r,stdout:r.stdout.replace('09 Sep','01 Sep')},{...r,stdout:r.stdout.replace('09 Sep','10 Sep')}]) assert.throws(()=>validateDailySignatureInfo(bad,now),{code:'SCAN_FAILED'});
});
test('PDF extraction retains exact pages, requires all pages and flags OCR candidates',()=>{
 const p=pdfTextExtraction('This is sufficient page one text.\fSecond page with sufficient text.\f',2,'26.03.0');assert.equal(p.segments[1].pageNumber,2);assert.equal(p.needsOcr,false);assert.equal(validateExtraction(p,binding).segments[1].source.page,2);
 assert.equal(pdfTextExtraction('short\f',1,'26.03.0').needsOcr,true);
 assert.throws(()=>pdfTextExtraction('only one\f',2,'26.03.0'),{code:'PDF_PAGE_COUNT_MISMATCH'});
});
const extraction=()=>({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:2,warningCount:0,needsOcr:false,segments:[{text:'입찰 📄 서류',blockPath:'blocks.0.text',pageNumber:1}]});
test('extracted source includes exact UTF16 hash coordinates; sections are not falsely pages',()=>{
 const x=validateExtraction(extraction(),binding),s=x.segments[0];assert.equal(s.end,'입찰 📄 서류'.length);assert.equal(s.source.page,null);assert.equal(s.source.section,1);assert.equal(s.source.sha256,binding.sourceSha256);assert.equal(x.analysisReady,false);assert.equal(x.status,'EXTRACTED_UNREVIEWED');
 assert.notEqual(s.id,validateExtraction(extraction(),{...binding,revisionId:'d'.repeat(64)}).segments[0].id);
});
test('empty, warning and OCR-needed results require review; malformed output fails closed',()=>{
 for(const changes of [{segments:[]},{warningCount:1},{needsOcr:true}])assert.equal(validateExtraction({...extraction(),...changes},binding).status,'REVIEW_REQUIRED');
 for(const changes of [{parser:'untrusted'},{format:'xlsx'},{pageCount:0},{segments:[{text:'bad',blockPath:'../../env',pageNumber:1}]},{segments:[...extraction().segments,...extraction().segments]},{segments:[{...extraction().segments[0],pageNumber:3}]}])assert.throws(()=>validateExtraction({...extraction(),...changes},binding),{code:'EXTRACTION_FAILED'});
});
test('private reader rejects broad permissions, symlinks and oversized input',async t=>{
 const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-read-')));t.after(()=>rm(dir,{recursive:true,force:true}));const f=path.join(dir,'file');await writeFile(f,'12345',{mode:0o600});assert.equal((await readPrivateDocument(f,5)).toString(),'12345');await assert.rejects(readPrivateDocument(f,4),{code:'STORE_UNSAFE'});await chmod(f,0o644);await assert.rejects(readPrivateDocument(f),{code:'STORE_UNSAFE'});await symlink(f,path.join(dir,'link'));await assert.rejects(readPrivateDocument(path.join(dir,'link')));
});
async function processingFixture(t){
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-processing-')));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const source=path.join(cwd,'.runtime/live/ingestion.json');await mkdir(path.dirname(source),{recursive:true,mode:0o700});
 const key='synthetic-key',at='2026-09-09T00:00:00.000Z',upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'검증 공고',rgstDt:'2026-09-09 09:00:00'};
 await syncLive({statePath:source,operationId:'tender-service',serviceKey:key,window:{start:'202609090000',end:'202609092359'},rows:1,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[upstream]}}})),now:()=>new Date(at)});
 const state=JSON.parse(await readFile(source)),record=Object.values(state.current.tenders)[0];
 const manifest=buildDocumentManifest({record,upstream:{...upstream,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:key,observedAt:at});
 const bytes=Buffer.from('%PDF-1.7\nsynthetic'),sha256=createHash('sha256').update(bytes).digest('hex');
 const saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,download:async()=>({bytes,size:bytes.length,sha256,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 return {cwd,source,state,saved,run:path.basename(saved.directory)};
}
test('processing rejects traversal/invalid filters before touching any source',async()=>{
 for(const args of [{run:'../x'},{run:'run-ok',documentId:'../x'}])await assert.rejects(processQuarantinedRun(args),{code:'INVALID_INPUT'});
});
test('processing refuses tampered blob and removes the entire partial processing run',async t=>{
 const f=await processingFixture(t);await writeFile(path.join(f.saved.directory,f.saved.receipt.results[0].blob),'tampered');
 await assert.rejects(processQuarantinedRun(f),{code:'STATE_INVALID'});assert.deepEqual(await readdir(path.join(f.cwd,'.runtime/private-document-analysis')),[]);
});
test('processing refuses symlinked canonical source before any scanner starts',async t=>{
 const f=await processingFixture(t),bytes=await readFile(f.source),target=path.join(f.cwd,'alternate.json');await writeFile(target,bytes,{mode:0o600});await rm(f.source);await symlink(target,f.source);
 await assert.rejects(processQuarantinedRun(f),{code:'STATE_INVALID'});
});
test('processing rejects stale receipt binding and unknown document filter',async t=>{
 const f=await processingFixture(t);await assert.rejects(processQuarantinedRun({...f,documentId:'f'.repeat(64)}),{code:'INVALID_INPUT'});
 const manifest=path.join(f.saved.directory,'manifest.json'),m=JSON.parse(await readFile(manifest));m.receipt.payloadHash='0'.repeat(64);await writeFile(manifest,JSON.stringify(m));await assert.rejects(processQuarantinedRun(f),{code:'STATE_INVALID'});
});
test('real ClamAV clean and EICAR controls use official signatures in the sandbox',async t=>{
 if(process.env.DOCUMENT_SCAN_LIVE_TEST!=='1')return t.skip('Explicit local scanner integration gate');
 const job=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-clam-')));t.after(()=>rm(job,{recursive:true,force:true}));
 const signatures=path.resolve('.runtime/document-scanner/signatures');
 await writeFile(path.join(job,'input.bin'),'This is a harmless scanner positive-coverage control.',{mode:0o600});
 const good=await scanDocument({job,signatures});assert.equal(good.status,'NO_THREATS_DETECTED');assert.equal(good.signatures.length,3);
 // Standard harmless antivirus test string, never real malware.
 const eicar='X5O!P%@AP[4\\PZX54(P^)7CC)7}$'+'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
 await writeFile(path.join(job,'input.bin'),eicar,{mode:0o600});
 assert.equal((await scanDocument({job,signatures})).status,'BLOCKED');
});
