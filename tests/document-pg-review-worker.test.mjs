import test from 'node:test';import assert from 'node:assert/strict';import {writeFile,readFile,cp,access,readdir,mkdtemp,rm,realpath} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {pgDocumentReviewFixture} from './helpers/pg-document-review-fixture.mjs';
import {inspectDocumentCandidatesInWorker} from '../src/server/document-review-worker-runner.mjs';
import {createWorkerInspectionSource,isWorkerInspectionSource} from '../src/server/document-inspection-source.mjs';
import {createDocumentReviewReader} from '../src/server/document-review.mjs';
const other='33333333-3333-4333-8333-333333333333';
test('real credential-free Worker processes every PG representation and strips private proof',async t=>{
 const f=await pgDocumentReviewFixture(t);
 assert.throws(()=>createWorkerInspectionSource({}),{code:'INVALID_INPUT'});assert.equal(isWorkerInspectionSource({read:()=>{}}),false);
 for(const representation of ['CANDIDATES','CHUNKS','REDACTION','ORIGINALS']){const r=await inspectDocumentCandidatesInWorker({...f.inspection,spanOffset:0,redactionEdits:[]},{representation});assert.equal(r.documents.length,1);assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.inspectionProof,undefined);assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);}
 await assert.rejects(access(f.source),{code:'ENOENT'});assert.equal(f.pgState.leased,0);assert.deepEqual(await readFile(path.join(f.pdir,'receipt.json')),f.receiptBytes);
});
test('unbranded source and main-supplied snapshot never bypass worker PG provenance',async t=>{
 const f=await pgDocumentReviewFixture(t);
 await assert.rejects(inspectDocumentCandidatesInWorker({...f.inspection,documentSource:{read:()=>({})}}),{code:'VALIDATION_ERROR'});
 await assert.rejects(inspectDocumentCandidatesInWorker({...f.inspection,documentSource:undefined,sourceSnapshot:await f.documentSource.read(f.record.id)}),{code:'STATE_INVALID'});
});
test('worker final PG role/source/COMMIT and post-lock artifact failures return no candidate',async t=>{
 for(const kind of ['role','revision','commit','artifact','indexArtifact']){
  const f=await pgDocumentReviewFixture(t);f.pgState.onMember=async n=>{if(n===2){if(kind==='role')f.pgState.role=null;if(kind==='revision')f.pgState.role='Admin';if(kind==='artifact')await writeFile(path.join(f.pdir,f.documentIds[0]+'.json'),'SYNTHETIC_CHANGED');}};
  f.pgState.failCommit=kind==='commit';const verifyIndex=kind==='indexArtifact'?()=>writeFile(path.join(f.pdir,f.documentIds[0]+'.json'),'SYNTHETIC_CHANGED'):undefined;
  await assert.rejects(inspectDocumentCandidatesInWorker({...f.inspection,verifyIndex}),{code:kind==='role'?'NOT_FOUND':kind==='revision'?'STALE_SOURCE':'DB_UNAVAILABLE'});assert.equal(f.pgState.leased,0);
 }
});
test('worker deadline and process-wide cap drain before another PG inspection succeeds',async t=>{
 const f=await pgDocumentReviewFixture(t);const pending=inspectDocumentCandidatesInWorker(f.inspection,{timeoutMs:1});
 await assert.rejects(inspectDocumentCandidatesInWorker(f.inspection),{code:'DB_UNAVAILABLE'});await assert.rejects(pending,{code:'DB_UNAVAILABLE'});assert.equal(f.pgState.leased,0);
 assert.equal((await inspectDocumentCandidatesInWorker(f.inspection)).documents.length,1);
});
test('PG reader binds principal privately, supports reentrant guard and keeps paged UI provenance',async t=>{
 const f=await pgDocumentReviewFixture(t),target={...f.target,documentId:f.documentIds[0]};
 await assert.rejects(f.reviewReader(f.target),{code:'VALIDATION_ERROR'});assert.throws(()=>f.bound({...f.target,principal:f.principal}),{code:'VALIDATION_ERROR'});
 const r=await f.bound.withStableProcessing(async()=>{assert.equal((await f.bound(f.target)).documents.length,1);return f.bound(target);});assert.equal(r.page.candidates.length,20);assert.equal(r.page.nextOffset,20);assert.equal(r.principal,undefined);assert.equal(r.inspectionProof,undefined);
 assert.equal((await f.bound({...target,offset:20})).page.candidates.length,1);assert.equal((await f.bound.readCompleteDocument(target)).document.candidates.length,21);
 for(const name of ['readChunkedDocument','readRedactedDocument','readOriginalPage'])assert.equal((await f.bound[name](target)).document.documentId,f.documentIds[0]);
 await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('foreign latest failed receipts do not select or invalidate local organization results',async t=>{
 const f=await pgDocumentReviewFixture(t),dir=path.join(path.dirname(f.pdir),'run-foreign');await cp(f.pdir,dir,{recursive:true});const foreign=structuredClone(f.receipt);foreign.processingRun='run-foreign';foreign.sourceIntegrity.organizationId=other;foreign.results=[{documentId:f.documentIds[0],status:'FAILED'}];await writeFile(path.join(dir,'receipt.json'),JSON.stringify(foreign));
 f.pgState.onMember=async n=>{if(n===3){foreign.observedAt=new Date(+f.clock()-1).toISOString();await writeFile(path.join(dir,'receipt.json'),JSON.stringify(foreign));}};
 const r=await f.bound({...f.target,documentId:f.documentIds[0]});assert.equal(r.documents[0].status,'REVIEW_REQUIRED');assert.equal(r.page.candidates.length,20);
 const foreignReader=f.reviewReader.forPrincipal({...f.principal,organizationId:other});assert.equal((await foreignReader(f.target)).documents[0].status,'SOURCE_PROCESSING_FAILED');await assert.rejects(foreignReader({...f.target,documentId:f.documentIds[0]}),{code:'STALE_SOURCE'});
});
test('same-organization latest failed processing blocks old success and list reads revalidate membership',async t=>{
 const f=await pgDocumentReviewFixture(t),dir=path.join(path.dirname(f.pdir),'run-newer');await cp(f.pdir,dir,{recursive:true});const next=structuredClone(f.receipt);next.processingRun='run-newer';next.observedAt=new Date(+f.clock()+1).toISOString();next.results=[{documentId:f.documentIds[0],status:'FAILED'}];await writeFile(path.join(dir,'receipt.json'),JSON.stringify(next));f.setNow(new Date(+f.clock()+2));
 assert.equal((await f.bound(f.target)).documents[0].status,'SOURCE_PROCESSING_FAILED');await assert.rejects(f.bound({...f.target,documentId:f.documentIds[0]}),{code:'STALE_SOURCE'});
 f.pgState.members=0;f.pgState.onMember=n=>{if(n===2)f.pgState.role=null;};await assert.rejects(f.bound(f.target),{code:'NOT_FOUND'});await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('escaped reads are drained under the same guard and cannot return after its scope closes',async t=>{
 const f=await pgDocumentReviewFixture(t);let pending;
 await f.bound.withStableProcessing(()=>{pending=f.bound({...f.target,documentId:f.documentIds[0]});void pending.catch(()=>{});});
 await assert.rejects(pending,{code:'DB_UNAVAILABLE'});assert.equal(f.pgState.leased,0);assert.equal((await f.bound(f.target)).documents.length,1);
 assert.ok((await readdir(path.join(f.cwd,'.runtime'))).every(n=>n!=='document-generation.lock'));
});
test('damaged PG provenance cannot hide a newer failure as legacy processing',async t=>{
 for(const kind of [undefined,'BROKEN']){const f=await pgDocumentReviewFixture(t),dir=path.join(path.dirname(f.pdir),'run-damaged');await cp(f.pdir,dir,{recursive:true});const next=structuredClone(f.receipt);next.processingRun='run-damaged';if(kind===undefined)delete next.sourceIntegrity.kind;else next.sourceIntegrity.kind=kind;next.results=[{documentId:f.documentIds[0],status:'FAILED'}];await writeFile(path.join(dir,'receipt.json'),JSON.stringify(next));await assert.rejects(f.bound({...f.target,documentId:f.documentIds[0]}),{code:'STATE_INVALID'});}
});
test('empty legacy workspace stays read-only NOT_PREPARED without creating a runtime directory',async t=>{
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'empty-review-')));t.after(()=>rm(cwd,{recursive:true,force:true}));const reader=createDocumentReviewReader({cwd}),target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),payloadHash:'c'.repeat(64)};
 assert.equal((await reader(target)).status,'NOT_PREPARED');assert.deepEqual(await readdir(cwd),[]);await assert.rejects(reader({...target,documentId:'d'.repeat(64)}),{code:'NOT_FOUND'});
});
test('shared admission covers initial PG inventory reads across different stores',async t=>{
 const a=await pgDocumentReviewFixture(t),b=await pgDocumentReviewFixture(t);let start,release;const entered=new Promise(r=>start=r),hold=new Promise(r=>release=r);a.pgState.onMember=async n=>{if(n===1){start();await hold;}};
 const pending=a.bound(a.target);await entered;
 try{await assert.rejects(b.bound(b.target),{code:'DB_UNAVAILABLE'});assert.equal(b.pgState.members,0);}finally{release();}
 assert.equal((await pending).documents.length,1);assert.equal((await b.bound(b.target)).documents.length,1);
});
