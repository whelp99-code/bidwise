import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {documentHash,validateDocumentDecisionCommand,validateDocumentDecisionTarget,validateDocumentReviewScope} from '../src/domain/document-decision.mjs';
import {WorkflowError} from '../src/domain/workflow.mjs';
import {documentDecisionFixture} from './helpers/document-decision-fixture.mjs';
import {withDocumentGenerationLock} from '../src/server/document-generation-lock.mjs';
import {createPostgresDocumentDecisionRepository} from '../src/server/db/postgres-document-decisions.mjs';
import {mkdir,mkdtemp,rm,realpath} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
const command=(scopeHash,version=0,more={})=>({requestId:randomUUID(),expectedVersion:version,scopeHash,decision:'APPROVE_INTERNAL',reasonCode:'REVIEWED_SCOPE',scopeOnly:true,reviewedAllCandidates:true,...more});
test('decision commands are detached fixed reason codes, exact scoped approval, no getters/private text',()=>{
 const c=command('a'.repeat(64));assert.deepEqual(validateDocumentDecisionCommand(c),c);
 for(const change of [x=>x.scopeOnly=false,x=>x.reviewedAllCandidates=false,x=>x.reasonCode='PRIVATE free text',x=>x.decision='APPROVE_PARTICIPATION',x=>x.expectedVersion=-1,x=>x.extra=true]){const x=structuredClone(c);change(x);assert.throws(()=>validateDocumentDecisionCommand(x),{code:'VALIDATION_ERROR'});}
 let accessed=false;const getter={...c};Object.defineProperty(getter,'decision',{get(){accessed=true;return 'APPROVE_INTERNAL';},enumerable:true});assert.throws(()=>validateDocumentDecisionCommand(getter));assert.equal(accessed,false);
 assert.equal(validateDocumentDecisionCommand(command('a'.repeat(64),0,{decision:'REJECT',reasonCode:'PII_RISK',reviewedAllCandidates:false})).decision,'REJECT');
});
test('real database approval is atomic with supported processing publication and never takes organization UPDATE lock',{skip:process.env.DOCUMENT_DECISION_PG_TEST!=='1',timeout:30000},async t=>{
 const f=await documentDecisionFixture();t.after(f.cleanup);const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'decision-generation-')));await mkdir(path.join(cwd,'.runtime'),{mode:0o700});t.after(()=>rm(cwd,{recursive:true,force:true}));
 let release,signal;const ready=new Promise(r=>signal=r);const reader=async()=>{const r=await f.reader();signal();await new Promise(r=>release=r);return r;};reader.withStableProcessing=work=>withDocumentGenerationLock(cwd,work);const repo=createPostgresDocumentDecisionRepository({pool:f.pool,documentReviewReader:reader});
 const pending=repo.execute({...f.target,command:command(documentHash(f.scope))});await ready;
 // Ordinary organization work proceeds while this document inspection is paused.
 const c=await f.pool.connect();try{await c.query('BEGIN');await c.query("SET LOCAL lock_timeout='200ms'");await c.query('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[f.target.principal.organizationId]);await c.query('COMMIT');}finally{c.release();}
 await assert.rejects(withDocumentGenerationLock(cwd,async()=>f.setReaderError(new WorkflowError('STALE_SOURCE'))),{code:'SYNC_BUSY'});assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n,0);
 release();assert.equal((await pending).recorded.version,1);
 await withDocumentGenerationLock(cwd,async()=>f.setReaderError(new WorkflowError('STALE_SOURCE')));await assert.rejects(f.repo.get(f.target),{code:'STALE_SOURCE'});
 const before=(await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n;
 const nativeReader=f.reader;nativeReader.withStableProcessing=work=>withDocumentGenerationLock(cwd,work);await assert.rejects(f.repo.execute({...f.target,command:command(documentHash(f.scope),1)}),{code:'STALE_SOURCE'});assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n,before);
});
test('actual disposable PostgreSQL decisions isolate organizations, serialize versions, retain audit and never authorize publication', {skip:process.env.DOCUMENT_DECISION_PG_TEST!=='1',timeout:30000},async t=>{
 const f=await documentDecisionFixture();t.after(f.cleanup);const first=await f.repo.get(f.target);assert.equal(first.version,0);assert.equal(first.validity,'NOT_REVIEWED');assert.equal(first.scopeHash,documentHash(f.scope));
 const approve=command(first.scopeHash),one=await f.repo.execute({...f.target,command:approve});assert.equal(one.recorded.version,1);assert.equal(one.recorded.decision,'APPROVE_INTERNAL');assert.equal(one.recorded.analysisReady,false);assert.equal((await f.repo.get(f.target)).current.version,1);
 const reads=f.reads();f.setReaderError(new WorkflowError('STALE_SOURCE'));assert.equal((await f.repo.execute({...f.target,command:approve})).replayed,true);assert.equal(f.reads(),reads);await assert.rejects(f.repo.get(f.target),{code:'STALE_SOURCE'});f.setReaderError(null);
 const replayReads=f.reads(),guard=f.reader.withStableProcessing;f.reader.withStableProcessing=async()=>{throw new WorkflowError('SYNC_BUSY');};assert.equal((await f.repo.execute({...f.target,command:approve})).replayed,true);delete f.reader.withStableProcessing;assert.equal((await f.repo.execute({...f.target,command:approve})).replayed,true);assert.equal(f.reads(),replayReads);await assert.rejects(f.repo.execute({...f.target,command:command(first.scopeHash,1)}),{code:'DB_UNAVAILABLE'});f.reader.withStableProcessing=guard;
 await assert.rejects(f.repo.execute({...f.target,command:{...approve,decision:'REJECT',reasonCode:'PII_RISK'}}),{code:'IDEMPOTENCY_CONFLICT'});
 const other={...f.target,principal:{...f.target.principal,organizationId:f.other}};assert.equal((await f.repo.get(other)).version,0);
 const c1=command(first.scopeHash,1,{decision:'REJECT',reasonCode:'INSUFFICIENT'}),c2=command(first.scopeHash,1,{decision:'REJECT',reasonCode:'PII_RISK'});const parallel=await Promise.allSettled([f.repo.execute({...f.target,command:c1}),f.repo.execute({...f.target,command:c2})]);assert.equal(parallel.filter(x=>x.status==='fulfilled').length,1);assert.equal(parallel.find(x=>x.status==='rejected').reason.code,'STALE_VERSION');
 const second=await f.repo.get(f.target);assert.equal(second.version,2);assert.equal(second.history.length,2);assert.equal(second.current.decision,'REJECT');
 f.scope.extractionSha256='f'.repeat(64);const stale=await f.repo.get(f.target);assert.equal(stale.validity,'STALE');assert.equal(stale.current,null);await assert.rejects(f.repo.execute({...f.target,command:command(first.scopeHash,2)}),{code:'STALE_SOURCE'});
 f.scope.validUntil='2000-01-01T00:00:00.000Z';await assert.rejects(f.repo.get(f.target),{code:'STALE_SOURCE'});f.scope.validUntil=new Date(Date.now()+3600000).toISOString();
 for(const sql of ['UPDATE document_decision SET version=9','DELETE FROM document_decision','TRUNCATE document_decision'])await assert.rejects(f.pool.query(sql));assert.equal((await f.pool.query('SELECT count(*)::int n FROM document_decision')).rows[0].n,2);
 await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[f.target.principal.organizationId,f.target.principal.actorId]);const before=f.reads();await assert.rejects(f.repo.get(f.target),{code:'FORBIDDEN'});await assert.rejects(f.repo.execute({...f.target,command:approve}),{code:'FORBIDDEN'});assert.equal(f.reads(),before);
 await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[f.target.principal.organizationId,f.target.principal.actorId]);await assert.rejects(f.repo.get(f.target),{code:'NOT_FOUND'});
});
