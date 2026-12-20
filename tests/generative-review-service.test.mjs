import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {generativeExecutorFixture} from './helpers/generative-executor-fixture.mjs';
import {createGenerativeReviewService} from '../src/server/generative-review-service.mjs';
import {apiKey} from './helpers/generative-fixture.mjs';
import {documentHash} from '../src/domain/document-decision.mjs';
import {verifyGenerativeReview} from '../public/generative-review.js';
import {EventEmitter} from 'node:events';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:60000};
async function fixture(t){const x=await generativeExecutorFixture(t),saved=await x.executor.executeGeneration(x.request()),service=createGenerativeReviewService({pool:x.pool,documentReviewReader:x.f.reviewReader,clock:x.f.clock});return {...x,saved,service,target:{principal:x.principal,tenderId:x.f.target.tenderId}};}
test('job history and result are separate, bounded, minimized current-native projections',opts,async t=>{
 const x=await fixture(t),list=await x.service.list(x.target);assert.equal(list.items.length,1);assert.equal(list.items[0].status,'DRAFT_STORED');assert.equal(list.items[0].chargedNano,'440');assert.equal(list.items[0].sourceCurrentness,'NOT_CHECKED');assert.equal(list.items[0].canRetry,false);assert.equal(list.executionUI,'READ_ONLY');
 const {summaryHash,...body}=list;assert.equal(summaryHash,documentHash(body));assert.ok(!JSON.stringify(list).includes('영상 장비'));assert.ok(!JSON.stringify(list).includes('credentialFingerprint'));
 const result=await x.service.get({...x.target,jobRequestId:x.saved.requestId});assert.equal(result.analyses.length,5);assert.equal(result.sourceCurrentness,'CURRENT_AT_READ');assert.equal(result.publicationAllowed,false);assert.equal(result.analysisReady,false);assert.equal(result.status,'REVIEW_REQUIRED');assert.equal(result.semanticValidation,'NOT_RUN');assert.equal(result.executionUI,'READ_ONLY');assert.ok(result.displayExpiresAt>result.observedAt);
 const tender={id:x.f.target.tenderId,source:{revisionId:x.f.target.revisionId},official:{revisionHash:x.f.target.payloadHash}};await verifyGenerativeReview(list,{tender});await verifyGenerativeReview(result,{tender,jobRequestId:x.saved.requestId});
 const c=result.analyses[0].items[0].citations[0];assert.equal(c.documentId,x.f.documentIds[0]);assert.equal(c.reviewVersion,1);assert.equal(c.kind,'ORIGINAL');assert.equal(c.quote,'영상 장비 유지보수 사업입니다.');assert.equal(c.originalEnd-c.originalStart,c.quote.length);
 const text=JSON.stringify(result);for(const forbidden of [apiKey,'credentialFingerprint','providerResponseId','resp_synthetic','approvalEvidenceHash','originalQuoteHash','mapping','inputBytes'])assert.ok(!text.includes(forbidden));
 assert.deepEqual((await x.service.list({...x.target,afterRequestId:x.saved.requestId})).items,[]);for(const limit of [0,51,1.2])await assert.rejects(x.service.list({...x.target,limit}),{code:'VALIDATION_ERROR'});
 assert.equal(x.calls(),1);
});
test('checked-out client asynchronous error returns a fixed failure and discards the connection',async()=>{
 const client=new EventEmitter();let discarded=false;client.release=error=>{discarded=error instanceof Error;};client.query=()=>{queueMicrotask(()=>client.emit('error',Error('PRIVATE_DB_ERROR')));return new Promise(()=>{});};
 const service=createGenerativeReviewService({pool:{connect:async()=>client},documentReviewReader:async()=>{}});await assert.rejects(service.checkAccess({principal:{organizationId:randomUUID(),actorId:randomUUID()},tenderId:'a'.repeat(64)}),{code:'DB_UNAVAILABLE'});assert.equal(discarded,true);assert.equal(client.listenerCount('error'),0);
});
test('history distinguishes reservations unknown charge failed settlement and missing results, with bounded pagination',opts,async t=>{
 const x=await generativeJobFixture({limitNano:20000});t.after(x.cleanup);const {policyId}=await x.repo.approve({principal:x.principal,spec:x.spec}),ids=new Map();
 for(const state of ['RESERVED_OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','NOT_SENT','FAILED_SETTLED','RESULT_MISSING']){const binding=x.binding(),grant=await x.repo.authorizeAndReserve({principal:x.principal,policyId,binding});ids.set(state,binding.requestId);if(state==='RESERVED_OUTCOME_UNKNOWN')continue;
  const attempted=state!=='NOT_SENT',usage=['FAILED_SETTLED','RESULT_MISSING'].includes(state)?{inputTokens:100,outputTokens:80,totalTokens:180}:null;
  await x.repo.settle({organizationId:x.principal.organizationId,outcome:{requestId:binding.requestId,reservationId:grant.reservationId,policyId,inputHash:binding.inputHash,status:state==='RESULT_MISSING'?'SUCCEEDED':'FAILED',code:state==='RESULT_MISSING'?null:'NETWORK_ERROR',attempted,providerResponseId:attempted?'resp_synthetic':null,usage,chargeStatus:usage?'USAGE_REPORTED':attempted?'UNKNOWN':'NOT_SENT'}});
 }
 let reads=0;const service=createGenerativeReviewService({pool:x.pool,documentReviewReader:async()=>{reads++;throw Error('PRIVATE_SOURCE');}}),target={principal:x.principal,tenderId:x.input.tenderId},all=await service.list(target);
 for(const [state,id] of ids)assert.equal(all.items.find(j=>j.jobRequestId===id).status,state);assert.equal(all.items.find(j=>j.status==='NOT_SENT').chargedNano,'0');assert.equal(all.items.find(j=>j.status==='RECONCILIATION_REQUIRED').chargedNano,null);
 const seen=[];let afterRequestId=null;do{const page=await service.list({...target,afterRequestId,limit:2});seen.push(...page.items.map(j=>j.jobRequestId));afterRequestId=page.nextCursor;}while(afterRequestId);assert.deepEqual(seen,all.items.map(j=>j.jobRequestId));assert.equal(reads,0);
 await x.pool.query('ALTER TABLE generative_job DISABLE TRIGGER generative_no_change');await x.pool.query("UPDATE generative_job SET valid_until=clock_timestamp()-interval '1 second' WHERE request_id=$1",[ids.get('RESERVED_OUTCOME_UNKNOWN')]);assert.equal((await service.list(target)).items.find(j=>j.jobRequestId===ids.get('RESERVED_OUTCOME_UNKNOWN')).status,'RECONCILIATION_REQUIRED');
});
test('target and organization mismatch, Viewer and inactive membership are rejected before private source access',opts,async t=>{
 const x=await fixture(t);let reads=0;const reader=async(...args)=>{reads++;return x.f.reviewReader(...args);};Object.assign(reader,x.f.reviewReader);const service=createGenerativeReviewService({pool:x.pool,documentReviewReader:reader,clock:x.f.clock});
 for(const target of [{...x.target,tenderId:'a'.repeat(64)},{...x.target,principal:{...x.principal,organizationId:x.other}}])await assert.rejects(service.get({...target,jobRequestId:x.saved.requestId}),{code:'NOT_FOUND'});
 for(const [set,code] of [["role='Viewer'",'FORBIDDEN'],['active=false','NOT_FOUND']]){await x.pool.query(`UPDATE workflow_member SET ${set} WHERE organization_id=$1 AND actor_id=$2`,[x.principal.organizationId,x.principal.actorId]);await assert.rejects(service.list(x.target),{code});await assert.rejects(service.get({...x.target,jobRequestId:x.saved.requestId}),{code});}
 assert.equal(reads,0);await assert.rejects(service.get({...x.target,jobRequestId:randomUUID(),documentIds:x.f.documentIds}),{code:'VALIDATION_ERROR'});
});
test('new native review leaves history visible but refuses stale quotes',opts,async t=>{
 const x=await fixture(t);await x.reviewAgain();const list=await x.service.list(x.target);assert.equal(list.items[0].status,'DRAFT_STORED');assert.equal(list.items[0].sourceCurrentness,'NOT_CHECKED');await assert.rejects(x.service.get({...x.target,jobRequestId:x.saved.requestId}),{code:'STALE_SOURCE'});
});
test('stored-selection tampering and ledger corruption fail closed, not empty history',opts,async t=>{
 const x=await fixture(t);await x.pool.query('ALTER TABLE generative_result DISABLE TRIGGER generative_no_change');await x.pool.query("UPDATE generative_result SET evidence_hash=$1",['f'.repeat(64)]);await assert.rejects(x.service.get({...x.target,jobRequestId:x.saved.requestId}),{code:'STATE_INVALID'});
 await x.pool.query('ALTER TABLE generative_settlement DISABLE TRIGGER generative_no_change');await x.pool.query("UPDATE generative_settlement SET charged_nano='441'");await assert.rejects(x.service.list(x.target),{code:'STATE_INVALID'});
});
