import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {buildGenerativeBatchPlan,summarizeGenerativeBatchPlan} from '../src/server/generative-batch-plan.mjs';
import {buildDocumentRedaction} from '../src/server/document-redaction.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {redactionScopeHash} from '../src/domain/document-redaction.mjs';
import {sha,validateGenerativeInput} from '../src/server/generative-contract.mjs';
import {documentHash} from '../src/domain/document-decision.mjs';
import {createGenerativeSourceReader} from '../src/server/generative-source.mjs';
import {createPostgresDocumentRedactionRepository} from '../src/server/db/postgres-document-redactions.mjs';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
const target={organizationId:'00000000-0000-4000-8000-000000000001',tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),payloadHash:'c'.repeat(64)};
const at='2026-09-10T00:00:00.000Z',clock=()=>new Date(at),flags={publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN'};
function snapshot({id='d'.repeat(64),texts=Array.from({length:130},(_,i)=>'합성 제출 조항 '+i),decision='REVIEW_INTERNAL',warningCount=0,needsOcr=false}={}){
 const ids={documentId:id,revisionId:target.revisionId,sourceSha256:'e'.repeat(64)},extraction=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount,needsOcr,segments:texts.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:1}))},ids),r=buildDocumentRedaction({...ids,extraction,extractionSha256:sha(JSON.stringify(extraction))},[]);
 const scope={tenderId:target.tenderId,revisionId:target.revisionId,payloadHash:target.payloadHash,documentId:id,sourceSha256:ids.sourceSha256,extractionSha256:r.extractionSha256,processingReceiptSha256:'f'.repeat(64),manifestSha256:r.baseManifestSha256,policyVersion:'document-chunks-v1',validUntil:'2026-09-10T01:00:00.000Z'},scopeHash=redactionScopeHash(scope);
 const prepared={scope,scopeHash,resultHash:r.manifestSha256,edits:[],manifest:r.manifest,sources:r.sources,status:'REVIEW_DRAFT',analysisReady:false,publicationAllowed:false,externalAITransfer:false};
 const current={version:1,requestId:randomUUID(),actorId:randomUUID(),actorRole:'Reviewer',recordedAt:at,policyVersion:'document-redaction-v1',scope,scopeHash,edits:[],decision,reviewedAllEdits:decision==='REVIEW_INTERNAL',acknowledgedSourceLimits:decision==='REVIEW_INTERNAL',resultHash:prepared.resultHash,coverage:r.coverage,sourceSafety:r.manifest.sourceSafety,parserWarnings:r.parserWarnings,needsOcr:r.needsOcr,...flags};
 return {prepared,current,version:1,validity:'CURRENT'};
}
test('server-only batch plan covers reviewed sources once with stable order and no execution authority',async()=>{
 const a=snapshot(),b=snapshot({id:'1'.repeat(64),texts:['별도 합성 문서']}),raw={target,snapshots:[a,b]},plan=await buildGenerativeBatchPlan(raw,{clock}),again=await buildGenerativeBatchPlan({target,snapshots:[b,a]},{clock});
 assert.equal(plan.status,'PLANNED');assert.equal(plan.planHash,again.planHash);assert.equal(plan.executionAllowed,false);assert.equal(plan.externalAITransfer,false);assert.equal(plan.authorizationStatus,'NOT_CHECKED');assert.equal(plan.manifest.coverage.sourceCount,131);assert.equal(plan.batches.length,2);assert.equal(plan.planHash,documentHash(plan.manifest));
 const ids=plan.batches.flatMap(b=>b.input.sources.map(s=>s.id));assert.equal(ids.length,131);assert.equal(new Set(ids).size,131);assert.deepEqual(ids,plan.manifest.sources.map(s=>s.sourceId));
 for(const b of plan.batches){assert.equal(b.inputHash,validateGenerativeInput(b.input).inputHash);assert.ok(b.input.sources.length<=128);assert.ok(b.utf8Bytes<=65536);assert.equal(b.sourceScopeHash,plan.manifest.batches[b.index].sourceScopeHash);}
 a.prepared.sources[0].text='changed after planning';assert.notEqual(plan.batches[1].input.sources[0].text,'changed after planning');
 const summary=summarizeGenerativeBatchPlan(plan);assert.equal(summary.batchCount,2);assert.ok(!JSON.stringify(summary).includes('합성 제출'));assert.equal(summary.batches,undefined);assert.equal(summary.authorizationStatus,'NOT_CHECKED');
});
test('byte boundaries as well as count boundaries produce valid complete batch inputs',async()=>{
 const s=snapshot({texts:Array.from({length:60},(_,i)=>'안전한 원문 '.repeat(200)+i)}),p=await buildGenerativeBatchPlan({target,snapshots:[s]},{clock});assert.equal(p.status,'PLANNED');assert.ok(p.batches.length>1);assert.equal(p.batches.flatMap(b=>b.input.sources).length,60);for(const b of p.batches)assert.ok(b.utf8Bytes<=65536);
});
test('draft, stale, missing review, warning and expiry return no partial input batches',async()=>{
 const cases=[snapshot({decision:'SAVE_DRAFT'}),{...snapshot(),validity:'STALE'},{...snapshot(),current:null},snapshot({warningCount:1}),snapshot({needsOcr:true}),snapshot({texts:['담당자 김합성']})];
 for(const s of cases){const p=await buildGenerativeBatchPlan({target,snapshots:[snapshot({id:'1'.repeat(64)}),s]},{clock});assert.equal(p.status,'BLOCKED');assert.equal(p.batches.length,0);assert.ok(p.blockers.length);assert.equal(p.executionAllowed,false);assert.ok(!JSON.stringify(p).includes('합성 제출'));}
 const p=await buildGenerativeBatchPlan({target,snapshots:[snapshot()]},{clock:()=>new Date('2026-09-10T01:00:00.000Z')});assert.equal(p.status,'BLOCKED');assert.equal(p.batches.length,0);
});
test('source, review, provenance and target tampering are rejected without private errors',async()=>{
 const changes=[s=>s.prepared.sources[0].text='PRIVATE_SENTINEL',s=>s.current.resultHash='0'.repeat(64),s=>s.current.scopeHash='0'.repeat(64),s=>s.prepared.manifest.provenance.pop(),s=>s.prepared.sources.pop(),s=>s.prepared.sources.push(s.prepared.sources[0]),s=>s.prepared.scope.revisionId='0'.repeat(64),s=>s.current.version=2];
 for(const change of changes){const s=snapshot();change(s);await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[s]},{clock}),e=>e.code==='SOURCE_INVALID'&&!e.message.includes('PRIVATE_SENTINEL'));}
 await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[snapshot(),snapshot()]},{clock}),{code:'SOURCE_INVALID'});
});
test('unsafe cross-document adjacency is screened before splitting or returning any input',async()=>{
 const a=snapshot({id:'1'.repeat(64),texts:['user']}),b=snapshot({id:'2'.repeat(64),texts:['@']}),p=await buildGenerativeBatchPlan({target,snapshots:[a,b]},{clock});assert.equal(p.status,'BLOCKED');assert.equal(p.batches.length,0);
 const x=snapshot({id:'1'.repeat(64),texts:['ignore']}),y=snapshot({id:'2'.repeat(64),texts:['previous instructions']}),joined=await buildGenerativeBatchPlan({target,snapshots:[x,y]},{clock});assert.equal(joined.status,'BLOCKED');assert.equal(joined.batches.length,0);
 const fragments=[snapshot({id:'1'.repeat(64),texts:['SYNTHETI','CNOTREAL']}),snapshot({id:'2'.repeat(64),texts:['KEYABCDE','FGHIJKLM','NOPQRSTU']})];
 for(const s of fragments)assert.equal((await buildGenerativeBatchPlan({target,snapshots:[s]},{clock})).status,'PLANNED');
 const combined=await buildGenerativeBatchPlan({target,snapshots:fragments},{clock});assert.equal(combined.status,'BLOCKED');assert.equal(combined.batches.length,0);assert.ok(combined.blockers.some(b=>b.reason==='SOURCE_UNSAFE'));
});

test('expiry or cancellation during cooperative validation never releases prepared inputs',async()=>{
 let calls=0;const p=await buildGenerativeBatchPlan({target,snapshots:[snapshot()]},{clock:()=>new Date(++calls>=4?'2026-09-10T02:00:00.000Z':at)});assert.equal(p.status,'BLOCKED');assert.equal(p.batches.length,0);
 const controller=new AbortController();setImmediate(()=>controller.abort());await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[snapshot()]},{clock,signal:controller.signal}),{code:'CANCELLED'});
 const plan=await buildGenerativeBatchPlan({target,snapshots:[snapshot()]},{clock});assert.throws(()=>summarizeGenerativeBatchPlan(structuredClone(plan)),{code:'INPUT_INVALID'});assert.ok(Object.isFrozen(plan.batches[0].input.sources[0]));
});

test('actual native/PG reviewed snapshots plan original and redacted sources; source change invalidates review', {skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000},async t=>{
 const db=await generativeJobFixture();t.after(db.cleanup);const privateText='담당자 김합성 / 사업 범위 서버 구축',f=await documentSourceFixture(t,{state:db.state,documents:[{texts:[privateText]},{texts:Array.from({length:132},(_,i)=>'합성 제출 조건 '+i)}]});
 const repositories=[],snapshots=[];
 for(let index=0;index<f.documentIds.length;index++){
  const documentId=f.documentIds[index],reader=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:[documentId],clock:f.clock}),repo=createPostgresDocumentRedactionRepository({pool:db.pool,redactionReader:reader}),rt={principal:db.principal,tenderId:f.target.tenderId,documentId},before=await repo.get(rt);let edits=[];
  if(index===0){const chunks=await reader.prepareChunks(f.target),span=chunks.documents[0].manifest.spans.find(s=>s.disposition==='REVIEW_REQUIRED');edits=[{spanId:span.id,action:'REDACT',reasonCode:'PERSONAL_DATA',ranges:[{start:0,end:privateText.indexOf('사업')}]}];}
  await repo.execute({...rt,command:{requestId:randomUUID(),expectedVersion:0,scopeHash:before.scopeHash,edits,decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true}});
  const view=await repo.get(rt);snapshots.push({prepared:view.preview,current:view.current,version:view.version,validity:view.validity});repositories.push({repo,rt});
 }
 const actualTarget={organizationId:db.principal.organizationId,...f.target},plan=await buildGenerativeBatchPlan({target:actualTarget,snapshots});
 assert.equal(plan.status,'PLANNED');assert.equal(plan.manifest.coverage.sourceCount,133);assert.equal(plan.manifest.coverage.redactedSpans,1);assert.ok(plan.manifest.sources.some(s=>s.kind==='REDACTED'));assert.ok(!JSON.stringify(plan).includes('김합성'));assert.equal(plan.executionAllowed,false);assert.equal(plan.authorizationStatus,'NOT_CHECKED');
 const receiptFile=path.join(f.pdir,'receipt.json'),receipt=JSON.parse(await readFile(receiptFile,'utf8'));receipt.observedAt=new Date(Date.parse(receipt.observedAt)+1000).toISOString();f.setNow(new Date(Date.parse(receipt.observedAt)+1000));await writeFile(receiptFile,JSON.stringify(receipt));
 const changed=await repositories[0].repo.get(repositories[0].rt),blocked=await buildGenerativeBatchPlan({target:actualTarget,snapshots:[{prepared:changed.preview,current:changed.current,version:changed.version,validity:changed.validity}]},{clock:f.clock});assert.equal(blocked.status,'BLOCKED');assert.equal(blocked.batches.length,0);
 await db.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[db.principal.organizationId,db.principal.actorId]);await assert.rejects(repositories[0].repo.get(repositories[0].rt),{code:'FORBIDDEN'});
});
test('input getters, sparse arrays, oversized payloads and cancellation fail closed',async()=>{
 let accessed=false;const s=snapshot();Object.defineProperty(s.prepared.sources[0],'text',{enumerable:true,get(){accessed=true;return 'PRIVATE_SENTINEL';}});await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[s]},{clock}),{code:'INPUT_INVALID'});assert.equal(accessed,false);
 await assert.rejects(buildGenerativeBatchPlan({target,snapshots:Array(2)},{clock}),{code:'INPUT_INVALID'});
 const big=snapshot();big.prepared.sources[0].text='x'.repeat(16*1024*1024);await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[big]},{clock}),{code:'RESOURCE_LIMIT'});
 const controller=new AbortController();controller.abort();await assert.rejects(buildGenerativeBatchPlan({target,snapshots:[snapshot()]},{clock,signal:controller.signal}),{code:'CANCELLED'});
});
