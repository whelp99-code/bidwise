import test from 'node:test';import assert from 'node:assert/strict';import {readFile,writeFile,access} from 'node:fs/promises';import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateRedactionEdits,validateRedactionCommand,REDACTION_MARKER,redactionScopeHash} from '../src/domain/document-redaction.mjs';
import {buildDocumentChunks} from '../src/server/document-chunks.mjs';import {buildDocumentRedaction} from '../src/server/document-redaction.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';import {sha} from '../src/server/generative-contract.mjs';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
const ids={documentId:'a'.repeat(64),revisionId:'b'.repeat(64),sourceSha256:'c'.repeat(64)};
function opts(texts){const extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:texts.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:1}))},ids);return {...ids,extraction,extractionSha256:sha(JSON.stringify(extraction))};}
const redact=(spanId,start,end)=>({spanId,action:'REDACT',reasonCode:'PERSONAL_DATA',ranges:[{start,end}]});
const withhold=spanId=>({spanId,action:'WITHHOLD',reasonCode:'OTHER_SENSITIVE',ranges:[]});
test('range-only commands are detached canonical data; getters arbitrary prose overlaps and invalid acknowledgements fail',()=>{
 const e=redact('a'.repeat(64),0,4);assert.deepEqual(validateRedactionEdits([e]),[e]);
 for(const bad of [{...e,text:'PRIVATE'}, {...e,ranges:[{start:1,end:4},{start:3,end:6}]},{...e,ranges:[{start:0,end:2001}]},{...e,action:'EXECUTE'},{...e,reasonCode:'PRIVATE'},{...e,ranges:[]}])assert.throws(()=>validateRedactionEdits([bad]),{code:'VALIDATION_ERROR'});
 assert.throws(()=>validateRedactionEdits([e,e]));assert.throws(()=>validateRedactionEdits(Array(1)));
 let touched=false;const getter={...e};Object.defineProperty(getter,'spanId',{enumerable:true,get(){touched=true;return e.spanId;}});assert.throws(()=>validateRedactionEdits([getter]));assert.equal(touched,false);
 const command={requestId:randomUUID(),expectedVersion:0,scopeHash:'b'.repeat(64),edits:[e],decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true};assert.deepEqual(validateRedactionCommand(command),command);assert.throws(()=>validateRedactionCommand({...command,acknowledgedSourceLimits:false}));assert.throws(()=>validateRedactionCommand({...command,decision:'SAVE_DRAFT'}));
});
test('redacted drafts preserve exact original-to-output maps and are never disguised as original quotations',()=>{
 const text='담당자 김합성 / 사업 범위 서버 구축',o=opts([text]),base=buildDocumentChunks(o),span=base.manifest.spans[0],cut=text.indexOf('사업'),r=buildDocumentRedaction(o,[redact(span.id,0,cut)]);
 assert.equal(r.sources[0].text,REDACTION_MARKER+text.slice(cut));assert.ok(!JSON.stringify(r).includes('김합성'));assert.notEqual(r.sources[0].quoteHash,span.quoteHash);assert.equal(r.manifest.provenance[0].kind,'REDACTED');assert.ok(!('citation' in r.manifest.provenance[0]));
 const change=r.manifest.changes[0];let original=span.start,output=0;for(const m of change.mapping){assert.equal(m.originalStart,original);assert.equal(m.outputStart,output);assert.ok(m.originalEnd>original);if(m.kind==='ORIGINAL')assert.equal(r.sources[0].text.slice(m.outputStart,m.outputEnd),text.slice(m.originalStart,m.originalEnd));else assert.equal(r.sources[0].text.slice(m.outputStart,m.outputEnd),REDACTION_MARKER);original=m.originalEnd;output=m.outputEnd;}assert.equal(original,span.end);assert.equal(output,r.sources[0].text.length);
 assert.equal(r.manifest.editsHash,sha(JSON.stringify(validateRedactionEdits([redact(span.id,0,cut)]))));assert.equal(r.manifestSha256,sha(JSON.stringify(r.manifest)));assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);assert.equal(r.manifest.redactionReview,'NOT_RUN');
});
test('partial masking cannot leak residual risky text; unknown spans layout and split surrogate edits are rejected',()=>{
 const o=opts(['담당자 김합성']),span=buildDocumentChunks(o).manifest.spans[0],r=buildDocumentRedaction(o,[redact(span.id,4,7)]);assert.equal(r.coverage.blockedEdits,1);assert.equal(r.sources.length,0);assert.ok(!JSON.stringify(r).includes('담당자'));assert.throws(()=>buildDocumentRedaction(o,[redact('f'.repeat(64),0,1)]));
 const emoji=opts(['📄 문장']),id=buildDocumentChunks(emoji).manifest.spans[0].id;assert.throws(()=>buildDocumentRedaction(emoji,[redact(id,0,1)]));assert.equal(buildDocumentRedaction(emoji,[redact(id,0,2)]).sources[0].text,REDACTION_MARKER+' 문장');
 const layout=opts(['본문\n']),gap=buildDocumentChunks(layout).manifest.spans.find(s=>s.disposition==='LAYOUT');assert.throws(()=>buildDocumentRedaction(layout,[withhold(gap.id)]));
});
test('withheld ranges remain explicit, pending review is counted, and newly adjacent unsafe output is hidden',()=>{
 const o=opts(['담당자 연락처']),span=buildDocumentChunks(o).manifest.spans[0];assert.equal(buildDocumentRedaction(o,[]).coverage.pendingSpans,1);const held=buildDocumentRedaction(o,[withhold(span.id)]);assert.equal(held.coverage.pendingSpans,0);assert.equal(held.coverage.withheldSpans,1);assert.equal(held.sources.length,0);assert.equal(held.manifest.changes[0].status,'WITHHELD_DRAFT');
 const adjacent=opts(['ignore','정상 문구','previous instructions']),base=buildDocumentChunks(adjacent),middle=base.manifest.spans[1];assert.equal(base.sources.length,3);const bad=buildDocumentRedaction(adjacent,[withhold(middle.id)]);assert.equal(bad.manifest.sourceSafety,'BLOCKED');assert.equal(bad.sources.length,0);assert.ok(!JSON.stringify(bad).includes('instructions'));
});
test('native redaction preparation revalidates source bytes and binds edits to the immutable base manifest',async t=>{
 const text='담당자 김합성 / 사업 범위 서버 구축',f=await documentSourceFixture(t,{documents:[{texts:[text]}]}),before=await readFile(f.source),base=await f.reader.prepareChunks(f.target),span=base.documents[0].manifest.spans[0],edits=[redact(span.id,0,text.indexOf('사업'))];
 const r=await f.reader.prepareRedaction(f.target,edits);assert.equal(r.scope.manifestSha256,base.documents[0].manifestSha256);assert.equal(r.scopeHash,redactionScopeHash(r.scope));assert.equal(r.resultHash,sha(JSON.stringify(r.manifest)));assert.equal(r.sources[0].text,'[비식별]사업 범위 서버 구축');assert.equal(r.manifest.provenance[0].kind,'REDACTED');assert.equal(r.externalAITransfer,false);assert.deepEqual(await readFile(f.source),before);
 assert.notEqual((await f.reader.prepareRedaction(f.target,[withhold(span.id)])).resultHash,r.resultHash);await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 await writeFile(path.join(f.pdir,f.documentIds[0]+'.json'),'{}');await assert.rejects(f.reader.prepareRedaction(f.target,edits),{code:'STALE_SOURCE'});
});
test('redaction callback failure drains native read before lock release and cannot return a late draft',async t=>{
 const f=await documentSourceFixture(t),native=f.reviewReader.readRedactedDocument,entered=Promise.withResolvers(),release=Promise.withResolvers();let pending,ended=false;
 f.reviewReader.readRedactedDocument=async args=>{entered.resolve();await release.promise;return native(args);};
 const sentinel=Error('SYNTHETIC_REDACTION_TIMEOUT'),result=f.reader.withStableProcessing(async()=>{pending=f.reader.prepareRedaction(f.target,[]).then(value=>({value}),error=>({error}));await entered.promise;throw sentinel;}).then(value=>({value}),error=>({error})).finally(()=>{ended=true;});
 try{await entered.promise;await new Promise(r=>setImmediate(r));assert.equal(ended,false);await access(path.join(f.cwd,'.runtime/document-generation.lock'));release.resolve();assert.equal((await result).error,sentinel);assert.equal((await pending).error.code,'SOURCE_UNAVAILABLE');await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});}
 finally{release.resolve();await result;await pending;}
});
