import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {buildDocumentTopicHints,verifyDocumentTopicHints,DOCUMENT_TOPIC_LABELS} from '../public/document-topics.js';
const sha=v=>createHash('sha256').update(v).digest('hex');
const page=texts=>({offset:0,total:texts.length,candidates:texts.map((text,i)=>({id:sha(String(i)),text,quoteHash:sha(text)}))});
test('five topic groups preserve negative clauses and exact astral Unicode UTF16 match ranges',()=>{
 const p=page(['사업 개요와 과업 목적','입찰 참가 자격은 원문 확인','📄 제안서 제출 서류는 제출할 필요가 없다.','제출 기한 변경은 설명회에서 확인','지체 상금은 면제하며 계약 해지 조항은 별도 확인','분류 용어가 없는 일반 안내']);const before=JSON.stringify(p),h=buildDocumentTopicHints(p);
 assert.deepEqual(h.groups.map(g=>g.analysisType),Object.keys(DOCUMENT_TOPIC_LABELS));assert.equal(h.semanticValidation,'NOT_RUN');assert.equal(h.mandatoryDetermination,'NOT_RUN');assert.equal(h.offsetUnit,'UTF16');assert.equal(h.offsetOrigin,'CANDIDATE_TEXT');assert.equal(h.unclassified.length,1);assert.equal(JSON.stringify(p),before);
 const docs=h.groups.find(g=>g.analysisType==='SUBMISSION_DOCUMENTS').matches[0],terms=docs.terms.map(t=>p.candidates[2].text.slice(t.start,t.end));assert.deepEqual(terms,['제출 서류','제안서']);assert.equal(docs.terms[1].start,3);assert.match(p.candidates[2].text,/필요가 없다/);
 assert.equal(h.groups.find(g=>g.analysisType==='RISK_EXTRACTION').matches.length,1);for(const g of h.groups)for(const m of g.matches)for(const t of m.terms){assert.ok(Number.isInteger(t.start)&&t.end>t.start);assert.ok(p.candidates.find(c=>c.id===m.candidateId).text.slice(t.start,t.end));}
});
test('multi-topic clauses are represented once per group and never change unique candidate coverage',()=>{
 const p=page(['제안서 제출 기한 이후 무효 처리; 제안서는 원문대로 검토']);const h=buildDocumentTopicHints(p);assert.equal(h.coverage.returned,1);assert.equal(h.unclassified.length,0);assert.equal(h.groups.reduce((n,g)=>n+g.matches.length,0),3);assert.equal(h.groups[2].matches[0].terms.length,1);assert.equal(h.groups[2].matches[0].terms[0].start,0);
});
test('empty and page-limited hints never assert document-wide absence or complete coverage',()=>{
 const empty=buildDocumentTopicHints(page([]));assert.equal(empty.scope,'CURRENT_SCREENED_PAGE');assert.equal(empty.groups.length,5);assert.equal(empty.groups.reduce((n,g)=>n+g.matches.length,0),0);const p=page(['일반 안내']);p.offset=20;p.total=21;const h=buildDocumentTopicHints(p);assert.equal(h.coverage.outsidePageCandidates,20);assert.equal(h.coverage.returned,1);assert.equal(h.coverage.unclassified,1);
});
test('client recomputation rejects forged counts ranges category certainty omitted candidates and other page replay',()=>{
 const p=page(['제안서 제출 기한','일반 안내']);const good=buildDocumentTopicHints(p);assert.deepEqual(verifyDocumentTopicHints(good,p),good);
 for(const change of [h=>h.groups.pop(),h=>h.groups[2].matches[0].terms[0].start++,h=>h.groups[2].matches[0].candidateId='f'.repeat(64),h=>h.unclassified=[],h=>h.coverage.returned=1,h=>h.semanticValidation='PASS',h=>h.extra=true,h=>h.offsetOrigin='SEGMENT_TEXT']){const h=structuredClone(good);change(h);assert.throws(()=>verifyDocumentTopicHints(h,p),/DOCUMENT_TOPIC_INVALID/);}
 assert.throws(()=>verifyDocumentTopicHints(good,page(['제안서 제출 기한','다른 일반 안내'])),/DOCUMENT_TOPIC_INVALID/);
});
test('bounded page input rejects duplicates oversized text bytes invalid totals and sparse pages',()=>{
 for(const p of [page(Array(21).fill('제안서')),page(['x'.repeat(2001)]),{...page(['제안서']),total:129},{...page(['제안서']),offset:-1},{...page(['제안서']),candidates:Array(1)},{...page(['제안서']),total:2},page(Array(20).fill('가'.repeat(2000)))])assert.throws(()=>buildDocumentTopicHints(p),/DOCUMENT_TOPIC_INVALID/);
 const p=page(['제안서','서약서']);p.candidates[1].id=p.candidates[0].id;assert.throws(()=>buildDocumentTopicHints(p),/DOCUMENT_TOPIC_INVALID/);
});
