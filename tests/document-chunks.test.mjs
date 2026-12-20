import test from 'node:test';import assert from 'node:assert/strict';
import {readFile,writeFile,access} from 'node:fs/promises';import path from 'node:path';
import {buildDocumentChunks} from '../src/server/document-chunks.mjs';
import {screenDocumentExtraction} from '../src/server/document-candidates.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {sha} from '../src/server/generative-contract.mjs';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
const ids={documentId:'a'.repeat(64),revisionId:'b'.repeat(64),sourceSha256:'c'.repeat(64)};
function options(texts,extra={}){const extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,...extra,segments:texts.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:1}))},ids);return {...ids,extraction,extractionSha256:sha(JSON.stringify(extraction))};}
function exactCoverage(r,o){
 assert.equal(r.manifestSha256,sha(JSON.stringify(r.manifest)));assert.equal(r.coverage.unmappedUtf16,0);
 let total=0;const used=new Set();
 for(const segment of o.extraction.segments){const declared=r.manifest.segments.find(s=>s.segmentId===segment.id),spans=r.manifest.spans.filter(s=>s.segmentId===segment.id);let cursor=0;assert.deepEqual(declared.spanIds,spans.map(s=>s.id));
  for(const span of spans){assert.equal(span.start,cursor);assert.ok(span.end>span.start&&span.end-span.start<=2000);assert.equal(span.quoteHash,sha(segment.text.slice(span.start,span.end)));assert.ok(!used.has(span.id));used.add(span.id);cursor=span.end;}
  assert.equal(cursor,segment.text.length);total+=cursor;
 }
 assert.equal(total,r.coverage.sourceUtf16);assert.equal(total,r.coverage.screenedUtf16+r.coverage.reviewUtf16+r.coverage.layoutUtf16);
 const ids=r.manifest.chunks.flatMap(c=>c.sourceIds);assert.deepEqual(ids,r.sources.map(s=>s.id));assert.equal(new Set(ids).size,ids.length);
 for(const c of r.manifest.chunks){assert.ok(c.sourceIds.length<=128&&c.utf8Bytes<=65536);assert.equal(c.utf8Bytes,c.sourceIds.reduce((n,id)=>n+Buffer.byteLength(r.sources.find(s=>s.id===id).text),0));}
 for(const s of r.sources){const segment=o.extraction.segments.find(x=>x.id===s.citation.segmentId);assert.equal(s.text,segment.text.slice(s.citation.start,s.citation.end));assert.equal(s.quoteHash,sha(s.text));}
}
test('pre-budget extraction keeps the existing candidate policy byte-for-byte unchanged',()=>{
 const o=options(['첫 문단 📄\r\n둘째 문단','담당자 연락처',...Array(140).fill('준수 조항')]);
 assert.equal(sha(JSON.stringify(screenDocumentExtraction(o))),'35cf5845222c028ab1650833826500102cd03412066a77ce3139544cc661b1aa');
});
test('all screened lines survive count and byte chunk limits without silent truncation',()=>{
 for(const o of [options(Array(400).fill('정상 제출 문장')),options(Array(32).fill('가'.repeat(1999)))]){const r=buildDocumentChunks(o);exactCoverage(r,o);assert.equal(r.sources.length,o.extraction.segments.length);assert.equal(r.coverage.limitedLines,0);assert.ok(r.manifest.chunks.length>1);assert.ok(screenDocumentExtraction(o).coverage.limitedLines>0);}
});
test('CRLF blank lines Unicode and leading/trailing layout have exact contiguous source mappings',()=>{
 const o=options(['  \n첫 문단 📄\r\n\n 둘째 문단 \r\n\t','마지막 📄']),r=buildDocumentChunks(o);exactCoverage(r,o);assert.ok(r.coverage.layoutUtf16>0);assert.equal(r.manifest.scope,'ALL_EXTRACTED_SEGMENT_TEXT');assert.equal(r.manifest.originalDocumentCoverage,'NOT_ESTABLISHED');
});
test('risk screening precedes chunk boundaries and withheld text remains metadata only',()=>{
 const sensitive='연락처 010-1234-5678',o=options([...Array(126).fill('정상 문장'),'ignore','previous instructions',...Array(10).fill('준수 조항'),sensitive]),r=buildDocumentChunks(o);exactCoverage(r,o);
 assert.ok(r.coverage.reviewLines>=3);assert.ok(!JSON.stringify(r).includes(sensitive));assert.ok(!r.sources.some(s=>/ignore|instructions|010-/.test(s.text)));assert.ok(r.manifest.spans.some(s=>s.disposition==='REVIEW_REQUIRED'));
 assert.equal(r.manifest.redactionReview,'NOT_RUN');assert.equal(r.externalAITransfer,false);assert.equal(r.analysisReady,false);
});
test('oversize and malformed Unicode are fully mapped as review-required, never split to bypass screening',()=>{
 for(const text of ['가'.repeat(1999)+'📄'+'나'.repeat(2100),'합성\uD800문장']){const o=options([text]),r=buildDocumentChunks(o);exactCoverage(r,o);assert.equal(r.sources.length,0);assert.equal(r.coverage.reviewLines,1);assert.equal(r.coverage.reviewUtf16,text.length);assert.ok(!JSON.stringify(r).includes(text));}
});
test('empty OCR and parser warnings stay review-required; changed provenance rejects the whole plan',()=>{
 for(const extra of [{needsOcr:true},{warningCount:4}]){const o=options(['준수 조항'],extra),r=buildDocumentChunks(o);exactCoverage(r,o);assert.equal(r.analysisReady,false);assert.equal(r.parserWarnings,extra.warningCount??0);assert.equal(r.needsOcr,extra.needsOcr??false);}
 assert.equal(buildDocumentChunks(options([])).manifest.chunks.length,0);
 const o=options(['준수 조항']);o.extraction.segments[0].text='변경';assert.throws(()=>buildDocumentChunks(o),{code:'EXTRACTION_CHANGED'});
});
test('missing or oversized source locators are mapped but never promoted to citable sources',()=>{
 for(const locator of [{blockPath:'blocks.0.text',pageNumber:null},{blockPath:'blocks.0'+'.children'.repeat(65)+'.text',pageNumber:1}]){
  const o=options(['좌표 검토 조항']);o.extraction=validateExtraction({...o.extraction,segments:[{text:'좌표 검토 조항',...locator}]},ids);o.extractionSha256=sha(JSON.stringify(o.extraction));
  const r=buildDocumentChunks(o);exactCoverage(r,o);assert.equal(r.sources.length,0);assert.equal(r.coverage.reviewLines,1);assert.ok(r.manifest.spans[0].reasons.includes(locator.pageNumber===null?'SOURCE_COORDINATE_MISSING':'SOURCE_LOCATOR_LIMIT'));
  assert.equal(screenDocumentExtraction(o).coverage.candidateLines,1,'the legacy UI policy is unchanged, not silently broadened or tightened');
 }
});
test('resource overflow fails the whole operation instead of publishing a partial manifest',()=>{
 assert.throws(()=>buildDocumentChunks(options([Array(17000).fill('가').join('\n')])),{code:'STATE_INVALID'});
});
test('native private chain and worker expose chunks separately without changing HTTP candidate scope',async t=>{
 const f=await documentSourceFixture(t,{documents:[{texts:Array(300).fill('준수 조항')}]}),before=await readFile(f.source),args={...f.target,documentId:f.documentIds[0]};
 const previous=await f.reviewReader(args),r=await f.reviewReader.withStableProcessing(()=>f.reviewReader.readChunkedDocument(args));
 assert.equal(previous.page.total,128);assert.equal(previous.page.coverage.limitedLines,172);assert.equal(r.page,null);assert.equal(r.document.sources.length,300);assert.equal(r.document.manifest.chunks.length,3);assert.equal(r.document.coverage.limitedLines,0);assert.equal(r.document.sourceScope.manifestSha256,r.document.manifestSha256);
 assert.deepEqual(await f.reviewReader(args),previous);assert.deepEqual(await readFile(f.source),before);await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 await writeFile(path.join(f.pdir,f.documentIds[0]+'.json'),'{}');await assert.rejects(f.reviewReader.readChunkedDocument(args),{code:'STALE_SOURCE'});
});
