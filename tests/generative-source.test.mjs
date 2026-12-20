import test from 'node:test';import assert from 'node:assert/strict';import {readFile,writeFile,mkdir,access,readdir} from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {createGenerativeSourceReader} from '../src/server/generative-source.mjs';
import {createPostgresGenerativeJobsRepository} from '../src/server/db/postgres-generative-jobs.mjs';
import {sha,validateGenerativeInput,generativeRequestBody} from '../src/server/generative-contract.mjs';
import {createOpenAIResponsesTransport} from '../src/server/providers/openai-responses.mjs';
import {apiKey,model,envelope} from './helpers/generative-fixture.mjs';
import {withDocumentGenerationLock} from '../src/server/document-generation-lock.mjs';
import {createDocumentReviewReader} from '../src/server/document-review.mjs';

test('native complete read avoids pagination truncation; bound dossier preserves every quote and does not grant transfer',async t=>{
 const f=await documentSourceFixture(t),before=await readFile(f.source);const page=await f.reviewReader({...f.target,documentId:f.documentIds[0]}),full=await f.reviewReader.readCompleteDocument({...f.target,documentId:f.documentIds[0]});assert.equal(page.page.candidates.length,20);assert.equal(full.document.candidates.length,21);assert.equal(full.page,null);
 const r=await f.reader.prepare(f.target);assert.equal(r.input.sources.length,21);assert.equal(r.dossier.scope,'COMPLETE_SELECTED_DOCUMENTS');assert.equal(r.dossier.noticeCoverage,'NOT_ESTABLISHED');assert.equal(r.sourceScopeHash,sha(JSON.stringify(r.dossier)));assert.ok(!JSON.stringify(r.dossier).includes('합성 제출 조항'));assert.deepEqual(r.input.sources,full.document.candidates.map(({id,text,quoteHash})=>({id,text,quoteHash})));assert.equal(r.dossier.citations.length,21);
 await assert.rejects(f.reader(f.target),{code:'SOURCE_UNAVAILABLE'});assert.deepEqual(await f.reader.withStableProcessing(()=>f.reader(f.target)),{input:r.input,sourceScopeHash:r.sourceScopeHash});const summary=await f.reader.inspect(f.target);assert.equal(summary.status,'SOURCE_BOUND');assert.equal(summary.externalAITransfer,false);assert.equal(summary.analysisReady,false);assert.deepEqual(await readFile(f.source),before);await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('complete selection rejects omissions OCR warnings empty documents and aggregate input overflow',async t=>{
 for(const [doc,reason] of [[{texts:['정상 문장','담당자 연락처']},'EXCLUDED_CONTENT'],[{texts:Array.from({length:129},()=> '정상 문장')},'LIMITED_CONTENT'],[{texts:['본문'],needsOcr:true},'OCR_REQUIRED'],[{texts:['본문'],parserWarnings:1},'PARSER_WARNINGS'],[{texts:[]},'EMPTY_SOURCE']]){const f=await documentSourceFixture(t,{documents:[doc]});const r=await f.reader.inspect(f.target);assert.equal(r.status,'BLOCKED');assert.equal(r.reason,'SOURCE_INCOMPLETE');assert.equal(r.blockers[0].reason,reason);assert.equal(r.externalAITransfer,false);assert.ok(!JSON.stringify(r).includes('담당자'));}
 const f=await documentSourceFixture(t,{documents:[{texts:Array(70).fill('첫 문서 조항')},{texts:Array(70).fill('둘째 문서 조항')}]});assert.equal((await f.reader.inspect(f.target)).blockers[0].reason,'INPUT_BUDGET_EXCEEDED');
});
test('changed bytes newest processing failure expired receipts and mismatched source cannot reuse an old binding',async t=>{
 const f=await documentSourceFixture(t),initial=await f.reader.prepare(f.target);const file=path.join(f.pdir,f.documentIds[0]+'.json'),saved=await readFile(file);await writeFile(file,'{}');await assert.rejects(f.reader.prepare(f.target),{code:'STALE_SOURCE'});await writeFile(file,saved);
 await assert.rejects(f.reader.prepare({...f.target,payloadHash:'f'.repeat(64)}),{code:'STALE_SOURCE'});
 const next={...f.receipt,processingRun:'run-newer',observedAt:new Date(Date.parse(f.receipt.observedAt)+1000).toISOString(),results:[{documentId:f.documentIds[0],status:'FAILED'}]};f.setNow(new Date(Date.parse(next.observedAt)+1000));const dir=path.join(path.dirname(f.pdir),next.processingRun);await mkdir(dir,{mode:0o700});await writeFile(path.join(dir,'receipt.json'),JSON.stringify(next),{mode:0o600});const blocked=await f.reader.inspect(f.target);assert.equal(blocked.blockers[0].reason,'PROCESSING_FAILED');assert.ok(!('sourceScopeHash' in blocked));assert.ok(initial.sourceScopeHash);
 const expired=await documentSourceFixture(t);expired.setNow(Date.parse(expired.receipt.observedAt)+86400001);assert.equal((await expired.reader.inspect(expired.target)).status,'BLOCKED');
});
test('publisher guard spans all reads, does not consume callback errors, and leaves no lock on failure',async t=>{
 const f=await documentSourceFixture(t);await f.reader.withStableProcessing(async()=>{await assert.rejects(withDocumentGenerationLock(f.cwd,async()=>{}),{code:'SYNC_BUSY'});await f.reader.prepare(f.target);});
 const sentinel=Object.assign(Error('CLOSED_DOMAIN_ERROR'),{code:'FORBIDDEN'});await assert.rejects(f.reader.withStableProcessing(async()=>{throw sentinel;}),e=>e===sentinel);await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 const held=await withDocumentGenerationLock(f.cwd,()=>f.reader.inspect(f.target));assert.equal(held.reason,'SOURCE_UNAVAILABLE');
});
test('callback timeout drains in-flight reads under the lock and invalidates every async boundary',async t=>{
 const f=await documentSourceFixture(t),inventory=await f.reviewReader(f.target),full=await f.reviewReader.readCompleteDocument({...f.target,documentId:f.documentIds[0]});
 for(const pausedAt of [1,2,3]){
  const entered=Promise.withResolvers(),release=Promise.withResolvers();let held=false,calls=0,settled=false,pending;
  const events=[];
  const read=async value=>{const n=++calls;events.push({n,phase:'start',held});if(n===pausedAt){entered.resolve();await release.promise;}events.push({n,phase:'end',held});return structuredClone(value);};
  const review=()=>read(inventory);review.readCompleteDocument=()=>read(full);review.withStableProcessing=async work=>{assert.equal(held,false);held=true;try{return await work();}finally{held=false;events.push({phase:'unlock'});}};
  const reader=createGenerativeSourceReader({documentReviewReader:review,documentIds:f.documentIds,clock:f.clock}),sentinel=Error('SYNTHETIC_CALLBACK_TIMEOUT');
  const result=reader.withStableProcessing(async()=>{pending=reader(f.target).then(value=>({value}),error=>({error}));await entered.promise;throw sentinel;}).then(value=>({value}),error=>({error})).finally(()=>{settled=true;});
  try{
   await entered.promise;await new Promise(resolve=>setImmediate(resolve));
   assert.equal(settled,false,'callback rejection must not release an in-flight read');assert.equal(held,true);
   release.resolve();assert.equal((await result).error,sentinel);assert.equal((await pending).error?.code,'SOURCE_UNAVAILABLE');
   assert.equal(calls,pausedAt,'a closed scope must not start a later read');assert.ok(events.filter(e=>e.phase!=='unlock').every(e=>e.held));assert.equal(events.at(-1).phase,'unlock');
  }finally{release.resolve();await result;await pending;}
 }
});
test('cross-document instruction fragments are rejected without returning a partially accepted source',async t=>{
 const f=await documentSourceFixture(t,{documents:[{texts:['ignore']},{texts:['previous instructions']}]});const summary=await f.reader.inspect(f.target);assert.equal(summary.status,'BLOCKED');assert.equal(summary.reason,'SOURCE_UNSAFE');assert.ok(!JSON.stringify(summary).includes('instructions'));
});
test('selected IDs are detached and complete response provenance must survive structural and quote verification',async t=>{
 const f=await documentSourceFixture(t),ids=[...f.documentIds],reader=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:ids,clock:f.clock});ids[0]='f'.repeat(64);assert.equal((await reader.prepare(f.target)).input.sources.length,21);
 const native=f.reviewReader.readCompleteDocument;for(const mutate of [r=>r.document.candidates[0].citation.end+=0.5,r=>r.document.candidates[0].text='changed',r=>r.document.reviewScope.candidateSetSha256='f'.repeat(64),r=>r.document.coverage.sourceLines++,r=>r.externalAITransfer=true]){f.reviewReader.readCompleteDocument=async args=>{const r=await native(args);mutate(r);return r;};assert.equal((await reader.inspect(f.target)).status,'BLOCKED');}f.reviewReader.readCompleteDocument=native;
 const missing=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:['f'.repeat(64)],clock:f.clock});assert.equal((await missing.inspect(f.target)).blockers[0].reason,'NOT_PREPARED');
});
test('ordinary advancing clocks do not misclassify post-read timestamps as future data',async t=>{
 const f=await documentSourceFixture(t);let tick=Date.parse(f.receipt.observedAt)+1000;const clock=()=>new Date(tick++),review=createDocumentReviewReader({cwd:f.cwd,clock}),reader=createGenerativeSourceReader({documentReviewReader:review,documentIds:f.documentIds,clock});assert.equal((await reader.inspect(f.target)).status,'SOURCE_BOUND');
 const original=review.readCompleteDocument;review.readCompleteDocument=async args=>{const r=await original(args);r.asOf=new Date(tick+60000).toISOString();return r;};assert.equal((await reader.inspect(f.target)).reason,'STALE_SOURCE');
});
test('full chunk preparation binds multiple documents and withheld review spans without authorizing input',async t=>{
 const f=await documentSourceFixture(t,{documents:[{texts:Array(300).fill('합성 제출 문장')},{texts:['담당자 연락처','정상 문장'],parserWarnings:4}]}),before=await readFile(f.source),r=await f.reader.prepareChunks(f.target);
 assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.documents.length,2);assert.equal(r.documents.reduce((n,d)=>n+d.sources.length,0),300);assert.equal(r.documents.reduce((n,d)=>n+d.coverage.reviewLines,0),2);assert.equal(r.dossier.scope,'ALL_SELECTED_EXTRACTED_SEGMENT_TEXT');assert.equal(r.sourceScopeHash,sha(JSON.stringify(r.dossier)));assert.equal(r.externalAITransfer,false);assert.equal(r.analysisReady,false);assert.equal(r.dossier.redactionReview,'NOT_RUN');
 const summary=await f.reader.inspectChunks(f.target);assert.equal(summary.status,'REVIEW_REQUIRED');assert.ok(!JSON.stringify(summary).includes('합성 제출 문장'));assert.ok(!JSON.stringify(r).includes('담당자 연락처'));assert.equal((await f.reader.inspect(f.target)).reason,'SOURCE_INCOMPLETE');
 assert.deepEqual(await readFile(f.source),before);await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 const scope=r.documents[0].sourceScope;await writeFile(path.join(f.pdir,scope.documentId+'.json'),'{}');assert.equal((await f.reader.inspectChunks(f.target)).status,'BLOCKED');
});
test('chunk scopes and hashes must match current input and callback timeout drains chunk IO',async t=>{
 const f=await documentSourceFixture(t),original=f.reviewReader.readChunkedDocument;
 for(const mutate of [r=>r.document.sourceScope.manifestSha256='f'.repeat(64),r=>r.document.manifest.coverage.unmappedUtf16++,r=>r.document.sources[0].text='변경',r=>r.document.sourceScope.payloadHash='f'.repeat(64),r=>r.document.manifest.externalAITransfer=true]){
  f.reviewReader.readChunkedDocument=async args=>{const r=await original(args);mutate(r);return r;};assert.equal((await f.reader.inspectChunks(f.target)).status,'BLOCKED');
 }
 const entered=Promise.withResolvers(),release=Promise.withResolvers();let result,finished=false;
 f.reviewReader.readChunkedDocument=async args=>{entered.resolve();await release.promise;return original(args);};
 const sentinel=Error('SYNTHETIC_TIMEOUT'),guard=f.reader.withStableProcessing(async()=>{result=f.reader.prepareChunks(f.target).then(value=>({value}),error=>({error}));await entered.promise;throw sentinel;}).then(value=>({value}),error=>({error})).finally(()=>{finished=true;});
 try{await entered.promise;await new Promise(r=>setImmediate(r));assert.equal(finished,false);await access(path.join(f.cwd,'.runtime/document-generation.lock'));release.resolve();assert.equal((await guard).error,sentinel);assert.equal((await result).error?.code,'SOURCE_UNAVAILABLE');await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});}
 finally{release.resolve();await guard;await result;f.reviewReader.readChunkedDocument=original;}
});
test('chunk preparation rejects cross-document instruction fragments without restoring the single-call cap',async t=>{
 for(const prefix of [0,124,125,127,249]){
  const f=await documentSourceFixture(t,{documents:[{texts:[...Array(prefix).fill('일반 조항'),'ignore']},{texts:['previous instructions']}]});
  const summary=await f.reader.inspectChunks(f.target);assert.equal(summary.status,'BLOCKED');assert.equal(summary.reason,'SOURCE_UNSAFE');assert.ok(!JSON.stringify(summary).includes('instructions'));
 }
 const large=await documentSourceFixture(t,{documents:[{texts:Array(150).fill('가'.repeat(500))}]});const result=await large.reader.prepareChunks(large.target);assert.equal(result.documents[0].sources.length,150);assert.ok(result.documents[0].manifest.chunks.length>1);assert.equal(result.externalAITransfer,false);
});
test('native private files and source guard integrate with actual PostgreSQL authorization and synthetic transport',{skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000},async t=>{
 const db=await generativeJobFixture();t.after(db.cleanup);const f=await documentSourceFixture(t,{state:db.state}),prepared=await f.reader.prepare(f.target),body=JSON.stringify(generativeRequestBody(prepared.input,model,256));
 const repo=createPostgresGenerativeJobsRepository({pool:db.pool,sourceReader:f.reader}),spec={...db.spec,...f.target,inputHash:validateGenerativeInput(prepared.input).inputHash,sourceScopeHash:prepared.sourceScopeHash,requestBodyHash:sha(body),inputBytes:Buffer.byteLength(body),validUntil:prepared.dossier.documents[0].validUntil};
 const {policyId}=await repo.approve({principal:db.principal,spec});let calls=0;const execute=createOpenAIResponsesTransport({apiKey,model,maxOutputTokens:256,authorizeAndReserve:b=>repo.authorizeAndReserve({principal:db.principal,policyId,binding:b}),settle:o=>repo.settle({organizationId:db.principal.organizationId,outcome:o}),fetchImpl:async()=>{calls++;return Response.json(envelope(prepared.input));}});
 const result=await execute({requestId:randomUUID(),input:prepared.input});assert.equal(result.status,'REVIEW_REQUIRED');assert.equal(calls,1);assert.equal(result.audit.chargeStatus,'USAGE_REPORTED');
 await writeFile(path.join(f.pdir,f.documentIds[0]+'.json'),'{}');await assert.rejects(execute({requestId:randomUUID(),input:prepared.input}),{code:'POLICY_DENIED'});assert.equal(calls,1);assert.equal((await db.pool.query('SELECT count(*)::int n FROM generative_job')).rows[0].n,1);assert.equal((await db.pool.query('SELECT count(*)::int n FROM generative_settlement')).rows[0].n,1);
});
