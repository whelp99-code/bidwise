import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const p=JSON.parse(fs.readFileSync(new URL('../docs/planning/runtime-db-policy-v1.json',import.meta.url)));
const inventory=JSON.parse(fs.readFileSync(new URL('../artifacts/runtime-db-privileges-20260915.json',import.meta.url)));
test('policy covers exactly the observed 56 tables and only existing update columns',()=>{
 assert.deepEqual(Object.keys(p.tables).sort(),inventory.relations.filter(r=>r.relkind==='r').map(r=>r.relname).sort());
 for(const [table,rule] of Object.entries(p.tables)){
  assert.equal(typeof rule.insert,'boolean');assert.equal(typeof rule.delete,'boolean');assert.equal(new Set(rule.update).size,rule.update.length);
  for(const column of rule.update)assert.ok(inventory.columns.some(c=>c.table_name===table&&c.column_name===column),table+'.'+column);
 }
 assert.deepEqual(p.sequencesUsageOnly.slice().sort(),inventory.relations.filter(r=>r.relkind==='S').map(r=>r.relname).sort());
});
test('runtime never owns schema, imports, raw rewrites or audit deletion',()=>{
 for(const t of ['schema_migration','ingestion_import'])assert.deepEqual(p.tables[t],{insert:false,update:[],delete:false});
 assert.deepEqual(p.tables.source_fetch,{insert:true,update:[],delete:false});
 assert.deepEqual(p.tables.source_record.update,['last_observed_at']);
 assert.deepEqual(Object.entries(p.tables).filter(([,v])=>v.delete).map(([k])=>k).sort(),['auth_rate_limit','auth_session','auth_two_factor','auth_verification']);
 for(const t of ['workflow_event','invitation_event','generative_result','document_decision','company_evidence'])assert.deepEqual(p.tables[t],{insert:true,update:[],delete:false});
 assert.equal(p.defaultNewObjectGrants,false);assert.equal(p.roleAttributes.superuser,false);assert.deepEqual(p.roleAttributes.memberships,[]);
});
test('lock-only intent is guarded and policy is not deploy-ready',()=>{
 for(const t of ['organization','generative_budget','generative_job','generative_count_policy'])assert.ok(p.tables[t].lockGuard);
 assert.equal(p.deployment,'NOT_READY');assert.equal(p.loginActivation,'AFTER_TRANSACTIONAL_PRIVILEGE_AND_GUARD_CHECKS');
});
test('source_fetch insert is allowed without update or delete',()=>{
 assert.equal(p.tables.source_fetch.insert,true);
 assert.deepEqual(p.tables.source_fetch.update,[]);
 assert.equal(p.tables.source_fetch.delete,false);
});
test('write-lock map and luna correction artifacts exist and stay undeployed',()=>{
 const map=fs.readFileSync(new URL('../artifacts/runtime-db-write-lock-map-20260917.md',import.meta.url),'utf8');
 const luna=fs.readFileSync(new URL('../artifacts/runtime-db-luna-review-20260917.md',import.meta.url),'utf8');
 const guard=fs.readFileSync(new URL('../artifacts/runtime-db-organization-update-guard-20260917.sql',import.meta.url),'utf8');
 const live=fs.readFileSync(new URL('../src/server/db/postgres-live.mjs',import.meta.url),'utf8');
 assert.match(map,/SOURCE_MAPPED/);
 assert.match(map,/GRANT_NOT_APPLIED/);
 assert.match(map,/appendFetch/);
 assert.match(map,/함수 없음\. 수집기는 `appendFetch` INSERT만/);
 assert.match(luna,/upsertSourceFetch/);
 assert.match(luna,/함수 없음/);
 assert.match(luna,/C1/);
 assert.match(luna,/기각/);
 assert.match(luna,/NOT_INTROSPECTED/);
 assert.match(guard,/organization_runtime_update_guard/);
 assert.match(guard,/NOT IN LIVE MIGRATIONS/);
 assert.match(live,/027-invitations\.sql/);
 assert.doesNotMatch(live,/028-organization/);
 assert.equal(p.deployment,'NOT_READY');
});
test('collector source_fetch SQL is insert-only and entity SQL uses allowlist',()=>{
 const sync=fs.readFileSync(new URL('../src/server/ingestion/postgres-sync.mjs',import.meta.url),'utf8');
 const entities=fs.readFileSync(new URL('../src/server/ingestion/entity-tables.mjs',import.meta.url),'utf8');
 assert.match(sync,/INSERT INTO source_fetch/);
 assert.doesNotMatch(sync,/upsertSourceFetch/);
 assert.doesNotMatch(sync,/UPDATE source_fetch/);
 assert.match(sync,/entityTable\(/);
 assert.match(entities,/ENTITY_KINDS/);
 assert.equal(p.tables.tender.insert,true);
 assert.ok(p.tables.tender.update.includes('current_revision_id'));
 assert.equal(p.tables.award.insert,true);
 assert.equal(p.tables.contract.insert,true);
 assert.ok(!Object.hasOwn(p.tables,'announcement'));
});
