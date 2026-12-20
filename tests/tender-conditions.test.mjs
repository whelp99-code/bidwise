import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { validateTenderConditionsCommand } from '../src/domain/tender-conditions.mjs';
import { createPostgresTenderConditionsRepository } from '../src/server/db/postgres-tender-conditions.mjs';
import { createPostgresLiveRepository } from '../src/server/db/postgres-live.mjs';
import { normalizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { createPostgresCompanyProfileRepository } from '../src/server/db/postgres-company-profile.mjs';
import { createPostgresWorkspaceRepository } from '../src/server/db/postgres-workspace.mjs';
import { createPostgresWorkflowRepository } from '../src/server/db/postgres-workflow.mjs';
import { validateWorkflowAssessment } from '../src/server/db/postgres-workflow-assessment.mjs';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {assertMigrationManifest} from './helpers/assert-migration-manifest.mjs';

const org = randomUUID(), other = randomUUID();
const actors = Object.fromEntries(['Analyst','Reviewer','Admin','Viewer','Inactive','System'].map(role => [role, randomUUID()]));
const principal = (role = 'Analyst', organizationId = org) => ({ organizationId, actorId: actors[role] });
const evidence = () => ({ sourceLabel: '합성 공고', location: '참여조건 1항', quote: '합성 코드 0036 또는 0101. 실제 법적 증명 아님.', rightsConfirmed: true });
const groups = () => ({ LICENSE: { alternatives: [[{ field: 'codes', operator: 'ANY_OF', value: ['0036','0101'] }]], evidence: evidence() }, REGION: null, CERTIFICATION: null, GOODS: null, PERFORMANCE: null, JOINT_VENTURE: null });
const draft = (sourceRevision = 'revision-1', expectedVersion = 0) => ({ requestId: randomUUID(), expectedVersion, sourceRevision, type: 'SAVE_DRAFT', payload: { groups: groups() } });
const review = (sourceRevision, expectedVersion = 1, type = 'APPROVE') => ({ requestId: randomUUID(), expectedVersion, sourceRevision, type, payload: { reason: '합성 조건의 전사와 구조화 대조' } });
const rejects = (p, code) => assert.rejects(p, { code });
function record(ord = '1',futureDeadline = false) { return normalizeLiveItem({ bidNtceNo: 'COND-1', bidNtceOrd: ord, bidNtceNm: `합성 공고 ${ord}`, rgstDt: '2026-09-08 09:00:00',...(futureDeadline?{bidClseDt:'2099-12-31 09:00:00'}:{}) }, { operationId: 'tender-service', fetchedAt: '2026-09-08T01:00:00.000Z' }); }
async function setup(t, migrationFault = false, futureDeadline = false) {
  const config = { host: '/tmp/bidwise-pg-live03-socket', port: 55437, database: 'bidwise_product01_test' };
  const isolated=process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined?await createOwnedWorkspaceDatabase():null;
  if(!isolated){
  assert.equal(process.env.PGTEST_HOST, config.host); assert.equal(process.env.PGTEST_PORT, String(config.port)); assert.equal(process.env.PGWORKFLOW_TEST_DATABASE, config.database);
  }
  const pool = isolated?.pool??new Pool(config);
  if(isolated)t.after(()=>isolated.dispose());else{
  const owned = new Set(); pool.on('connect', c => owned.add(c.processID));
  t.after(async () => { await pool.end(); const p = new Pool({ ...config, database: 'postgres' }); try { for (let n=0;n<100;n++) { if (!(await p.query('SELECT 1 FROM pg_stat_activity WHERE pid=ANY($1::int[])', [[...owned]])).rowCount) return; await new Promise(r=>setTimeout(r,25)); } assert.fail('owned backend did not drain'); } finally { await p.end(); } });
  assert.equal((await pool.query('SELECT current_database() db')).rows[0].db, config.database);
  assert.equal((await pool.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows[0].n, 0);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  }
  const live = createPostgresLiveRepository({ pool });
  if (migrationFault) {
    const fault = { connect: async () => { const c = await pool.connect(), q=c.query;
      c.query = async (text, values) => { if (text.startsWith('INSERT INTO schema_migration') && values[0] === '009-tender-conditions.sql') throw Error('private migration sentinel'); return q.call(c,text,values); };
      return { query:c.query, release:e=>{c.query=q;c.release(e);} };
    } };
    await rejects(createPostgresLiveRepository({pool:fault}).migrate(),'DB_UNAVAILABLE');
    assert.deepEqual((await pool.query("SELECT to_regclass('tender_condition_revision') tbl,to_regprocedure('tender_conditions_append_only()') fn")).rows[0],{tbl:null,fn:null});
    assert.equal((await pool.query('SELECT count(*)::int n FROM schema_migration')).rows[0].n,11);
  }
  await live.migrate(); const r=record('1',futureDeadline);
  await live.importState({version:1,sourceRecords:[{id:'source-1',operationId:r.operationId,raw:r.raw,firstObservedAt:r.collectedAt,lastObservedAt:r.collectedAt,redaction:'ALLOWLIST_V1'}],current:{tenders:{[r.id]:r},awards:{},contracts:{}},revisions:[{id:'revision-1',entityId:r.id,sourceRecordId:'source-1',noticeOrd:r.noticeOrd,revisionTime:r.revisionTime,payloadHash:r.payloadHash,disposition:'CURRENT',record:r}],checkpoints:{},fetches:[]});
  await pool.query('INSERT INTO organization(id,slug,name) VALUES($1,$2,$2),($3,$4,$4)',[org,org,other,other]);
  for(const [role,id]of Object.entries(actors)) await pool.query('INSERT INTO workflow_member VALUES($1,$2,$3,$4)',[org,id,role==='Inactive'?'Analyst':role,role!=='Inactive']);
  await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Analyst',true)",[other,actors.Analyst]);
  return {pool,live,tenderId:r.id,repo:createPostgresTenderConditionsRepository({pool}),target:(role='Analyst',organizationId=org)=>({principal:principal(role,organizationId),tenderId:r.id})};
}
async function advance(pool, connected = () => {}) {
  const r=record('2'), c=await pool.connect();
  connected(c.processID);
  try { await c.query('BEGIN'); await c.query('UPDATE tender_revision SET disposition=$1 WHERE entity_id=$2',['OLDER',r.id]);
    await c.query('INSERT INTO source_record VALUES($1,$2,$3,$4,$4,$5)',['source-2',r.operationId,r.raw,r.collectedAt,'ALLOWLIST_V1']);
    await c.query('INSERT INTO tender_revision VALUES($1,$2,$3,$4,$5,$6,$7,$8)',['revision-2',r.id,'source-2',r.payloadHash,r.noticeOrd,r.revisionTime,'CURRENT',r]);
    await c.query('UPDATE tender SET current_revision_id=$1,title=$2,record=$3,deadline=$5 WHERE id=$4',['revision-2',r.title,r,r.id,r.deadline]); await c.query('COMMIT');
  } catch(e){await c.query('ROLLBACK');throw e;} finally{c.release();}
}
test('source predicates preserve OR/AND/types/null and reject forgery/accessors/oversize',()=>{
  const c=draft();const out=validateTenderConditionsCommand(c);assert.deepEqual(out,c);c.payload.groups.LICENSE.alternatives[0][0].value.push('x');assert.equal(out.payload.groups.LICENSE.alternatives[0][0].value.length,2);
  const mutations=[c=>c.role='Admin',c=>c.payload.groups.EXTRA=null,c=>c.payload.groups.LICENSE.evidence.rightsConfirmed=false,c=>c.payload.groups.LICENSE.evidence.quote='',c=>c.payload.groups.LICENSE.alternatives=[[]],c=>c.payload.groups.LICENSE.alternatives[0][0].value=[],c=>c.payload.groups.LICENSE.alternatives[0][0].operator='MINIMUM',c=>c.payload.groups.LICENSE.alternatives[0][0].value=['x','x'],c=>c.expectedVersion=-1,c=>c.requestId='bad',c=>c.sourceRevision='x\n',c=>Object.defineProperty(c,'payload',{get(){assert.fail('getter');},enumerable:true})];
  for(const m of mutations){const c=draft();m(c);assert.throws(()=>validateTenderConditionsCommand(c),{code:'VALIDATION_ERROR'});}
  for (const [group,field,operator,value]of [['PERFORMANCE','amount','MINIMUM',0],['JOINT_VENTURE','enabled','EQUALS',false],['GOODS','directProductionCodes','ALL_OF',['001']]]){const c=draft();c.payload.groups[group]={alternatives:[[{field,operator,value}]],evidence:evidence()};assert.deepEqual(validateTenderConditionsCommand(c),c);}
  const unrestricted=draft();unrestricted.payload.groups.REGION={alternatives:[],evidence:evidence()};assert.deepEqual(validateTenderConditionsCommand(unrestricted),unrestricted);
  const huge=draft();for(const key of Object.keys(huge.payload.groups)) huge.payload.groups[key]={alternatives:[],evidence:{...evidence(),quote:'한'.repeat(2000)}};assert.throws(()=>validateTenderConditionsCommand(huge),{code:'VALIDATION_ERROR'});
});

test('actual E workspace evaluates reviewed current source/company rules and revocation invalidates results',async t=>{
  const f=await setup(t),company=createPostgresCompanyProfileRepository({pool:f.pool}),workspace=createPostgresWorkspaceRepository({pool:f.pool});
  const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic',contentText:'private review evidence sentinel',rightsConfirmed:true}});
  const fact={id:randomUUID(),kind:'LICENSE.codes',value:['9999'],evidenceRef:doc.id,validUntil:null};
  await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[fact]}}});
  const approve={requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'private reviewer reason sentinel'};
  await company.reviewFact({principal:principal('Reviewer'),command:approve});
  await f.repo.execute({...f.target(),command:draft()});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
  const result=await workspace.get(f.target('Viewer'));
  assert.equal(result.tender.derived.eligibility,'FAIL');assert.equal(result.tender.derived.score,null);assert.equal(result.tender.derived.stage,'RULES_AND_FACTORS');
  assert.equal(result.tender.derived.rules.length,7);assert.equal(result.tender.derived.rules.find(r=>r.group==='LICENSE').status,'FAIL');
  for(const r of result.tender.derived.rules)assert.deepEqual(Object.keys(r).sort(),['group','reason','status']);
  assert.ok(!JSON.stringify(result).includes('private review'));assert.ok(!JSON.stringify(result).includes('9999'));
  assert.equal((await workspace.list({principal:principal('Viewer')})).items[0].derived.eligibility,'FAIL');
  const first=await workspace.search({principal:principal('Viewer')});assert.equal(first.items[0].derived.eligibility,'FAIL');
  const continuation={fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:{id:first.items[0].id,deadline:first.items[0].official.deadline,score:null,amount:first.items[0].official.amount,firstSeenAt:first.items[0].source.firstSeenAt}};
  assert.equal((await workspace.search({principal:principal('Viewer'),continuation})).fingerprint,first.fingerprint);
  assert.equal((await workspace.search({principal:principal('Viewer'),filters:{eligibility:'FAIL'}})).total,1);
  assert.equal((await workspace.get(f.target('Analyst',other))).tender.derived.eligibility,'UNKNOWN');
  await company.reviewFact({principal:principal('Reviewer'),command:{...approve,requestId:randomUUID(),expectedVersion:1,action:'REVOKE'}});
  assert.equal((await workspace.get(f.target())).tender.derived.eligibility,'UNKNOWN');
  const after=await workspace.search({principal:principal('Viewer')});assert.notEqual(first.fingerprint,after.fingerprint);
  await rejects(workspace.search({principal:principal('Viewer'),continuation:{fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:{id:first.items[0].id,deadline:first.items[0].official.deadline,score:null,amount:first.items[0].official.amount,firstSeenAt:first.items[0].source.firstSeenAt}}}),'STALE_SOURCE');
  await rejects(workspace.get(f.target('Inactive')),'NOT_FOUND');
});

test('workspace approval cannot bypass known FAIL with UNKNOWN acknowledgement or injected PASS',async t=>{
  const f=await setup(t), company=createPostgresCompanyProfileRepository({pool:f.pool});
  const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic',contentText:'private approval sentinel',rightsConfirmed:true}});
  const fact={id:randomUUID(),kind:'LICENSE.codes',value:['9999'],evidenceRef:doc.id,validUntil:null};
  await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[fact]}}});
  await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'synthetic'}});
  await f.repo.execute({...f.target(),command:draft()});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
  let providerCalls=0;
  const workflow=createPostgresWorkflowRepository({pool:f.pool,participationEvidence:'WORKSPACE_RULES',evidenceProvider:async()=>{providerCalls++;throw Error('must not call override');}});
  const command=(type,payload,expectedVersion=1)=>({type,payload,expectedVersion,requestId:randomUUID()});
  await workflow.execute({...f.target(),command:command('START_REVIEW',{})});
  for(const acknowledgeUnknown of [false,true]) await rejects(workflow.execute({...f.target('Reviewer'),command:command('APPROVE_PARTICIPATION',{reason:'try',assigneeId:actors.Analyst,acknowledgeUnknown},2)}),'ELIGIBILITY_FAILED');
  assert.equal(providerCalls,0);assert.equal((await workflow.get(f.target())).state.status,'REVIEWING');
  assert.equal((await workflow.events(f.target())).length,1);
  await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:1,action:'REVOKE',reason:'withdraw'}});
  await rejects(workflow.execute({...f.target('Reviewer'),command:command('APPROVE_PARTICIPATION',{reason:'missing proof',assigneeId:actors.Analyst},2)}),'UNKNOWN_ACK_REQUIRED');
  const c=command('APPROVE_PARTICIPATION',{reason:'manual unresolved acknowledgement',assigneeId:actors.Analyst,acknowledgeUnknown:true},2);
  const saved=await workflow.execute({...f.target('Reviewer'),command:c});assert.equal(saved.state.status,'PARTICIPATING');
  const event=(await workflow.events(f.target())).find(e=>e.type==='APPROVE_PARTICIPATION');
  assert.equal(event.detail.evidence.eligibility,'UNKNOWN');assert.equal(event.detail.evidence.assessment.profileVersion,1);assert.equal(event.detail.evidence.assessment.conditionVersion,2);
  assert.equal(event.detail.evidence.acknowledgeUnknown,true);validateWorkflowAssessment(event.detail.evidence.assessment);
  assert.ok(!JSON.stringify(event).includes('private approval sentinel'));assert.ok(!JSON.stringify(event).includes('9999'));
  await advance(f.pool);
  assert.deepEqual(await createPostgresWorkflowRepository({pool:f.pool,participationEvidence:'WORKSPACE_RULES'}).execute({...f.target('Reviewer'),command:c}),saved);
  assert.equal((await workflow.events(f.target())).length,2);
});

test('workspace approval records missing profile explicitly and rejects corrupted canonical source',async t=>{
  const f=await setup(t),workflow=createPostgresWorkflowRepository({pool:f.pool,participationEvidence:'WORKSPACE_RULES'});
  const command=(type,payload,expectedVersion=1)=>({type,payload,expectedVersion,requestId:randomUUID()});
  await workflow.execute({...f.target(),command:command('START_REVIEW',{})});
  await rejects(workflow.execute({...f.target('Reviewer'),command:command('APPROVE_PARTICIPATION',{reason:'unknown',assigneeId:actors.Analyst},2)}),'UNKNOWN_ACK_REQUIRED');
  const c=command('APPROVE_PARTICIPATION',{reason:'explicit review',assigneeId:actors.Analyst,acknowledgeUnknown:true},2);
  await f.pool.query("UPDATE tender SET title='corrupt'");
  await rejects(workflow.execute({...f.target('Reviewer'),command:c}),'STATE_INVALID');
  await f.pool.query('UPDATE tender SET title=record->>\'title\'');
  await workflow.execute({...f.target('Reviewer'),command:c});
  const a=(await workflow.events(f.target())).find(e=>e.type==='APPROVE_PARTICIPATION').detail.evidence.assessment;
  assert.equal(a.profileVersion,null);assert.equal(a.evaluationId,null);assert.equal(a.conditionVersion,null);
  for(const change of [a=>a.extra=true,a=>a.version=2,a=>a.companySnapshotHash='bad',a=>a.evaluatedAt='bad',a=>a.profileVersion=1,a=>a.conditionVersion=1]){const bad=structuredClone(a);change(bad);assert.throws(()=>validateWorkflowAssessment(bad),{code:'STATE_INVALID'});}
});

test('workspace approval uses DB time for expiry and records stale condition source explicitly',async t=>{
  const f=await setup(t,false,true),company=createPostgresCompanyProfileRepository({pool:f.pool});
  const before=(await f.pool.query('SELECT clock_timestamp() at')).rows[0].at;
  const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic expiry',contentText:'expired preparation fact',rightsConfirmed:true}});
  const fact={id:randomUUID(),kind:'PREPARATION.minimumLeadDays',value:0,evidenceRef:doc.id,validUntil:new Date(before.getTime()+2000).toISOString()};
  await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[fact]}}});
  await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'synthetic'}});
  const c=draft();for(const g of Object.keys(c.payload.groups))c.payload.groups[g]={alternatives:[],evidence:evidence()};
  await f.repo.execute({...f.target(),command:c});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
  const command=(type,payload,expectedVersion=1)=>({type,payload,expectedVersion,requestId:randomUUID()});
  await createPostgresWorkflowRepository({pool:f.pool}).execute({...f.target(),command:command('START_REVIEW',{})});
  let expired=false;
  for(let n=0;n<100;n++){
    expired=(await f.pool.query('SELECT clock_timestamp() >= $1::timestamptz expired',[fact.validUntil])).rows[0].expired;
    if(expired)break;await new Promise(r=>setTimeout(r,50));
  }
  assert.equal(expired,true,'review while valid, then observe expiry using DB time');
  let clockCalls=0;
  const workflow=createPostgresWorkflowRepository({pool:f.pool,participationEvidence:'WORKSPACE_RULES',now:()=>{clockCalls++;return new Date(before.getTime()+1000);}});
  const payload={reason:'manual expiry acknowledgement',assigneeId:actors.Analyst};
  await rejects(workflow.execute({...f.target('Reviewer'),command:command('APPROVE_PARTICIPATION',payload,2)}),'UNKNOWN_ACK_REQUIRED');
  await advance(f.pool);
  await workflow.execute({...f.target('Reviewer'),command:command('APPROVE_PARTICIPATION',{...payload,acknowledgeUnknown:true},2)});
  const event=(await workflow.events(f.target())).find(e=>e.type==='APPROVE_PARTICIPATION');
  const a=event.detail.evidence.assessment,after=(await f.pool.query('SELECT clock_timestamp() at')).rows[0].at;
  assert.equal(clockCalls,0);assert.ok(a.evaluatedAt>=before.toISOString()&&a.evaluatedAt<=after.toISOString());
  assert.equal(event.occurredAt,a.evaluatedAt);assert.equal(event.detail.evidence.eligibility,'UNKNOWN');
  assert.equal(event.detail.evidence.revisionId,'revision-2');assert.equal(a.sourceStatus,'CURRENT');
  assert.equal(a.conditionSourceRevision,'revision-1');assert.equal(a.conditionEffectiveStatus,'STALE_SOURCE');
  assert.equal(a.conditionVersion,2);
  for(const change of [a=>a.conditionSourceRevision=null,a=>a.conditionEffectiveStatus='CURRENT',a=>a.conditionEffectiveStatus=null]){const bad=structuredClone(a);change(bad);assert.throws(()=>validateWorkflowAssessment(bad),{code:'STATE_INVALID'});}
});

test('workspace PASS approval matches display rules and holds company/source writers until atomic commit',{timeout:15000},async t=>{
  const f=await setup(t,false,true),company=createPostgresCompanyProfileRepository({pool:f.pool});
  const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic',contentText:'synthetic readiness',rightsConfirmed:true}});
  const fact={id:randomUUID(),kind:'PREPARATION.minimumLeadDays',value:0,evidenceRef:doc.id,validUntil:null};
  await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[fact]}}});
  await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'synthetic'}});
  const c=draft();for(const g of Object.keys(c.payload.groups))c.payload.groups[g]={alternatives:[],evidence:evidence()};
  await f.repo.execute({...f.target(),command:c});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
  const command=(type,payload,expectedVersion=1)=>({type,payload,expectedVersion,requestId:randomUUID()});
  await createPostgresWorkflowRepository({pool:f.pool}).execute({...f.target(),command:command('START_REVIEW',{})});
  const displayed=await createPostgresWorkspaceRepository({pool:f.pool}).get(f.target());
  assert.equal(displayed.tender.derived.eligibility,'PASS');
  let signal,release,once=false;
  const reached=new Promise(r=>signal=r),hold=new Promise(r=>release=r);
  const wrapped={connect:async()=>{const client=await f.pool.connect();return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async(sql,values)=>{
    const result=await client.query(sql,values);
    if(!once&&sql.startsWith('SELECT * FROM company_profile_revision')){once=true;signal();await hold;}
    return result;
  }};}};
  const workflow=createPostgresWorkflowRepository({pool:wrapped,participationEvidence:'WORKSPACE_RULES',now:()=>{assert.fail('application clock must not be used for approval');}});
  const approval=command('APPROVE_PARTICIPATION',{reason:'reviewed participation',assigneeId:actors.Analyst},2);
  const saving=workflow.execute({...f.target('Reviewer'),command:approval});await reached;
  const revoking=company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:1,action:'REVOKE',reason:'concurrent revoke'}});
  const changing=f.repo.execute({...f.target('Reviewer'),command:review('revision-1',2,'REVOKE')});
  const advancing=advance(f.pool);
  try {
    let blocked=0;
    for(let n=0;n<100;n++){
      blocked=(await f.pool.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND (query LIKE 'SELECT id FROM organization WHERE id=%' OR query LIKE 'UPDATE tender_revision SET disposition=%')")).rows[0].n;
      if(blocked===3)break;await new Promise(r=>setTimeout(r,10));
    }
    assert.equal(blocked,3,'both reviewed writers and source promotion must wait on actual PostgreSQL locks');
  }finally{release();}
  const results=await Promise.allSettled([saving,revoking,changing,advancing]);
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'fulfilled');assert.equal(results[3].status,'fulfilled');
  // The source may advance before a queued condition revoke gets the tender lock.
  if(results[2].status==='rejected')assert.equal(results[2].reason.code,'STALE_SOURCE');
  const audit=(await workflow.events(f.target())).find(e=>e.type==='APPROVE_PARTICIPATION');
  assert.equal(audit.detail.evidence.eligibility,'PASS');assert.equal(audit.detail.evidence.acknowledgeUnknown,false);
  assert.equal(audit.detail.evidence.revisionId,'revision-1');
  assert.match(audit.detail.evidence.assessment.evaluationId,/^[0-9a-f]{64}$/);
  assert.equal(audit.detail.evidence.assessment.rulesetVersion,displayed.tender.derived.rulesetVersion);
  assert.equal(audit.detail.evidence.assessment.scoreAdapterVersion,displayed.tender.derived.scoreAdapterVersion);
  assert.ok(audit.detail.evidence.assessment.evaluatedAt>=displayed.asOf);
  assert.equal(audit.detail.evidence.assessment.evaluatedAt,audit.occurredAt);
  assert.equal(audit.detail.evidence.assessment.conditionSourceRevision,'revision-1');
  assert.equal(audit.detail.evidence.assessment.conditionEffectiveStatus,'APPROVED');
  assert.equal(audit.detail.evidence.assessment.conditionVersion,2);
  assert.equal((await createPostgresWorkspaceRepository({pool:f.pool}).get(f.target())).tender.derived.eligibility,'UNKNOWN');
  assert.deepEqual(await workflow.execute({...f.target('Reviewer'),command:approval}),results[0].value);
  assert.equal((await workflow.events(f.target())).length,2);
  await f.pool.query("UPDATE workflow_member SET role='Analyst' WHERE organization_id=$1 AND actor_id=$2",[org,actors.Reviewer]);
  await rejects(workflow.execute({...f.target('Reviewer'),command:approval}),'FORBIDDEN');
});

test('actual E seven reviewed groups qualify coherently during concurrent company and source revocations',async t=>{
  const f=await setup(t,false,true),company=createPostgresCompanyProfileRepository({pool:f.pool}),workspace=createPostgresWorkspaceRepository({pool:f.pool});
  const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic ready evidence',contentText:'synthetic license and preparation',rightsConfirmed:true}});
  const facts=[{id:randomUUID(),kind:'LICENSE.codes',value:['0036'],evidenceRef:doc.id,validUntil:null},{id:randomUUID(),kind:'PREPARATION.minimumLeadDays',value:0,evidenceRef:doc.id,validUntil:null}];
  await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts}}});
  for(const fact of facts)await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'synthetic review'}});
  const c=draft();for(const group of Object.keys(c.payload.groups))if(group!=='LICENSE')c.payload.groups[group]={alternatives:[],evidence:evidence()};
  await f.repo.execute({...f.target(),command:c});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
  const ready=await workspace.get(f.target());assert.equal(ready.tender.derived.eligibility,'PASS');assert.equal(ready.tender.derived.score,20);assert.equal(ready.tender.derived.factorCoverage,2/6);
  assert.equal((await workspace.search({principal:principal(),filters:{eligibility:'PASS'}})).total,1);
  assert.equal((await workspace.dashboard({principal:principal()})).aggregate.todayQueue[0].derived.eligibility,'PASS');
  let injected=false;const statements=[];
  const wrapped={connect:async()=>{const client=await f.pool.connect();return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async(sql,values)=>{
    statements.push(sql);const result=await client.query(sql,values);
    if(!injected&&sql.startsWith('SELECT * FROM company_profile_revision')){
      injected=true;
      await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:facts[0].id,expectedVersion:1,action:'REVOKE',reason:'concurrent revoke'}});
      await f.repo.execute({...f.target('Reviewer'),command:review('revision-1',2,'REVOKE')});
    }
    return result;
  }};}};
  const snapshot=await createPostgresWorkspaceRepository({pool:wrapped}).get(f.target());
  assert.equal(injected,true);assert.equal(snapshot.tender.derived.eligibility,'PASS');
  assert.equal(statements.filter(s=>s==='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY').length,1);
  assert.equal(statements.filter(s=>s==='COMMIT').length,1);
  assert.equal((await workspace.get(f.target())).tender.derived.eligibility,'UNKNOWN');
  await advance(f.pool);
  assert.equal((await workspace.get(f.target())).tender.derived.rules.find(r=>r.group==='LICENSE').reason,'SOURCE_REQUIREMENT_UNCONFIRMED');
});
test('actual E migration atomic rollback, draft roundtrip/restart and organization isolation',async t=>{
  const {pool,repo,target}=await setup(t,true);const c=draft();
  assert.equal((await repo.get(target())).requirements,null);
  const saved=await repo.execute({...target(),command:c});assert.equal(saved.recorded.status,'DRAFT');assert.deepEqual(saved.recorded.groups,c.payload.groups);
  assert.deepEqual((await createPostgresTenderConditionsRepository({pool}).get(target('Viewer'))).requirements,{...saved.recorded,effectiveStatus:'DRAFT'});
  assert.equal((await repo.get(target('Analyst',other))).requirements,null);
  for(const role of ['Inactive','System']) await rejects(repo.get(target(role)),'NOT_FOUND');
  await rejects(repo.execute({...target('Viewer'),command:draft()}),'FORBIDDEN');
  await assertMigrationManifest(pool);
});

test('actual E joint regional alternative is scoped, same-RR, scored and invalidated by proof revocation',async t=>{
 const f=await setup(t,false,true),company=createPostgresCompanyProfileRepository({pool:f.pool}),workspace=createPostgresWorkspaceRepository({pool:f.pool});
 const doc=await company.registerEvidence({principal:principal(),command:{requestId:randomUUID(),sourceLabel:'synthetic joint evidence',contentText:'synthetic partner0007 region011, not legal eligibility',rightsConfirmed:true}});
 const facts=[['PREPARATION.minimumLeadDays',0],['REGION.codes',['022']],['JOINT_VENTURE.enabled',true],['JOINT_VENTURE.partnerCodes',['0007']],['JOINT_VENTURE.regionProofs',{proofs:[{tenderId:f.tenderId,sourceRevision:'revision-1',partnerCode:'0007',codeSystem:'region-v1',regionCodes:['011']}]}]].map(([kind,value])=>({id:randomUUID(),kind,value,evidenceRef:doc.id,validUntil:null}));
 await company.save({principal:principal(),command:{requestId:randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts}}});
 for(const fact of facts)await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'synthetic proof review'}});
 const c=draft();for(const g of Object.keys(c.payload.groups))c.payload.groups[g]={alternatives:[],evidence:evidence()};
 c.payload.groups.REGION={alternatives:[[{field:'codes',operator:'ANY_OF',value:['011']}]],evidence:evidence(),jointAlternative:{codeSystem:'region-v1',operator:'ALL_OF',regionCodes:['011'],evidence:evidence()}};
 c.payload.groups.JOINT_VENTURE.alternatives=[[{field:'enabled',operator:'EQUALS',value:true}]];
 await f.repo.execute({...f.target(),command:c});await f.repo.execute({...f.target('Reviewer'),command:review('revision-1')});
 assert.deepEqual((await createPostgresTenderConditionsRepository({pool:f.pool}).get(f.target())).requirements.groups,c.payload.groups);
 const ready=await workspace.get(f.target('Viewer'));assert.equal(ready.tender.derived.eligibility,'PASS');assert.equal(ready.tender.derived.score,12.5);assert.equal(ready.tender.derived.factors.find(f=>f.code==='REGION_FIT').contribution,7.5);assert.ok(!JSON.stringify(ready).includes('0007'));
 assert.equal((await workspace.list({principal:principal('Viewer')})).items[0].derived.score,12.5);
 assert.equal((await workspace.dashboard({principal:principal()})).aggregate.todayQueue[0].derived.score,12.5);
 const first=await workspace.search({principal:principal()});const i=first.items[0],continuation={fingerprint:first.fingerprint,evaluationAt:first.evaluationAt,anchor:{id:i.id,deadline:i.official.deadline,score:i.derived.score,amount:i.official.amount,firstSeenAt:i.source.firstSeenAt}};
 assert.equal((await workspace.search({principal:principal(),continuation})).fingerprint,first.fingerprint);
 let injected=false;const wrapped={connect:async()=>{const client=await f.pool.connect();return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async(sql,values)=>{const result=await client.query(sql,values);if(!injected&&sql.startsWith('SELECT * FROM company_profile_revision')){injected=true;await company.reviewFact({principal:principal('Reviewer'),command:{requestId:randomUUID(),profileVersion:1,factId:facts.at(-1).id,expectedVersion:1,action:'REVOKE',reason:'concurrent partner proof revoke'}});}return result;}};}};
 const oldSnapshot=await createPostgresWorkspaceRepository({pool:wrapped}).get(f.target());assert.equal(injected,true);assert.equal(oldSnapshot.tender.derived.score,12.5);
 assert.equal((await workspace.get(f.target())).tender.derived.eligibility,'UNKNOWN');await rejects(workspace.search({principal:principal(),continuation}),'STALE_SOURCE');
 assert.equal((await workspace.get(f.target('Analyst',other))).tender.derived.eligibility,'UNKNOWN');
 await advance(f.pool);assert.equal((await workspace.get(f.target())).tender.derived.rules.find(r=>r.group==='REGION').reason,'SOURCE_REQUIREMENT_UNCONFIRMED');
});
test('actual E approve/revoke/edited draft transitions, roles and immutable history',async t=>{
  const {pool,repo,target}=await setup(t);await repo.execute({...target(),command:draft()});
  const c=review('revision-1'); await rejects(repo.execute({...target(),command:c}),'FORBIDDEN');
  await rejects(repo.execute({...target('Reviewer'),command:review('revision-1',1,'REVOKE')}),'INVALID_TRANSITION');
  const approved=await repo.execute({...target('Reviewer'),command:c});assert.equal(approved.recorded.status,'APPROVED');
  await rejects(repo.execute({...target('Reviewer'),command:review('revision-1',2)}),'INVALID_TRANSITION');
  const revoked=await repo.execute({...target('Reviewer'),command:review('revision-1',2,'REVOKE')});assert.equal(revoked.recorded.status,'REVOKED');
  assert.deepEqual(await repo.execute({...target('Reviewer'),command:c}),approved);
  const next=draft('revision-1',3);next.payload.groups.REGION={alternatives:[],evidence:evidence()};await repo.execute({...target(),command:next});assert.equal((await repo.get(target())).requirements.effectiveStatus,'DRAFT');
  for(const sql of ['DELETE FROM tender_condition_revision','UPDATE tender_condition_revision SET version=99','TRUNCATE tender_condition_revision']) await assert.rejects(pool.query(sql));
  assert.equal((await pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n,4);
});
test('actual E CAS one winner, exact historical retry, changed actor/body and revoked membership',async t=>{
  const {pool,repo,target}=await setup(t), c=draft();
  const commands=[c,draft()];const race=await Promise.allSettled(commands.map(command=>repo.execute({...target(),command})));assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(race.find(r=>r.status==='rejected').reason.code,'STALE_VERSION');
  const winner=(await pool.query('SELECT request_id FROM tender_condition_revision')).rows[0].request_id;
  const winning=commands.find(c=>c.requestId===winner);assert.ok(winning);await rejects(repo.execute({...target('Reviewer'),command:winning}),'IDEMPOTENCY_CONFLICT');const changed=structuredClone(winning);changed.payload.groups.LICENSE.evidence.quote='changed';await rejects(repo.execute({...target(),command:changed}),'IDEMPOTENCY_CONFLICT');
  await pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,actors.Analyst]);await rejects(repo.execute({...target(),command:c}),'NOT_FOUND');
});
test('actual E source lock prevents concurrent promotion until condition commit; GET then becomes stale',{timeout:10000},async t=>{
  const {pool,target}=await setup(t);let signal,release;
  const reached=new Promise(r=>signal=r), hold=new Promise(r=>release=r);let intercepted=false;
  const wrapped={connect:async()=>{const c=await pool.connect(),q=c.query; c.query=async spec=>{const result=await q.call(c,spec);if(!intercepted&&spec.text.includes('FOR SHARE OF t')){intercepted=true;signal();await hold;}return result;};
    const end=c.release;c.release=e=>{c.query=q;c.release=end;end.call(c,e);};return c;}};
  const repo=createPostgresTenderConditionsRepository({pool:wrapped});
  const writing=repo.execute({...target(),command:draft()}); await reached;
  let advancingPid; const advancing=advance(pool, pid=>advancingPid=pid);
  try {
    // Inspect actual server lock wait, not a timing-only promise assertion.
    let blocked=false;
    for(let n=0;n<100;n++) {const rows=await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE tender SET current_revision_id%'",[advancingPid??0]);if(rows.rowCount){blocked=true;break;}await new Promise(r=>setTimeout(r,10));}
    assert.equal(blocked,true);
  } finally {release();await Promise.all([writing,advancing]);}
  assert.equal((await repo.get(target())).requirements.effectiveStatus,'STALE_SOURCE');
});
test('actual E new source invalidates approval; old retry is recorded-only; new draft required',async t=>{
  const {pool,repo,target}=await setup(t), c=draft();const saved=await repo.execute({...target(),command:c});
  await repo.execute({...target('Reviewer'),command:review('revision-1')});await advance(pool);
  const state=await repo.get(target());assert.equal(state.sourceRevision,'revision-2');assert.equal(state.requirements.status,'APPROVED');assert.equal(state.requirements.effectiveStatus,'STALE_SOURCE');
  assert.deepEqual(await repo.execute({...target(),command:c}),saved);
  await rejects(repo.execute({...target(),command:draft('revision-1',2)}),'STALE_SOURCE');
  await rejects(repo.execute({...target('Reviewer'),command:review('revision-2',2)}),'STALE_SOURCE');
  await repo.execute({...target(),command:draft('revision-2',2)});assert.equal((await repo.get(target())).requirements.effectiveStatus,'DRAFT');
});
test('actual E canonical and stored corruption fail closed, insertion rollback allows retry',async t=>{
  const {pool,repo,target}=await setup(t), c=draft();
  await pool.query("CREATE FUNCTION reject_condition() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'private condition sentinel'; END;$$; CREATE TRIGGER reject_condition BEFORE INSERT ON tender_condition_revision FOR EACH ROW EXECUTE FUNCTION reject_condition()");
  await rejects(repo.execute({...target(),command:c}),'DB_UNAVAILABLE');assert.equal((await repo.get(target())).requirements,null);await pool.query('DROP TRIGGER reject_condition ON tender_condition_revision');await repo.execute({...target(),command:c});
  await pool.query('INSERT INTO tender_condition_revision SELECT organization_id,tender_id,2,source_revision,actor_id,actor_role,$1,command_hash,payload_hash,payload,created_at FROM tender_condition_revision',[randomUUID()]);
  await rejects(repo.get(target()),'STATE_INVALID');
  await pool.query("UPDATE tender SET title='corrupt'");await rejects(repo.get(target()),'STATE_INVALID');
});
test('actual E conflicting official revision prevents approval without treating missing groups as unrestricted',async t=>{
  const {pool,repo,target,tenderId}=await setup(t);await repo.execute({...target(),command:draft()});
  const r=record('2');
  await pool.query('INSERT INTO source_record VALUES($1,$2,$3,$4,$4,$5)',['conflict-source',r.operationId,r.raw,r.collectedAt,'ALLOWLIST_V1']);
  await pool.query('INSERT INTO tender_revision VALUES($1,$2,$3,$4,$5,$6,$7,$8)',['conflict-revision',tenderId,'conflict-source',r.payloadHash,r.noticeOrd,r.revisionTime,'CONFLICT',r]);
  const result=await repo.get(target());assert.equal(result.requirements.effectiveStatus,'CONFLICT_SOURCE');assert.equal(result.requirements.groups.REGION,null);
  await rejects(repo.execute({...target('Reviewer'),command:review('revision-1')}),'STALE_SOURCE');
  assert.equal((await pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n,1);
});
test('actual E historical source hash mismatch rejects GET, exact replay and next write',async t=>{
  const {pool,repo,target}=await setup(t),c=draft();await repo.execute({...target(),command:c});await advance(pool);
  // Controlled old-source corruption; new current source remains canonical.
  await pool.query("UPDATE tender_revision SET payload_hash=repeat('f',64) WHERE id='revision-1'");
  await rejects(repo.get(target()),'STATE_INVALID');
  await rejects(repo.execute({...target(),command:c}),'STATE_INVALID');
  await rejects(repo.execute({...target(),command:draft('revision-2',1)}),'STATE_INVALID');
});
test('actual E historical replay rechecks current role after downgrade, System and inactive changes',async t=>{
  const {pool,repo,target}=await setup(t),c=draft();await repo.execute({...target(),command:c});
  const approval=review('revision-1');await repo.execute({...target('Reviewer'),command:approval});
  await pool.query("UPDATE workflow_member SET role='Analyst' WHERE organization_id=$1 AND actor_id=$2",[org,actors.Reviewer]);
  await rejects(repo.execute({...target('Reviewer'),command:approval}),'FORBIDDEN');
  await pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[org,actors.Analyst]);
  await rejects(repo.execute({...target(),command:c}),'FORBIDDEN');
  await pool.query("UPDATE workflow_member SET role='System' WHERE organization_id=$1 AND actor_id=$2",[org,actors.Analyst]);
  await rejects(repo.execute({...target(),command:c}),'NOT_FOUND');
  await pool.query("UPDATE workflow_member SET role='Analyst',active=false WHERE organization_id=$1 AND actor_id=$2",[org,actors.Analyst]);
  await rejects(repo.execute({...target(),command:c}),'NOT_FOUND');
  assert.equal((await pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n,2);
});
