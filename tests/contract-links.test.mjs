import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {contractLinkFixture} from './helpers/contract-link-fixture.mjs';
import {createPostgresContractLinkRepository} from '../src/server/db/postgres-contract-links.mjs';
const enabled=process.env.CONTRACT_LINK_PG_TEST==='1';
test('repository rejects accessor, hidden and symbolic inputs without evaluating them or connecting',async()=>{
 let calls=0,reads=0;const repo=createPostgresContractLinkRepository({pool:{connect:()=>{calls++;throw Error('unexpected connection');}}}),principal={organizationId:randomUUID(),actorId:randomUUID()},base={principal,tenderId:'synthetic'};
 const getter={...base};Object.defineProperty(getter,'beforeVersion',{enumerable:true,get(){reads++;return null;}});
 const hidden={...base};Object.defineProperty(hidden,'secret',{value:true});const symbolic={...base,[Symbol('extra')]:true};
 for(const input of [getter,hidden,symbolic])await assert.rejects(repo.get(input),{code:'VALIDATION_ERROR'});
 const commandGetter={...base};Object.defineProperty(commandGetter,'command',{enumerable:true,get(){reads++;return {};}});await assert.rejects(repo.execute(commandGetter),{code:'VALIDATION_ERROR'});
 assert.equal(reads,0);assert.equal(calls,0);
});
test('owned PG: approve, replace, revoke, replay, restart and immutable history',{skip:!enabled},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresContractLinkRepository({pool:f.pool});
 const empty=await repo.get(f.target);assert.equal(empty.effectiveStatus,'NOT_RECORDED');
 const command=f.approve(),saved=await repo.execute({...f.target,command});assert.equal(saved.recorded.version,1);assert.equal(saved.replayed,false);
 const replay=await repo.execute({...f.target,command});assert.deepEqual(replay.recorded,saved.recorded);assert.equal(replay.replayed,true);
 await assert.rejects(repo.execute({...f.target,command:{...command,payload:{...command.payload,reason:'different'}}}),{code:'IDEMPOTENCY_CONFLICT'});
 const replace=f.approve(1,1);assert.equal((await repo.execute({...f.target,command:replace})).recorded.version,2);
 const revoked=await repo.execute({...f.target,command:{type:'REVOKE',expectedVersion:2,requestId:randomUUID(),payload:{reason:'Synthetic correction'}}});assert.equal(revoked.recorded.action,'REVOKE');
 const current=await createPostgresContractLinkRepository({pool:f.pool}).get(f.target);assert.equal(current.effectiveStatus,'REVOKED');assert.equal(current.recorded.contractId,f.contracts[1].id);assert.deepEqual(current.history.map(x=>x.version),[3,2,1]);assert.equal(current.history[2].contractId,f.contracts[0].id);
 assert.equal((await repo.execute({...f.target,command})).recorded.version,1);assert.equal((await repo.get(f.target)).effectiveStatus,'REVOKED');
 const older=await repo.get({...f.target,beforeVersion:3});assert.deepEqual(older.history.map(x=>x.version),[2,1]);assert.equal(older.recorded.version,3);
 await assert.rejects(repo.execute({...f.target,tenderId:'another-tender',command}),{code:'IDEMPOTENCY_CONFLICT'});
 const view=await repo.get({...f.target,principal:{...f.principal,actorId:f.viewer}});assert.equal(view.capabilities.review,false);assert.ok(view.history.every(x=>x.reason===null));
 for(const sql of ['UPDATE contract_link_revision SET actor_role=actor_role','DELETE FROM contract_link_revision','TRUNCATE contract_link_revision'])await assert.rejects(f.pool.query(sql));
 const revokeCommand={type:'REVOKE',expectedVersion:4,requestId:randomUUID(),payload:{reason:'Second correction'}};
 assert.equal((await repo.execute({...f.target,command:f.approve(3)})).recorded.version,4);assert.equal((await repo.get(f.target)).effectiveStatus,'APPROVED');
 await repo.execute({...f.target,command:revokeCommand});await assert.rejects(repo.execute({...f.target,tenderId:'another-tender',command:revokeCommand}),{code:'IDEMPOTENCY_CONFLICT'});
 await f.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[f.principal.organizationId,f.principal.actorId]);
 await assert.rejects(repo.execute({...f.target,command}),{code:'FORBIDDEN'});await assert.rejects(repo.execute({...f.target,command:revokeCommand}),{code:'FORBIDDEN'});
});
test('owned PG: role, evidence, versions, races and source/outcome currentness',{skip:!enabled},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresContractLinkRepository({pool:f.pool}),command=f.approve();
 await assert.rejects(repo.execute({...f.target,principal:{...f.principal,actorId:f.viewer},command}),{code:'FORBIDDEN'});
 await assert.rejects(repo.get({...f.target,principal:{...f.principal,organizationId:randomUUID()}}),{code:'NOT_FOUND'});
 await assert.rejects(repo.execute({...f.target,command:{...command,payload:{...command.payload,evidenceId:randomUUID()}}}),{code:'EVIDENCE_UNAVAILABLE'});assert.equal((await repo.get(f.target)).recorded,null);
 const raced=await Promise.allSettled([repo.execute({...f.target,command}),repo.execute({...f.target,command:f.approve()})]);assert.equal(raced.filter(x=>x.status==='fulfilled').length,1);assert.equal(raced.find(x=>x.status==='rejected').reason.code,'STALE_VERSION');
 assert.equal((await repo.get(f.target)).effectiveStatus,'APPROVED');
 await f.sync('contract-service',{...f.rawContract(2),chgDt:'2026-09-08 00:30:00',cntrctNm:'Candidate changed'});assert.equal((await repo.get({...f.target,contractId:f.contracts[1].id})).effectiveStatus,'APPROVED');
 await f.pool.query('UPDATE workflow_record SET version=6,state=$3 WHERE organization_id=$1 AND tender_id=$2',[f.principal.organizationId,f.tender.id,{...f.state,version:6,favorite:true}]);assert.equal((await repo.get(f.target)).effectiveStatus,'APPROVED');
 await f.sync('contract-service',{...f.rawContract(1),chgDt:'2026-09-08 00:30:00',cntrctNm:'changed'});assert.equal((await repo.get(f.target)).effectiveStatus,'STALE_SOURCE');
 assert.equal((await repo.get({...f.target,contractId:f.contracts[1].id})).effectiveStatus,'STALE_SOURCE');assert.equal((await repo.get({...f.target,beforeVersion:1})).effectiveStatus,'STALE_SOURCE');
 await f.pool.query('UPDATE workflow_record SET state=$3 WHERE organization_id=$1 AND tender_id=$2',[f.principal.organizationId,f.tender.id,{...f.state,version:6,status:'REVIEWING',outcome:null,submission:null}]);assert.equal((await repo.get(f.target)).effectiveStatus,'STALE_OUTCOME');
 assert.equal((await repo.execute({...f.target,command:{type:'REVOKE',expectedVersion:1,requestId:randomUUID(),payload:{reason:'Reopened workflow'}}})).recorded.version,2);
});
test('owned PG: rollback before/after insert, commit acknowledgement loss and bounded history',{skip:!enabled},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresContractLinkRepository({pool:f.pool});
 const faulty=phase=>createPostgresContractLinkRepository({pool:{connect:async()=>{
  const client=await f.pool.connect();let inserted=false;return {on:client.on.bind(client),removeListener:client.removeListener.bind(client),release:client.release.bind(client),query:async input=>{
   const sql=typeof input==='string'?input:input.text;
   if(phase==='before-insert'&&sql.startsWith('INSERT INTO contract_link_revision'))throw Error('synthetic driver detail never returned');
   if(phase==='after-insert'&&inserted&&!['ROLLBACK','COMMIT'].includes(sql))throw Error('synthetic validation query failure');
   const result=await client.query(input);if(sql.startsWith('INSERT INTO contract_link_revision'))inserted=true;
   if(phase==='commit-ack'&&sql==='COMMIT')throw Error('synthetic committed acknowledgement lost');return result;
  }};
 }} });
 for(const phase of ['before-insert','after-insert']){await assert.rejects(faulty(phase).execute({...f.target,command:f.approve()}),{code:'DB_UNAVAILABLE'});assert.equal((await repo.get(f.target)).recorded,null);}
 const command=f.approve();await assert.rejects(faulty('commit-ack').execute({...f.target,command}),{code:'DB_UNAVAILABLE'});
 assert.equal((await repo.get(f.target)).recorded.version,1);assert.equal((await repo.execute({...f.target,command})).replayed,true);
 for(let version=1;version<23;version++)await repo.execute({...f.target,command:f.approve(version,version%2)});
 const first=await repo.get(f.target),second=await repo.get({...f.target,beforeVersion:first.nextBeforeVersion});
 assert.equal(first.recorded.version,23);assert.equal(first.history.length,20);assert.equal(first.nextBeforeVersion,4);assert.deepEqual(second.history.map(r=>r.version),[3,2,1]);assert.equal(second.recorded.version,23);assert.equal(second.nextBeforeVersion,null);
 assert.equal((await f.pool.query('SELECT count(*)::integer AS n FROM contract_link_revision')).rows[0].n,23);
});
