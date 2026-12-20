import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {access,readFile,writeFile} from 'node:fs/promises';import path from 'node:path';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
import {createPostgresGenerativeCountsRepository} from '../src/server/db/postgres-generative-counts.mjs';
import {createGenerativeCountSourceReader} from '../src/server/generative-count-source.mjs';
import {createGenerativeSourceReader} from '../src/server/generative-source.mjs';
import {createPostgresDocumentRedactionRepository} from '../src/server/db/postgres-document-redactions.mjs';
import {verifiedTokenCountReceipt} from '../src/server/providers/openai-input-tokens.mjs';
import {sha} from '../src/server/generative-contract.mjs';import {apiKey,model} from './helpers/generative-fixture.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:60000};
async function fixture(t,{review=true,batchIndex=0}={}){
 const db=await generativeJobFixture();t.after(db.cleanup);const f=await documentSourceFixture(t,{state:db.state,documents:[{texts:Array.from({length:130},(_,i)=>'합성 검토 조항 '+i)},{texts:['다른 합성 문서']}]});
 const reviewAgain=async documentId=>{const redactionReader=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:[documentId],clock:f.clock}),repo=createPostgresDocumentRedactionRepository({pool:db.pool,redactionReader}),target={principal:db.principal,tenderId:f.target.tenderId,documentId},view=await repo.get(target);return repo.execute({...target,command:{requestId:randomUUID(),expectedVersion:view.version,scopeHash:view.scopeHash,edits:[],decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true}});};
 if(review)for(const id of f.documentIds)await reviewAgain(id);
 const reader=createGenerativeCountSourceReader({documentReviewReader:f.reviewReader,documentIds:f.documentIds,batchIndex,clock:f.clock}),repo=createPostgresGenerativeCountsRepository({pool:db.pool,sourceReader:reader});
 const inspect=()=>repo.inspectSource({principal:db.principal,tenderId:f.target.tenderId,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256});
 const approve=async()=>repo.approve({principal:db.principal,spec:{...await inspect(),approvalEvidenceHash:sha('synthetic human count approval'),dataControlsHash:sha('synthetic controls'),countChargePolicyHash:sha('synthetic unknown count charge acceptance'),unknownChargeAcknowledged:true,maxCalls:2}});
 const execute=(policyId,more={})=>repo.executeCount({principal:db.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100}),...more});
 return {...db,f,reader,countRepo:repo,inspect,approve,execute,reviewAgain};
}
test('pending count COMMIT cancellation observes connection end before native guard release',opts,async t=>{
 const x=await fixture(t),{policyId}=await x.approve(),controller=new AbortController(),events=[],guard=x.reader.withStableProcessing;let phase=0,guardPhase=0;
 x.reader.withStableProcessing=async(...args)=>{const n=++guardPhase;try{return await guard(...args);}finally{if(n===2)events.push('guardExit');}};
 const pool={connect:async()=>{const c=await x.pool.connect(),n=++phase;if(n===2)c.on('end',()=>events.push('connectionEnd'));return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:e=>{if(n===2)events.push('release');return c.release(e);},query:async arg=>{if(n===2&&arg.text==='COMMIT'){events.push('commitPending');controller.abort();await sleep(60);}return c.query(arg);}};}};
 const repo=createPostgresGenerativeCountsRepository({pool,sourceReader:x.reader});await assert.rejects(repo.executeCount({principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,signal:controller.signal,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100})}),{code:'CANCELLED',attempted:true});await sleep(80);assert.deepEqual(events,['commitPending','release','connectionEnd','guardExit']);await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('native reviewed sources reconstruct a bodyless preparation and execute the exact batch under a durable audit',opts,async t=>{
 const x=await fixture(t),prepared=await x.inspect();assert.ok(!JSON.stringify(prepared).includes('합성 검토'));assert.equal(prepared.input,undefined);const {policyId}=await x.approve();let calls=0;
 const requestId=randomUUID(),result=await x.execute(policyId,{requestId,fetchImpl:async(_,options)=>{calls++;assert.equal(sha(options.body),prepared.tokenCountBodyHash);return Response.json({object:'response.input_tokens',input_tokens:100});}});
 assert.equal(verifiedTokenCountReceipt(result).requestBodyHash,prepared.requestBodyHash);assert.equal(result.executionAllowed,false);assert.equal(result.generationPerformed,false);assert.equal(calls,1);
 await assert.rejects(x.execute(policyId,{requestId}),{code:'REQUEST_USED'});const jobs=await x.countRepo.listOperations({principal:x.principal,policyId});assert.equal(jobs.items[0].status,'COUNTED_CHARGE_UNKNOWN');await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('unreviewed documents and a mismatched document selection, batch, or splitting rule cannot reach fetch',opts,async t=>{
 const unreviewed=await fixture(t,{review:false});await assert.rejects(unreviewed.inspect(),{code:'STALE_SOURCE'});
 const x=await fixture(t),{policyId}=await x.approve();let calls=0;
 for(const selection of [{documentIds:[x.f.documentIds[0]]},{batchIndex:1},{maxSourcesPerRequest:64}]){const reader=createGenerativeCountSourceReader({documentReviewReader:x.f.reviewReader,documentIds:x.f.documentIds,clock:x.f.clock,...selection}),repo=createPostgresGenerativeCountsRepository({pool:x.pool,sourceReader:reader});await assert.rejects(repo.executeCount({principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>{calls++;throw Error('unexpected');}}),{code:'STALE_SOURCE'});}
 assert.equal(calls,0);assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_count_operation')).rows[0].n,0);
});
test('authority and source locks remain held through response body and audit, not just admission',opts,async t=>{
 const x=await fixture(t),{policyId}=await x.approve(),other=await x.pool.connect();
 const probe=async(sql,values)=>{await other.query('BEGIN');await other.query("SET LOCAL lock_timeout='100ms'");try{await assert.rejects(other.query(sql,values),{code:'55P03'});}finally{await other.query('ROLLBACK');}};
 try{const result=await x.execute(policyId,{fetchImpl:async()=>{
  await access(path.join(x.f.cwd,'.runtime/document-generation.lock'));
  await probe("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);
  await probe('SELECT * FROM generative_count_policy WHERE organization_id=$1 AND id=$2 FOR UPDATE',[x.principal.organizationId,policyId]);
  await probe('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${x.principal.organizationId}:${x.f.target.tenderId}:${x.f.documentIds[0]}`]);
  await probe('UPDATE tender SET id=id WHERE id=$1',[x.f.target.tenderId]);
  return new Response(new ReadableStream({async start(controller){await probe('SELECT * FROM generative_count_policy WHERE organization_id=$1 AND id=$2 FOR UPDATE',[x.principal.organizationId,policyId]);controller.enqueue(new TextEncoder().encode(JSON.stringify({object:'response.input_tokens',input_tokens:100})));controller.close();}}),{headers:{'content-type':'application/json'}});
 }});assert.equal(result.status,'COUNTED');}finally{other.release();}
});
test('revocation, role loss, review version or native source changes in the admission gap prevent sending',opts,async t=>{
 for(const change of ['revoke','role','review','source']){const x=await fixture(t),{policyId}=await x.approve(),original=x.reader.withStableProcessing;let phase=0,calls=0;
  x.reader.withStableProcessing=async(...args)=>{const result=await original(...args);if(++phase===1){if(change==='revoke')await x.countRepo.revoke({principal:x.principal,policyId});if(change==='role')await x.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);if(change==='review')await x.reviewAgain(x.f.documentIds[0]);if(change==='source'){const file=path.join(x.f.pdir,x.f.documentIds[0]+'.json'),data=JSON.parse(await readFile(file,'utf8'));data.segments[0].text='합성 원문 변경';await writeFile(file,JSON.stringify(data));}}return result;};
  await assert.rejects(x.execute(policyId,{fetchImpl:async()=>{calls++;throw Error('unexpected');}}),{code:change==='revoke'?'POLICY_DENIED':change==='role'?'FORBIDDEN':'STALE_SOURCE'});assert.equal(calls,0);const rows=(await x.pool.query('SELECT outcome FROM generative_count_audit')).rows;assert.equal(rows.length,1);assert.equal(rows[0].outcome.chargeStatus,'NOT_SENT');
 }
});
test('external cancellation before send and during fetch preserves an accurate audit and never issues a receipt',opts,async t=>{
 for(const when of ['gap','fetch']){const x=await fixture(t),{policyId}=await x.approve(),controller=new AbortController();let calls=0;
  if(when==='gap'){const guard=x.reader.withStableProcessing;let phase=0;x.reader.withStableProcessing=async(...args)=>{const result=await guard(...args);if(++phase===1)controller.abort();return result;};}
  await assert.rejects(x.execute(policyId,{signal:controller.signal,fetchImpl:async()=>{calls++;controller.abort();return Response.json({object:'response.input_tokens',input_tokens:100});}}),{code:'CANCELLED',attempted:when==='fetch'});
  assert.equal(calls,when==='fetch'?1:0);const o=(await x.pool.query('SELECT outcome FROM generative_count_audit')).rows[0].outcome;assert.equal(o.code,'CANCELLED');assert.equal(o.chargeStatus,when==='fetch'?'UNKNOWN':'NOT_SENT');assert.equal(o.inputTokens,null);await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 }
});
test('real lease backend termination cancels the count and preserves attempted-unknown audit after releasing locks',opts,async t=>{
 const x=await fixture(t),{policyId}=await x.approve(),failed=Promise.withResolvers();let index=0,leasePid,calls=0;
 const pool={connect:async()=>{const c=await x.pool.connect();if(++index===2){leasePid=c.processID;c.once('error',()=>failed.resolve());}return c;}},repo=createPostgresGenerativeCountsRepository({pool,sourceReader:x.reader});
 await assert.rejects(repo.executeCount({principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async(_,options)=>{calls++;assert.equal((await x.pool.query('SELECT pg_terminate_backend(pid) killed FROM pg_stat_activity WHERE pid=$1 AND datname=$2',[leasePid,x.config.database])).rows[0].killed,true);await failed.promise;assert.equal(options.signal.aborted,true);return Response.json({object:'response.input_tokens',input_tokens:100});}}),{code:'AUDIT_UNAVAILABLE',attempted:true});
 assert.equal(calls,1);const rows=(await x.pool.query('SELECT outcome FROM generative_count_audit')).rows;assert.equal(rows.length,1);assert.equal(rows[0].outcome.chargeStatus,'UNKNOWN');assert.equal(rows[0].outcome.inputTokens,null);assert.equal(rows[0].outcome.code,'CANCELLED');await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('ambiguous admission or lease COMMIT never exposes a receipt and never permits a second send',opts,async t=>{
 for(const failurePhase of [1,2]){const x=await fixture(t),{policyId}=await x.approve();let phase=0,calls=0;
  const pool={connect:async()=>{const c=await x.pool.connect(),n=++phase;return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{const result=await c.query(arg);if(n===failurePhase&&arg.text==='COMMIT')throw Error('synthetic acknowledgment loss');return result;}};}};
  const repo=createPostgresGenerativeCountsRepository({pool,sourceReader:x.reader}),request={principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>{calls++;return Response.json({object:'response.input_tokens',input_tokens:100});}};
  await assert.rejects(repo.executeCount(request),{code:'DB_UNAVAILABLE'});assert.equal(calls,failurePhase===1?0:1);await assert.rejects(x.countRepo.executeCount(request),{code:'REQUEST_USED'});assert.equal(calls,failurePhase===1?0:1);
  const list=await x.countRepo.listOperations({principal:x.principal,policyId});assert.equal(list.items[0].status,failurePhase===1?'ADMITTED_OUTCOME_UNKNOWN':'COUNTED_CHARGE_UNKNOWN');
 }
});
test('a legitimate response taking longer than the old idle timeout keeps its authority transaction alive',opts,async t=>{
 const x=await fixture(t),{policyId}=await x.approve();const result=await x.execute(policyId,{timeoutMs:10000,fetchImpl:async()=>{await sleep(5500);return Response.json({object:'response.input_tokens',input_tokens:100});}});assert.equal(result.status,'COUNTED');assert.equal((await x.countRepo.listOperations({principal:x.principal,policyId})).items[0].status,'COUNTED_CHARGE_UNKNOWN');
});
test('both native wire batches are independently approved and counted without dropping selected sources',opts,async t=>{
 const x=await fixture(t),ids=[],sizes=[];
 for(const batchIndex of [0,1]){const reader=createGenerativeCountSourceReader({documentReviewReader:x.f.reviewReader,documentIds:x.f.documentIds,batchIndex,clock:x.f.clock}),repo=createPostgresGenerativeCountsRepository({pool:x.pool,sourceReader:reader}),prepared=await repo.inspectSource({principal:x.principal,tenderId:x.f.target.tenderId,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256});
  const {policyId}=await repo.approve({principal:x.principal,spec:{...prepared,approvalEvidenceHash:sha('synthetic approval '+batchIndex),dataControlsHash:sha('synthetic controls'),countChargePolicyHash:sha('synthetic charge acknowledgment'),unknownChargeAcknowledged:true,maxCalls:1}});
  await repo.executeCount({principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async(_,options)=>{const sources=JSON.parse(JSON.parse(options.body).input[0].content[0].text).sources;sizes.push(sources.length);ids.push(...sources.map(s=>s.id));return Response.json({object:'response.input_tokens',input_tokens:100});}});
 }
 assert.deepEqual(sizes,[128,3]);assert.equal(ids.length,131);assert.equal(new Set(ids).size,131);assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_count_audit')).rows[0].n,2);
});
test('a count attempt remains UNKNOWN even when the audit callback never starts',opts,async t=>{
 const x=await fixture(t),{policyId}=await x.approve(),original=performance.now.bind(performance),descriptor=Object.getOwnPropertyDescriptor(performance,'now');let calls=0,clockReads=0;
 try{await assert.rejects(x.execute(policyId,{fetchImpl:async(_,options)=>{calls++;options.signal.addEventListener('abort',()=>{Object.defineProperty(performance,'now',{configurable:true,value:()=>original()+(++clockReads===2?6000:0)});},{once:true});return Response.json({object:'response.input_tokens',input_tokens:100});}}),{code:'AUDIT_UNAVAILABLE',attempted:true});}
 finally{if(descriptor)Object.defineProperty(performance,'now',descriptor);else delete performance.now;}
 assert.equal(calls,1);const o=(await x.pool.query('SELECT outcome FROM generative_count_audit')).rows[0].outcome;assert.equal(o.status,'FAILED');assert.equal(o.code,'AUDIT_UNAVAILABLE');assert.equal(o.attempted,true);assert.equal(o.chargeStatus,'UNKNOWN');assert.equal(o.inputTokens,null);assert.equal(o.responseHash,null);
});
test('changing only the split selector invalidates approval even when a tiny input produces identical wire bytes',opts,async t=>{
 const x=await fixture(t),selected=[x.f.documentIds[1]],options={documentReviewReader:x.f.reviewReader,documentIds:selected,clock:x.f.clock};
 const one=createPostgresGenerativeCountsRepository({pool:x.pool,sourceReader:createGenerativeCountSourceReader(options)}),two=createPostgresGenerativeCountsRepository({pool:x.pool,sourceReader:createGenerativeCountSourceReader({...options,maxSourcesPerRequest:64})});
 const query={principal:x.principal,tenderId:x.f.target.tenderId,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256},a=await one.inspectSource(query),b=await two.inspectSource(query);assert.equal(a.tokenCountBodyHash,b.tokenCountBodyHash);assert.equal(a.inputHash,b.inputHash);assert.notEqual(a.sourceScopeHash,b.sourceScopeHash);
 const {policyId}=await one.approve({principal:x.principal,spec:{...a,approvalEvidenceHash:sha('synthetic'),dataControlsHash:sha('synthetic controls'),countChargePolicyHash:sha('synthetic charge acknowledgment'),unknownChargeAcknowledged:true,maxCalls:1}});let calls=0;
 await assert.rejects(two.executeCount({principal:x.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>{calls++;throw Error('unexpected');}}),{code:'STALE_SOURCE'});assert.equal(calls,0);
});
