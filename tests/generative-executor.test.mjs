import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {access,readFile,writeFile} from 'node:fs/promises';import path from 'node:path';import {setTimeout as sleep} from 'node:timers/promises';
import {generativeExecutorFixture} from './helpers/generative-executor-fixture.mjs';import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {createPostgresGenerativeExecutor} from '../src/server/db/postgres-generative-executor.mjs';import {createPostgresGenerativeJobsRepository} from '../src/server/db/postgres-generative-jobs.mjs';
import {createOpenAIInputTokenCounter} from '../src/server/providers/openai-input-tokens.mjs';import {apiKey,model,envelope} from './helpers/generative-fixture.mjs';
import {readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
async function migrationManifest(){const root=new URL('../src/server/db/migrations/',import.meta.url);return Promise.all((await readdir(root)).filter(n=>n.endsWith('.sql')).sort().map(async version=>({version,checksum:createHash('sha256').update(JSON.stringify(await readFile(new URL(version,root),'utf8'))).digest('hex')})));}
const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:90000};
const records=async x=>{const row=(await x.pool.query('SELECT (SELECT count(*)::int FROM generative_job) jobs,(SELECT count(*)::int FROM generative_execution) executions,(SELECT count(*)::int FROM generative_settlement) settlements,(SELECT count(*)::int FROM generative_result) results')).rows[0];return row;};
const lockGone=x=>assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
test('native count proof to generation reservation response settlement stored five analyses and authorized reread',opts,async t=>{
 const x=await generativeExecutorFixture(t),request=x.request(),result=await x.executor.executeGeneration(request);
 assert.equal(result.result.analyses.length,5);assert.equal(result.result.status,'REVIEW_REQUIRED');assert.equal(result.result.analysisReady,false);assert.equal(result.execution.countRequestId,x.evidence.countResult.audit.requestId);assert.equal(result.execution.receipt.inputTokens,100);assert.deepEqual(result.execution.sourceSelection,x.reader.selection);assert.equal(result.execution.providerModelIdentity,'REQUEST_ONLY');assert.equal(result.execution.hardSpendCapVerified,false);
 assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:1});assert.equal(x.calls(),1);assert.equal((await x.executor.getBudget({principal:x.principal,budgetId:x.budgetId})).committedOrHeldNano,'440');
 const fresh=createPostgresGenerativeExecutor({pool:x.pool,sourceReader:x.reader});assert.deepEqual(await fresh.getResult({principal:{organizationId:x.principal.organizationId,actorId:x.reviewer},requestId:request.requestId}),result);
 await assert.rejects(x.executor.executeGeneration(request),{code:'REQUEST_USED'});assert.equal(x.calls(),1);const metadata=(await x.pool.query('SELECT evidence FROM generative_execution')).rows;assert.ok(!JSON.stringify(metadata).includes(apiKey));assert.ok(!JSON.stringify(metadata).includes(x.snapshot.input.sources[0].text));await lockGone(x);
});
test('missing forged unbound insufficient expired or undurable evidence cannot reserve or send',opts,async t=>{
 const x=await generativeExecutorFixture(t);
 const changes=[undefined,{...x.evidence,countResult:structuredClone(x.evidence.countResult)},{...x.evidence,limits:{...x.evidence.limits,contextTokens:355}},{...x.evidence,rates:{...x.evidence.rates,inputUnitNano:3}},{...x.evidence,rates:{...x.evidence.rates,validUntil:'2000-01-01T00:00:00.000Z'}},{...x.evidence,limits:{...x.evidence.limits,model:'other'}}];
 for(const evidence of changes)await assert.rejects(x.executor.executeGeneration(x.request({evidence})),e=>['POLICY_DENIED','STALE_SOURCE'].includes(e.code));
 const counter=createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens:256,authorizeDisclosure:async binding=>({operationId:randomUUID(),policyId:'d'.repeat(64),binding,validUntil:new Date(Date.now()+30000).toISOString(),sourceValidUntil:x.spec.validUntil,dataControlsAcknowledged:true,countChargeAcknowledged:true}),auditCount:async()=>true,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100})});
 const countResult=await counter({requestId:randomUUID(),input:x.snapshot.input,sourceScopeHash:x.spec.sourceScopeHash});await assert.rejects(x.executor.executeGeneration(x.request({evidence:{...x.evidence,countResult}})),{code:'POLICY_DENIED'});
 assert.equal(x.calls(),0);assert.deepEqual(await records(x),{jobs:0,executions:0,settlements:0,results:0});
});
test('cross-organization and Viewer users do not reach native data and legacy readers cannot use the executor',opts,async t=>{
 const x=await generativeExecutorFixture(t);let entered=0;const guard=x.reader.withStableProcessing;x.reader.withStableProcessing=async(...args)=>{entered++;return guard(...args);};
 await assert.rejects(x.executor.executeGeneration(x.request({principal:{...x.principal,organizationId:x.other}})),{code:'NOT_FOUND'}); // other org role exists, but no policy/source read
 const before=entered;await x.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);await assert.rejects(x.executor.executeGeneration(x.request()),{code:'FORBIDDEN'});assert.equal(entered,before);assert.equal(x.calls(),0);
 const legacy=createPostgresGenerativeJobsRepository({pool:x.pool,sourceReader:x.sourceReader});await assert.rejects(legacy.executeGeneration(x.request()),{code:'CONFIG_INVALID'});
});
test('revocation role loss review or source changes between admission and execution prevent sending and retain NOT_SENT',opts,async t=>{
 for(const change of ['revoke','role','review','source']){const x=await generativeExecutorFixture(t),guard=x.reader.withStableProcessing;let phase=0;
  x.reader.withStableProcessing=async(...args)=>{const r=await guard(...args);if(++phase===1){if(change==='revoke')await x.executor.revoke({principal:x.principal,policyId:x.policyId});if(change==='role')await x.pool.query("UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);if(change==='review')await x.reviewAgain();if(change==='source'){const file=path.join(x.f.pdir,x.f.documentIds[0]+'.json'),data=JSON.parse(await readFile(file,'utf8'));data.segments[0].text='합성 변경 원문';await writeFile(file,JSON.stringify(data));}}return r;};
  await assert.rejects(x.executor.executeGeneration(x.request()),{code:change==='revoke'?'POLICY_DENIED':change==='role'?'NOT_FOUND':'STALE_SOURCE'});assert.equal(x.calls(),0);assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:0});assert.equal((await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome.chargeStatus,'NOT_SENT');await lockGone(x);
 }
});
test('member budget canonical and review locks survive response body and result INSERT, including a slow provider',opts,async t=>{
 const x=await generativeExecutorFixture(t),other=await x.pool.connect();let insertProbed=false;
 const probe=async(sql,values)=>{await other.query('BEGIN');await other.query("SET LOCAL lock_timeout='100ms'");try{await assert.rejects(other.query(sql,values),{code:'55P03'});}finally{await other.query('ROLLBACK');}};
 const pool={connect:async()=>{const c=await x.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{if(arg.text.startsWith('INSERT INTO generative_result')){insertProbed=true;await access(path.join(x.f.cwd,'.runtime/document-generation.lock'));await probe('SELECT * FROM generative_budget WHERE organization_id=$1 AND id=$2 FOR UPDATE',[x.principal.organizationId,x.budgetId]);}return c.query(arg);}};}};
 try{const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader}),result=await executor.executeGeneration(x.request({timeoutMs:10000,fetchImpl:async()=>{
  await access(path.join(x.f.cwd,'.runtime/document-generation.lock'));await probe("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);await probe('UPDATE tender SET id=id WHERE id=$1',[x.f.target.tenderId]);await probe('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${x.principal.organizationId}:${x.f.target.tenderId}:${x.f.documentIds[0]}`]);await sleep(5500);
  return new Response(new ReadableStream({async start(controller){await probe('SELECT * FROM generative_budget WHERE organization_id=$1 AND id=$2 FOR UPDATE',[x.principal.organizationId,x.budgetId]);controller.enqueue(new TextEncoder().encode(JSON.stringify(envelope(x.snapshot.input))));controller.close();}}),{headers:{'content-type':'application/json'}});
 }}));assert.equal(result.result.status,'REVIEW_REQUIRED');assert.equal(insertProbed,true);}finally{other.release();}await lockGone(x);
});
test('external cancellation before send or during fetch keeps accurate charge uncertainty and returns no draft',opts,async t=>{
 for(const when of ['gap','fetch']){const x=await generativeExecutorFixture(t),controller=new AbortController(),guard=x.reader.withStableProcessing;let phase=0,calls=0;
  if(when==='gap')x.reader.withStableProcessing=async(...args)=>{const r=await guard(...args);if(++phase===1)controller.abort();return r;};
  await assert.rejects(x.executor.executeGeneration(x.request({signal:controller.signal,fetchImpl:async()=>{calls++;controller.abort();return Response.json(envelope(x.snapshot.input));}})),{code:'CANCELLED',attempted:when==='fetch'});
  const o=(await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome;assert.equal(o.chargeStatus,when==='fetch'?'UNKNOWN':'NOT_SENT');assert.equal(calls,when==='fetch'?1:0);assert.equal((await records(x)).results,0);await lockGone(x);
 }
});
test('real execution backend termination aborts model work and recovers attempted audit only',opts,async t=>{
 const x=await generativeExecutorFixture(t),lost=Promise.withResolvers();let phase=0,pid;
 const pool={connect:async()=>{const c=await x.pool.connect();if(++phase===2){pid=c.processID;c.once('error',()=>lost.resolve());}return c;}};
 const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader});await assert.rejects(executor.executeGeneration(x.request({fetchImpl:async(_,options)=>{assert.equal((await x.pool.query('SELECT pg_terminate_backend(pid) killed FROM pg_stat_activity WHERE pid=$1 AND datname=$2',[pid,x.config.database])).rows[0].killed,true);await lost.promise;assert.equal(options.signal.aborted,true);return Response.json(envelope(x.snapshot.input));}})),{code:'AUDIT_UNAVAILABLE',attempted:true});
 assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:0});assert.equal((await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome.chargeStatus,'UNKNOWN');await lockGone(x);
});
test('ambiguous admission or final COMMIT never resends; successful final COMMIT is recovered by authorized get',opts,async t=>{
 for(const failurePhase of [1,2]){const x=await generativeExecutorFixture(t);let phase=0;
  const pool={connect:async()=>{const c=await x.pool.connect(),n=++phase;return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{const r=await c.query(arg);if(n===failurePhase&&arg.text==='COMMIT')throw Error('synthetic lost acknowledgment');return r;}};}};
  const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader}),request=x.request();await assert.rejects(executor.executeGeneration(request),{code:'DB_UNAVAILABLE'});assert.equal(x.calls(),failurePhase===1?0:1);
  await assert.rejects(x.executor.executeGeneration(request),{code:'REQUEST_USED'});const rows=await records(x);assert.equal(rows.jobs,1);assert.equal(rows.executions,1);assert.equal(rows.results,failurePhase===1?0:1);assert.equal(rows.settlements,1);if(failurePhase===1){assert.equal((await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome.chargeStatus,'NOT_SENT');assert.equal((await x.executor.getBudget({principal:x.principal,budgetId:x.budgetId})).committedOrHeldNano,'0');}
  if(failurePhase===2)assert.equal((await x.executor.getResult({principal:x.principal,requestId:request.requestId})).result.status,'REVIEW_REQUIRED');await lockGone(x);
 }
});
test('failed result persistence recovers successful usage settlement without claiming a saved draft or retrying',opts,async t=>{
 const x=await generativeExecutorFixture(t),pool={connect:async()=>{const c=await x.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{if(arg.text.startsWith('INSERT INTO generative_result'))throw Error('synthetic write failure');return c.query(arg);}};}};
 const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader}),request=x.request();await assert.rejects(executor.executeGeneration(request),{code:'DB_UNAVAILABLE'});assert.equal(x.calls(),1);assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:0});const o=(await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome;assert.equal(o.status,'SUCCEEDED');assert.equal(o.chargeStatus,'USAGE_REPORTED');await assert.rejects(x.executor.getResult({principal:x.principal,requestId:request.requestId}),{code:'NOT_FOUND'});await lockGone(x);
});
test('023 migration failure rolls back new evidence table and retry preserves 25 earlier checksums with append-only refs',opts,async t=>{
 const db=await generativeJobFixture({failMigration:'023-generative-executions.sql'});t.after(db.cleanup);const p=db.migrationProbe;assert.equal(p.executionTable,null);assert.equal(p.before.length,25);assert.deepEqual(p.after,await migrationManifest());assert.deepEqual(p.after.slice(0,p.before.length),p.before);assert.equal(p.after[p.before.length].version,'023-generative-executions.sql');
 const x=await generativeExecutorFixture(t);await x.executor.executeGeneration(x.request());for(const sql of ['UPDATE generative_execution SET evidence=evidence','DELETE FROM generative_execution','TRUNCATE generative_execution'])await assert.rejects(x.pool.query(sql),{code:'P0001'});
});
test('a reissued same-process receipt with the same durable count IDs cannot extend original measurement or lifetime',opts,async t=>{
 const x=await generativeExecutorFixture(t),old=x.evidence.countResult.audit;await sleep(10);
 const counter=createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens:256,authorizeDisclosure:async binding=>({operationId:old.operationId,policyId:old.policyId,binding,validUntil:new Date(Date.now()+30000).toISOString(),sourceValidUntil:x.spec.validUntil,dataControlsAcknowledged:true,countChargeAcknowledged:true}),auditCount:async()=>true,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100})});
 const countResult=await counter({requestId:old.requestId,input:x.snapshot.input,sourceScopeHash:x.spec.sourceScopeHash});assert.deepEqual(countResult.audit,old);assert.notEqual(countResult.receipt.evidenceHash,x.evidence.countResult.receipt.evidenceHash);
 await assert.rejects(x.executor.executeGeneration(x.request({evidence:{...x.evidence,countResult}})),{code:'POLICY_DENIED'});assert.equal(x.calls(),0);assert.equal((await records(x)).jobs,0);
});
test('pending COMMIT cancellation confirms connection end inside the native guard before recovering metadata',opts,async t=>{
 const x=await generativeExecutorFixture(t),controller=new AbortController(),events=[],guard=x.reader.withStableProcessing;let phase=0,guardPhase=0;
 x.reader.withStableProcessing=async(...args)=>{const n=++guardPhase;try{return await guard(...args);}finally{if(n===2)events.push('guardExit');}};
 const pool={connect:async()=>{const c=await x.pool.connect(),n=++phase;if(n===2)c.on('end',()=>events.push('connectionEnd'));return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:e=>{if(n===2)events.push('release');return c.release(e);},query:async arg=>{if(n===2&&arg.text==='COMMIT'){events.push('commitPending');controller.abort();await sleep(60);}return c.query(arg);}};}};
 const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader});await assert.rejects(executor.executeGeneration(x.request({signal:controller.signal})),{code:'CANCELLED',attempted:true});await sleep(80);
 assert.deepEqual(events,['commitPending','release','connectionEnd','guardExit']);assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:0});assert.equal((await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome.chargeStatus,'USAGE_REPORTED');await lockGone(x);
});
test('failed admission recovery never settles another call that subsequently acquired the same request ID',opts,async t=>{
 const x=await generativeExecutorFixture(t),request=x.request(),guard=x.reader.withStableProcessing;let phase=0,first=true,otherResult;
 const pool={connect:async()=>{const c=await x.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{if(first&&arg.text==='COMMIT'){first=false;throw Error('synthetic pre-COMMIT failure');}return c.query(arg);}};}};
 x.reader.withStableProcessing=async(...args)=>{const n=++phase;try{return await guard(...args);}catch(e){if(n===1)otherResult=await x.executor.executeGeneration(request);throw e;}};
 const executor=createPostgresGenerativeExecutor({pool,sourceReader:x.reader});await assert.rejects(executor.executeGeneration(request),{code:'DB_UNAVAILABLE'});assert.equal(otherResult.result.status,'REVIEW_REQUIRED');assert.equal(x.calls(),1);assert.deepEqual(await records(x),{jobs:1,executions:1,settlements:1,results:1});const o=(await x.pool.query('SELECT outcome FROM generative_settlement')).rows[0].outcome;assert.equal(o.status,'SUCCEEDED');assert.equal(o.chargeStatus,'USAGE_REPORTED');await lockGone(x);
});
