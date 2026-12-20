import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { Pool } from 'pg';
import { validateCompanyProfile, validateCompanyEvidenceCommand, validateCompanyReviewCommand } from '../src/domain/company-profile.mjs';
import { createPostgresCompanyProfileRepository } from '../src/server/db/postgres-company-profile.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { COMPANY_FACT_TYPES } from '../public/company-fact-types.js';
import { METRIC_EXAMPLES } from '../public/company-metric-values.js';
import { JOINT_REGION_EXAMPLE } from '../public/joint-region-values.js';
import { deriveScopedCompanyMetrics } from '../src/domain/company-metrics.mjs';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {assertMigrationManifest} from './helpers/assert-migration-manifest.mjs';

const org = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
const actors = Object.fromEntries(['Analyst','Viewer','Reviewer','Admin','System','Inactive'].map(role => [role, randomUUID()]));
const principal = (role = 'Analyst', organizationId = org) => ({ organizationId, actorId: actors[role] });
function profile() { return { preferences: { keywords: ['CCTV'], regions: ['서울'], amountMin: null, amountMax: 50000000, minimumLeadDays: 3 }, facts: [{ id: randomUUID(), kind: 'LICENSE', value: '정보통신공사업', evidenceRef: null, validUntil: null }] }; }
const command = (expectedVersion = 0) => ({ expectedVersion, requestId: randomUUID(), profile: profile() });
const rejects = (promise, code) => assert.rejects(promise, { code });

const identitySecret='ab'.repeat(32);
const identityCommand=(evidenceId,expectedVersion=0)=>({requestId:randomUUID(),expectedVersion,action:'APPROVE',payload:{businessRegistrationNumber:'0123456789',evidenceId,reason:'증빙 확인',validUntil:new Date(Date.now()+86400000).toISOString(),acknowledged:true}});
async function identityFixture(t,options){
 const f=await setup(t,options),repo=createPostgresCompanyProfileRepository({pool:f.p,identitySecret});
 const document=await repo.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic identity',contentText:'PRIVATE_IDENTITY_EVIDENCE',rightsConfirmed:true}});
 return {...f,repo,document};
}
test('E identity migration rollback then persistence, payload privacy and immutable audit',async t=>{
 const {p,repo,document,live}=await identityFixture(t,{migrationFault:'013-company-identity.sql'});
 const initial=await repo.getIdentity({principal:principal('Reviewer')});assert.equal(initial.effectiveStatus,'NOT_RECORDED');assert.equal(initial.observation,'TRANSACTION_SNAPSHOT');
 const saved=await repo.reviewIdentity({principal:principal('Reviewer'),command:identityCommand(document.id)});assert.equal(saved.effectiveStatus,'APPROVED');assert.equal(saved.recorded.version,1);
 const rows=(await p.query('SELECT * FROM company_identity_revision')).rows;assert.equal(rows.length,1);assert.doesNotMatch(JSON.stringify(rows),/0123456789|businessRegistrationNumber|PRIVATE_IDENTITY_EVIDENCE/);assert.match(rows[0].payload.fingerprint,/^[a-f0-9]{64}$/);
 const view=await createPostgresCompanyProfileRepository({pool:p,identitySecret}).getIdentity({principal:principal('Viewer')});
 assert.equal(view.effectiveStatus,'APPROVED');assert.equal(view.recorded.reason,null);assert.equal(view.registrationValidation,'UNKNOWN');assert.equal(view.awardVerification,'UNKNOWN');assert.doesNotMatch(JSON.stringify(view),/fingerprint|keyId|0123456789|PRIVATE_IDENTITY_EVIDENCE/);
 await assert.rejects(p.query("UPDATE company_identity_revision SET action='REVOKE'"),/append-only/);await assert.rejects(p.query('DELETE FROM company_identity_revision'),/append-only/);await assert.rejects(p.query('TRUNCATE company_identity_revision'),/append-only/);
await live.migrate();await assertMigrationManifest(p);
});
test('E identity same-key retries report current revocation; CAS and changed request rejected',async t=>{
 const {p,repo,document}=await identityFixture(t),c=identityCommand(document.id),input={principal:principal('Reviewer'),command:c};
 await repo.reviewIdentity(input);assert.equal((await repo.reviewIdentity(input)).replayed,true);
 await rejects(repo.reviewIdentity({...input,command:{...c,payload:{...c.payload,businessRegistrationNumber:'1123456789'}}}),'IDEMPOTENCY_CONFLICT');
 await rejects(repo.reviewIdentity({...input,command:{...c,requestId:randomUUID()}}),'STALE_VERSION');
 await repo.reviewIdentity({principal:principal('Reviewer'),command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'철회'}}});
 const after=await repo.reviewIdentity(input);assert.equal(after.recorded.recordedStatus,'APPROVED');assert.equal(after.effectiveStatus,'REVOKED');assert.equal(after.effectiveVersion,2);
 await repo.reviewIdentity({principal:principal('Admin'),command:identityCommand(document.id,2)});assert.equal((await p.query('SELECT count(*)::int n FROM company_identity_revision')).rows[0].n,3);
});
test('E identity role and same-org evidence checks include queued role downgrade',async t=>{
 const {p,repo,document}=await identityFixture(t),c=identityCommand(document.id);
 for(const role of ['Analyst','Viewer'])await rejects(repo.reviewIdentity({principal:principal(role),command:c}),'FORBIDDEN');
 for(const role of ['System','Inactive'])await rejects(repo.getIdentity({principal:principal(role)}),'NOT_FOUND');
 await p.query("INSERT INTO workflow_member VALUES($1,$2,'Reviewer',true)",[other,actors.Reviewer]);
 await rejects(repo.reviewIdentity({principal:principal('Reviewer',other),command:c}),'EVIDENCE_UNAVAILABLE');assert.equal((await repo.getIdentity({principal:principal('Reviewer',other)})).effectiveStatus,'NOT_RECORDED');
 const blocker=await p.connect();try{
  await blocker.query('BEGIN');await blocker.query('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[org]);
  const waiting=repo.reviewIdentity({principal:principal('Reviewer'),command:c}).then(()=>null,error=>error.code);
  let found=false;for(let i=0;i<100;i++){await blocker.query('SELECT pg_stat_clear_snapshot()');if((await blocker.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'")).rowCount){found=true;break;}await new Promise(r=>setTimeout(r,10));}
  assert.ok(found,'actual queued organization lock');await blocker.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[org,actors.Reviewer]);await blocker.query('COMMIT');assert.equal(await waiting,'FORBIDDEN');
 }finally{await blocker.query('ROLLBACK');blocker.release();}
 assert.equal((await p.query('SELECT count(*)::int n FROM company_identity_revision')).rows[0].n,0);
});
test('E identity key missing/rotation fails closed but revoke works without old secret',async t=>{
 const {p,repo,document}=await identityFixture(t),c=identityCommand(document.id),none=createPostgresCompanyProfileRepository({pool:p}),rotated=createPostgresCompanyProfileRepository({pool:p,identitySecret:'cd'.repeat(32)});
 await rejects(none.reviewIdentity({principal:principal('Reviewer'),command:c}),'EVIDENCE_UNAVAILABLE');await repo.reviewIdentity({principal:principal('Reviewer'),command:c});
 assert.equal((await none.getIdentity({principal:principal()})).effectiveStatus,'KEY_UNAVAILABLE');assert.equal((await rotated.getIdentity({principal:principal()})).effectiveStatus,'STALE_KEY');await rejects(rotated.reviewIdentity({principal:principal('Reviewer'),command:c}),'IDEMPOTENCY_CONFLICT');
 assert.equal((await none.reviewIdentity({principal:principal('Reviewer'),command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'키 장애 시 철회'}}})).effectiveStatus,'REVOKED');
 await rotated.reviewIdentity({principal:principal('Reviewer'),command:identityCommand(document.id,2)});assert.equal((await repo.getIdentity({principal:principal()})).effectiveStatus,'STALE_KEY');
});
test('E identity server-clock expiry and corrupted appended row fail closed',async t=>{
 const {p,repo,document}=await identityFixture(t),c=identityCommand(document.id);c.payload.validUntil='2020-01-01T00:00:00.000Z';await rejects(repo.reviewIdentity({principal:principal('Reviewer'),command:c}),'STALE_SOURCE');
 c.payload.validUntil=new Date(Date.now()+1200).toISOString();await repo.reviewIdentity({principal:principal('Reviewer'),command:c});await new Promise(r=>setTimeout(r,1300));assert.equal((await repo.getIdentity({principal:principal()})).effectiveStatus,'EXPIRED');
 await p.query('INSERT INTO company_identity_revision SELECT organization_id,version+1,actor_id,actor_role,$1,action,evidence_id,command_hash,payload_hash,payload,created_at FROM company_identity_revision',[randomUUID()]);await rejects(repo.getIdentity({principal:principal()}),'STATE_INVALID');
});

test('E identity creation CAS has one winner and failed insert rolls back without raw SQL parameters',async t=>{
 const {p,repo,document}=await identityFixture(t),c=identityCommand(document.id);let inserts=0;
 const faulty={connect:async()=>{const client=await p.connect();return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async spec=>{
  assert.doesNotMatch(JSON.stringify(spec.values),/0123456789|businessRegistrationNumber/);
  if(spec.text.startsWith('INSERT INTO company_identity_revision')){inserts++;throw new Error('private identity sentinel');}return client.query(spec);
 }};}};
 await rejects(createPostgresCompanyProfileRepository({pool:faulty,identitySecret}).reviewIdentity({principal:principal('Reviewer'),command:c}),'DB_UNAVAILABLE');assert.equal(inserts,1);assert.equal((await p.query('SELECT count(*)::int n FROM company_identity_revision')).rows[0].n,0);
 const results=await Promise.allSettled([repo.reviewIdentity({principal:principal('Reviewer'),command:c}),repo.reviewIdentity({principal:principal('Admin'),command:identityCommand(document.id)})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'STALE_VERSION');
 assert.equal((await p.query('SELECT count(*)::int n FROM company_identity_revision')).rows[0].n,1);
});
test('E identity GET is the timestamped RR snapshot, not a response-time latestness claim',async t=>{
 const {p,repo,document}=await identityFixture(t);await repo.reviewIdentity({principal:principal('Reviewer'),command:identityCommand(document.id)});
 let reached,release;const started=new Promise(r=>{reached=r;}),gate=new Promise(r=>{release=r;});let paused=false;
 const hooked={connect:async()=>{const c=await p.connect();return {on:c.on.bind(c),removeListener:c.removeListener.bind(c),release:c.release.bind(c),query:async spec=>{
  const result=await c.query(spec);if(spec.text==='SELECT clock_timestamp() at'&&!paused){paused=true;reached();await gate;}return result;
 }};}};
 const reading=createPostgresCompanyProfileRepository({pool:hooked,identitySecret}).getIdentity({principal:principal('Viewer')});
 await started;try{await repo.reviewIdentity({principal:principal('Reviewer'),command:{requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'동시 철회'}}});}finally{release();}
 const old=await reading;assert.equal(old.effectiveStatus,'APPROVED');assert.equal(old.observation,'TRANSACTION_SNAPSHOT');assert.equal(new Date(old.asOf).toISOString(),old.asOf);assert.equal((await repo.getIdentity({principal:principal('Viewer')})).effectiveStatus,'REVOKED');
});

test('E evidence picker pages private same-org documents without body and rejects Viewer',async t=>{
 const {repo}=await setup(t);
 for(let i=0;i<27;i++)await repo.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:`receipt ${i}`,contentText:'PRIVATE_PICKER_BODY',rightsConfirmed:true}});
 await repo.registerEvidence({principal:principal('Analyst',other),command:{requestId:randomUUID(),sourceLabel:'FOREIGN_RECEIPT',contentText:'FOREIGN_BODY',rightsConfirmed:true}});
 const one=await repo.listEvidence({principal:principal('Reviewer')}),two=await repo.listEvidence({principal:principal('Reviewer'),afterId:one.nextAfterId});
 assert.equal(one.items.length,25);assert.equal(two.items.length,2);assert.equal(two.nextAfterId,null);assert.equal(new Set([...one.items,...two.items].map(d=>d.id)).size,27);assert.doesNotMatch(JSON.stringify([one,two]),/PRIVATE_PICKER_BODY|FOREIGN_RECEIPT|contentText|contentHash/);
 await rejects(repo.listEvidence({principal:principal('Viewer')}),'FORBIDDEN');await rejects(repo.listEvidence({principal:principal(),afterId:'bad'}),'VALIDATION_ERROR');
});
test('profile input keeps null and declared data detached; rejects forged verification and non-JSON', () => {
  const input = profile(), out = validateCompanyProfile(input);
  assert.deepEqual(out, input); input.preferences.keywords.push('changed'); assert.equal(out.preferences.keywords.length, 1);
  assert.equal(out.preferences.amountMin, null);
  const cases = [null, {}, { ...profile(), verified: true }, { ...profile(), score: 100 }];
  for (const mutate of [
    p => p.preferences.amountMin = '', p => p.preferences.amountMin = false, p => p.preferences.amountMax = NaN,
    p => p.preferences.amountMin = 60000000, p => p.preferences.minimumLeadDays = 366,
    p => p.preferences.keywords = ['x', 'x'], p => p.preferences.regions = new Array(1),
    p => p.facts[0].status = 'VERIFIED', p => p.facts[0].validUntil = '2030-02-30T00:00:00.000Z',
    p => p.facts[0].evidenceRef = 'https://untrusted.invalid', p => p.facts.push({ ...p.facts[0] }),
    p => p.facts[0].kind = 'PREFERENCES', p => p.preferences.amountMax = Number.MAX_SAFE_INTEGER + 1,
    p => Object.defineProperty(p, 'facts', { get() { throw new Error('getter executed'); }, enumerable: true }),
  ]) { const p = profile(); mutate(p); cases.push(p); }
  for (const value of cases) assert.throws(() => validateCompanyProfile(value), { code: 'VALIDATION_ERROR' });
  const large = profile(); large.facts = Array.from({ length: 32 }, () => ({ ...profile().facts[0], value: '한'.repeat(200) }));
  assert.throws(() => validateCompanyProfile(large), { code: 'VALIDATION_ERROR' });
});

async function setup(t, { migrationFault = false } = {}) {
  const config = { host: '/tmp/bidwise-pg-live03-socket', port: 55437, database: 'bidwise_product01_test', connectionTimeoutMillis: 5000 };
  const isolated=process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined?await createOwnedWorkspaceDatabase():null;
  if(!isolated){
  assert.equal(process.env.PGTEST_HOST, config.host); assert.equal(process.env.PGTEST_PORT, String(config.port));
  assert.equal(process.env.PGWORKFLOW_TEST_DATABASE, config.database);
  }
  const p = isolated?.pool??new Pool(config);
  if(isolated)t.after(()=>isolated.dispose());else{
  const owned = new Set(); p.on('connect', client => owned.add(client.processID));
  t.after(async () => {
    await p.end();
    const probe = new Pool({ ...config, database: 'postgres' });
    try { for (let n = 0; n < 100; n++) {
      if (!(await probe.query('SELECT 1 FROM pg_stat_activity WHERE pid=ANY($1::int[])', [[...owned]])).rowCount) return;
      await new Promise(r => setTimeout(r, 25));
    } assert.fail('owned test backend failed to drain'); } finally { await probe.end(); }
  });
  assert.equal((await p.query('SELECT current_database() name')).rows[0].name, config.database);
  let peers=[];
  for(let n=0;n<100;n++){
    peers=(await p.query('SELECT pid,backend_type,state,application_name FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;
    if(!peers.length)break;
    await new Promise(r=>setTimeout(r,25));
  }
  assert.deepEqual(peers,[], 'all other E backends must drain before DDL; never exclude or terminate peers');
  await p.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  }
  const live = createPostgresLiveRepository({ pool: p });
  if (migrationFault) {
    const failedMigration = migrationFault === true ? '007-company-profile.sql' : migrationFault;
    assert.ok(['007-company-profile.sql','008-company-evidence.sql','013-company-identity.sql'].includes(failedMigration));
    let hits = 0;
    const fault = { connect: async () => {
      const client = await p.connect(), original = client.query;
      client.query = async (text, values) => {
        if (text.startsWith('INSERT INTO schema_migration') && values[0] === failedMigration) { hits++; throw new Error('private migration sentinel'); }
        return original.call(client, text, values);
      };
      return { query: client.query, release: error => { client.query = original; client.release(error); } };
    } };
    await rejects(createPostgresLiveRepository({ pool: fault }).migrate(), 'DB_UNAVAILABLE');
    assert.equal(hits, 1);
    if (failedMigration === '007-company-profile.sql') assert.deepEqual((await p.query("SELECT to_regclass('company_profile_revision') tbl,to_regprocedure('company_profile_append_only()') fn")).rows[0], { tbl: null, fn: null });
    else if(failedMigration==='013-company-identity.sql')assert.equal((await p.query("SELECT to_regclass('company_identity_revision') tbl")).rows[0].tbl,null);
    else assert.deepEqual((await p.query("SELECT to_regclass('company_evidence') evidence,to_regclass('company_fact_review') review,to_regprocedure('company_evidence_append_only()') fn")).rows[0], { evidence: null, review: null, fn: null });
    assert.equal((await p.query('SELECT count(*)::int n FROM schema_migration WHERE version=$1', [failedMigration])).rows[0].n, 0);
    assert.equal((await p.query('SELECT count(*)::int n FROM schema_migration')).rows[0].n, failedMigration === '007-company-profile.sql' ? 9 : failedMigration==='013-company-identity.sql'?15:10);
  }
  await live.migrate();
  await p.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')", [org,other]);
  for (const [role, actor] of Object.entries(actors)) await p.query('INSERT INTO workflow_member VALUES($1,$2,$3,$4)', [org, actor, role === 'Inactive' ? 'Analyst' : role, role !== 'Inactive']);
  await p.query("INSERT INTO workflow_member VALUES($1,$2,'Analyst',true)", [other, actors.Analyst]);
  return { p, repo: createPostgresCompanyProfileRepository({ pool: p }), live };
}

test('actual E profile migration metadata failure removes DDL atomically and retry succeeds', async t => {
  const { p, live, repo } = await setup(t, { migrationFault: true });
  await live.migrate();
  await assertMigrationManifest(p);
  assert.equal((await repo.save({ principal: principal(), command: command() })).profile.version, 1);
});

test('actual E profile persists with immutable audit and organization isolation', async t => {
  const { p, repo, live } = await setup(t);
  assert.deepEqual(await repo.get({ principal: principal() }), { organizationId: org, profile: null, capabilities: { edit: true, readEvidence: true, review: false } });
  const c = command(), first = await repo.save({ principal: principal(), command: c });
  assert.equal(first.profile.version, 1); assert.equal(first.profile.evidenceStatus, 'DECLARED');
  assert.equal(first.profile.updatedByRole, 'Analyst'); assert.deepEqual(first.profile.facts, c.profile.facts);
  assert.deepEqual(await createPostgresCompanyProfileRepository({ pool: p }).get({ principal: principal('Viewer') }), { ...first, capabilities: { edit: false, readEvidence: false, review: false } });
  for (const role of ['Reviewer','Admin']) assert.deepEqual((await repo.get({ principal: principal(role) })).capabilities, { edit: true, readEvidence: true, review: true });
  await p.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2", [org, actors.Analyst]);
  assert.deepEqual((await repo.get({ principal: principal() })).capabilities, { edit: false, readEvidence: false, review: false });
  await p.query("UPDATE workflow_member SET role='Analyst' WHERE organization_id=$1 AND actor_id=$2", [org, actors.Analyst]);
  assert.equal((await repo.get({ principal: principal('Analyst', other) })).profile, null);
  for (const role of ['Viewer', 'System']) await rejects(repo.save({ principal: principal(role), command: command(1) }), 'FORBIDDEN');
  for (const role of ['Inactive','System']) await rejects(repo.get({ principal: principal(role) }), 'NOT_FOUND');
  await rejects(repo.save({ principal: principal('Inactive'), command: command(1) }), 'NOT_FOUND');
  assert.equal((await repo.save({ principal: principal('Reviewer'), command: command(1) })).profile.version, 2);
  assert.equal((await repo.save({ principal: principal('Admin'), command: command(2) })).profile.version, 3);
  assert.equal((await p.query('SELECT count(*)::int n FROM company_profile_revision')).rows[0].n, 3);
  await assert.rejects(p.query('UPDATE company_profile_revision SET version=version+10'));
  await assert.rejects(p.query('DELETE FROM company_profile_revision'));
  await live.migrate(); assert.equal((await repo.get({ principal: principal() })).profile.version, 3);
});

test('actual E CAS first creation and updates have one winner; retries preserve original revision', async t => {
  const { repo, p } = await setup(t);
  const c = command();
  const result = await Promise.allSettled([c, command()].map(command => repo.save({ principal: principal(), command })));
  assert.equal(result.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(result.find(x => x.status === 'rejected').reason.code, 'STALE_VERSION');
  const winner = result[0].status === 'fulfilled' ? c : null;
  const retry = winner ?? command(1);
  const first = await repo.save({ principal: principal(), command: retry });
  const current = first.profile.version;
  await repo.save({ principal: principal(), command: command(current) });
  assert.deepEqual(await repo.save({ principal: principal(), command: retry }), first);
  await rejects(repo.save({ principal: principal(), command: { ...retry, profile: profile() } }), 'IDEMPOTENCY_CONFLICT');
  await rejects(repo.save({ principal: principal('Reviewer'), command: retry }), 'IDEMPOTENCY_CONFLICT');
  const racing = await Promise.allSettled([command(current + 1), command(current + 1)].map(command => repo.save({ principal: principal(), command })));
  assert.equal(racing.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(racing.find(x => x.status === 'rejected').reason.code, 'STALE_VERSION');
  assert.equal((await p.query('SELECT count(*)::int n FROM company_profile_revision')).rows[0].n, current + 2);
});

test('actual E insert failure rolls back and invalid stored payload fails closed', async t => {
  const { p, repo } = await setup(t);
  await p.query("CREATE FUNCTION reject_profile() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private-profile-sentinel'; END; $$; CREATE TRIGGER reject_profile BEFORE INSERT ON company_profile_revision FOR EACH ROW EXECUTE FUNCTION reject_profile()");
  const c = command(); await rejects(repo.save({ principal: principal(), command: c }), 'DB_UNAVAILABLE');
  assert.equal((await repo.get({ principal: principal() })).profile, null);
  await p.query('DROP TRIGGER reject_profile ON company_profile_revision');
  await repo.save({ principal: principal(), command: c });
  // Owner-controlled E fixture intentionally inserts corruption; append-only trigger remains intact.
  await p.query("INSERT INTO company_profile_revision(organization_id,version,actor_id,actor_role,request_id,command_hash,payload_hash,payload) SELECT organization_id,2,actor_id,actor_role,$1,command_hash,payload_hash,'{}'::jsonb FROM company_profile_revision", [randomUUID()]);
  await rejects(repo.get({ principal: principal() }), 'STATE_INVALID');
  await rejects(repo.save({ principal: principal(), command: command(2) }), 'STATE_INVALID');
});

const evidenceCommand = () => ({ requestId: randomUUID(), sourceLabel: '합성 증명서 전사', contentText: '합성 자료: 정보통신공사업 등록 확인. 실제 업체 자료 아님.', rightsConfirmed: true });
const reviewCommand = (factId, extra = {}) => ({ requestId: randomUUID(), profileVersion: 1, factId, expectedVersion: 0, action: 'APPROVE', reason: '합성 출처 내용을 대조함', ...extra });

test('actual E typed facts persist losslessly with legacy history and version-bound evidence review', async t => {
  const { repo, p } = await setup(t);
  const legacy = command(), original = await repo.save({ principal: principal(), command: legacy });
  const before = (await p.query('SELECT payload_hash,command_hash FROM company_profile_revision WHERE version=1')).rows[0];
  const doc = await repo.registerEvidence({ principal: principal(), command: evidenceCommand() });
  // Keep synthetic coverage relative to the real DB clock; reviews must never
  // become retroactively valid at a hard-coded evaluation date.
  const fixtureAt=(await p.query('SELECT clock_timestamp() at')).rows[0].at;
  const offsetDay=n=>new Date(new Date(fixtureAt).getTime()+9*3600000+n*86400000).toISOString().slice(0,10);
  const metricExamples=structuredClone(METRIC_EXAMPLES);
  metricExamples.contracts.coverage.from=offsetDay(-365);
  metricExamples.contracts.coverage.through=offsetDay(30);
  metricExamples.contracts.contracts[0].completedOn=offsetDay(-1);
  metricExamples.staff.from=offsetDay(-1);metricExamples.staff.through=offsetDay(30);
  const typed = Object.entries(COMPANY_FACT_TYPES).filter(([, s]) => s.type !== 'text').map(([kind, s]) => ({
    id: randomUUID(), kind, value: s.type === 'codes' ? (kind === 'LICENSE.codes' ? ['0036','0101'] : []) : s.type === 'boolean' ? false : s.type === 'jointRegions' ? structuredClone(JOINT_REGION_EXAMPLE) : metricExamples[s.type] ? structuredClone(metricExamples[s.type]) : 0,
    evidenceRef: doc.id, validUntil: null,
  }));
  const next = { requestId: randomUUID(), expectedVersion: 1, profile: { ...legacy.profile, facts: [...legacy.profile.facts, ...typed] } };
  const saved = await repo.save({ principal: principal(), command: next });
  const restarted = createPostgresCompanyProfileRepository({ pool: p });
  assert.deepEqual((await restarted.get({ principal: principal('Viewer') })).profile.facts, next.profile.facts);
  assert.deepEqual(await restarted.save({ principal: principal(), command: next }), saved);
  assert.deepEqual(await restarted.save({ principal: principal(), command: legacy }), original);
  assert.deepEqual((await p.query('SELECT payload_hash,command_hash FROM company_profile_revision WHERE version=1')).rows[0], before);
  for (const fact of typed) {
    const c = reviewCommand(fact.id, { profileVersion: 2 });
    const approval = await restarted.reviewFact({ principal: principal('Reviewer'), command: c });
    assert.equal(approval.status, 'APPROVED'); assert.equal(approval.evidenceId, doc.id);
  }
  const reviews = await restarted.reviews({ principal: principal() });
  assert.equal(typed.length, 16);
  assert.equal(reviews.items.filter(r => r.status === 'APPROVED').length, 16);
  const evaluationAt=new Date((await p.query('SELECT clock_timestamp() at')).rows[0].at).toISOString();
  const evaluationDay=new Date(Date.parse(evaluationAt)+9*3600000).toISOString().slice(0,10);
  const metricInput = { evaluationAt,profileVersion:saved.profile.version,profile:next.profile,reviews,scope:{periodFrom:offsetDay(-365),periodThrough:evaluationDay,categoryCodes:['001'],agencyCode:'기관 코드',agencyGroupCode:null,staffFrom:evaluationDay,staffThrough:offsetDay(30),requiredStaff:2} };
  const metrics=deriveScopedCompanyMetrics(metricInput);assert.equal(metrics.performance.count,1);assert.equal(metrics.performance.amountWon,1000000);assert.equal(metrics.agency.sameAgencyCount,1);assert.equal(metrics.staff.meets,true);
  const contractReview=reviews.items.find(r=>r.factId===typed.find(f=>f.kind==='PERFORMANCE.contracts').id);
  const beforeReview=new Date(Date.parse(contractReview.reviewedAt)-1).toISOString();
  assert.equal(deriveScopedCompanyMetrics({...metricInput,evaluationAt:beforeReview}).performance.reason,'CURRENT_APPROVED_CONTRACT_COVERAGE_MISSING');
  // Actual DB clock, latest profile and evidence/reviews read in one authorized RR.
  const dbDay=new Date(new Date((await p.query('SELECT transaction_timestamp() at')).rows[0].at).getTime()+9*3600000).toISOString().slice(0,10);
  const liveScope={...metricInput.scope,periodThrough:dbDay,staffFrom:dbDay,staffThrough:dbDay};
  const current=await restarted.scopedMetrics({principal:principal(),scope:liveScope});
  assert.equal(current.organizationId,org);assert.equal(current.profileVersion,2);assert.match(current.snapshotHash,/^[a-f0-9]{64}$/);
  assert.deepEqual(current.metricScope,liveScope);
  const stable=v=>Array.isArray(v)?v.map(stable):v!==null&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
  const binding={organizationId:org,profile:saved.profile,reviews,evaluationAt:current.evaluationAt,metricScope:liveScope};
  const digest=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
  assert.equal(current.snapshotHash,digest(binding));assert.notEqual(current.snapshotHash,digest({...binding,metricScope:{...liveScope,requiredStaff:3}}));
  assert.equal(current.performance.count,1);assert.equal(current.performance.amountWon,1000000);
  await rejects(restarted.scopedMetrics({principal:principal('Inactive'),scope:liveScope}),'NOT_FOUND');
  await rejects(restarted.scopedMetrics({principal:principal('Analyst',other),scope:liveScope}),'NOT_FOUND');
  const contractFact=typed.find(f=>f.kind==='PERFORMANCE.contracts');
  await restarted.reviewFact({principal:principal('Reviewer'),command:reviewCommand(contractFact.id,{profileVersion:2,expectedVersion:1,action:'REVOKE'})});
  const revoked=await restarted.scopedMetrics({principal:principal(),scope:liveScope});assert.equal(revoked.performance.status,'UNKNOWN');assert.notEqual(revoked.snapshotHash,current.snapshotHash);
  assert.equal(reviews.items.find(r => r.factId === legacy.profile.facts[0].id).status, 'PENDING');
  const codes = typed[0];
  await restarted.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(codes.id, { profileVersion: 2, expectedVersion: 1, action: 'REVOKE' }) });
  assert.equal((await restarted.reviews({ principal: principal() })).items.find(r => r.factId === codes.id).status, 'REVOKED');
  const changed = structuredClone(next.profile); changed.facts.find(f => f.kind === 'LICENSE.codes').value = ['9999'];
  await restarted.save({ principal: principal(), command: { requestId: randomUUID(), expectedVersion: 2, profile: changed } });
  assert.ok((await restarted.reviews({ principal: principal() })).items.every(r => r.status === 'PENDING'));
  const newerReviews=await restarted.reviews({principal:principal()});assert.equal(deriveScopedCompanyMetrics({...metricInput,profileVersion:3,profile:changed,reviews:newerReviews}).performance.status,'UNKNOWN');
  assert.equal((await restarted.scopedMetrics({principal:principal(),scope:liveScope})).profileVersion,3);
  assert.deepEqual((await restarted.save({ principal: principal(), command: next })).profile.facts, next.profile.facts);
  assert.equal((await p.query('SELECT count(*)::int n FROM company_fact_review')).rows[0].n, typed.length + 2); // one approval per typed fact, two explicit revocations
  await rejects(restarted.save({ principal: principal('Viewer'), command: { ...next, expectedVersion: 3, requestId: randomUUID() } }), 'FORBIDDEN');
  assert.equal((await restarted.get({ principal: principal('Analyst', other) })).profile, null);
});

test('actual E 008 metadata failure rolls back evidence/review tables and triggers together', async t => {
  const { repo, p, live } = await setup(t, { migrationFault: '008-company-evidence.sql' });
  await live.migrate();
  await assertMigrationManifest(p);
  assert.equal((await repo.registerEvidence({ principal: principal(), command: evidenceCommand() })).kind, 'MANUAL_TRANSCRIPTION');
});

test('actual E scoped metrics use one authorized RR despite a concurrent committed revocation', async t => {
  const {repo,p}=await setup(t),doc=await repo.registerEvidence({principal:principal(),command:evidenceCommand()});
  const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10),value=structuredClone(METRIC_EXAMPLES.contracts);
  value.coverage.from=day;value.coverage.through=day;value.contracts[0].completedOn=day;
  const c=command();c.profile.facts=[{id:randomUUID(),kind:'PERFORMANCE.contracts',value,evidenceRef:doc.id,validUntil:null}];
  await repo.save({principal:principal(),command:c});
  await repo.reviewFact({principal:principal('Reviewer'),command:reviewCommand(c.profile.facts[0].id)});
  const scope={periodFrom:day,periodThrough:day,categoryCodes:['001'],agencyCode:'기관 코드',agencyGroupCode:null,staffFrom:null,staffThrough:null,requiredStaff:null};
  let revoked=false;const statements=[];
  const instrumented={connect:async()=>{
    const client=await p.connect();
    return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async options=>{
      const sql=typeof options==='string'?options:options.text;statements.push(sql);
      const result=await client.query(options);
      if(!revoked&&sql.startsWith('SELECT * FROM company_profile_revision')){
        revoked=true;
        await repo.reviewFact({principal:principal('Reviewer'),command:reviewCommand(c.profile.facts[0].id,{expectedVersion:1,action:'REVOKE'})});
      }
      return result;
    }};
  }};
  const snapshot=await createPostgresCompanyProfileRepository({pool:instrumented}).scopedMetrics({principal:principal(),scope});
  assert.equal(revoked,true);assert.equal(snapshot.performance.count,1);
  assert.equal(statements.filter(s=>s==='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY').length,1);
  assert.equal(statements.filter(s=>s==='COMMIT').length,1);
  assert.equal((await repo.scopedMetrics({principal:principal(),scope})).performance.status,'UNKNOWN');
});

test('actual E company evidence stays private, immutable, bounded and idempotent', async t => {
  const { repo, p } = await setup(t), command = evidenceCommand();
  const doc = await repo.registerEvidence({ principal: principal(), command });
  assert.equal(doc.kind, 'MANUAL_TRANSCRIPTION'); assert.equal(doc.rightsStatus, 'USER_ATTESTED');
  assert.equal(doc.contentText, command.contentText); assert.match(doc.contentHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(await repo.getEvidence({ principal: principal('Reviewer'), evidenceId: doc.id }), doc);
  assert.deepEqual(await repo.registerEvidence({ principal: principal(), command }), doc);
  await rejects(repo.registerEvidence({ principal: principal(), command: { ...command, contentText: 'changed' } }), 'IDEMPOTENCY_CONFLICT');
  await rejects(repo.registerEvidence({ principal: principal('Admin'), command }), 'IDEMPOTENCY_CONFLICT');
  await rejects(repo.getEvidence({ principal: principal('Analyst', other), evidenceId: doc.id }), 'NOT_FOUND');
  for (const role of ['Viewer', 'System']) {
    await rejects(repo.registerEvidence({ principal: principal(role), command: evidenceCommand() }), 'FORBIDDEN');
    await rejects(repo.getEvidence({ principal: principal(role), evidenceId: doc.id }), 'FORBIDDEN');
  }
  for (const extra of [{ rightsConfirmed: false }, { contentText: 'x'.repeat(12001) }, { contentText: 'key\0value' }, { sourceLabel: '' }, { verified: true }])
    await rejects(repo.registerEvidence({ principal: principal(), command: { ...evidenceCommand(), ...extra } }), 'VALIDATION_ERROR');
  await assert.rejects(p.query('DELETE FROM company_evidence'));
  await assert.rejects(p.query('UPDATE company_evidence SET content_text=$1', ['changed']));
  await p.query('BEGIN');
  try { await assert.rejects(p.query('TRUNCATE company_fact_review, company_evidence')); }
  finally { await p.query('ROLLBACK'); }
  assert.equal((await p.query('SELECT count(*)::int n FROM company_evidence')).rows[0].n, 1);
});

test('actual E current-version fact review, revocation, reapproval and CAS are explicit human attestations', async t => {
  const { repo, p } = await setup(t), doc = await repo.registerEvidence({ principal: principal(), command: evidenceCommand() });
  const c = command(); c.profile.facts[0].evidenceRef = doc.id;
  await repo.save({ principal: principal(), command: c });
  const factId = c.profile.facts[0].id, first = reviewCommand(factId);
  assert.equal((await repo.reviews({ principal: principal('Viewer') })).items[0].status, 'PENDING');
  await rejects(repo.reviewFact({ principal: principal(), command: first }), 'FORBIDDEN');
  const result = await repo.reviewFact({ principal: principal('Reviewer'), command: first });
  assert.equal(result.status, 'APPROVED'); assert.equal(result.contentHash, doc.contentHash);
  assert.deepEqual(await repo.reviewFact({ principal: principal('Reviewer'), command: first }), result);
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: { ...first, reason: 'changed' } }), 'IDEMPOTENCY_CONFLICT');
  assert.equal((await repo.get({ principal: principal() })).profile.evidenceStatus, 'DECLARED');
  const list = await repo.reviews({ principal: principal('Viewer') });
  assert.equal(list.scope, 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY'); assert.equal(list.items[0].status, 'APPROVED');
  assert.ok(!JSON.stringify(list).includes(doc.contentText));
  const requests = [0, 1].map(() => repo.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(factId, { action: 'REVOKE', expectedVersion: 1 }) }));
  const race = await Promise.allSettled(requests);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1); assert.equal(race.find(r => r.status === 'rejected').reason.code, 'STALE_VERSION');
  assert.equal((await repo.reviews({ principal: principal() })).items[0].status, 'REVOKED');
  const afterRevoke = await repo.reviewFact({ principal: principal('Reviewer'), command: first });
  assert.equal(afterRevoke.recordedStatus, 'APPROVED'); assert.equal(afterRevoke.status, 'REVOKED'); assert.equal(afterRevoke.effectiveReviewVersion, 2);
  assert.equal((await repo.reviewFact({ principal: principal('Admin'), command: reviewCommand(factId, { expectedVersion: 2 }) })).version, 3);
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(factId, { expectedVersion: 3 }) }), 'INVALID_TRANSITION');
  await repo.save({ principal: principal(), command: { ...c, expectedVersion: 1, requestId: randomUUID() } });
  assert.equal((await repo.reviews({ principal: principal() })).items[0].status, 'PENDING');
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(factId, { expectedVersion: 3 }) }), 'STALE_VERSION');
  const afterProfileChange = await repo.reviewFact({ principal: principal('Reviewer'), command: first });
  assert.equal(afterProfileChange.status, 'STALE_PROFILE'); assert.equal(afterProfileChange.recordedStatus, 'APPROVED');
  assert.equal(afterProfileChange.profileVersion, 1); assert.equal(afterProfileChange.effectiveProfileVersion, 2);
  assert.equal(afterProfileChange.reviewedAt, result.reviewedAt);
  await assert.rejects(p.query('DELETE FROM company_fact_review'));
  await p.query('UPDATE workflow_member SET active=false WHERE actor_id=$1', [actors.Reviewer]);
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: first }), 'NOT_FOUND');
});

test('actual E fact review rejects missing/foreign evidence, expired claims and insert failures', async t => {
  const { repo, p } = await setup(t);
  const c = command(), foreign = await repo.registerEvidence({ principal: principal('Analyst', other), command: evidenceCommand() });
  c.profile.facts[0].evidenceRef = foreign.id;
  await repo.save({ principal: principal(), command: c });
  const factId = c.profile.facts[0].id;
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(factId) }), 'EVIDENCE_UNAVAILABLE');
  const doc = await repo.registerEvidence({ principal: principal(), command: evidenceCommand() });
  c.profile.facts[0].evidenceRef = doc.id; c.profile.facts[0].validUntil = '2000-01-01T00:00:00.000Z';
  await repo.save({ principal: principal(), command: { ...c, expectedVersion: 1, requestId: randomUUID() } });
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: reviewCommand(factId, { profileVersion: 2 }) }), 'STALE_SOURCE');
  c.profile.facts[0].validUntil = null;
  await repo.save({ principal: principal(), command: { ...c, expectedVersion: 2, requestId: randomUUID() } });
  await p.query("CREATE FUNCTION reject_review() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private-review-sentinel'; END; $$; CREATE TRIGGER reject_review BEFORE INSERT ON company_fact_review FOR EACH ROW EXECUTE FUNCTION reject_review()");
  const review = reviewCommand(factId, { profileVersion: 3 });
  await rejects(repo.reviewFact({ principal: principal('Reviewer'), command: review }), 'DB_UNAVAILABLE');
  assert.equal((await repo.reviews({ principal: principal() })).items[0].status, 'PENDING');
  await p.query('DROP TRIGGER reject_review ON company_fact_review');
  assert.equal((await repo.reviewFact({ principal: principal('Reviewer'), command: review })).status, 'APPROVED');
});

test('evidence and review validation rejects forged, non-JSON and boundary inputs before DB', () => {
  for (const command of [null, {}, { ...evidenceCommand(), requestId: 'not-uuid' }, { ...evidenceCommand(), contentText: '한'.repeat(4001) }, { ...evidenceCommand(), rightsConfirmed: 1 }])
    assert.throws(() => validateCompanyEvidenceCommand(command), { code: 'VALIDATION_ERROR' });
  for (const extra of [{ profileVersion: 0 }, { profileVersion: 2147483648 }, { expectedVersion: -1 }, { expectedVersion: 2147483647 }, { action: 'PASS' }, { reason: '' }, { reason: 'bad\nreason' }, { evidenceHash: 'forged' }])
    assert.throws(() => validateCompanyReviewCommand({ ...reviewCommand(randomUUID()), ...extra }), { code: 'VALIDATION_ERROR' });
  const getter = evidenceCommand(); Object.defineProperty(getter, 'contentText', { get() { throw new Error('must not execute'); }, enumerable: true });
  assert.throws(() => validateCompanyEvidenceCommand(getter), { code: 'VALIDATION_ERROR' });
});

test('actual E approved evidence expires without a write and corrupt content/review fails closed', async t => {
  const { repo, p } = await setup(t), doc = await repo.registerEvidence({ principal: principal(), command: evidenceCommand() });
  const c = command(); c.profile.facts[0].evidenceRef = doc.id;
  const until = Date.now() + 3000; c.profile.facts[0].validUntil = new Date(until).toISOString();
  await repo.save({ principal: principal(), command: c });
  const factId = c.profile.facts[0].id;
  const approval = reviewCommand(factId);
  await repo.reviewFact({ principal: principal('Reviewer'), command: approval });
  assert.equal((await repo.reviews({ principal: principal() })).items[0].status, 'APPROVED');
  await new Promise(r => setTimeout(r, Math.max(1, until - Date.now() + 25)));
  assert.equal((await repo.reviews({ principal: principal() })).items[0].status, 'EXPIRED');
  const replay = await repo.reviewFact({ principal: principal('Reviewer'), command: approval });
  assert.equal(replay.status, 'EXPIRED'); assert.equal(replay.recordedStatus, 'APPROVED'); assert.equal(replay.action, 'APPROVE');
  assert.equal((await p.query('SELECT count(*)::int n FROM company_fact_review')).rows[0].n, 1);
  // E owner fixture inserts a valid-shape but mismatched hash; never disables append-only triggers.
  await p.query('INSERT INTO company_fact_review(organization_id,profile_version,fact_id,version,request_id,actor_id,actor_role,action,reason,evidence_id,evidence_hash,command_hash) SELECT organization_id,profile_version,fact_id,2,$1,actor_id,actor_role,action,reason,evidence_id,evidence_hash,command_hash FROM company_fact_review', [randomUUID()]);
  await rejects(repo.reviews({ principal: principal() }), 'STATE_INVALID');
  await rejects(repo.scopedMetrics({principal:principal(),scope:{}}),'STATE_INVALID');
  const corruptId = randomUUID();
  await p.query('INSERT INTO company_evidence(organization_id,id,actor_id,source_label,content_text,content_hash,command_hash) SELECT organization_id,$1,actor_id,source_label,$2,content_hash,command_hash FROM company_evidence', [corruptId, 'private-corrupt-sentinel']);
  await rejects(repo.getEvidence({ principal: principal(), evidenceId: corruptId }), 'STATE_INVALID');
});
