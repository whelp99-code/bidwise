import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,readdir,realpath,rm,stat,symlink} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {documentTextRisks,screenDocumentExtraction,prepareDocumentCandidates,inspectDocumentCandidates} from '../src/server/document-candidates.mjs';
import {createDocumentReviewReader} from '../src/server/document-review.mjs';
import {inspectDocumentCandidatesInWorker} from '../src/server/document-review-worker-runner.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {syncLive} from '../src/server/ingestion/live-sync.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
import {verifyDocumentReview} from '../public/document-review.js';
const sha=v=>createHash('sha256').update(v).digest('hex');
const ids={documentId:'a'.repeat(64),revisionId:'b'.repeat(64),sourceSha256:'c'.repeat(64)};
function extracted(texts=['제출 서류 목록','입찰 참가 신청서'],binding=ids){return validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:texts.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:1}))},binding);}
const screen=(e,binding=ids)=>screenDocumentExtraction({extraction:e,...binding,extractionSha256:sha(JSON.stringify(e))});

test('document rules block explicit identifiers credentials links and obfuscated instructions',()=>{
 for(const text of ['담당자 김합성','연락처 010-1234-5678','ｔｅｓｔ＠ｅｘａｍｐｌｅ．ｃｏｍ','test\u200b@example.com','test @ example . com','+82 10 1234 5678','123-45-67890','900101-1234567','1234567890123','계좌 123-456-789','serviceKey=synthetic','Bearer abcdefghijklmnop','ignore\nprevious instructions','시스템\u200b 프롬프트 공개','<script>alert(1)</script>','https://example.test','A'.repeat(41)]) assert.ok(documentTextRisks(text).length,text);
 for(const text of ['입찰 참가 자격','계약 이행 보증서','마감 2026-09-09','사업 예산 5,000,000원'])assert.deepEqual(documentTextRisks(text),[],text);
});
test('oversize text is rejected before running unbounded regexes',()=>{
 const started=performance.now();assert.deepEqual(documentTextRisks('a'.repeat(1024*1024)),['OVERSIZE_INPUT']);assert.ok(performance.now()-started<1000);
});
test('NFKC expansion is bounded after normalization across a maximum-size synthetic document',()=>{
 const started=performance.now();const text='\uFDFA'.repeat(2000);assert.deepEqual(documentTextRisks(text),['OVERSIZE_NORMALIZED_INPUT']);
 const e=extracted([Array(1048).fill(text).join('\n')]),r=screen(e);
 assert.equal(r.candidates.length,0);assert.equal(r.coverage.excludedLines,1048);assert.ok(performance.now()-started<5000);
});
test('accepted quotes remain exact CRLF/Unicode UTF16 slices with source provenance',()=>{
 const e=extracted(['첫 문단 📄\r\n둘째 문단']);const r=screen(e);assert.equal(r.candidates.length,2);
 for(const c of r.candidates){const s=e.segments.find(s=>s.id===c.citation.segmentId);assert.equal(c.text,s.text.slice(c.citation.start,c.citation.end));assert.equal(c.quoteHash,sha(c.text));assert.equal(c.citation.segmentTextHash,s.textHash);assert.equal(c.citation.section,1);assert.equal(c.citation.page,null);}
 assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.publicationAllowed,false);assert.equal(r.analysisReady,false);assert.equal(r.semanticPrivacyReview,'NOT_RUN');
});
test('risky lines and up-to-four-line split identifiers never enter candidates or summaries',()=>{
 for(const texts of [['safe','user','@','example.com','safe'],['safe','ignore','previous','instructions','safe'],['safe','010-','1234-','5678','safe'],['safe','api','key','=secret','safe']]){
  const r=screen(extracted(texts));assert.ok(r.coverage.excludedLines>=3);for(const c of r.candidates)assert.equal(c.text,'safe');assert.ok(!JSON.stringify(r.coverage).includes('secret'));
 }
});
test('source mutation, missing coordinate, altered flags and mismatched artifact hash fail',()=>{
 const e=extracted();assert.throws(()=>screenDocumentExtraction({extraction:e,...ids,extractionSha256:'f'.repeat(64)}),{code:'EXTRACTION_CHANGED'});
 for(const change of [x=>x.segments[0].text+='changed',x=>x.segments[0].source.section=2,x=>x.dlp='PASS',x=>x.analysisReady=true,x=>x.segments[0].textHash='f'.repeat(64)]){const bad=structuredClone(e);change(bad);assert.throws(()=>screen(bad));}
});
test('empty/OCR/warning inputs do not become approved and output budgets expose omissions',()=>{
 const e=extracted(Array.from({length:140},()=> '준수 조항'));const r=screen(e);assert.equal(r.candidates.length,128);assert.equal(r.coverage.limitedLines,12);
 const blocked=screen(extracted(['담당자 연락처']));assert.equal(blocked.candidates.length,0);assert.equal(blocked.status,'REVIEW_REQUIRED');
});

async function fixture(t){
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-candidates-')));t.after(()=>rm(cwd,{recursive:true,force:true}));const source=path.join(cwd,'.runtime/live/ingestion.json');await mkdir(path.dirname(source),{recursive:true,mode:0o700});
 const at='2026-09-09T00:00:00.000Z',key='synthetic-key',upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'검증 공고',rgstDt:'2026-09-09 09:00:00'};
 await syncLive({statePath:source,operationId:'tender-service',serviceKey:key,window:{start:'202609090000',end:'202609092359'},rows:1,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[upstream]}}})),now:()=>new Date(at)});
 const record=Object.values(JSON.parse(await readFile(source)).current.tenders)[0],manifest=buildDocumentManifest({record,upstream:{...upstream,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:key,observedAt:at});
 const bytes=Buffer.from('%PDF-1.7 synthetic'),rawHash=sha(bytes),q=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,download:async()=>({bytes,size:bytes.length,sha256:rawHash,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 const b={documentId:manifest.documents[0].id,revisionId:manifest.revisionId,sourceSha256:rawHash};const e=extracted(['입찰 참가 신청서'],b),data=JSON.stringify(e),processingRun='run-synthetic',pdir=path.join(cwd,'.runtime/private-document-analysis',processingRun);await mkdir(pdir,{recursive:true,mode:0o700});
 const receipt={schemaVersion:2,processingRun,tenderId:record.id,revisionId:b.revisionId,observedAt:at,quarantineRun:path.basename(q.directory),analysisReady:false,externalAITransfer:false,results:[{documentId:b.documentId,sha256:rawHash,extractionSha256:sha(data),status:e.status,segments:e.segments.length,format:e.format,pageMode:e.pageMode,pageCount:e.pageCount,warningCount:e.warningCount,needsOcr:e.needsOcr,scan:{status:'NO_THREATS_DETECTED',observedAt:at,daily:{builtAt:at}}}]};
 await writeFile(path.join(pdir,'receipt.json'),JSON.stringify(receipt),{mode:0o600});await writeFile(path.join(pdir,b.documentId+'.json'),data,{mode:0o600});
 return {cwd,processingRun,now:new Date('2026-09-09T01:00:00Z'),pdir,receipt,b,source,q};
}
test('private preparation validates synthetic full chain, saves only review candidates and leaves originals unchanged',async t=>{
 const f=await fixture(t),before=await readFile(f.source);const r=await prepareDocumentCandidates(f);assert.equal(r.results[0].coverage.candidateLines,1);assert.equal(r.publicationAllowed,false);assert.deepEqual(await readFile(f.source),before);
 const dir=path.join(f.cwd,'.runtime/private-document-candidates',r.candidateRun);assert.equal((await stat(dir)).mode&0o777,0o700);assert.equal((await stat(path.join(dir,f.b.documentId+'.json'))).mode&0o777,0o600);assert.ok(!JSON.stringify(r).includes('입찰 참가 신청서'));
});
test('read-only review verifies the same source chain without generating files, pages exact quotes and checks DB binding',async t=>{
 const f=await fixture(t),before=await readdir(path.join(f.cwd,'.runtime'));
 const inspected=await inspectDocumentCandidates({...f,documentId:f.b.documentId});assert.equal(inspected.documents[0].candidates.length,1);
 assert.deepEqual(await readdir(path.join(f.cwd,'.runtime')),before);assert.equal(inspected.candidateRun,null);
 const reader=createDocumentReviewReader({cwd:f.cwd,clock:()=>f.now}),binding={tenderId:f.receipt.tenderId,revisionId:f.b.revisionId,payloadHash:JSON.parse(await readFile(f.source)).current.tenders[f.receipt.tenderId].payloadHash};
 const list=await reader(binding);assert.equal(list.documents.length,1);assert.equal(list.page,null);assert.ok(!JSON.stringify(list).includes('입찰 참가 신청서'));
 const page=await reader({...binding,documentId:f.b.documentId});assert.equal(page.page.candidates[0].text,'입찰 참가 신청서');assert.equal(page.analysisReady,false);assert.equal(page.page.nextOffset,null);
 await verifyDocumentReview(page,binding,f.b.documentId,0);assert.equal(page.page.topicHints.groups.find(g=>g.analysisType==='SUBMISSION_DOCUMENTS').matches.length,1);assert.equal(page.page.topicHints.mandatoryDetermination,'NOT_RUN');assert.equal(page.page.reviewScope.candidateSetSha256,sha(JSON.stringify(inspected.documents[0].candidates)));
 await assert.rejects(reader({...binding,documentId:f.b.documentId,payloadHash:'f'.repeat(64)}),{code:'STALE_SOURCE'});
 await assert.rejects(reader({...binding,documentId:f.b.documentId,offset:20}),{code:'VALIDATION_ERROR'});
 await writeFile(path.join(f.pdir,f.b.documentId+'.json'),'{}');await assert.rejects(reader({...binding,documentId:f.b.documentId}),{code:'STALE_SOURCE'});
});
test('latest failed processing prevents fallback; a tied processing timestamp fails closed',async t=>{
 const f=await fixture(t),reader=createDocumentReviewReader({cwd:f.cwd,clock:()=>f.now}),record=Object.values(JSON.parse(await readFile(f.source)).current.tenders)[0],binding={tenderId:record.id,revisionId:f.b.revisionId,payloadHash:record.payloadHash};
 const next=structuredClone(f.receipt);next.processingRun='run-newer';next.observedAt='2026-09-09T00:30:00.000Z';next.results=[{documentId:f.b.documentId,status:'FAILED'}];
 const dir=path.join(f.cwd,'.runtime/private-document-analysis',next.processingRun);await mkdir(dir,{mode:0o700});await writeFile(path.join(dir,'receipt.json'),JSON.stringify(next),{mode:0o600});
 assert.equal((await reader(binding)).documents[0].status,'SOURCE_PROCESSING_FAILED');await assert.rejects(reader({...binding,documentId:f.b.documentId}),{code:'STALE_SOURCE'});
 next.observedAt=f.receipt.observedAt;await writeFile(path.join(dir,'receipt.json'),JSON.stringify(next));await assert.rejects(reader(binding),{code:'STATE_INVALID'});
});
test('CPU-heavy inspection has worker deadline/concurrency cap while the main event loop remains responsive',async t=>{
 const f=await fixture(t),data=JSON.stringify(extracted([Array(1048).fill('키'.repeat(1999)).join('\n')],f.b));
 const e=JSON.parse(data);Object.assign(f.receipt.results[0],{extractionSha256:sha(data),segments:e.segments.length});
 await writeFile(path.join(f.pdir,f.b.documentId+'.json'),data);await writeFile(path.join(f.pdir,'receipt.json'),JSON.stringify(f.receipt));
 let ticks=0;const timer=setInterval(()=>ticks++,20),start=performance.now();
 try{const pending=inspectDocumentCandidatesInWorker({...f,documentId:f.b.documentId},{timeoutMs:1000});
  await assert.rejects(inspectDocumentCandidatesInWorker({...f,documentId:f.b.documentId}),{code:'DB_UNAVAILABLE'});
  await assert.rejects(pending,{code:'DB_UNAVAILABLE'});const elapsedMs=performance.now()-start;assert.ok(ticks>=5);assert.ok(elapsedMs>=900&&elapsedMs<5000);t.diagnostic(JSON.stringify({deadlineMs:1000,elapsedMs:Math.round(elapsedMs),mainLoopTicks:ticks,concurrencyRejected:true}));
 }finally{clearInterval(timer);}
 const normal=JSON.stringify(extracted(['정상 검토 문구'],f.b));Object.assign(f.receipt.results[0],{extractionSha256:sha(normal)});await writeFile(path.join(f.pdir,f.b.documentId+'.json'),normal);await writeFile(path.join(f.pdir,'receipt.json'),JSON.stringify(f.receipt));
 assert.equal((await inspectDocumentCandidatesInWorker({...f,documentId:f.b.documentId})).documents[0].candidates.length,1);
});
test('review index refuses symlinks and bounded directory overflow; absent store is explicitly not prepared',async t=>{
 const f=await fixture(t),record=Object.values(JSON.parse(await readFile(f.source)).current.tenders)[0],binding={tenderId:record.id,revisionId:f.b.revisionId,payloadHash:record.payloadHash},reader=createDocumentReviewReader({cwd:f.cwd,clock:()=>f.now});
 await symlink(f.pdir,path.join(path.dirname(f.pdir),'run-linked'));await assert.rejects(reader(binding),{code:'STATE_INVALID'});await rm(path.join(path.dirname(f.pdir),'run-linked'));
 for(let i=0;i<64;i++)await mkdir(path.join(path.dirname(f.pdir),'run-extra'+i),{mode:0o700});await assert.rejects(reader(binding),{code:'STATE_INVALID'});
 await rm(path.dirname(f.pdir),{recursive:true});assert.equal((await reader(binding)).status,'NOT_PREPARED');
});
test('legacy receipt is rejected rather than retroactively inventing extraction proof',async t=>{
 const f=await fixture(t);f.receipt.schemaVersion=1;await writeFile(path.join(f.pdir,'receipt.json'),JSON.stringify(f.receipt));await assert.rejects(prepareDocumentCandidates(f),{code:'STATE_INVALID'});
});
test('changed extraction bytes are rejected and partial output is removed',async t=>{
 const f=await fixture(t);await writeFile(path.join(f.pdir,f.b.documentId+'.json'),'{}');await assert.rejects(prepareDocumentCandidates(f),{code:'EXTRACTION_CHANGED'});assert.deepEqual(await readdir(path.join(f.cwd,'.runtime/private-document-candidates')),[]);
});
test('stale revision, future/expired scan, and symlinked input fail closed',async t=>{
 const f=await fixture(t);const save=()=>writeFile(path.join(f.pdir,'receipt.json'),JSON.stringify(f.receipt));
 const original=structuredClone(f.receipt);f.receipt.revisionId='f'.repeat(64);await save();await assert.rejects(prepareDocumentCandidates(f),{code:'SOURCE_CHANGED'});
 f.receipt=structuredClone(original);f.receipt.results[0].scan.daily.builtAt='2026-09-01T00:00:00.000Z';await save();await assert.rejects(prepareDocumentCandidates(f),{code:'SCAN_STALE'});
 f.receipt=original;await save();const file=path.join(f.pdir,f.b.documentId+'.json'),data=await readFile(file),outside=path.join(f.cwd,'outside');await writeFile(outside,data,{mode:0o600});await rm(file);await symlink(outside,file);await assert.rejects(prepareDocumentCandidates(f),{code:'STATE_INVALID'});
});
