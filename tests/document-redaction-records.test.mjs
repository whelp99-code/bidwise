import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {readFile,writeFile} from 'node:fs/promises';import path from 'node:path';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
import {createPostgresDocumentRedactionRepository} from '../src/server/db/postgres-document-redactions.mjs';
const run={skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000};
async function fixture(t){const db=await generativeJobFixture();t.after(db.cleanup);const text='담당자 김합성 / 사업 범위 서버 구축',f=await documentSourceFixture(t,{state:db.state,documents:[{texts:[text]}]}),target={principal:db.principal,tenderId:f.target.tenderId,documentId:f.documentIds[0]},repo=createPostgresDocumentRedactionRepository({pool:db.pool,redactionReader:f.reader}),base=await f.reader.prepareChunks(f.target),edits=[{spanId:base.documents[0].manifest.spans[0].id,action:'REDACT',reasonCode:'PERSONAL_DATA',ranges:[{start:0,end:text.indexOf('사업')}]}];
 return {...db,f,target,repo,edits,text};}
const command=(scopeHash,edits,expectedVersion=0,decision='SAVE_DRAFT')=>({requestId:randomUUID(),expectedVersion,scopeHash,edits,decision,reviewedAllEdits:decision==='REVIEW_INTERNAL',acknowledgedSourceLimits:decision==='REVIEW_INTERNAL'});
test('actual PostgreSQL stores only ranges and provenance hashes; draft, internal review and transfer stay separate',run,async t=>{
 const x=await fixture(t),first=await x.repo.get(x.target);assert.equal(first.version,0);assert.equal(first.validity,'NOT_REVIEWED');assert.equal(first.preview.manifest.coverage.pendingSpans,1);
 await assert.rejects(x.repo.execute({...x.target,command:command(first.scopeHash,[],0,'REVIEW_INTERNAL')}),{code:'INVALID_TRANSITION'});
 const c=command(first.scopeHash,x.edits),draft=await x.repo.execute({...x.target,command:c});assert.equal(draft.recorded.version,1);assert.equal(draft.recorded.decision,'SAVE_DRAFT');assert.equal(draft.externalAITransfer,false);
 const reviewed=await x.repo.execute({...x.target,command:command(first.scopeHash,x.edits,1,'REVIEW_INTERNAL')});assert.equal(reviewed.recorded.version,2);assert.equal(reviewed.recorded.semanticPrivacyReview,'NOT_RUN');assert.equal(reviewed.analysisReady,false);
 const view=await x.repo.get(x.target);assert.equal(view.current.version,2);assert.equal(view.preview.sources[0].text,'[비식별]사업 범위 서버 구축');assert.equal(view.preview.manifest.provenance[0].kind,'REDACTED');
 const stored=(await x.pool.query('SELECT payload::text AS payload FROM document_redaction')).rows.map(r=>r.payload).join('');assert.ok(!stored.includes('김합성'));assert.ok(!stored.includes('사업 범위 서버 구축'));assert.ok(!stored.includes('[비식별]'));
 const replay=await x.repo.execute({...x.target,command:c});assert.equal(replay.replayed,true);assert.equal(replay.validity,'HISTORICAL_NOT_REVALIDATED');assert.equal(replay.recorded.version,1);assert.equal(replay.analysisReady,false);
 await assert.rejects(x.repo.execute({...x.target,command:{...c,edits:[]}}),{code:'IDEMPOTENCY_CONFLICT'});await assert.rejects(x.repo.execute({...x.target,command:command(first.scopeHash,x.edits,0)}),{code:'STALE_VERSION'});
 for(const sql of ['UPDATE document_redaction SET version=9','DELETE FROM document_redaction','TRUNCATE document_redaction'])await assert.rejects(x.pool.query(sql));assert.equal((await x.pool.query('SELECT count(*)::int n FROM document_redaction')).rows[0].n,2);
});
test('organization role and source changes invalidate new review while historical replay never becomes current approval',run,async t=>{
 const x=await fixture(t),first=await x.repo.get(x.target),c=command(first.scopeHash,x.edits);await x.repo.execute({...x.target,command:c});
 const other={...x.target,principal:{...x.principal,organizationId:x.other}};assert.equal((await x.repo.get(other)).version,0);
 await x.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);await assert.rejects(x.repo.get(x.target),{code:'FORBIDDEN'});await assert.rejects(x.repo.execute({...x.target,command:c}),{code:'FORBIDDEN'});
 await x.pool.query("UPDATE workflow_member SET role='Reviewer' WHERE organization_id=$1 AND actor_id=$2",[x.principal.organizationId,x.principal.actorId]);
 const receiptPath=path.join(x.f.pdir,'receipt.json'),receipt=JSON.parse(await readFile(receiptPath,'utf8'));receipt.observedAt=new Date(Date.parse(receipt.observedAt)+1000).toISOString();x.f.setNow(new Date(Date.parse(receipt.observedAt)+1000));await writeFile(receiptPath,JSON.stringify(receipt));
 const changed=await x.repo.get(x.target);assert.equal(changed.validity,'STALE');assert.equal(changed.current,null);assert.equal(changed.history.length,1);await assert.rejects(x.repo.execute({...x.target,command:command(first.scopeHash,x.edits,1)}),{code:'STALE_SOURCE'});
 const extraction=path.join(x.f.pdir,x.target.documentId+'.json');await writeFile(extraction,'{}');await assert.rejects(x.repo.get(x.target),{code:'STALE_SOURCE'});assert.equal((await x.repo.execute({...x.target,command:c})).validity,'HISTORICAL_NOT_REVALIDATED');
 await x.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[x.principal.organizationId,x.principal.actorId]);await assert.rejects(x.repo.get(x.target),{code:'NOT_FOUND'});
});
test('unsafe incomplete drafts cannot be reviewed and failed writes leave no version or private text behind',run,async t=>{
 const x=await fixture(t),first=await x.repo.get(x.target),partial=[{...x.edits[0],ranges:[{start:4,end:7}]}];
 const draft=await x.repo.execute({...x.target,command:command(first.scopeHash,partial)});assert.equal(draft.recorded.coverage.blockedEdits,1);
 await assert.rejects(x.repo.execute({...x.target,command:command(first.scopeHash,partial,1,'REVIEW_INTERNAL')}),{code:'INVALID_TRANSITION'});assert.equal((await x.pool.query('SELECT count(*)::int n FROM document_redaction')).rows[0].n,1);
 for(const boundary of ['INSERT INTO document_redaction','COMMIT']){
  const faulty={connect:async()=>{const c=await x.pool.connect();return{on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:q=>typeof q==='object'&&q.text.startsWith(boundary)?Promise.reject(Error('PRIVATE_SENTINEL')):c.query(q)};}};
  const repo=createPostgresDocumentRedactionRepository({pool:faulty,redactionReader:x.f.reader});await assert.rejects(repo.execute({...x.target,command:command(first.scopeHash,x.edits,1)}),e=>e.code==='DB_UNAVAILABLE'&&!e.message.includes('PRIVATE_SENTINEL'));
 }
 const view=await x.repo.get(x.target);assert.equal(view.version,1);assert.equal(view.preview.sources.length,0);
});
test('parallel native writes cannot double-record a request or consume the same version twice',run,async t=>{
 const x=await fixture(t),first=await x.repo.get(x.target),c=command(first.scopeHash,x.edits);
 const attempts=await Promise.allSettled([x.repo.execute({...x.target,command:c}),x.repo.execute({...x.target,command:c})]);assert.equal(attempts.filter(r=>r.status==='fulfilled'&&!r.value.replayed).length,1);for(const r of attempts.filter(r=>r.status==='rejected'))assert.equal(r.reason.code,'DB_UNAVAILABLE');
 assert.equal((await x.repo.execute({...x.target,command:c})).replayed,true);assert.equal((await x.pool.query('SELECT count(*)::int n FROM document_redaction')).rows[0].n,1);
 const next=await Promise.allSettled([x.repo.execute({...x.target,command:command(first.scopeHash,x.edits,1)}),x.repo.execute({...x.target,command:command(first.scopeHash,x.edits,1)})]);assert.equal(next.filter(r=>r.status==='fulfilled').length,1);assert.ok(['DB_UNAVAILABLE','STALE_VERSION'].includes(next.find(r=>r.status==='rejected').reason.code));assert.equal((await x.repo.get(x.target)).version,2);
});
test('020 metadata failure rolls back the new table; retry preserves all prior checksums and append-only triggers',run,async t=>{
 const x=await generativeJobFixture({failMigration:'020-document-redactions.sql'});t.after(x.cleanup);const p=x.migrationProbe;assert.equal(p.redactionTable,null);assert.equal(p.before.length,22);assert.equal(p.after.length,26);assert.deepEqual(p.after.filter(x=>p.before.some(y=>y.version===x.version)),p.before);assert.deepEqual(p.after.slice(-4).map(x=>x.version),['020-document-redactions.sql','021-generative-counts.sql','022-generative-results.sql','023-generative-executions.sql']);
 const triggers=(await x.pool.query("SELECT tgname FROM pg_trigger WHERE tgrelid='document_redaction'::regclass AND NOT tgisinternal ORDER BY tgname")).rows.map(r=>r.tgname);assert.deepEqual(triggers,['document_redaction_append_only','document_redaction_no_truncate']);
});
