import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {validateSavedFilterCommand} from '../src/server/saved-filters.mjs';
import {normalizeWorkspaceFilters} from '../src/server/workspace-query.mjs';
import {filterQuery} from '../public/workspace-filters.js';
import {createPostgresSavedFilterRepository} from '../src/server/db/postgres-saved-filters.mjs';
import {contractLinkFixture} from './helpers/contract-link-fixture.mjs';
const command=(query={},name='서울 용역')=>({type:'SAVE',id:randomUUID(),requestId:randomUUID(),expectedVersion:0,payload:{name,query}});
test('saved queries preserve Korean days and zero values across actual UI and server validators',()=>{
 const raw=command({keyword:' CCTV ',region:'서울',amountMin:'0',deadlineFrom:'2026-09-10',deadlineTo:'2026-09-12',favorite:'false',limit:'25'}),c=validateSavedFilterCommand(raw);
 assert.equal(c.payload.query.keyword,'CCTV');assert.equal(c.payload.query.amountMin,'0');assert.equal(c.payload.query.deadlineTo,'2026-09-12');assert.equal(c.payload.query.sort,'DEADLINE_ASC');assert.deepEqual(normalizeWorkspaceFilters(c.payload.query),normalizeWorkspaceFilters(Object.fromEntries(filterQuery(c.payload.query))));
 raw.payload.query.keyword='changed';assert.equal(c.payload.query.keyword,'CCTV');
 for(const amount of ['0.0000001','0000.000000001','00012.00']){const next=validateSavedFilterCommand(command({amountMin:amount}));assert.equal(next.payload.query.amountMin,amount);assert.deepEqual(validateSavedFilterCommand(next),next);assert.deepEqual(Object.fromEntries(filterQuery(next.payload.query)),next.payload.query);}
});
test('owned PG rejects corrupt newest DELETE before listing or accepting a new SAVE',{skip:process.env.SAVED_FILTER_PG_TEST!=='1',timeout:60000},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresSavedFilterRepository({pool:f.pool}),principal=f.principal,c=command({amountMin:'0.0000001'});
 await repo.execute({principal,command:c});assert.equal((await repo.list({principal})).items[0].query.amountMin,'0.0000001');await repo.execute({principal,command:{type:'DELETE',id:c.id,requestId:randomUUID(),expectedVersion:1,payload:{}}});
 await f.pool.query('ALTER TABLE saved_filter_revision DISABLE TRIGGER saved_filter_append_only');try{await f.pool.query("UPDATE saved_filter_revision SET command_hash=$1 WHERE version=2",['0'.repeat(64)]);}finally{await f.pool.query('ALTER TABLE saved_filter_revision ENABLE TRIGGER saved_filter_append_only');}
 await assert.rejects(repo.list({principal}),{code:'STATE_INVALID'});await assert.rejects(repo.execute({principal,command:command({},'new name')}),{code:'STATE_INVALID'});assert.equal((await f.pool.query('SELECT count(*)::integer n FROM saved_filter_revision')).rows[0].n,2);
});
test('invalid saved commands reject accessors, unknown fields and non-roundtrippable conditions before connection',async()=>{
 let calls=0;const repo=createPostgresSavedFilterRepository({pool:{connect(){calls++;throw Error('not allowed');}}});const principal={organizationId:randomUUID(),actorId:randomUUID()};
 const bad=[{...command(),extra:1},{...command(),id:'UPPER'},{...command(),expectedVersion:-1},command({cursor:'secret'}),command({priorityBucket:'MUST_REVIEW'}),command({limit:'1'}),command({deadlineFrom:'2026-09-10T00:00:00Z'}),command({amountMin:0}),command({keyword:''}),command({},'  '),command({},'x\n')];
 const getter=command();Object.defineProperty(getter.payload.query,'keyword',{enumerable:true,get(){throw Error('getter evaluated');}});bad.push(getter);const hidden=command();Object.defineProperty(hidden,'hidden',{value:1});bad.push(hidden);const symbol=command();symbol[Symbol('x')]=1;bad.push(symbol);
 for(const c of bad)await assert.rejects(repo.execute({principal,command:c}),{code:'VALIDATION_ERROR'});assert.equal(calls,0);
});
test('owned PG saved filters: role isolation, shared CRUD, replay, concurrent versions, immutable deletion',{skip:process.env.SAVED_FILTER_PG_TEST!=='1',timeout:60000},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresSavedFilterRepository({pool:f.pool}),principal=f.principal,viewer={...principal,actorId:f.viewer},c=command();
 assert.equal((await repo.list({principal})).items.length,0);await assert.rejects(repo.execute({principal:viewer,command:c}),{code:'FORBIDDEN'});
 const created=await repo.execute({principal,command:c});assert.equal(created.item.version,1);assert.equal((await repo.execute({principal,command:c})).replayed,true);
 await assert.rejects(repo.execute({principal,command:{...c,payload:{...c.payload,name:'other'}}}),{code:'IDEMPOTENCY_CONFLICT'});
 let list=await repo.list({principal:viewer});assert.equal(list.capabilities.write,false);assert.equal(list.items[0].name,c.payload.name);
 const update={...c,expectedVersion:1,requestId:randomUUID(),payload:{name:'수정',query:{favorite:'true'}}};const race=await Promise.allSettled([repo.execute({principal,command:update}),repo.execute({principal,command:{...update,requestId:randomUUID()}})]);assert.equal(race.filter(r=>r.status==='fulfilled').length,1);assert.equal(race.find(r=>r.status==='rejected').reason.code,'STALE_VERSION');
 await assert.rejects(repo.execute({principal,command:command({},'수정')}),{code:'VALIDATION_ERROR'});
 const del={type:'DELETE',id:c.id,expectedVersion:2,requestId:randomUUID(),payload:{}};assert.equal((await repo.execute({principal,command:del})).item.status,'DELETED');assert.equal((await repo.execute({principal,command:del})).replayed,true);assert.equal((await repo.list({principal})).items.length,0);
 await assert.rejects(repo.execute({principal,command:{...update,expectedVersion:3,requestId:randomUUID()}}),{code:'INVALID_TRANSITION'});
 assert.equal((await f.pool.query('SELECT count(*)::integer n FROM saved_filter_revision')).rows[0].n,3);
 for(const sql of ['UPDATE saved_filter_revision SET version=version','DELETE FROM saved_filter_revision','TRUNCATE saved_filter_revision'])await assert.rejects(f.pool.query(sql));
 const foreign={organizationId:randomUUID(),actorId:principal.actorId};await assert.rejects(repo.list({principal:foreign}),{code:'NOT_FOUND'});await assert.rejects(repo.execute({principal:foreign,command:c}),{code:'NOT_FOUND'});
 await f.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[principal.organizationId,principal.actorId]);await assert.rejects(repo.execute({principal,command:c}),{code:'NOT_FOUND'});
});
test('owned PG limit50, deletion releases capacity, rollback and lost COMMIT acknowledgement preserve exactly-once history',{skip:process.env.SAVED_FILTER_PG_TEST!=='1',timeout:60000},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresSavedFilterRepository({pool:f.pool}),principal=f.principal;
 const rows=[];for(let i=0;i<50;i++)rows.push((await repo.execute({principal,command:command({},'Filter '+i)})).item);
 assert.equal((await repo.list({principal})).items.length,50);await assert.rejects(repo.execute({principal,command:command({},'Overflow')}),{code:'VALIDATION_ERROR'});
 await repo.execute({principal,command:{type:'DELETE',id:rows[0].id,expectedVersion:1,requestId:randomUUID(),payload:{}}});
 function broken(mode){return createPostgresSavedFilterRepository({pool:{async connect(){const c=await f.pool.connect();let insert=false;return {on:(...args)=>c.on(...args),removeListener:(...args)=>c.removeListener(...args),release:e=>c.release(e),async query(sql){const text=typeof sql==='string'?sql:sql.text;if(text.startsWith('INSERT INTO saved_filter_revision')){insert=true;const value=await c.query(sql);if(mode==='insert')throw Error('PRIVATE_AFTER_INSERT');return value;}if(text==='COMMIT'&&insert){if(mode==='beforeCommit')throw Error('PRIVATE_BEFORE_COMMIT');const value=await c.query(sql);if(mode==='ack')throw Error('PRIVATE_ACK_LOST');return value;}return c.query(sql);}};}}});}
 for(const mode of ['insert','beforeCommit']){const c=command({},'Failure '+mode);await assert.rejects(broken(mode).execute({principal,command:c}),{code:'DB_UNAVAILABLE'});assert.equal((await f.pool.query('SELECT count(*)::integer n FROM saved_filter_revision WHERE request_id=$1',[c.requestId])).rows[0].n,0);}
 const c=command({},'ACK saved');await assert.rejects(broken('ack').execute({principal,command:c}),{code:'DB_UNAVAILABLE'});assert.equal((await repo.execute({principal,command:c})).replayed,true);assert.equal((await f.pool.query('SELECT count(*)::integer n FROM saved_filter_revision WHERE request_id=$1',[c.requestId])).rows[0].n,1);assert.equal((await repo.list({principal})).items.length,50);
});
test('owned PG 10000 distinct IDs remain readable and editable; a new ID is rejected before poisoning future reads',{skip:process.env.SAVED_FILTER_PG_TEST!=='1',timeout:60000},async t=>{
 const f=await contractLinkFixture(t),repo=createPostgresSavedFilterRepository({pool:f.pool}),principal=f.principal;
 const stable=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
 const value=c=>({id:c.id,version:c.expectedVersion+1,request_id:c.requestId,command_hash:createHash('sha256').update(JSON.stringify(stable({principal,command:c}))).digest('hex'),command:c});
 let active;
 const insert=async rows=>f.pool.query("INSERT INTO saved_filter_revision(organization_id,id,version,actor_id,actor_role,request_id,command_hash,command) SELECT $1,x.id,x.version,$2,'Reviewer',x.request_id,x.command_hash,x.command FROM jsonb_to_recordset($3::jsonb) AS x(id uuid,version integer,request_id uuid,command_hash text,command jsonb)",[principal.organizationId,principal.actorId,JSON.stringify(rows)]);
 for(let batch=0;batch<20;batch++){const rows=[];for(let n=0;n<500;n++){const c=validateSavedFilterCommand(command({},'Seed '+(batch*500+n)));rows.push(value(c));if(batch===0&&n===0)active=c;else rows.push(value({type:'DELETE',id:c.id,expectedVersion:1,requestId:randomUUID(),payload:{}}));}await insert(rows);}
 assert.equal((await repo.list({principal})).items.length,1);await repo.execute({principal,command:{...active,expectedVersion:1,requestId:randomUUID(),payload:{name:'Edited existing',query:{}}}});
 const count=async()=>Number((await f.pool.query('SELECT count(*) n FROM saved_filter_revision')).rows[0].n),before=await count();await assert.rejects(repo.execute({principal,command:command({},'New forbidden')}),{code:'VALIDATION_ERROR'});assert.equal(await count(),before);assert.equal((await repo.list({principal})).items[0].name,'Edited existing');
 await insert([value(validateSavedFilterCommand(command({},'Injected beyond cap')))]);await assert.rejects(repo.list({principal}),{code:'STATE_INVALID'});
});
