import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,realpath,writeFile,readFile,rm,mkdir,readdir,cp,chmod,lstat,rename} from 'node:fs/promises';
import fs from 'node:fs/promises';
import {crc32} from 'node:zlib';
import childProcess from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {scanDocument,processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
import {resolveDocumentRuntime,runtimeInvocation,runtimeRoot,verifyDocumentRuntime} from '../src/server/ingestion/document-runtime.mjs';
import {prepareDocumentSignatures} from '../scripts/deployment/prepare-document-runtime.mjs';
import {inspectSignaturePublication} from '../src/server/ingestion/signature-publication.mjs';
import {withDocumentGenerationLock} from '../src/server/document-generation-lock.mjs';
import {syncLive} from '../src/server/ingestion/live-sync.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
const enabled=process.platform==='linux'&&process.env.DOCUMENT_RUNTIME_NATIVE_TEST==='1';
const native=(name,fn)=>test(name,{skip:enabled?false:'Explicit Linux runtime gate',timeout:120000},fn);
const sha=b=>createHash('sha256').update(b).digest('hex');
const EICAR=Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$'+'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');
const SENTENCE='SYNTHETIC procurement document. Submit the signed bid form before the deadline.';
function eicarZip(){
 const name=Buffer.from('eicar.txt'),local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22),crc=crc32(EICAR);
 local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);local.writeUInt32LE(EICAR.length,18);local.writeUInt32LE(EICAR.length,22);local.writeUInt16LE(name.length,26);
 central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc,16);central.writeUInt32LE(EICAR.length,20);central.writeUInt32LE(EICAR.length,24);central.writeUInt16LE(name.length,28);
 end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+EICAR.length,16);
 return Buffer.concat([local,name,EICAR,central,name,end]);
}
// A deterministic one-page parser fixture, not a user-facing authored artifact.
function pdf(){const text=`BT /F1 12 Tf 36 720 Td (${SENTENCE}) Tj ET`,objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',`<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`];let s='%PDF-1.4\n',offsets=[0];for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(s));s+=`${i+1} 0 obj\n${objects[i]}\nendobj\n`;}const start=Buffer.byteLength(s);s+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;return Buffer.from(s);}
async function temp(t,prefix){const p=await realpath(await mkdtemp(path.join(os.tmpdir(),prefix)));t.after(()=>rm(p,{recursive:true,force:true}));return p;}
async function fixture(t,bytes){
 const cwd=await temp(t,'bidwise-runtime-native-'),source=path.join(cwd,'.runtime/live/ingestion.json');await mkdir(path.dirname(source),{recursive:true,mode:0o700});
 const scanner=path.join(cwd,'.runtime/document-scanner');await mkdir(scanner,{mode:0o700});
 await cp(runtimeRoot(process.cwd()),runtimeRoot(cwd),{recursive:true,errorOnExist:true,force:false});
 await cp(path.resolve('.runtime/document-scanner/signatures'),path.join(scanner,'signatures'),{recursive:true,errorOnExist:true,force:false});
 const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC 문서 시험',rgstDt:'2026-09-12 09:00:00'},at='2026-09-12T00:00:00.000Z',key='SYNTHETIC_ONLY';
 await syncLive({statePath:source,operationId:'tender-service',serviceKey:key,window:{start:'202609120000',end:'202609122359'},rows:1,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[upstream]}}})),now:()=>new Date(at)});
 const record=Object.values(JSON.parse(await readFile(source)).current.tenders)[0];
 const manifest=buildDocumentManifest({record,upstream:{...upstream,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:key,observedAt:at});
 const saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,download:async()=>({bytes,size:bytes.length,sha256:sha(bytes),status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 return {cwd,source,saved,run:path.basename(saved.directory),bytes};
}
native('pinned Linux runtime executes real clean and EICAR scans; no environment override',async t=>{
 const runtime=await resolveDocumentRuntime(),job=await temp(t,'bidwise-clam-native-'),signatures=path.resolve('.runtime/document-scanner/signatures');
 assert.equal(runtime.tools.pdfinfo,undefined);assert.equal(runtime.tools.pdftotext,undefined);
 const command=runtimeInvocation(runtime,'clamscan',['--version']);assert.match(command.executable,/ld-linux-x86-64\.so\.2$/);assert.equal(command.args[0],'--library-path');assert.equal(command.readPaths.length,1);
 await writeFile(path.join(job,'input.bin'),'This is a harmless native ClamAV control.',{mode:0o600});
 const clean=await scanDocument({job,signatures,runtime});assert.equal(clean.status,'NO_THREATS_DETECTED');assert.equal(clean.engine,'ClamAV 1.5.4');assert.equal(clean.signatures.length,3);
 await writeFile(path.join(job,'input.bin'),EICAR,{mode:0o600});assert.equal((await scanDocument({job,signatures,runtime})).status,'BLOCKED');
 await verifyDocumentRuntime(runtime);
});
native('real Linux scan-to-PDF-extraction preserves source binding and stays unapproved',async t=>{
 const f=await fixture(t,pdf()),before=await readFile(f.source),r=await processQuarantinedRun(f),item=r.results[0];
 assert.equal(item.status,'EXTRACTED_UNREVIEWED',JSON.stringify({code:item.code,scan:item.scan.status}));assert.equal(item.scan.status,'NO_THREATS_DETECTED');assert.equal(item.pageCount,1);assert.equal(item.needsOcr,false);
 assert.equal(r.isolation,'LINUX_NAMESPACES_CGROUP_V1');assert.equal(r.productionIsolation,'NOT_VERIFIED');assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);
 const out=path.join(f.cwd,'.runtime/private-document-analysis',r.processingRun),extracted=JSON.parse(await readFile(path.join(out,item.documentId+'.json')));
 assert.ok(extracted.segments[0].text.includes(SENTENCE));assert.equal(extracted.segments[0].source.sha256,sha(f.bytes));assert.equal(extracted.segments[0].source.page,1);
 assert.equal(sha(await readFile(f.source)),sha(before));assert.equal(sha(await readFile(path.join(f.saved.directory,f.saved.receipt.results[0].blob))),sha(f.bytes));
 assert.deepEqual((await readdir(out)).sort(),[item.documentId+'.json','receipt.json'].sort());
});
native('malware control and invalid PDF never become extracted; quarantine remains unchanged',async t=>{
 for(const [bytes,code] of [[eicarZip(),'SCAN_BLOCKED'],[Buffer.from('%PDF-1.4\nTHIS IS INVALID PDF CONTENT\n'),'PDF_INFO_FAILED']]){
  const f=await fixture(t,bytes),r=await processQuarantinedRun(f),item=r.results[0];assert.equal(item.status,'FAILED');assert.equal(item.code,code);assert.equal(item.analysisReady,false);
  assert.deepEqual(await readdir(path.join(f.cwd,'.runtime/private-document-analysis',r.processingRun)),['receipt.json']);assert.equal(sha(await readFile(path.join(f.saved.directory,f.saved.receipt.results[0].blob))),sha(bytes));
 }
});
native('offline recovery verifies cryptographic signatures without mutating retained input',async t=>{
 const spawn=childProcess.spawn;let updaterSpawns=0;
 const guard=t.mock.method(childProcess,'spawn',function(executable,...args){if(executable==='/usr/bin/prlimit'){updaterSpawns++;throw new Error('OFFLINE_UPDATER_FORBIDDEN');}return spawn.call(this,executable,...args);});syncBuiltinESMExports();t.after(()=>{guard.mock.restore();syncBuiltinESMExports();});
 const f=await fixture(t,pdf()),target=path.join(f.cwd,'.runtime/document-scanner/signatures'),stagedData=path.join(f.cwd,'retained-signatures');await rename(target,stagedData);
 const names=await readdir(stagedData),sign=path.join(stagedData,names.find(n=>n.startsWith('daily-'))),original=await readFile(sign);
 const bad=Buffer.from(original);bad[40]^=1;await writeFile(sign,bad);
 await assert.rejects(prepareDocumentSignatures({cwd:f.cwd,stagedData}),e=>e.code==='SIGNATURE_INVALID'&&e.preserveScratch===true);
 await assert.rejects(lstat(target),{code:'ENOENT'});assert.equal(sha(await readFile(sign)),sha(bad));await writeFile(sign,original);
 const snapshot=async()=>{const out={};for(const name of names){const p=path.join(stagedData,name),st=await lstat(p);out[name]={sha256:sha(await readFile(p)),mode:st.mode,size:st.size,mtimeMs:st.mtimeMs,ctimeMs:st.ctimeMs};}return out;};
 const before=await snapshot(),receipt=await prepareDocumentSignatures({cwd:f.cwd,stagedData});
 assert.equal(receipt.status,'SIGNATURES_PREPARED');assert.equal(receipt.networkPurpose,'NONE_OFFLINE_VERIFICATION');assert.deepEqual(await snapshot(),before);assert.equal(Object.keys(receipt.files).length,6);
 assert.deepEqual(JSON.parse(await readFile(path.join(target,'preparation-receipt.json'))),receipt);
 assert.equal(updaterSpawns,0);
});
native('existing signatures are preserved and changed runtime bytes fail closed',async t=>{
 const f=await fixture(t,pdf()),file=path.join(runtimeRoot(f.cwd),'bin/clamscan');
 const cached=await resolveDocumentRuntime({cwd:f.cwd});
 const before=sha(await readFile(path.join(f.cwd,'.runtime/document-scanner/signatures/daily.cvd')));
 await assert.rejects(prepareDocumentSignatures({cwd:f.cwd}),{code:'SIGNATURES_EXIST'});assert.equal(sha(await readFile(path.join(f.cwd,'.runtime/document-scanner/signatures/daily.cvd'))),before);
 await chmod(file,0o700);await writeFile(file,'TAMPERED');await chmod(file,0o500);await assert.rejects(resolveDocumentRuntime({cwd:f.cwd}),{code:'RUNTIME_CHANGED'});
 // Deliberately invalid job/database: RUNTIME_CHANGED must precede even sandbox
 // plan construction, not arise after an attempted execution using cached bytes.
 await assert.rejects(scanDocument({job:path.join(f.cwd,'NOT_CREATED'),signatures:path.join(f.cwd,'NOT_CREATED'),runtime:cached}),{code:'RUNTIME_CHANGED'});
 const result=await processQuarantinedRun(f);assert.equal(result.results[0].status,'FAILED');assert.equal(result.results[0].code,'RUNTIME_CHANGED');assert.equal(result.results[0].scan.status,'NOT_RUN');
});
native('explicit offline refresh verifies real signatures, preserves old bytes, and respects processing lock',async t=>{
 const spawn=childProcess.spawn;let updaterSpawns=0;const guard=t.mock.method(childProcess,'spawn',function(executable,...args){if(executable==='/usr/bin/prlimit'){updaterSpawns++;throw Error('OFFLINE_UPDATER_FORBIDDEN');}return spawn.call(this,executable,...args);});syncBuiltinESMExports();t.after(()=>{guard.mock.restore();syncBuiltinESMExports();});
 const f=await fixture(t,pdf()),parent=path.join(f.cwd,'.runtime/document-scanner'),target=path.join(parent,'signatures'),stagedData=path.join(f.cwd,'retained-signatures');await cp(target,stagedData,{recursive:true,errorOnExist:true,force:false});
 const old=await inspectSignaturePublication(target),stagedBefore=await inspectSignaturePublication(stagedData);
 await assert.rejects(prepareDocumentSignatures({cwd:f.cwd,stagedData:target,refresh:true}),{code:'INVALID_INPUT'});
 await withDocumentGenerationLock(f.cwd,async()=>{await assert.rejects(prepareDocumentSignatures({cwd:f.cwd,stagedData,refresh:true}),{code:'SYNC_BUSY'});});
 const sign=path.join(stagedData,(await readdir(stagedData)).find(n=>n.startsWith('daily-'))),original=await readFile(sign),bad=Buffer.from(original);bad[40]^=1;await writeFile(sign,bad);
 await assert.rejects(prepareDocumentSignatures({cwd:f.cwd,stagedData,refresh:true}),{code:'SIGNATURE_INVALID'});assert.deepEqual(await inspectSignaturePublication(target),old);await writeFile(sign,original);
 const r=await prepareDocumentSignatures({cwd:f.cwd,stagedData,refresh:true});assert.equal(r.status,'SIGNATURES_REFRESHED');assert.equal(r.networkPurpose,'NONE_OFFLINE_VERIFICATION');assert.deepEqual(await inspectSignaturePublication(path.join(parent,r.backupDirectory,'signatures')),old);assert.deepEqual(await inspectSignaturePublication(stagedData),stagedBefore);assert.equal((await inspectSignaturePublication(target)).receiptSha256,r.currentReceiptSha256);
 const runtime=await resolveDocumentRuntime({cwd:f.cwd}),job=await temp(t,'refreshed-signature-scan-');await writeFile(path.join(job,'input.bin'),'SYNTHETIC harmless document.',{mode:0o600});assert.equal((await scanDocument({job,signatures:target,runtime})).status,'NO_THREATS_DETECTED');await writeFile(path.join(job,'input.bin'),EICAR);assert.equal((await scanDocument({job,signatures:target,runtime})).status,'BLOCKED');assert.equal(updaterSpawns,0);await assert.rejects(lstat(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
native('published refresh with unreleased generation lock reports cleanup uncertainty',async t=>{
 const f=await fixture(t,pdf()),parent=path.join(f.cwd,'.runtime/document-scanner'),target=path.join(parent,'signatures'),before=await inspectSignaturePublication(target),originalWrite=fs.writeFile,stagedData=path.join(f.cwd,'retained-signatures');await cp(target,stagedData,{recursive:true,errorOnExist:true,force:false});
 t.mock.method(fs,'writeFile',async(file,...args)=>{const result=await originalWrite(file,...args);if(typeof file==='string'&&file.startsWith(parent+'/.signature-previous-')&&file.endsWith('/complete.json'))await originalWrite(path.join(f.cwd,'.runtime/document-generation.lock/synthetic-blocker'),'SYNTHETIC',{mode:0o600});return result;});
 await assert.rejects(prepareDocumentSignatures({cwd:f.cwd,stagedData,refresh:true}),{code:'CLEANUP_FAILED'});
 const backup=(await readdir(parent)).find(n=>n.startsWith('.signature-previous-'));assert.ok(backup);assert.deepEqual(await inspectSignaturePublication(path.join(parent,backup,'signatures')),before);assert.equal(JSON.parse(await readFile(path.join(parent,backup,'complete.json'))).status,'REFRESH_COMPLETED');await lstat(path.join(f.cwd,'.runtime/document-generation.lock/synthetic-blocker'));await inspectSignaturePublication(target);
});
