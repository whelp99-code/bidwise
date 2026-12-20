import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {createPostgresGenerativeCountsRepository} from '../src/server/db/postgres-generative-counts.mjs';
import {createOpenAIInputTokenCounter} from '../src/server/providers/openai-input-tokens.mjs';
import {prepareGenerativeWire,OPENAI_INPUT_TOKENS_ENDPOINT} from '../src/server/generative-wire.mjs';
import {documentHash} from '../src/domain/document-decision.mjs';
import {sha} from '../src/server/generative-contract.mjs';
import {apiKey,model} from './helpers/generative-fixture.mjs';

const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000};
async function fixture(t,{maxCalls=2,deferCleanup=false}={}){
 const f=await generativeJobFixture();if(!deferCleanup)t.after(f.cleanup);let reads=0;
 const snapshot={...structuredClone(f.snapshot),validUntil:new Date(Date.now()+60000).toISOString()};
 const reader=async({signal})=>{assert.equal(signal.aborted,false);reads++;return structuredClone(snapshot);};
 reader.withStableProcessing=async(fn,{signal})=>{assert.equal(signal.aborted,false);return fn();}; // Immutable synthetic publisher only.
 const repo=createPostgresGenerativeCountsRepository({pool:f.pool,sourceReader:reader}),w=prepareGenerativeWire(f.input,{model,maxOutputTokens:256});
 const spec={tenderId:f.input.tenderId,revisionId:f.input.revisionId,payloadHash:f.input.payloadHash,sourceScopeHash:snapshot.sourceScopeHash,inputHash:w.inputHash,requestBodyHash:w.requestBodyHash,tokenCountBodyHash:w.tokenCountBodyHash,inputBytes:Buffer.byteLength(w.tokenCountBody),model,promptVersion:w.promptVersion,credentialFingerprint:sha(apiKey),maxOutputTokens:256,approvalEvidenceHash:sha('synthetic human approval'),dataControlsHash:sha('synthetic controls'),countChargePolicyHash:sha('synthetic charge acceptance, not pricing'),unknownChargeAcknowledged:true,maxCalls,validUntil:new Date(Date.now()+60000).toISOString()};
 const binding=()=>({purpose:'INPUT_TOKEN_COUNT',requestId:randomUUID(),sourceScopeHash:spec.sourceScopeHash,inputHash:spec.inputHash,model,promptVersion:spec.promptVersion,endpoint:OPENAI_INPUT_TOKENS_ENDPOINT,credentialFingerprint:spec.credentialFingerprint,requestBodyHash:spec.requestBodyHash,tokenCountBodyHash:spec.tokenCountBodyHash,inputBytes:spec.inputBytes,maxOutputTokens:256});
 return {...f,countRepo:repo,countReader:reader,countSnapshot:snapshot,countSpec:spec,countBinding:binding,sourceReads:()=>reads};
}
const approve=f=>f.countRepo.approve({principal:f.principal,spec:f.countSpec});
const authorize=(f,policyId,binding=f.countBinding())=>f.countRepo.authorizeDisclosure({principal:f.principal,policyId,binding});
const outcome=g=>({operationId:g.operationId,policyId:g.policyId,requestId:g.binding.requestId,bindingHash:documentHash(g.binding),status:'FAILED',code:'TIMEOUT',attempted:true,inputTokens:null,responseHash:null,chargeStatus:'UNKNOWN'});

test('count policies require exact safe metadata and trusted readers before database access',async()=>{
 let connects=0;const reader=async()=>{};reader.withStableProcessing=async fn=>fn();
 const repo=createPostgresGenerativeCountsRepository({pool:{connect(){connects++;}},sourceReader:reader});
 await assert.rejects(repo.approve({principal:{organizationId:randomUUID(),actorId:randomUUID()},spec:{}}),{code:'INPUT_INVALID'});
 assert.equal(connects,0);assert.throws(()=>createPostgresGenerativeCountsRepository({pool:{connect(){}},sourceReader:async()=>{}}),{code:'CONFIG_INVALID'});
});
test('durable count approval rejects role, tenant, consent, binding, source and revocation failures',opts,async t=>{
 const f=await fixture(t);
 await assert.rejects(f.countRepo.approve({principal:{...f.principal,actorId:f.reviewer},spec:f.countSpec}),{code:'FORBIDDEN'});assert.equal(f.sourceReads(),0);
 await assert.rejects(f.countRepo.approve({principal:f.principal,spec:{...f.countSpec,unknownChargeAcknowledged:false}}),{code:'INPUT_INVALID'});
 const {policyId}=await approve(f);assert.equal((await approve(f)).policyId,policyId);
 await assert.rejects(f.countRepo.authorizeDisclosure({principal:{...f.principal,organizationId:f.other},policyId,binding:f.countBinding()}),{code:'NOT_FOUND'});
 await assert.rejects(authorize(f,policyId,{...f.countBinding(),tokenCountBodyHash:'f'.repeat(64)}),{code:'POLICY_DENIED'});
 f.countSnapshot.sourceScopeHash='f'.repeat(64);await assert.rejects(authorize(f,policyId),{code:'STALE_SOURCE'});f.countSnapshot.sourceScopeHash=f.countSpec.sourceScopeHash;
 await f.countRepo.revoke({principal:f.principal,policyId});await assert.rejects(authorize(f,policyId),{code:'POLICY_DENIED'});
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM generative_count_operation')).rows[0].n,0);
});
test('concurrent admission consumes one durable request and a policy call allowance, never treating failure as free retry',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f),b=f.countBinding();
 const duplicate=await Promise.allSettled([authorize(f,policyId,b),authorize(f,policyId,b)]);assert.equal(duplicate.filter(x=>x.status==='fulfilled').length,1);assert.equal(duplicate.find(x=>x.status==='rejected').reason.code,'REQUEST_USED');
 const contenders=await Promise.allSettled(Array.from({length:5},()=>authorize(f,policyId)));assert.equal(contenders.filter(x=>x.status==='fulfilled').length,1);assert.ok(contenders.filter(x=>x.status==='rejected').every(x=>x.reason.code==='CALL_LIMIT_EXCEEDED'));
 const grant=duplicate.find(x=>x.status==='fulfilled').value;await f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:{...outcome(grant),attempted:false,code:'CANCELLED',chargeStatus:'NOT_SENT'}});
 await assert.rejects(authorize(f,policyId),{code:'CALL_LIMIT_EXCEEDED'});
 const pool=new pg.Pool(f.config);try{const reopened=createPostgresGenerativeCountsRepository({pool,sourceReader:f.countReader});await assert.rejects(reopened.authorizeDisclosure({principal:f.principal,policyId,binding:b}),{code:'REQUEST_USED'});}finally{await pool.end();}
});
test('count transport persists admission and audit, returns measured evidence, and cannot replay after factory restart',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f);let calls=0;
 const options={apiKey,model,maxOutputTokens:256,authorizeDisclosure:b=>authorize(f,policyId,b),auditCount:o=>f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:o}),fetchImpl:async()=>{calls++;return Response.json({object:'response.input_tokens',input_tokens:100});}};
 const request={requestId:randomUUID(),input:f.input,sourceScopeHash:f.countSpec.sourceScopeHash},result=await createOpenAIInputTokenCounter(options)(request);assert.equal(result.receipt.inputTokens,100);
 await assert.rejects(createOpenAIInputTokenCounter(options)(request),{code:'POLICY_DENIED'});assert.equal(calls,1);
 const list=await f.countRepo.listOperations({principal:f.principal,policyId});assert.equal(list.items.length,1);assert.equal(list.items[0].status,'COUNTED_CHARGE_UNKNOWN');assert.equal(list.items[0].canRetry,false);assert.equal(list.items[0].inputTokens,100);
 const stored=(await f.pool.query('SELECT to_jsonb(p) row FROM generative_count_policy p UNION ALL SELECT to_jsonb(o) row FROM generative_count_operation o UNION ALL SELECT to_jsonb(a) row FROM generative_count_audit a')).rows;
 assert.ok(!JSON.stringify(stored).includes(apiKey));assert.ok(!JSON.stringify(stored).includes(f.input.sources[0].text));
});
test('021 failure rolls back its tables, then migration retry preserves every earlier checksum',opts,async t=>{
 const f=await generativeJobFixture({failMigration:'021-generative-counts.sql'});t.after(f.cleanup);const p=f.migrationProbe;
 assert.equal(p.countTable,null);assert.equal(p.before.at(-1).version,'020-document-redactions.sql');assert.deepEqual(p.after.slice(-3).map(x=>x.version),['021-generative-counts.sql','022-generative-results.sql','023-generative-executions.sql']);assert.deepEqual(p.after.slice(0,-3),p.before);
 assert.equal((await f.pool.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname LIKE 'generative_count_no_%' AND NOT tgisinternal")).rows[0].n,8);
});
test('audits survive revocation and membership loss, are idempotent, and metadata pages cannot cross tenants',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f),g=await authorize(f,policyId),g2=await authorize(f,policyId),o=outcome(g);
 await f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:o});await f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:o});
 await assert.rejects(f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:{...o,code:'NETWORK_ERROR'}}),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(f.countRepo.auditCount({organizationId:f.other,outcome:o}),{code:'NOT_FOUND'});
 const one=await f.countRepo.listOperations({principal:f.principal,policyId,limit:1}),two=await f.countRepo.listOperations({principal:f.principal,policyId,limit:1,afterRequestId:one.nextCursor});assert.equal(new Set([...one.items,...two.items].map(i=>i.requestId)).size,2);assert.equal(two.nextCursor,null);assert.ok([...one.items,...two.items].every(i=>i.chargeStatus==='UNKNOWN'&&!i.canRetry));
 await assert.rejects(f.countRepo.listOperations({principal:{...f.principal,organizationId:f.other},policyId}),{code:'NOT_FOUND'});
 await f.countRepo.revoke({principal:f.principal,policyId});await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[f.principal.organizationId,f.principal.actorId]);
 const success={...outcome(g2),status:'SUCCEEDED',code:null,inputTokens:101,responseHash:sha('synthetic response')};assert.equal(await f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:success}),true);
 await assert.rejects(f.countRepo.listOperations({principal:f.principal,policyId}),{code:'NOT_FOUND'});
 for(const table of ['generative_count_policy','generative_count_revocation','generative_count_operation','generative_count_audit'])for(const sql of [`DELETE FROM ${table}`,`TRUNCATE ${table}`,`UPDATE ${table} SET organization_id=organization_id`])await assert.rejects(f.pool.query(sql));
 const fresh=new pg.Pool(f.config);try{assert.equal((await fresh.query('SELECT count(*)::int n FROM generative_count_audit')).rows[0].n,2);}finally{await fresh.end();}
});
test('expired source, expired policy, malformed audits and locked policy fail without admitting work',opts,async t=>{
 const f=await fixture(t);await assert.rejects(f.countRepo.approve({principal:f.principal,spec:{...f.countSpec,validUntil:'2000-01-01T00:00:00.000Z'}}),{code:'POLICY_DENIED'});
 const {policyId}=await approve(f);f.countSnapshot.validUntil='2000-01-01T00:00:00.000Z';await assert.rejects(authorize(f,policyId),{code:'STALE_SOURCE'});f.countSnapshot.validUntil=new Date(Date.now()+60000).toISOString();
 const client=await f.pool.connect();try{await client.query('BEGIN');await client.query('SELECT * FROM generative_count_policy FOR UPDATE');await assert.rejects(authorize(f,policyId),{code:'DB_UNAVAILABLE'});}finally{await client.query('ROLLBACK');client.release();}
 assert.equal((await f.pool.query('SELECT count(*)::int n FROM generative_count_operation')).rows[0].n,0);
 const g=await authorize(f,policyId);for(const patch of [{chargeStatus:'NOT_SENT'},{inputTokens:1},{code:'PRIVATE_RAW_ERROR'},{responseHash:sha('unexpected')}])await assert.rejects(f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:{...outcome(g),...patch}}),{code:'INPUT_INVALID'});
});
test('real backend termination aborts and drains a cooperative private read before guard/client release',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f),entered=Promise.withResolvers(),events=[];let pid;
 const pool={connect:async()=>{const c=await f.pool.connect();pid=(await c.query('SELECT pg_backend_pid() pid')).rows[0].pid;return {query:c.query.bind(c),on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:e=>{events.push('release');c.release(e);}};}};
 const reader=async({signal})=>{entered.resolve();await new Promise(resolve=>{if(signal.aborted)resolve();else signal.addEventListener('abort',resolve,{once:true});});events.push('aborted');await new Promise(resolve=>setImmediate(resolve));events.push('drained');throw Error('synthetic private error');};reader.withStableProcessing=async fn=>{try{return await fn();}finally{events.push('guardExit');}};
 const repo=createPostgresGenerativeCountsRepository({pool,sourceReader:reader}),pending=repo.authorizeDisclosure({principal:f.principal,policyId,binding:f.countBinding()});const rejected=assert.rejects(pending,{code:'DB_UNAVAILABLE'});
 await entered.promise;assert.equal((await f.pool.query('SELECT pg_terminate_backend(pid) killed FROM pg_stat_activity WHERE pid=$1 AND datname=$2',[pid,f.config.database])).rows[0].killed,true);await rejected;
 assert.deepEqual(events,['aborted','drained','release','guardExit']);assert.equal((await f.pool.query('SELECT count(*)::int n FROM generative_count_operation')).rows[0].n,0);
});
test('a killed owned worker leaves durable unknown admission and cannot send again on a fresh connection',opts,async t=>{
 const f=await fixture(t,{deferCleanup:true});let child,closed;t.after(async()=>{try{if(child){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;}}finally{await f.cleanup();}});
 const {policyId}=await approve(f),binding=f.countBinding();
 const code=`import pg from 'pg';import {createPostgresGenerativeCountsRepository} from './src/server/db/postgres-generative-counts.mjs';let raw='';for await(const part of process.stdin)raw+=part;const x=JSON.parse(raw),pool=new pg.Pool(x.config),reader=async()=>x.snapshot;reader.withStableProcessing=async fn=>fn();const repo=createPostgresGenerativeCountsRepository({pool,sourceReader:reader});await repo.authorizeDisclosure({principal:x.principal,policyId:x.policyId,binding:x.binding});process.send({admitted:true});setInterval(()=>{},1000);`;
 child=spawn(process.execPath,['--input-type=module','-e',code],{env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:['pipe','ignore','pipe','ipc']});closed=once(child,'close');const ready=once(child,'message');let stderr='';child.stderr.on('data',v=>stderr+=v);child.stdin.end(JSON.stringify({config:f.config,snapshot:f.countSnapshot,principal:f.principal,policyId,binding}));let timer;
 try{const [message]=await Promise.race([ready,closed.then(()=>{throw Error('OWNED_WORKER_EARLY_EXIT: '+stderr);}),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('OWNED_WORKER_TIMEOUT')),5000))]);assert.deepEqual(message,{admitted:true});}finally{clearTimeout(timer);}
 child.kill('SIGKILL');assert.equal((await closed)[1],'SIGKILL');const pool=new pg.Pool(f.config);try{const repo=createPostgresGenerativeCountsRepository({pool,sourceReader:f.countReader});await assert.rejects(repo.authorizeDisclosure({principal:f.principal,policyId,binding}),{code:'REQUEST_USED'});const list=await repo.listOperations({principal:f.principal,policyId});assert.equal(list.items[0].status,'ADMITTED_OUTCOME_UNKNOWN');assert.equal(list.items[0].canRetry,false);assert.equal((await pool.query('SELECT count(*)::int n FROM generative_count_audit')).rows[0].n,0);}finally{await pool.end();}
});
test('real audit lock failure hides measured receipt and retains admission for metadata-only recovery',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f),blocker=await f.pool.connect();let saved,calls=0;
 const request={requestId:randomUUID(),input:f.input,sourceScopeHash:f.countSpec.sourceScopeHash};
 const options={apiKey,model,maxOutputTokens:256,authorizeDisclosure:b=>authorize(f,policyId,b),auditCount:o=>{saved=o;return f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:o});},fetchImpl:async()=>{calls++;await blocker.query('BEGIN');await blocker.query('SELECT * FROM generative_count_policy FOR UPDATE');return Response.json({object:'response.input_tokens',input_tokens:100});}};
 try{await assert.rejects(createOpenAIInputTokenCounter(options)(request),{code:'AUDIT_UNAVAILABLE',attempted:true});}finally{await blocker.query('ROLLBACK');blocker.release();}
 let list=await f.countRepo.listOperations({principal:f.principal,policyId});assert.equal(list.items[0].status,'ADMITTED_OUTCOME_UNKNOWN');
 await assert.rejects(createOpenAIInputTokenCounter(options)(request),{code:'POLICY_DENIED'});assert.equal(calls,1);
 await f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:saved});list=await f.countRepo.listOperations({principal:f.principal,policyId});assert.equal(list.items[0].status,'COUNTED_CHARGE_UNKNOWN');assert.equal(list.items[0].inputTokens,100);assert.equal(list.items[0].canRetry,false);
});
test('unreadable COMMIT acknowledgment returns no grant but preserves the consumed request',opts,async t=>{
 const f=await fixture(t),{policyId}=await approve(f);let calls=0;
 const pool={connect:async()=>{const c=await f.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{const result=await c.query(arg);if(arg.text==='COMMIT')throw Error('synthetic lost commit acknowledgment');return result;}};}};
 const broken=createPostgresGenerativeCountsRepository({pool,sourceReader:f.countReader}),request={requestId:randomUUID(),input:f.input,sourceScopeHash:f.countSpec.sourceScopeHash};
 const options={apiKey,model,maxOutputTokens:256,authorizeDisclosure:b=>broken.authorizeDisclosure({principal:f.principal,policyId,binding:b}),auditCount:o=>f.countRepo.auditCount({organizationId:f.principal.organizationId,outcome:o}),fetchImpl:async()=>{calls++;throw Error('must not send');}};
 await assert.rejects(createOpenAIInputTokenCounter(options)(request),{code:'POLICY_DENIED',attempted:false});assert.equal(calls,0);
 const list=await f.countRepo.listOperations({principal:f.principal,policyId});assert.equal(list.items.length,1);assert.equal(list.items[0].status,'ADMITTED_OUTCOME_UNKNOWN');
 await assert.rejects(authorize(f,policyId,{...f.countBinding(),requestId:request.requestId}),{code:'REQUEST_USED'});
});
