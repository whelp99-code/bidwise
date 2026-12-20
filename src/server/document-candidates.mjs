import {createHash} from 'node:crypto';
import path from 'node:path';
import {lstat,realpath,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {detectPromptInjection} from './ai-analysis.mjs';
import {readPrivateDocument,validateExtraction} from './ingestion/document-processing.mjs';
import {selectDocumentRecord,validateDocumentUrl,DOCUMENT_FIELDS} from './ingestion/tender-documents.mjs';
import {isPostgresDocumentSource} from './db/postgres-document-source.mjs';
import {withDocumentGenerationLock} from './document-generation-lock.mjs';
import {isWorkerInspectionSource} from './document-inspection-source.mjs';

export const DOCUMENT_SCREENING_POLICY='document-candidates-v1';
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const CODES=new Set(['INVALID_INPUT','SOURCE_CHANGED','STATE_INVALID','EXTRACTION_CHANGED','SCAN_STALE','STORE_UNSAFE','CLEANUP_FAILED']);
for(const code of ['DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','SOURCE_CONFLICT','SYNC_BUSY'])CODES.add(code);
export class CandidateError extends Error{constructor(code){super(CODES.has(code)?code:'STATE_INVALID');this.code=this.message;}}
const fail=code=>{throw new CandidateError(code);};
const normal=v=>v.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,'').replace(/\p{Pd}/gu,'-');
const credential=n=>/(?:service.?key|api.?key|password|secret|token|인증키|비밀번호)\s*[:=：]|(?:bearer\s+|sk-)[a-z0-9_-]{12,}|[a-z0-9+/_=-]{40,}/i.test(n);
export function documentSequenceHasCredential(texts){
 let joined='',spaced='',composedJoined='',composedSpaced='';
 for(const text of texts){
  // Collapsing whitespace preserves every existing credential match (and catches
  // service<multiple spaces>key just like the previous joined/spaced passes).
  const part=normal(text).replace(/\s+/gu,' ');if(credential(part))return true;
  // The complete part was checked once above. Only a bounded prefix can complete
  // a match started in the preceding suffix: after whitespace collapse every
  // detector has a triggering witness shorter than128 UTF16 units. Do not scan
  // or copy a multi-megabyte normalized part twice more for boundary checks.
  const prefix=part.slice(0,128);
  joined=(joined+prefix).replace(/\s+/gu,' ');spaced=(spaced+' '+prefix).replace(/\s+/gu,' ');
  if(credential(joined)||credential(spaced))return true;
  // Preserve the actual part suffix, not the truncated boundary-check prefix.
  // Collapse the combined carry first so arbitrarily many whitespace-only
  // fragments cannot evict an unfinished label such as password...:.
  if(part.length>=128){joined=part.slice(-128);spaced=joined;}
  else{joined=joined.slice(-128);spaced=spaced.slice(-128);}
  // Add, never replace, composition-aware detection. After invisible format
  // removal, Jamo/surrogate fragments may compose into a credential label.
  // Conversely an accent may shorten an ASCII token run after NFKC; the
  // historical path above must retain that earlier positive detection.
  const composed=part.normalize('NFKC');if(composed!==part&&credential(composed))return true;
  const composedPrefix=composed.slice(0,128);
  composedJoined=(composedJoined+composedPrefix).normalize('NFKC').replace(/\s+/gu,' ');
  composedSpaced=(composedSpaced+' '+composedPrefix).normalize('NFKC').replace(/\s+/gu,' ');
  if(credential(composedJoined)||credential(composedSpaced))return true;
  if(composed.length>=128){composedJoined=composed.slice(-128);composedSpaced=composedJoined;}
  else{composedJoined=composedJoined.slice(-128);composedSpaced=composedSpaced.slice(-128);}
 }return false;
}

// Conservative screening, NOT anonymization certification or publication approval.
// Keep exact source text/offsets for accepted lines; never fabricate citations to
// rewritten/masked text. Rejected text is absent even from aggregate receipts.
export function documentTextRisks(text){
 if(typeof text!=='string'||text.length>2*1024*1024)fail('INVALID_INPUT');
 if(text.length>2000)return ['OVERSIZE_INPUT'];
 const n=normal(text);if(n.length>2000)return ['OVERSIZE_NORMALIZED_INPUT'];
 const compact=n.replace(/\s+/gu,'');const reasons=[];
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\uFFFD]/.test(text))reasons.push('CONTROL_OR_ENCODING');
 // Screening rather than RFC mailbox validation: any @ (including a fragmented
 // address) is enough to exclude the line. Linear search avoids backtracking.
 if(compact.includes('@'))reasons.push('EMAIL');
 if(/(?:\+82|\b0(?:10|1[16789]|2|[3-6]\d|70|80))[\s.-]*\d{3,4}[\s.-]*\d{4}\b/.test(n)||/(?:\d[\s.-]*){10,13}/.test(n))reasons.push('IDENTIFIER_OR_PHONE');
 if(credential(n))reasons.push('CREDENTIAL');
 if(/주민\s*등록|사업자\s*등록\s*번호|계좌|여권|성명|담당자|연락처|이메일|전자우편|휴대전화|팩스|주소/.test(n))reasons.push('PERSONAL_FIELD');
 if(detectPromptInjection(n.replace(/\s+/gu,' ')).detected||detectPromptInjection(compact).detected||/(?:ignore|disregard)(?:all|any|previous|prior)?instructions?|systemprompt|developermessage|이전지시|시스템프롬프트|지시(?:를|사항을)?무시/i.test(compact)||/<\s*\/?[a-z][^>]*>/i.test(n))reasons.push('UNTRUSTED_INSTRUCTION_OR_LINK');
 return [...new Set(reasons)];
}

// Shared pre-budget screening: chunking must not restart risk detection at a
// chunk boundary or silently weaken the existing candidate policy.
export function screenDocumentLines({extraction,documentId,revisionId,sourceSha256,extractionSha256}){
 if(!hash(extractionSha256)||!extraction||!Array.isArray(extraction.segments))fail('INVALID_INPUT');
 if(sha(JSON.stringify(extraction))!==extractionSha256)fail('EXTRACTION_CHANGED');
 // Reconstruct through the parser-result validator, then compare every generated
 // hash, source locator and flag. A caller cannot relabel coordinates or DLP state.
 const rebuilt=validateExtraction({schemaVersion:extraction.schemaVersion,parser:extraction.parser,format:extraction.format,pageMode:extraction.pageMode,pageCount:extraction.pageCount,warningCount:extraction.warningCount,needsOcr:extraction.needsOcr,
   segments:extraction.segments.map(s=>({text:s.text,blockPath:s.source?.blockPath,pageNumber:extraction.pageMode==='page'?s.source?.page:s.source?.section}))}, {documentId,revisionId,sourceSha256});
 if(JSON.stringify(rebuilt)!==JSON.stringify(extraction))fail('STATE_INVALID');
 const lines=[];for(const s of extraction.segments){let start=0;for(const part of s.text.split(/\n/)){const text=part.endsWith('\r')?part.slice(0,-1):part;if(text.trim())lines.push({text,start,end:start+text.length,segment:s});start+=part.length+1;}}
 if(lines.length>100000)fail('STATE_INVALID');
 const risks=lines.map(l=>new Set(documentTextRisks(l.text)));
 // Credential fragments have no reliable line count or end-of-value boundary.
 // Scan all text (not 256-character prefixes/four-line windows). Once found,
 // conservatively taint the entire extraction instead of exposing an arbitrary
 // suffix. This is credential screening, not semantic privacy certification.
 if(documentSequenceHasCredential(lines.map(l=>l.text))){for(const risk of risks)risk.add('CREDENTIAL');}
 // Catch credentials/contact values split over adjacent line/IR boundaries.
 // Two forms preserve or join whitespace; block both contributing lines.
 for(let i=1;i<lines.length;i++)for(let width=2;width<=Math.min(4,i+1);width++){
  const start=i-width+1,parts=lines.slice(start,i+1).map((l,j)=>j===0?l.text.slice(-256):l.text.slice(0,256));
  const joined=[...documentTextRisks(parts.join(' ')),...documentTextRisks(parts.join(''))];
  for(const reason of joined)for(let j=start;j<=i;j++)risks[j].add(reason);
 }
 return {lines,risks};
}
export function documentCandidate(line,{documentId,revisionId,sourceSha256,extractionSha256}){
 const quoteHash=sha(line.text),source=line.segment;
 return {id:sha(JSON.stringify([documentId,revisionId,extractionSha256,source.id,line.start,line.end,quoteHash])),text:line.text,quoteHash,
  citation:{documentId,revisionId,sourceSha256,extractionSha256,segmentId:source.id,segmentTextHash:source.textHash,blockPath:source.source.blockPath,page:source.source.page,section:source.source.section,start:line.start,end:line.end,offsetUnit:'UTF16'}};
}
export function screenDocumentExtraction(options){
 const {extraction,documentId,revisionId,sourceSha256,extractionSha256}=options,{lines,risks}=screenDocumentLines(options);
 const reasons={},candidates=[];let excluded=0,limited=0,bytes=0;
 lines.forEach((line,i)=>{
  if(risks[i].size){excluded++;for(const r of risks[i])reasons[r]=(reasons[r]??0)+1;return;}
  const size=Buffer.byteLength(line.text);
  if(line.text.length>2000||candidates.length>=128||bytes+size>65536){limited++;return;}
  bytes+=size;candidates.push(documentCandidate(line,options));
 });
 return {schemaVersion:1,policyVersion:DOCUMENT_SCREENING_POLICY,documentId,revisionId,sourceSha256,extractionSha256,
  status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',
  parserWarnings:extraction.warningCount,needsOcr:extraction.needsOcr,coverage:{sourceSegments:extraction.segments.length,sourceLines:lines.length,candidateLines:candidates.length,excludedLines:excluded,limitedLines:limited,reasons},candidates};
}
async function privateDir(dir){const s=await lstat(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||await realpath(dir)!==dir)fail('STORE_UNSAFE');}

// Explicit local operator persistence only. Web review recomputes privately through
// inspect mode; no candidate is approved or supplied to an external AI provider.
export async function prepareDocumentCandidates(options={}){
 if(options.documentSource===undefined)return processCandidates(options,true);
 if(!isPostgresDocumentSource(options.documentSource)||!path.isAbsolute(options.cwd??process.cwd()))fail('INVALID_INPUT');
 const ownership={output:null,finished:false,failure:null};
 try{return await withDocumentGenerationLock(options.cwd??process.cwd(),async()=>{
  try{const result=await processCandidates(options,true,false,false,false,ownership);ownership.finished=true;return result;}
  catch(e){ownership.failure=e;throw e;}
 });}catch(e){
  if(ownership.output)try{await rm(ownership.output,{recursive:true,force:true});}catch{fail('CLEANUP_FAILED');}
  if(ownership.finished||ownership.failure&&e!==ownership.failure)fail('CLEANUP_FAILED');
  throw new CandidateError(e.code);
 }
}
// Read-only recomputation for the authenticated review boundary. Never publishes
// candidates, updates receipts, or trusts previously generated candidate files.
export const inspectDocumentCandidates=options=>processCandidates(options,false);
// Read-only server operation. Never replaces or persists v1 UI candidates.
export const inspectDocumentChunks=options=>processCandidates(options,false,true);
export const inspectDocumentRedaction=options=>processCandidates(options,false,false,true);
export const inspectDocumentOriginals=options=>processCandidates(options,false,false,false,true);
async function processCandidates({processingRun,cwd=process.cwd(),now=new Date(),documentId=null,redactionEdits=[],spanOffset=0,documentSource},persist,chunked=false,redacted=false,originals=false,ownership){
 if(documentSource!==undefined&&!isPostgresDocumentSource(documentSource)&&!(persist===false&&isWorkerInspectionSource(documentSource)))fail('INVALID_INPUT');
 if(documentId!==null&&!hash(documentId))fail('INVALID_INPUT');
 if(typeof processingRun!=='string'||!/^run-[A-Za-z0-9_-]{1,32}$/.test(processingRun)||!path.isAbsolute(cwd)||!(now instanceof Date)||!Number.isFinite(+now))fail('INVALID_INPUT');
 const root=path.join(cwd,'.runtime/private-document-analysis'),directory=path.join(root,processingRun),sourcePath=path.join(cwd,'.runtime/live/ingestion.json');let output;
 try{
  await privateDir(root);await privateDir(directory);
  const receiptBytes=await readPrivateDocument(path.join(directory,'receipt.json'),128*1024),receipt=JSON.parse(receiptBytes);
  if(receipt.schemaVersion!==2||receipt.processingRun!==processingRun||!instant(receipt.observedAt)||Date.parse(receipt.observedAt)>+now||+now-Date.parse(receipt.observedAt)>86400000||!Array.isArray(receipt.results)||receipt.results.length<1||receipt.results.length>3||receipt.analysisReady!==false||receipt.externalAITransfer!==false||!/^run-[A-Za-z0-9_-]{1,32}$/.test(receipt.quarantineRun))fail('STATE_INVALID');
  // A PG processing receipt never silently falls back to the legacy JSON file.
  if(!documentSource&&receipt.sourceIntegrity?.kind==='POSTGRESQL')fail('STATE_INVALID');
  const source=documentSource?await documentSource.read(receipt.tenderId):await readPrivateDocument(sourcePath,64*1024*1024);
  const record=documentSource?source.record:selectDocumentRecord(JSON.parse(source),receipt.tenderId);
  if(documentSource){
   const p=receipt.sourceIntegrity,uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
   if(!p||Object.keys(p).sort().join(',')!=='actorId,kind,organizationId,revisionId,sha256,sourceRecordId,unchanged'||p.kind!=='POSTGRESQL'||p.unchanged!==true||!uuid(p.actorId)||!uuid(p.organizationId)||![p.revisionId,p.sourceRecordId,p.sha256].every(hash))fail('STATE_INVALID');
   if(p.organizationId!==source.integrity.organizationId)fail('NOT_FOUND');
   if(p.revisionId!==source.integrity.revisionId||p.sourceRecordId!==source.integrity.sourceRecordId)fail('SOURCE_CHANGED');
   // Processing and review actors may differ. The old actor-dependent SHA is
   // provenance, not the current reviewer's permission/freshness assertion.
  }
  if(receipt.revisionId!==sha(record.id+record.payloadHash))fail('SOURCE_CHANGED');
  const qroot=path.join(cwd,'.runtime/private-documents'),qdir=path.join(qroot,receipt.quarantineRun);await privateDir(qroot);await privateDir(qdir);
  const manifestBytes=await readPrivateDocument(path.join(qdir,'manifest.json'),128*1024),manifest=JSON.parse(manifestBytes);
  if(manifest.discovery?.tenderId!==record.id||manifest.discovery.revisionId!==receipt.revisionId||manifest.discovery.payloadHash!==record.payloadHash||!Array.isArray(manifest.discovery.documents)||manifest.discovery.documents.length>11||!Array.isArray(manifest.receipt?.results))fail('STATE_INVALID');
  if(persist){const outRoot=path.join(cwd,'.runtime/private-document-candidates');await mkdir(outRoot,{recursive:true,mode:0o700});await privateDir(outRoot);output=await mkdtemp(path.join(outRoot,'run-'));if(ownership)ownership.output=output;}
  const results=[],seen=new Set(),checks=[],documents=[];
  for(const r of receipt.results){
   if(documentSource)await documentSource.check(source);
   if(!hash(r.documentId)||seen.has(r.documentId))fail('STATE_INVALID');seen.add(r.documentId);
   if(documentId!==null&&r.documentId!==documentId)continue;
   if(r.status==='FAILED'){results.push({documentId:r.documentId,status:'SOURCE_PROCESSING_FAILED'});continue;}
   if(!['EXTRACTED_UNREVIEWED','REVIEW_REQUIRED'].includes(r.status)||!hash(r.sha256)||!hash(r.extractionSha256)||r.scan?.status!=='NO_THREATS_DETECTED'||!instant(r.scan.observedAt)||Date.parse(r.scan.observedAt)>Date.parse(receipt.observedAt)||!instant(r.scan.daily?.builtAt)||Date.parse(r.scan.daily.builtAt)>+now+300000||+now-Date.parse(r.scan.daily.builtAt)>3*86400000)fail('SCAN_STALE');
   const q=manifest.receipt.results.filter(x=>x.documentId===r.documentId),d=manifest.discovery.documents.filter(x=>x.id===r.documentId);
   if(q.length!==1||d.length!==1||q[0].status!=='QUARANTINED'||q[0].sha256!==r.sha256||q[0].blob!==r.documentId+'.bin'||!DOCUMENT_FIELDS.includes(d[0].field)||q[0].field!==d[0].field||sha(JSON.stringify([record.id,record.payloadHash,validateDocumentUrl(d[0].url,record)]))!==r.documentId)fail('STATE_INVALID');
   const blobPath=path.join(qdir,q[0].blob),extractionPath=path.join(directory,r.documentId+'.json'),blob=await readPrivateDocument(blobPath),data=await readPrivateDocument(extractionPath,16*1024*1024);
   if(sha(blob)!==r.sha256||blob.length!==q[0].size||sha(data)!==r.extractionSha256)fail('EXTRACTION_CHANGED');
   const extraction=JSON.parse(data);
   if(r.status!==extraction.status||r.segments!==extraction.segments?.length||r.format!==extraction.format||r.pageMode!==extraction.pageMode||r.pageCount!==extraction.pageCount||r.warningCount!==extraction.warningCount||r.needsOcr!==extraction.needsOcr)fail('STATE_INVALID');
   const screen=originals?options=>(import('./document-originals.mjs').then(m=>m.buildDocumentOriginalPage(options,spanOffset))):redacted?options=>(import('./document-redaction.mjs').then(m=>m.buildDocumentRedaction(options,redactionEdits))):chunked?(await import('./document-chunks.mjs')).buildDocumentChunks:screenDocumentExtraction;
   const screened=await screen({extraction,documentId:r.documentId,revisionId:receipt.revisionId,sourceSha256:r.sha256,extractionSha256:r.extractionSha256}),serialized=JSON.stringify(screened);
   if(persist)await writeFile(path.join(output,r.documentId+'.json'),serialized,{flag:'wx',mode:0o600});else documents.push(screened);
   checks.push({blobPath,extractionPath,rawHash:r.sha256,extractionHash:r.extractionSha256});
   results.push({documentId:r.documentId,status:screened.status,candidateSha256:sha(serialized),coverage:screened.coverage,parserWarnings:screened.parserWarnings,needsOcr:screened.needsOcr});
  }
  const verifyInputs=async()=>{
   for(const c of checks)if(sha(await readPrivateDocument(c.blobPath))!==c.rawHash||sha(await readPrivateDocument(c.extractionPath,16*1024*1024))!==c.extractionHash)fail('EXTRACTION_CHANGED');
   if(!documentSource&&!(await readPrivateDocument(sourcePath,64*1024*1024)).equals(source)||!(await readPrivateDocument(path.join(directory,'receipt.json'),128*1024)).equals(receiptBytes)||!(await readPrivateDocument(path.join(qdir,'manifest.json'),128*1024)).equals(manifestBytes))fail('SOURCE_CHANGED');
  };await verifyInputs();
  if(documentId!==null&&!seen.has(documentId))fail('INVALID_INPUT');
  const report={schemaVersion:1,policyVersion:originals?'document-original-review-v1':redacted?'document-redaction-v1':chunked?'document-chunks-v1':DOCUMENT_SCREENING_POLICY,observedAt:now.toISOString(),tenderId:record.id,revisionId:receipt.revisionId,payloadHash:record.payloadHash,processingRun,candidateRun:persist?path.basename(output):null,processingReceiptSha256:sha(receiptBytes),results,sourceIntegrity:{...(documentSource?source.integrity:{sha256:sha(source)}),unchanged:true},status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false};
  if(isWorkerInspectionSource(documentSource))report.inspectionProof={quarantineRun:receipt.quarantineRun,manifestSha256:sha(manifestBytes)};
  const publish=async()=>{
   // PostgreSQL row-lock acquisition can await a concurrent writer. Re-read
   // private inputs after that wait too, not just before entering publication.
   if(documentSource)await verifyInputs();
   if(persist)await writeFile(path.join(output,'receipt.json'),JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
  };
  if(documentSource)await documentSource.publish(source,publish);else await publish();
  return persist?report:{...report,documents};
 }catch(e){if(output)try{await rm(output,{recursive:true,force:true});if(ownership)ownership.output=null;}catch{fail('CLEANUP_FAILED');}throw new CandidateError(e.code);}
}
