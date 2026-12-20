import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {readFile,writeFile,access} from 'node:fs/promises';import path from 'node:path';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
import {createPostgresGenerativeResultsRepository} from '../src/server/db/postgres-generative-results.mjs';
import {createGenerativeCountSourceReader} from '../src/server/generative-count-source.mjs';import {createGenerativeSourceReader} from '../src/server/generative-source.mjs';
import {createPostgresDocumentRedactionRepository} from '../src/server/db/postgres-document-redactions.mjs';
import {createOpenAIResponsesTransport} from '../src/server/providers/openai-responses.mjs';import {prepareGenerativeWire} from '../src/server/generative-wire.mjs';
import {sha} from '../src/server/generative-contract.mjs';import {documentHash} from '../src/domain/document-decision.mjs';import {apiKey,model,envelope} from './helpers/generative-fixture.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
const opts={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:60000};
async function fixture(t){
 const db=await generativeJobFixture();t.after(db.cleanup);
 const f=await documentSourceFixture(t,{state:db.state,documents:[{texts:['영상 장비 유지보수 사업입니다.','서류는 원문 목록을 확인해야 합니다.']},{texts:['합성 계약 기간 조항입니다.']}]});
 const reviewAgain=async documentId=>{const redactionReader=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:[documentId],clock:f.clock}),repo=createPostgresDocumentRedactionRepository({pool:db.pool,redactionReader}),target={principal:db.principal,tenderId:f.target.tenderId,documentId},view=await repo.get(target);return repo.execute({...target,command:{requestId:randomUUID(),expectedVersion:view.version,scopeHash:view.scopeHash,edits:[],decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true}});};
 for(const id of f.documentIds)await reviewAgain(id);
 const reader=createGenerativeCountSourceReader({documentReviewReader:f.reviewReader,documentIds:f.documentIds,clock:f.clock});
 const client=await db.pool.connect();let snap;
 try{await client.query('BEGIN');snap=await reader.withStableProcessing(()=>reader.readEvidence({principal:db.principal,target:f.target,query:(text,values)=>client.query(text,values),role:'Admin',signal:new AbortController().signal,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256}));await client.query('COMMIT');}finally{client.release();}
 // 019 still uses an immutable synthetic reader here. This test proves native
 // currentness at PERSISTENCE/READ, not a production generation-time source lease.
 Object.assign(db.snapshot,{input:snap.input,sourceScopeHash:snap.sourceScopeHash});
 const wire=prepareGenerativeWire(snap.input,{model,maxOutputTokens:256});Object.assign(db.spec,{inputHash:wire.inputHash,sourceScopeHash:snap.sourceScopeHash,requestBodyHash:wire.requestBodyHash,inputBytes:wire.inputBytes});
 const {policyId}=await db.repo.approve({principal:db.principal,spec:db.spec});
 let calls=0;const generate=()=>createOpenAIResponsesTransport({apiKey,model,maxOutputTokens:256,authorizeAndReserve:binding=>db.repo.authorizeAndReserve({principal:db.principal,policyId,binding}),settle:outcome=>db.repo.settle({organizationId:db.principal.organizationId,outcome}),fetchImpl:async()=>{calls++;return Response.json(envelope(snap.input));}})({requestId:randomUUID(),input:snap.input});
 const results=createPostgresGenerativeResultsRepository({pool:db.pool,sourceReader:reader});
 return {...db,f,reader,snap,policyId,generate,results,reviewAgain,calls:()=>calls};
}
test('native reviewed result persists five draft analyses and provenance, survives a fresh repository, and remains unapproved',opts,async t=>{
 const x=await fixture(t),result=await x.generate(),saved=await x.results.save({principal:x.principal,result});
 assert.equal(saved.result.analyses.length,5);assert.equal(saved.result.status,'REVIEW_REQUIRED');assert.equal(saved.result.analysisReady,false);assert.equal(saved.result.publicationAllowed,false);assert.equal(saved.result.semanticValidation,'NOT_RUN');assert.equal(saved.evidence.documents.length,2);assert.equal(saved.evidence.provenance.length,3);
 assert.equal(saved.resultHash,documentHash(result));assert.equal(saved.sourceCurrentness,'CURRENT_AT_READ');assert.equal(x.calls(),1);
 assert.deepEqual(await x.results.save({principal:x.principal,result}),saved);
 const fresh=createPostgresGenerativeResultsRepository({pool:x.pool,sourceReader:x.reader});assert.deepEqual(await fresh.get({principal:{organizationId:x.principal.organizationId,actorId:x.reviewer},requestId:result.audit.requestId}),saved);
 const stored=(await x.pool.query('SELECT result,evidence FROM generative_result')).rows;assert.equal(stored.length,1);assert.ok(!JSON.stringify(stored).includes(apiKey));assert.equal(stored[0].result.input,undefined);assert.equal(stored[0].evidence.input,undefined);
 await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('unissued clones and results without the matching durable settlement cannot be saved',opts,async t=>{
 const x=await fixture(t),result=await x.generate();await assert.rejects(x.results.save({principal:x.principal,result:structuredClone(result)}),{code:'INPUT_INVALID'});
 const rows=(await x.pool.query('SELECT * FROM generative_settlement')).rows;await x.pool.query('ALTER TABLE generative_settlement DISABLE TRIGGER generative_no_change');await x.pool.query('DELETE FROM generative_settlement');
 await assert.rejects(x.results.save({principal:x.principal,result}),{code:'STATE_INVALID'});assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_result')).rows[0].n,0);assert.equal(rows.length,1);
});
test('cross-organization, Viewer, and inactive users never read private source or result content',opts,async t=>{
 const x=await fixture(t),result=await x.generate();await x.results.save({principal:x.principal,result});let reads=0;const original=x.reader.readEvidence;x.reader.readEvidence=async args=>{reads++;return original(args);};
 await assert.rejects(x.results.get({principal:{...x.principal,organizationId:x.other},requestId:result.audit.requestId}),{code:'NOT_FOUND'});assert.equal(reads,0);
 for(const change of ["role='Viewer'","active=false"]){await x.pool.query(`UPDATE workflow_member SET ${change} WHERE organization_id=$1 AND actor_id=$2`,[x.principal.organizationId,x.principal.actorId]);
  await assert.rejects(x.results.get({principal:x.principal,requestId:result.audit.requestId}),{code:change.includes('Viewer')?'FORBIDDEN':'NOT_FOUND'});await assert.rejects(x.results.save({principal:x.principal,result}),{code:change.includes('Viewer')?'FORBIDDEN':'NOT_FOUND'});
 }assert.equal(reads,0);
});
test('new review, native source mutation, and a different server-owned selection make old results stale, not current',opts,async t=>{
 for(const change of ['review','source','selection']){const x=await fixture(t),result=await x.generate();await x.results.save({principal:x.principal,result});let repo=x.results;
  if(change==='review')await x.reviewAgain(x.f.documentIds[0]);
  if(change==='source'){const file=path.join(x.f.pdir,x.f.documentIds[0]+'.json'),data=JSON.parse(await readFile(file,'utf8'));data.segments[0].text='합성 변경된 원문';await writeFile(file,JSON.stringify(data));}
  if(change==='selection')repo=createPostgresGenerativeResultsRepository({pool:x.pool,sourceReader:createGenerativeCountSourceReader({documentReviewReader:x.f.reviewReader,documentIds:x.f.documentIds,clock:x.f.clock,maxSourcesPerRequest:64})});
  await assert.rejects(repo.get({principal:x.principal,requestId:result.audit.requestId}),{code:'STALE_SOURCE'});await assert.rejects(repo.save({principal:x.principal,result}),{code:'STALE_SOURCE'});assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_result')).rows[0].n,1);
 }
});
test('stored payload, recomputed forged citation, provenance and settlement corruption fail closed',opts,async t=>{
 for(const change of ['hash','citation','evidence','settlement']){const x=await fixture(t),result=await x.generate();await x.results.save({principal:x.principal,result});
  if(change==='settlement'){await x.pool.query('ALTER TABLE generative_settlement DISABLE TRIGGER generative_no_change');await x.pool.query("UPDATE generative_settlement SET outcome_hash=$1",['f'.repeat(64)]);}
  else{await x.pool.query('ALTER TABLE generative_result DISABLE TRIGGER generative_no_change');const row=(await x.pool.query('SELECT * FROM generative_result')).rows[0];
   if(change==='hash')await x.pool.query('UPDATE generative_result SET result_hash=$1',['f'.repeat(64)]);
   if(change==='citation'){row.result.analyses[0].items[0].citations[0].quoteHash='f'.repeat(64);await x.pool.query('UPDATE generative_result SET result=$1,result_hash=$2',[row.result,documentHash(row.result)]);}
   if(change==='evidence'){row.evidence.provenance[0].spanId='f'.repeat(64);await x.pool.query('UPDATE generative_result SET evidence=$1,evidence_hash=$2',[row.evidence,documentHash(row.evidence)]);}
  }
  await assert.rejects(x.results.get({principal:x.principal,requestId:result.audit.requestId}),{code:change==='evidence'?'STALE_SOURCE':'STATE_INVALID'});
 }
});
test('022 rollback and retry preserve prior checksums; stored results reject update delete and truncate',opts,async t=>{
 const db=await generativeJobFixture({failMigration:'022-generative-results.sql'});t.after(db.cleanup);const p=db.migrationProbe;assert.equal(p.resultTable,null);assert.equal(p.before.at(-1).version,'021-generative-counts.sql');assert.equal(p.after.at(-2).version,'022-generative-results.sql');assert.deepEqual(p.after.slice(0,-2),p.before);
 const x=await fixture(t),result=await x.generate();await x.results.save({principal:x.principal,result});for(const sql of ['UPDATE generative_result SET result=result','DELETE FROM generative_result','TRUNCATE generative_result'])await assert.rejects(x.pool.query(sql),{code:'P0001'});
});
test('ambiguous save COMMIT exposes no result, fresh authorized read recovers the one stored artifact without another model call',opts,async t=>{
 const x=await fixture(t),result=await x.generate();const pool={connect:async()=>{const c=await x.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{const r=await c.query(arg);if(arg.text==='COMMIT')throw Error('synthetic acknowledgment loss');return r;}};}};
 const repo=createPostgresGenerativeResultsRepository({pool,sourceReader:x.reader});await assert.rejects(repo.save({principal:x.principal,result}),{code:'DB_UNAVAILABLE'});
 const saved=await x.results.get({principal:x.principal,requestId:result.audit.requestId});assert.equal(saved.resultHash,documentHash(result));assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_result')).rows[0].n,1);assert.equal(x.calls(),1);
});
test('database backend loss during native read aborts and drains without saving or releasing private content',opts,async t=>{
 const x=await fixture(t),result=await x.generate(),lost=Promise.withResolvers();let pid;
 const pool={connect:async()=>{const c=await x.pool.connect();pid=c.processID;c.once('error',()=>lost.resolve());return c;}},read=x.reader.readEvidence;
 x.reader.readEvidence=async args=>{const snapshot=await read(args);assert.equal((await x.pool.query('SELECT pg_terminate_backend(pid) killed FROM pg_stat_activity WHERE pid=$1 AND datname=$2',[pid,x.config.database])).rows[0].killed,true);await lost.promise;assert.equal(args.signal.aborted,true);return snapshot;};
 const repo=createPostgresGenerativeResultsRepository({pool,sourceReader:x.reader});await assert.rejects(repo.save({principal:x.principal,result}),{code:'DB_UNAVAILABLE'});assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_result')).rows[0].n,0);await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('read keeps role canonical and native publisher locks until its COMMIT; transfer revocation does not erase internal history',opts,async t=>{
 const x=await fixture(t),result=await x.generate();await x.results.save({principal:x.principal,result});await x.repo.revoke({principal:x.principal,policyId:x.policyId});
 const other=await x.pool.connect(),read=x.reader.readEvidence;
 const probe=async(sql,values)=>{await other.query('BEGIN');await other.query("SET LOCAL lock_timeout='100ms'");try{await assert.rejects(other.query(sql,values),{code:'55P03'});}finally{await other.query('ROLLBACK');}};
 x.reader.readEvidence=async args=>{const snapshot=await read(args);await access(path.join(x.f.cwd,'.runtime/document-generation.lock'));await probe("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);await probe('UPDATE tender SET id=id WHERE id=$1',[x.f.target.tenderId]);await probe('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`redaction-target:${x.principal.organizationId}:${x.f.target.tenderId}:${x.f.documentIds[0]}`]);return snapshot;};
 try{assert.equal((await x.results.get({principal:x.principal,requestId:result.audit.requestId})).result.status,'REVIEW_REQUIRED');}finally{other.release();}
});
test('source expiry before INSERT or during COMMIT never returns a current result, even with a committed audit artifact',opts,async t=>{
 for(const delayAt of ['INSERT INTO generative_result','COMMIT']){const x=await fixture(t),result=await x.generate(),read=x.reader.readEvidence;
  x.reader.readEvidence=async args=>({...await read(args),validUntil:new Date(Date.now()+100).toISOString()});
  const pool={connect:async()=>{const c=await x.pool.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async arg=>{if(arg.text.startsWith(delayAt))await sleep(160);return c.query(arg);}};}};
  const repo=createPostgresGenerativeResultsRepository({pool,sourceReader:x.reader});await assert.rejects(repo.save({principal:x.principal,result}),{code:'STALE_SOURCE'});
  assert.equal((await x.pool.query('SELECT count(*)::int n FROM generative_result')).rows[0].n,delayAt==='COMMIT'?1:0);assert.equal(x.calls(),1);await assert.rejects(access(path.join(x.f.cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
 }
});
