import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {access,writeFile,mkdir} from 'node:fs/promises';import path from 'node:path';
import {createPgDocumentReviewQa,qaCookies,qaSetupFailure} from '../scripts/qa-pg-document-review.mjs';
import {createPostgresDocumentDecisionRepository} from '../src/server/db/postgres-document-decisions.mjs';
import {verifyDocumentReview} from '../public/document-review.js';
import {createGenerativeReviewService} from '../src/server/generative-review-service.mjs';
import {createGenerativeCountSourceReader} from '../src/server/generative-count-source.mjs';
import {createPostgresGenerativeExecutor} from '../src/server/db/postgres-generative-executor.mjs';
import {createPostgresGenerativeCountsRepository} from '../src/server/db/postgres-generative-counts.mjs';
import {prepareGenerativeWire} from '../src/server/generative-wire.mjs';
import {sha,GENERATIVE_PROMPT_VERSION} from '../src/server/generative-contract.mjs';
import {model,apiKey,envelope} from './helpers/generative-fixture.mjs';
const native=(name,fn)=>test(name,{skip:process.env.DOCUMENT_PG_REVIEW_SESSION_TEST==='1'?false:'Explicit owned PostgreSQL SESSION gate',timeout:90000},fn);
test('QA setup never upgrades dependency cleanup failure to clean shutdown',()=>{
 const ownedDatabase='bidwise_workspace_qa_'+'a'.repeat(32),dependency=Object.assign(Error('OWNED_WORKSPACE_CLEANUP_UNCONFIRMED'),{ownedDatabase});
 for(const local of [true,false]){const failure=qaSetupFailure(dependency,local);assert.equal(failure.cleanupConfirmed,false);assert.equal(failure.message,'QA_CLEANUP_UNCONFIRMED');assert.equal(failure.ownedDatabase,ownedDatabase);}
 assert.equal(qaSetupFailure(Object.assign(Error('OTHER'),{cleanupConfirmed:false}),true).cleanupConfirmed,false);
 assert.equal(qaSetupFailure(Error('SETUP_FAILED'),true).cleanupConfirmed,true);assert.equal(qaSetupFailure(Error('SETUP_FAILED'),false).cleanupConfirmed,false);
});
const decision=scopeHash=>({requestId:randomUUID(),expectedVersion:0,scopeHash,decision:'APPROVE_INTERNAL',reasonCode:'REVIEWED_SCOPE',scopeOnly:true,reviewedAllCandidates:true});
async function fixture(t){const f=await createPgDocumentReviewQa();t.after(f.close);await assert.rejects(access(f.source),{code:'ENOENT'});return f;}
async function login(f){
 const r=await f.auth('/sign-in/email',{email:f.email,password:f.password});assert.equal(r.status,200);const pre=qaCookies(r);
 assert.equal((await f.auth('/two-factor/enable',{password:f.password},pre)).status,200);
 const verified=await f.auth('/two-factor/verify-totp',{code:await f.otp()},pre);assert.equal(verified.status,200);return {pre,cookie:qaCookies(verified)};
}
async function view(response){assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);return response.json();}
native('real Auth/TOTP PG Worker HTTP covers pages, review writes, role loss, logout and current source',async t=>{
 const f=await fixture(t),base=f.origin+`/api/v1/tenders/${f.target.tenderId}`,doc=f.documentIds[0],route=base+'/document-review';
 assert.equal((await fetch(route)).status,401);const {pre,cookie}=await login(f),headers={cookie};
 assert.equal((await fetch(route,{headers:{cookie:pre}})).status,401);
 for(const adminOnly of ['/api/v1/users','/api/v1/invitations'])assert.equal((await fetch(f.origin+adminOnly,{headers})).status,403);
 const inventory=await view(await fetch(route,{headers}));assert.equal(inventory.documents.length,1);assert.equal(inventory.page,null);await verifyDocumentReview(inventory,f.target);
 for(const offset of [0,20]){const page=await view(await fetch(route+`?documentId=${doc}&offset=${offset}`,{headers}));await verifyDocumentReview(page,f.target,doc,offset);assert.equal(page.page.candidates.length,offset===0?20:1);assert.equal(page.externalAITransfer,false);assert.ok(!JSON.stringify(page).includes(f.principal.actorId));}
 for(const query of ['?principal=anything','?organizationId='+randomUUID(),'?sourceSnapshot={}'])assert.equal((await fetch(route+query,{headers})).status,400);
 const csrf=(await view(await fetch(f.origin+'/api/v1/session',{headers}))).csrfToken,writeHeaders={...headers,origin:f.origin,'content-type':'application/json','x-csrf-token':csrf};
 const droute=base+`/document-decisions?documentId=${doc}`,before=await view(await fetch(droute,{headers})),command=decision(before.scopeHash);
 assert.equal(before.version,0);assert.equal((await fetch(droute,{method:'POST',headers:{...writeHeaders,'x-csrf-token':'x'},body:JSON.stringify(command)})).status,403);
 const saved=await view(await fetch(droute,{method:'POST',headers:writeHeaders,body:JSON.stringify(command)}));assert.equal(saved.recorded.version,1);assert.equal(saved.externalAITransfer,false);
 const rroute=base+`/document-redactions?documentId=${doc}`,redaction=await view(await fetch(rroute,{headers}));
 assert.equal((await fetch(base+`/document-redaction-originals?documentId=${doc}&scopeHash=${redaction.scopeHash}&version=0`,{headers})).status,200);
 const draft={requestId:randomUUID(),expectedVersion:0,scopeHash:redaction.scopeHash,edits:[],decision:'SAVE_DRAFT',reviewedAllEdits:false,acknowledgedSourceLimits:false};
 assert.equal((await fetch(rroute,{method:'POST',headers:writeHeaders,body:JSON.stringify(draft)})).status,200);
 const batch=await f.generativeBatchPlanService.get({principal:f.principal,tenderId:f.target.tenderId,documentIds:[doc]});assert.ok(batch.summaryHash);
 await f.setRole('Viewer');for(const endpoint of [route,droute,rroute]){const rejected=await fetch(endpoint,{headers});assert.equal(rejected.status,403);assert.ok(!(await rejected.text()).includes('합성 제출 조항'));}
 assert.equal((await fetch(droute,{method:'POST',headers:writeHeaders,body:JSON.stringify(command)})).status,403);
 await f.setRole('Reviewer');await f.pool.query("UPDATE tender SET title='SYNTHETIC TAMPER' WHERE id=$1",[f.target.tenderId]);
 const invalid=await fetch(route,{headers});assert.equal(invalid.status,503);assert.ok(!(await invalid.text()).includes('SYNTHETIC TAMPER'));
 await f.pool.query('UPDATE tender SET title=$2 WHERE id=$1',[f.target.tenderId,f.record.title]);assert.equal((await fetch(route,{headers})).status,200);
 assert.equal((await f.auth('/sign-out',{},cookie)).status,200);for(const endpoint of [route,droute,rroute])assert.equal((await fetch(endpoint,{headers})).status,401);
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n,1);assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_redaction')).rows[0].n,1);
});

native('PG organization receipts and newest same-organization failure cannot reveal older text',async t=>{
 const f=await fixture(t),other=randomUUID(),principal={...f.principal,organizationId:other},doc=f.documentIds[0];
 await f.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'foreign-qa','SYNTHETIC')",[other]);await f.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[other,principal.actorId]);
 const list=await f.readRepository.documentReview({principal,tenderId:f.target.tenderId,documentId:null,offset:0});assert.equal(list.status,'NOT_PREPARED');assert.deepEqual(list.documents,[]);
 await assert.rejects(f.reviewReader.forPrincipal(principal)({...f.target,documentId:doc}),{code:'NOT_FOUND'});
 const failed=structuredClone(f.receipt),run='run-newest-failed';failed.processingRun=run;failed.observedAt=new Date(+f.clock()+1).toISOString();failed.results[0].status='FAILED';f.setNow(failed.observedAt);
 const dir=path.join(f.cwd,'.runtime/private-document-analysis',run);await mkdir(dir,{mode:0o700});await writeFile(path.join(dir,'receipt.json'),JSON.stringify(failed),{mode:0o600});
 const current=await f.readRepository.documentReview({principal:f.principal,tenderId:f.target.tenderId,documentId:null,offset:0});assert.equal(current.documents[0].status,'SOURCE_PROCESSING_FAILED');
 await assert.rejects(f.reviewReader.forPrincipal(f.principal)({...f.target,documentId:doc}),{code:'STALE_SOURCE'});
});

async function observeLock(pool,pid){const deadline=Date.now()+1500;while(Date.now()<deadline){if((await pool.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[pid])).rows[0]?.wait_event_type==='Lock')return;await new Promise(r=>setTimeout(r,20));}assert.fail('Writer did not enter PostgreSQL lock wait');}
native('outer tender then writer advisory then inner publication rejects safely and releases all guards',async t=>{
 const f=await fixture(t),target={principal:f.principal,tenderId:f.target.tenderId,documentId:f.documentIds[0]},before=await f.documentDecisionRepository.get(target),writer=await f.pool.connect();
 let writerTask,writerDone=false,writerError,readerCalls=0;
 const reader=async input=>{
  readerCalls++;await writer.query('BEGIN');await writer.query("SET LOCAL statement_timeout='10s'");
  const pid=(await writer.query('SELECT pg_backend_pid() pid')).rows[0].pid;await writer.query('SELECT pg_advisory_xact_lock($1)',[73103002]);
  writerTask=writer.query('UPDATE tender SET title=title WHERE id=$1',[f.target.tenderId]).then(async()=>{await writer.query('COMMIT');writerDone=true;}).catch(e=>{writerError=e;});
  await observeLock(f.pool,pid);assert.equal(writerDone,false);return f.reviewReader(input);
 };reader.withStableProcessing=f.reviewReader.withStableProcessing;
 const repo=createPostgresDocumentDecisionRepository({pool:f.pool,documentReviewReader:reader});
 try{
  const started=performance.now();await assert.rejects(repo.execute({...target,command:decision(before.scopeHash)}),{code:'DB_UNAVAILABLE'});assert.ok(performance.now()-started<10000);assert.equal(readerCalls,1);
  await writerTask;assert.equal(writerError,undefined);assert.equal(writerDone,true);assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n,0);
  await assert.rejects(access(path.join(f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
  assert.equal((await f.documentDecisionRepository.get(target)).version,0);assert.equal((await f.documentDecisionRepository.execute({...target,command:decision(before.scopeHash)})).recorded.version,1);
 }finally{await writerTask;try{await writer.query('ROLLBACK');}finally{writer.release();}}
});

native('stored synthetic generation is revalidated through the principal-bound PG reader; foreign and revoked access stop first',async t=>{
 const f=await fixture(t),p=f.principal,doc=f.documentIds[0];
 await f.pool.query("UPDATE workflow_member SET role='Admin' WHERE organization_id=$1 AND actor_id=$2",[p.organizationId,p.actorId]);
 const target={principal:p,tenderId:f.target.tenderId,documentId:doc},before=await f.documentRedactionService.get(target);
 await f.documentRedactionService.execute({...target,command:{requestId:randomUUID(),expectedVersion:0,scopeHash:before.scopeHash,edits:[],decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true}});
 const reader=createGenerativeCountSourceReader({documentReviewReader:f.reviewReader.forPrincipal(p),documentIds:[doc],clock:f.clock}),executor=createPostgresGenerativeExecutor({pool:f.pool,sourceReader:reader}),client=await f.pool.connect();let snapshot;
 try{await client.query('BEGIN');snapshot=await reader.withStableProcessing(()=>reader.readEvidence({principal:p,target:f.target,query:(text,values)=>client.query(text,values),role:'Admin',signal:new AbortController().signal,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256}));await client.query('COMMIT');}finally{client.release();}
 const wire=prepareGenerativeWire(snapshot.input,{model,maxOutputTokens:256}),budgetId=randomUUID(),spec={budgetId,...f.target,inputHash:wire.inputHash,inputBytes:wire.inputBytes,requestBodyHash:wire.requestBodyHash,sourceScopeHash:snapshot.sourceScopeHash,model,promptVersion:GENERATIVE_PROMPT_VERSION,credentialFingerprint:sha(apiKey),maxInputTokens:1000,maxOutputTokens:256,inputUnitNano:2,outputUnitNano:3,approvalEvidenceHash:sha('synthetic fixture approval'),dataControlsHash:sha('synthetic controls'),rateEvidenceHash:sha('synthetic rates'),validUntil:new Date(Date.now()+3600000).toISOString()};
 await executor.createBudget({principal:p,command:{budgetId,credentialFingerprint:sha(apiKey),limitNano:10000}});const {policyId}=await executor.approve({principal:p,spec});
 const counts=createPostgresGenerativeCountsRepository({pool:f.pool,sourceReader:reader}),info=await counts.inspectSource({principal:p,tenderId:f.target.tenderId,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256});
 const countPolicy=await counts.approve({principal:p,spec:{...info,approvalEvidenceHash:sha('synthetic count approval'),dataControlsHash:sha('synthetic count controls'),countChargePolicyHash:sha('synthetic policy'),unknownChargeAcknowledged:true,maxCalls:1}});
 const countResult=await counts.executeCount({principal:p,policyId:countPolicy.policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100})});
 const evidence={countResult,limits:{model,contextTokens:4096,maxOutputTokens:8192,evidenceHash:sha('synthetic limits'),validUntil:spec.validUntil},rates:{model,credentialFingerprint:sha(apiKey),currency:'USD_NANO',inputUnitNano:2,outputUnitNano:3,evidenceHash:spec.rateEvidenceHash,validUntil:spec.validUntil}};
 let mockCalls=0;const saved=await executor.executeGeneration({principal:p,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,evidence,fetchImpl:async()=>{mockCalls++;return Response.json(envelope(snapshot.input));}});assert.equal(mockCalls,1);
 const seen=[],spy=Object.assign((...args)=>f.reviewReader(...args),f.reviewReader);spy.forPrincipal=principal=>{seen.push(structuredClone(principal));return f.reviewReader.forPrincipal(principal);};
 const service=createGenerativeReviewService({pool:f.pool,documentReviewReader:spy,clock:f.clock}),request={principal:p,tenderId:f.target.tenderId,jobRequestId:saved.requestId},result=await service.get(request);
 assert.deepEqual(seen,[p]);assert.equal(result.sourceCurrentness,'CURRENT_AT_READ');assert.equal(result.analysisReady,false);assert.equal(result.publicationAllowed,false);assert.equal(result.analyses[0].items[0].citations[0].quote,snapshot.input.sources[0].text);
 const other=randomUUID();await f.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'result-foreign','SYNTHETIC')",[other]);await f.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[other,p.actorId]);
 await assert.rejects(service.get({...request,principal:{...p,organizationId:other}}),{code:'NOT_FOUND'});await f.setRole('Viewer');await assert.rejects(service.get(request),{code:'FORBIDDEN'});assert.deepEqual(seen,[p]);assert.equal(mockCalls,1);
});
