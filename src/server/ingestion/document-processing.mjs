import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, realpath, open, writeFile, mkdir, mkdtemp, rm, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DOCUMENT_FIELDS, selectDocumentRecord, validateDocumentUrl} from './tender-documents.mjs';
import {runDocumentCommand} from './document-sandbox.mjs';
import {resolveDocumentRuntime,resolvePdfRuntime,runtimeInvocation,verifyDocumentRuntime,selectOfficialSignatureFiles,validateDetachedSignatureVerification} from './document-runtime.mjs';
import {isPostgresDocumentSource} from '../db/postgres-document-source.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const CODES = new Set(['INVALID_INPUT','STORE_UNSAFE','SOURCE_CHANGED','STATE_INVALID','SCAN_FAILED','SCAN_BLOCKED','EXTRACTION_FAILED','PDF_RUNTIME_FAILED','PDF_INFO_FAILED','PDF_TEXT_FAILED','PDF_PAGE_COUNT_MISMATCH','CLEANUP_FAILED','TIMEOUT','OUTPUT_LIMIT','SANDBOX_UNAVAILABLE','SANDBOX_BUSY','RUNTIME_UNSAFE','RUNTIME_UNAVAILABLE','RUNTIME_CHANGED']);
for(const code of ['DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','SOURCE_CONFLICT'])CODES.add(code);
export class ProcessingError extends Error {
  constructor(code) { super(CODES.has(code) ? code : 'STATE_INVALID'); this.code = this.message; }
}
const fail = code => { throw new ProcessingError(code); };
const worker = fileURLToPath(new URL('../../../scripts/document-worker/', import.meta.url));

async function privateDirectory(dir) {
  const s = await lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) || await realpath(dir) !== dir) fail('STORE_UNSAFE');
}
export async function readPrivateDocument(file, maxBytes = 10 * 1024 * 1024) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>64*1024*1024)fail('INVALID_INPUT');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o077) || s.nlink !== 1 || s.size > maxBytes) fail('STORE_UNSAFE');
    const bytes = Buffer.alloc(maxBytes + 1); let size = 0;
    for (;;) { const read = await handle.read(bytes, size, bytes.length-size, null); size += read.bytesRead; if (size > maxBytes) fail('STORE_UNSAFE'); if (!read.bytesRead) break; }
    return bytes.subarray(0, size);
  } finally { await handle.close(); }
}
export function classifyMalwareScan(result) {
  if (result.signal || result.stderr || ![0,1].includes(result.exitCode)) return 'FAILED';
  if (result.exitCode === 1) return 'BLOCKED';
  // clamscan exit 0 alone is insufficient: empty/skipped files must not become
  // clean. Limit/encryption/macro alerts are enabled by the invocation below.
  if (!/^Scanned files:\s+1\s*$/m.test(result.stdout) || !/^Infected files:\s+0\s*$/m.test(result.stdout) || !/^Known viruses:\s+[1-9]\d*\s*$/m.test(result.stdout) || !/^.*\/input\.bin: OK\s*$/m.test(result.stdout)) return 'FAILED';
  return 'NO_THREATS_DETECTED';
}
async function fileHash(file) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const initial=await handle.stat();
    if(!initial.isFile()||initial.uid!==process.getuid()||initial.nlink!==1||initial.size<512||initial.size>256*1024*1024)fail('SCAN_FAILED');
    const h=createHash('sha256'),chunk=Buffer.alloc(64*1024);let size=0;
    for(;;){const r=await handle.read(chunk,0,chunk.length,null);if(!r.bytesRead)break;size+=r.bytesRead;if(size>initial.size)fail('SCAN_FAILED');h.update(chunk.subarray(0,r.bytesRead));}
    if(size!==initial.size)fail('SCAN_FAILED');return h.digest('hex');
  } finally {await handle.close();}
}
export function validateDailySignatureInfo(result, now=Date.now()) {
  const date=result.stdout.match(/^Build time: (.+)$/m)?.[1], builtAt=Date.parse(date);
  const version=Number(result.stdout.match(/^Version: (\d+)$/m)?.[1]);
  if(result.exitCode!==0||result.signal||result.stderr||!/^Verification OK\.$/m.test(result.stdout)||!Number.isSafeInteger(version)||version<1||!Number.isFinite(builtAt)||!Number.isFinite(now)||builtAt>now+5*60000||now-builtAt>3*86400000) fail('SCAN_FAILED');
  return {version,builtAt:new Date(builtAt).toISOString(),maxAgeDays:3};
}
export async function scanDocument({job, signatures, scanner, runtime}) {
  runtime??=await resolveDocumentRuntime({cwd:path.resolve(signatures,'../../..')});
  await verifyDocumentRuntime(runtime);
  if(scanner!==undefined&&(runtime.platform!=='darwin'||await realpath(scanner)!==runtime.tools.clamscan))fail('INVALID_INPUT');
  const database = await realpath(signatures);
  const databaseFiles = ['main.cvd','daily.cvd','bytecode.cvd'].map(name => path.join(database,name));
  let detached={};if(runtime.platform==='linux'){try{detached=selectOfficialSignatureFiles(await readdir(database));}catch{fail('SCAN_FAILED');}}
  const detachedFiles=Object.values(detached).map(name=>path.join(database,name)),detachedBefore=await Promise.all(detachedFiles.map(fileHash));
  const before = await Promise.all(databaseFiles.map(fileHash));
  const execute=async(name,args,limits={})=>{await verifyDocumentRuntime(runtime);const invocation=runtimeInvocation(runtime,name,args);return runDocumentCommand({job,...invocation,readPaths:[...invocation.readPaths,database],...limits});};
  // --info may fall back to the legacy attached signature when a detached
  // signature cannot be parsed. Explicit --verify must succeed without fallback.
  for(const name of Object.keys(detached)){const result=await execute('sigtool',[`--verify=${path.join(database,name)}`]);try{validateDetachedSignatureVerification(result);}catch{fail('SCAN_FAILED');}}
  // ClamAV's aggregate age flag rejects the intentionally old main.cvd when
  // individual DB paths are passed. Verify the signed daily DB's build time,
  // never filesystem mtime, while retaining all three official DBs for scanning.
  const signatureInfo=await execute('sigtool',[`--info=${databaseFiles[1]}`]);
  const daily=validateDailySignatureInfo(signatureInfo);
  for(const [name,sign] of Object.entries(detached)){
    const info=name==='daily.cvd'?signatureInfo:await execute('sigtool',[`--info=${path.join(database,name)}`]);
    const v=info.stdout.match(/^Version: (\d+)$/m)?.[1];
    if(info.exitCode!==0||info.signal||info.stderr||!/^Verification OK\.$/m.test(info.stdout)||sign!==name.replace('.cvd',`-${v}.cvd.sign`))fail('SCAN_FAILED');
  }
  const version = await execute('clamscan',['--version',`--database=${databaseFiles[1]}`]);
  const engine = version.stdout.match(/^ClamAV (\d+\.\d+\.\d+)(?:\/[^\r\n]*)?\r?\n?$/)?.[1];
  if (version.exitCode !== 0 || !engine) fail('SCAN_FAILED');
  const result = await execute('clamscan',[
    ...databaseFiles.map(f=>`--database=${f}`), '--official-db-only=yes',
    '--alert-exceeds-max=yes','--alert-encrypted=yes','--alert-macros=yes',
    '--max-filesize=10M','--max-scansize=32M','--max-files=1000','--max-recursion=12',
    '--bytecode-unsigned=no','--follow-file-symlinks=0',`--tempdir=${job}`,path.join(job,'input.bin')
  ],{timeoutMs:120000,maxOutput:128*1024});
  const after = await Promise.all(databaseFiles.map(fileHash));
  const detachedAfter=await Promise.all(detachedFiles.map(fileHash));
  if (before.some((h,i)=>h!==after[i])||detachedBefore.some((h,i)=>h!==detachedAfter[i])) fail('SCAN_FAILED');
  await verifyDocumentRuntime(runtime);
  const status = classifyMalwareScan(result);
  return {status, engine:`ClamAV ${engine}`, signatures:databaseFiles.map((f,i)=>({file:path.basename(f),sha256:before[i]})), daily, maxDatabaseAgeDays:3, observedAt:new Date().toISOString()};
}

export function validateExtraction(value, {documentId, revisionId, sourceSha256}) {
  if (!value || value.schemaVersion!==1 || !(value.format==='pdf'?/^poppler-pdftotext@\d+\.\d+\.\d+$/.test(value.parser):value.parser==='kordoc@4.13.1') || !['pdf','hwpx','hwp'].includes(value.format) || !['page','section'].includes(value.pageMode) || !Array.isArray(value.segments) || value.segments.length>20000 || !Number.isSafeInteger(value.warningCount) || value.warningCount<0 || typeof value.needsOcr!=='boolean' || value.pageCount!==null && (!Number.isSafeInteger(value.pageCount)||value.pageCount<1||value.pageCount>10000) || ![documentId,revisionId,sourceSha256].every(hash)) fail('EXTRACTION_FAILED');
  let chars=0; const paths=new Set();
  const segments=value.segments.map(s=>{
    if (!s || typeof s.text!=='string' || !s.text.trim() || typeof s.blockPath!=='string' || s.blockPath.length>1000 || !/^blocks\.\d+(?:\.(?:text|table|caption|cells|blocks|children|\d+))*$/.test(s.blockPath) || paths.has(s.blockPath) || s.pageNumber!==null&&(!Number.isSafeInteger(s.pageNumber)||s.pageNumber<1||value.pageCount!==null&&s.pageNumber>value.pageCount)) fail('EXTRACTION_FAILED');
    paths.add(s.blockPath); chars+=s.text.length; if(chars>2*1024*1024) fail('EXTRACTION_FAILED');
    const textHash=sha(s.text), id=sha(JSON.stringify([documentId,revisionId,sourceSha256,s.blockPath,textHash]));
    return {id,text:s.text,textHash,source:{documentId,revisionId,sha256:sourceSha256,blockPath:s.blockPath,page:value.pageMode==='page'?s.pageNumber:null,section:value.pageMode==='section'?s.pageNumber:null},start:0,end:s.text.length,offsetUnit:'UTF16'};
  });
  return {schemaVersion:1,parser:value.parser,format:value.format,pageMode:value.pageMode,pageCount:value.pageCount,
    warningCount:value.warningCount,needsOcr:value.needsOcr,segments,
    status:!segments.length||value.needsOcr||value.warningCount?'REVIEW_REQUIRED':'EXTRACTED_UNREVIEWED',
    analysisReady:false,dlp:'NOT_RUN',externalAITransfer:false};
}

export function pdfTextExtraction(text, pageCount, version) {
  if(typeof text!=='string'||!Number.isInteger(pageCount)||pageCount<1||pageCount>10000||!/^\d+\.\d+\.\d+$/.test(version)) fail('EXTRACTION_FAILED');
  const pages=text.split('\f');if(pages.at(-1)==='')pages.pop();
  if(pages.length!==pageCount) fail('PDF_PAGE_COUNT_MISMATCH');
  const needsOcr=pages.some(p=>p.trim().length<20||(p.match(/[\uFFFD\uE000-\uF8FF]/g)?.length??0)/Math.max(1,p.length)>.02);
  return {schemaVersion:1,parser:`poppler-pdftotext@${version}`,format:'pdf',pageMode:'page',pageCount,warningCount:0,needsOcr,
    segments:pages.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:i+1})).filter(s=>s.text.trim())};
}
async function extractPdf(job,runtime) {
  runtime=await resolvePdfRuntime(runtime);
  const execute=async(name,args)=>{await verifyDocumentRuntime(runtime);return runDocumentCommand({job,...runtimeInvocation(runtime,name,args)});};
  const v=await execute('pdftotext',['-v']);const version=v.stderr.match(/^pdftotext version (\d+\.\d+\.\d+)\n/)?.[1];
  if(v.exitCode!==0||!version)fail('PDF_RUNTIME_FAILED');
  const info=await execute('pdfinfo',['input.bin']);
  const pageCount=Number(info.stdout.match(/^Pages:\s+(\d+)\s*$/m)?.[1]);
  if(info.exitCode!==0||!Number.isSafeInteger(pageCount)||pageCount<1||pageCount>10000)fail('PDF_INFO_FAILED');
  const r=await execute('pdftotext',['-layout','-enc','UTF-8','input.bin','-']);
  if(r.exitCode!==0)fail('PDF_TEXT_FAILED');
  const extracted=pdfTextExtraction(r.stdout,pageCount,version);
  // Exit-zero diagnostics can indicate imperfect fonts/structure. Preserve that
  // uncertainty as REVIEW_REQUIRED, never silently discard or publish raw stderr.
  extracted.warningCount=[info.stderr,r.stderr].flatMap(s=>s.split(/\r?\n/)).filter(s=>s.trim()).length;
  return extracted;
}

// Trusted operator CLI only. No public route, no caller-supplied scanner adapters,
// no source promotion. Original quarantine remains immutable. Same-UID hostile
// runtime/manifest replacement requires dedicated production UID/container gates.
export async function processQuarantinedRun(options={}) {
 const {run,documentId,cwd=process.cwd()}=options;
 if(typeof run!=='string'||!/^run-[A-Za-z0-9_-]{1,32}$/.test(run)||!path.isAbsolute(cwd)||documentId!==undefined&&!hash(documentId))fail('INVALID_INPUT');
 if(options.documentSource!==undefined&&!isPostgresDocumentSource(options.documentSource))fail('INVALID_INPUT');
 const {withDocumentGenerationLock}=await import('../document-generation-lock.mjs');
 const ownership={output:null,finished:false,failure:null};
 try{return await withDocumentGenerationLock(cwd,async()=>{
   try{const result=await processQuarantinedRunLocked(options,ownership);ownership.finished=true;return result;}
   catch(e){ownership.failure=e;throw e;}
 });}
 catch(e){
   if(ownership.output)try{await rm(ownership.output,{recursive:true,force:true});}catch{fail('CLEANUP_FAILED');}
   // The lock helper's finally can replace the inner error. Preserve that
   // cleanup uncertainty even when processing itself had already failed.
   if(ownership.finished||ownership.failure&&e!==ownership.failure)fail('CLEANUP_FAILED');throw e;
 }
}
async function processQuarantinedRunLocked({run, documentId, cwd=process.cwd(),documentSource:source},ownership) {
  if (typeof run!=='string'||!/^run-[A-Za-z0-9_-]{1,32}$/.test(run)||!path.isAbsolute(cwd)||documentId!==undefined&&!hash(documentId)) fail('INVALID_INPUT');
  const sourcePath=path.join(cwd,'.runtime/live/ingestion.json'), root=path.join(cwd,'.runtime/private-documents'), directory=path.join(root,run);
  let output;
  try {
    await privateDirectory(root); await privateDirectory(directory);
    const manifestBefore=await readPrivateDocument(path.join(directory,'manifest.json'),128*1024),{discovery,receipt}=JSON.parse(manifestBefore);
    const sourceBefore=source?await source.read(receipt?.tenderId):await readPrivateDocument(sourcePath,64*1024*1024);
    const record=source?sourceBefore.record:selectDocumentRecord(JSON.parse(sourceBefore),receipt?.tenderId);
    if(receipt.revisionId!==sha(record.id+record.payloadHash)||receipt.payloadHash!==record.payloadHash||discovery?.tenderId!==record.id||discovery.revisionId!==receipt.revisionId||discovery.payloadHash!==record.payloadHash||!Array.isArray(discovery.documents)||discovery.documents.length>11||!Array.isArray(receipt.results)||receipt.results.length>3) fail('STATE_INVALID');
    const successful=receipt.results.filter(x=>x.status==='QUARANTINED'&&(documentId===undefined||x.documentId===documentId)), ids=new Set();
    if(!successful.length) fail('INVALID_INPUT');
    for(const d of successful) {
      if(!hash(d.documentId)||ids.has(d.documentId)||d.blob!==`${d.documentId}.bin`||!hash(d.sha256)||!Number.isSafeInteger(d.size)||d.size<8||d.size>10*1024*1024||!DOCUMENT_FIELDS.includes(d.field)) fail('STATE_INVALID');
      ids.add(d.documentId);const matches=discovery.documents.filter(x=>x.id===d.documentId&&x.field===d.field);
      if(matches.length!==1||sha(JSON.stringify([record.id,record.payloadHash,validateDocumentUrl(matches[0].url,record)]))!==d.documentId) fail('STATE_INVALID');
    }
    const outRoot=path.join(cwd,'.runtime/private-document-analysis'); await mkdir(outRoot,{recursive:true,mode:0o700});await privateDirectory(outRoot);
    output=await mkdtemp(path.join(outRoot,'run-'));ownership.output=output; const results=[];let runtime;
    for(const d of successful) {
      if(source)await source.check(sourceBefore);
      const job=path.join(output,d.documentId);await mkdir(job,{mode:0o700});
      const bytes=await readPrivateDocument(path.join(directory,d.blob));if(bytes.length!==d.size||sha(bytes)!==d.sha256) fail('STATE_INVALID');
      await writeFile(path.join(job,'input.bin'),bytes,{flag:'wx',mode:0o600});
      let scan={status:'NOT_RUN'}, extracted;
      try {
        runtime??=await resolveDocumentRuntime({cwd});
        scan=await scanDocument({job,signatures:path.join(cwd,'.runtime/document-scanner/signatures'),runtime});
        if(scan.status!=='NO_THREATS_DETECTED') fail(scan.status==='BLOCKED'?'SCAN_BLOCKED':'SCAN_FAILED');
        if(sha(await readPrivateDocument(path.join(job,'input.bin')))!==d.sha256) fail('STATE_INVALID');
        let parsed;
        if(bytes.subarray(0,5).equals(Buffer.from('%PDF-'))) parsed=await extractPdf(job,runtime);
        else {
          const r=await runDocumentCommand({job,executable:await realpath(process.execPath),args:['--max-old-space-size=384',path.join(worker,'extract.mjs')],readPaths:[worker]});
          if(r.exitCode!==0||r.stderr) fail('EXTRACTION_FAILED');parsed=JSON.parse(r.stdout);
        }
        extracted=validateExtraction(parsed,{documentId:d.documentId,revisionId:receipt.revisionId,sourceSha256:d.sha256});
        await verifyDocumentRuntime(runtime);
        if(sha(await readPrivateDocument(path.join(job,'input.bin')))!==d.sha256) fail('STATE_INVALID');
        // Store only the derived private text outside the child's writable job.
        // The raw working copy and scanner/parser scratch are removed below.
        const serialized=JSON.stringify(extracted),extractionSha256=sha(serialized);
        await writeFile(path.join(output,`${d.documentId}.json`),serialized,{flag:'wx',mode:0o600});
        results.push({documentId:d.documentId,sha256:d.sha256,extractionSha256,scan,status:extracted.status,format:extracted.format,pageMode:extracted.pageMode,pageCount:extracted.pageCount,segments:extracted.segments.length,warningCount:extracted.warningCount,needsOcr:extracted.needsOcr,analysisReady:false});
      } catch(e) {results.push({documentId:d.documentId,sha256:d.sha256,scan,status:'FAILED',code:CODES.has(e.code)?e.code:'EXTRACTION_FAILED',analysisReady:false});}
      finally {try{await rm(job,{recursive:true,force:true});}catch{fail('CLEANUP_FAILED');}}
      if(sha(await readPrivateDocument(path.join(directory,d.blob)))!==d.sha256) fail('STATE_INVALID');
    }
    if(!source&&!(await readPrivateDocument(sourcePath,64*1024*1024)).equals(sourceBefore)||!(await readPrivateDocument(path.join(directory,'manifest.json'),128*1024)).equals(manifestBefore)) fail('SOURCE_CHANGED');
    const report={schemaVersion:2,observedAt:new Date().toISOString(),tenderId:record.id,revisionId:receipt.revisionId,
      sourceIntegrity:{...(source?sourceBefore.integrity:{sha256:sha(sourceBefore)}),unchanged:true},quarantineRun:run,processingRun:path.basename(output),
      discovered:discovery.documents.length,processed:successful.length,notProcessed:discovery.documents.length-successful.length,results,
      isolation:runtime?.isolation??'NOT_RUN',productionIsolation:'NOT_VERIFIED',analysisReady:false,externalAITransfer:false};
    const publish=()=>writeFile(path.join(output,'receipt.json'),JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
    if(source)await source.publish(sourceBefore,publish);else await publish();return report;
  } catch(e) {
    if(output)try{await rm(output,{recursive:true,force:true});ownership.output=null;}catch{fail('CLEANUP_FAILED');}
    throw new ProcessingError(CODES.has(e.code)?e.code:'STATE_INVALID');
  }
}
