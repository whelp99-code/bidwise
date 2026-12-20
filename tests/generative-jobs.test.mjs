import test from 'node:test';import assert from 'node:assert/strict';import pg from 'pg';import {randomUUID} from 'node:crypto';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {createPostgresGenerativeJobsRepository} from '../src/server/db/postgres-generative-jobs.mjs';
import {createOpenAIResponsesTransport} from '../src/server/providers/openai-responses.mjs';
import {apiKey,model,envelope} from './helpers/generative-fixture.mjs';
import {QA_TARGET} from '../scripts/lib/qa-workspace-guard.mjs';
const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000};
const approve=f=>f.repo.approve({principal:f.principal,spec:f.spec});
const authorize=(f,policyId,binding=f.binding())=>f.repo.authorizeAndReserve({principal:f.principal,policyId,binding});
const settlement=(g,more={})=>({reservationId:g.reservationId,policyId:g.policyId,requestId:g.binding.requestId,inputHash:g.binding.inputHash,status:'FAILED',code:'TIMEOUT',attempted:true,providerResponseId:null,usage:null,chargeStatus:'UNKNOWN',...more});
const settle=(f,g,more={})=>f.repo.settle({organizationId:f.principal.organizationId,outcome:settlement(g,more)});
const funds=f=>f.repo.getBudget({principal:f.principal,budgetId:f.budgetId});
const count=async(f,table)=>(await f.pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n;
async function cleanupOwnedWorker(child,closed,cleanup){try{if(child){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;}}finally{await cleanup();}}

test('generative repository requires trusted stable reader; malformed commands are rejected before DB',async()=>{
 assert.throws(()=>createPostgresGenerativeJobsRepository({pool:{connect(){}},sourceReader:async()=>{}}),{code:'CONFIG_INVALID'});
 let connects=0;const reader=async()=>{};reader.withStableProcessing=async fn=>fn();const repo=createPostgresGenerativeJobsRepository({pool:{connect(){connects++;}},sourceReader:reader});
 await assert.rejects(repo.createBudget({principal:{organizationId:randomUUID(),actorId:randomUUID()},command:{budgetId:randomUUID(),credentialFingerprint:'x',limitNano:1}}),{code:'INPUT_INVALID'});assert.equal(connects,0);
});
test('019 migration metadata failure rolls back tables and guards, retry preserves all previous checksums',opts,async t=>{
 const f=await generativeJobFixture({failMigration:true});t.after(f.cleanup);const p=f.migrationProbe;assert.deepEqual(p.rolledBack,{table_name:null,function_name:null});assert.ok(!p.before.some(x=>x.version==='019-generative-jobs.sql'));assert.deepEqual(p.after.filter(x=>p.before.some(y=>y.version===x.version)),p.before);assert.ok(p.after.some(x=>x.version==='019-generative-jobs.sql'));assert.equal(p.after.at(-1).version,'023-generative-executions.sql');
});
test('durable Admin approval rejects missing expired revoked cross-tenant stale and unsafe source before reserving',opts,async t=>{
 const f=await generativeJobFixture();t.after(f.cleanup);
 await assert.rejects(authorize(f,'f'.repeat(64)),{code:'NOT_FOUND'});
 await assert.rejects(f.repo.approve({principal:{...f.principal,actorId:f.reviewer},spec:f.spec}),{code:'FORBIDDEN'});
 await assert.rejects(f.repo.approve({principal:f.principal,spec:{...f.spec,validUntil:'2000-01-01T00:00:00.000Z'}}),{code:'POLICY_DENIED'});
 const {policyId}=await approve(f);assert.equal((await approve(f)).policyId,policyId);
 await assert.rejects(f.repo.authorizeAndReserve({principal:{...f.principal,organizationId:f.other},policyId,binding:f.binding()}),{code:'NOT_FOUND'});
 await assert.rejects(authorize(f,policyId,{...f.binding(),model:'unapproved-model'}),{code:'POLICY_DENIED'});
 const old=f.snapshot.sourceScopeHash;f.snapshot.sourceScopeHash='f'.repeat(64);await assert.rejects(authorize(f,policyId),{code:'STALE_SOURCE'});f.snapshot.sourceScopeHash=old;
 f.snapshot.input.sources[0].text='PRIVATE_CHANGED';await assert.rejects(authorize(f,policyId),{code:'STALE_SOURCE'});
 await f.repo.revoke({principal:f.principal,policyId});await assert.rejects(authorize(f,policyId),{code:'POLICY_DENIED'});assert.equal(await count(f,'generative_job'),0);
});
test('concurrent duplicate request and separate budget contenders grant once without exceeding reserved envelope',opts,async t=>{
 const f=await generativeJobFixture({limitNano:2768});t.after(f.cleanup);const {policyId}=await approve(f),b=f.binding();
 const races=await Promise.allSettled([authorize(f,policyId,b),authorize(f,policyId,b)]);assert.equal(races.filter(x=>x.status==='fulfilled').length,1);assert.equal(races.find(x=>x.status==='rejected').reason.code,'REQUEST_USED');assert.equal(await count(f,'generative_job'),1);
 await assert.rejects(authorize(f,policyId),{code:'BUDGET_EXCEEDED'});assert.equal((await funds(f)).availableNano,'0');
 const g=races.find(x=>x.status==='fulfilled').value;await settle(f,g,{attempted:false,code:'CANCELLED',chargeStatus:'NOT_SENT'});assert.equal((await funds(f)).availableNano,'2768');
 const next=await Promise.allSettled([authorize(f,policyId),authorize(f,policyId)]);assert.equal(next.filter(x=>x.status==='fulfilled').length,1);assert.equal(next.find(x=>x.status==='rejected').reason.code,'BUDGET_EXCEEDED');assert.equal(await count(f,'generative_job'),2);
});
test('settlement is durable idempotent after revocation and membership loss; unknown charge remains held',opts,async t=>{
 const f=await generativeJobFixture();t.after(f.cleanup);const {policyId}=await approve(f),g=await authorize(f,policyId),second=await authorize(f,policyId);
 await settle(f,g);assert.equal((await funds(f)).committedOrHeldNano,'5536');
 await f.repo.revoke({principal:f.principal,policyId});await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[f.principal.organizationId,f.principal.actorId]);
 const more={status:'SUCCEEDED',code:null,providerResponseId:'resp_synthetic',usage:{inputTokens:100,outputTokens:80,totalTokens:180},chargeStatus:'USAGE_REPORTED'};await settle(f,second,more);await settle(f,second,more);assert.equal(await count(f,'generative_settlement'),2);
 await assert.rejects(settle(f,second,{...more,providerResponseId:'resp_other'}),{code:'IDEMPOTENCY_CONFLICT'});
 const fresh=new pg.Pool(f.config);try{const rows=(await fresh.query('SELECT charged_nano FROM generative_settlement ORDER BY charged_nano NULLS LAST')).rows;assert.deepEqual(rows.map(r=>r.charged_nano),['440',null]);}finally{await fresh.end();}
 for(const table of ['generative_budget','generative_approval','generative_revocation','generative_job','generative_settlement'])for(const sql of [`DELETE FROM ${table}`,`TRUNCATE ${table}`])await assert.rejects(f.pool.query(sql));
});
test('usage overrun is recorded as debt rather than discarded and blocks further reservations',opts,async t=>{
 for(const limitNano of [2768,20000]){const f=await generativeJobFixture({limitNano});try{const {policyId}=await approve(f),g=await authorize(f,policyId);await settle(f,g,{usage:{inputTokens:3000,outputTokens:500,totalTokens:3500},chargeStatus:'USAGE_REPORTED'});const b=await funds(f);assert.equal(b.committedOrHeldNano,'7500');assert.equal(b.overrun,limitNano<7500);assert.equal(b.reservationOverrun,true);assert.equal(b.availableNano,'0');await assert.rejects(authorize(f,policyId),{code:'BUDGET_EXCEEDED'});}finally{await f.cleanup();}}
});
test('actual transport with PostgreSQL hooks reserves once settles once and never retries a reused request',opts,async t=>{
 const f=await generativeJobFixture();t.after(f.cleanup);const {policyId}=await approve(f);let calls=0;
 const execute=createOpenAIResponsesTransport({apiKey,model,maxOutputTokens:256,authorizeAndReserve:b=>f.repo.authorizeAndReserve({principal:f.principal,policyId,binding:b}),settle:o=>f.repo.settle({organizationId:f.principal.organizationId,outcome:o}),fetchImpl:async()=>{calls++;return Response.json(envelope(f.input));}}),request={requestId:randomUUID(),input:f.input};
 const r=await execute(request);assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.analysisReady,false);assert.equal(r.audit.usage.totalTokens,180);await assert.rejects(execute(request),{code:'POLICY_DENIED'});assert.equal(calls,1);assert.equal(await count(f,'generative_job'),1);assert.equal(await count(f,'generative_settlement'),1);assert.equal((await funds(f)).committedOrHeldNano,'440');
 const stored=(await f.pool.query('SELECT to_jsonb(j) row FROM generative_job j UNION ALL SELECT to_jsonb(s) row FROM generative_settlement s')).rows;assert.ok(!JSON.stringify(stored).includes(apiKey));assert.ok(!JSON.stringify(stored).includes(f.input.sources[0].text));
});
test('source read failure and database lock timeout roll back reservations; abandoned reservation survives reconnection',opts,async t=>{
 const f=await generativeJobFixture();t.after(f.cleanup);const {policyId}=await approve(f),g=await authorize(f,policyId);const fresh=new pg.Pool(f.config);
 try{const repo=createPostgresGenerativeJobsRepository({pool:fresh,sourceReader:f.sourceReader});await assert.rejects(repo.authorizeAndReserve({principal:f.principal,policyId,binding:g.binding}),{code:'REQUEST_USED'});assert.equal((await repo.getBudget({principal:f.principal,budgetId:f.budgetId})).committedOrHeldNano,'2768');}finally{await fresh.end();}
 const c=await f.pool.connect();try{await c.query('BEGIN');await c.query('SELECT * FROM generative_budget FOR UPDATE');await assert.rejects(authorize(f,policyId),{code:'DB_UNAVAILABLE'});}finally{await c.query('ROLLBACK');c.release();}
 f.failSource();await assert.rejects(authorize(f,policyId),{code:'STALE_SOURCE'});assert.equal(await count(f,'generative_job'),1);assert.equal(await count(f,'generative_settlement'),0);
});
test('bounded reconciliation pages retain unknown charges and do not expose inputs or permit replay',opts,async t=>{
 const f=await generativeJobFixture();t.after(f.cleanup);const {policyId}=await approve(f),g=await authorize(f,policyId),other=await authorize(f,policyId);await settle(f,g);
 const query={principal:f.principal,budgetId:f.budgetId,limit:1},one=await f.repo.listJobs(query),two=await f.repo.listJobs({...query,afterRequestId:one.nextCursor});assert.equal(one.items.length,1);assert.equal(two.items.length,1);assert.equal(two.nextCursor,null);
 const items=[...one.items,...two.items];assert.equal(new Set(items.map(x=>x.requestId)).size,2);assert.equal(items.find(x=>x.requestId===g.binding.requestId).status,'RECONCILIATION_REQUIRED');assert.equal(items.find(x=>x.requestId===other.binding.requestId).status,'RESERVED_OR_SENT');assert.ok(items.every(x=>x.canRetry===false));assert.ok(!JSON.stringify(items).includes(f.input.sources[0].text));
 await assert.rejects(f.repo.listJobs({...query,principal:{...f.principal,organizationId:f.other}}),{code:'NOT_FOUND'});
 await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[f.principal.organizationId,f.principal.actorId]);await assert.rejects(f.repo.listJobs(query),{code:'FORBIDDEN'});
});
test('a real worker process killed after reservation cannot lose its durable hold or reuse the request',opts,async t=>{
 const f=await generativeJobFixture();let child,closed;t.after(()=>cleanupOwnedWorker(child,closed,f.cleanup));const {policyId}=await approve(f),b=f.binding();
 const code=`import pg from 'pg';import {createPostgresGenerativeJobsRepository} from './src/server/db/postgres-generative-jobs.mjs';let text='';for await(const part of process.stdin)text+=part;const x=JSON.parse(text),pool=new pg.Pool(x.config),reader=async()=>x.snapshot;reader.withStableProcessing=async fn=>fn();const repo=createPostgresGenerativeJobsRepository({pool,sourceReader:reader});await repo.authorizeAndReserve({principal:x.principal,policyId:x.policyId,binding:x.binding});process.send({reserved:true});setInterval(()=>{},1000);`;
 child=spawn(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:['pipe','ignore','pipe','ipc']});closed=once(child,'close');let stderr='';child.stderr.on('data',x=>stderr+=x);
 const ready=once(child,'message');child.stdin.end(JSON.stringify({config:f.config,snapshot:f.snapshot,principal:f.principal,policyId,binding:b}));let timer;
 try{const message=await Promise.race([ready,closed.then(()=>{throw Error('CHILD_EXITED_BEFORE_RESERVATION: '+stderr);}),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('CHILD_READY_TIMEOUT')),5000))]);assert.deepEqual(message[0],{reserved:true});}finally{clearTimeout(timer);}
 child.kill('SIGKILL');const [codeStatus,signal]=await closed;assert.equal(codeStatus,null);assert.equal(signal,'SIGKILL');assert.equal((await funds(f)).committedOrHeldNano,'2768');assert.equal(await count(f,'generative_settlement'),0);await assert.rejects(authorize(f,policyId,b),{code:'REQUEST_USED'});
});
test('early worker-step failure cleanup closes its real DB connection before dropping only the owned database',opts,async t=>{
 const f=await generativeJobFixture();let child,closed;t.after(async()=>{await cleanupOwnedWorker(child,closed,f.cleanup);const check=new pg.Pool({...f.config,database:QA_TARGET.database});try{assert.equal((await check.query('SELECT count(*)::int n FROM pg_database WHERE datname=$1',[f.config.database])).rows[0].n,0);}finally{await check.end();}});
 const code=`import pg from 'pg';let text='';for await(const p of process.stdin)text+=p;const pool=new pg.Pool(JSON.parse(text));await pool.query('SELECT 1');process.send({connected:true});setInterval(()=>{},1000);`;
 child=spawn(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:['pipe','ignore','ignore','ipc']});closed=once(child,'close');const ready=once(child,'message');child.stdin.end(JSON.stringify(f.config));let timer;
 try{const msg=await Promise.race([ready,closed.then(()=>{throw Error('EARLY_CHILD_EXIT');}),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('CHILD_READY_TIMEOUT')),5000))]);assert.deepEqual(msg[0],{connected:true});await assert.rejects(async()=>{throw Error('SYNTHETIC_STEP_FAILED');},{message:'SYNTHETIC_STEP_FAILED'});assert.equal(child.exitCode,null);assert.equal(child.signalCode,null);}finally{clearTimeout(timer);}
 // The single after hook now exercises failure cleanup while the child is live.
});
