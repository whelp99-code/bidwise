import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';

async function createFixtures(t,create=createOwnedWorkspaceDatabase){
 const results=await Promise.allSettled([1,4].map(async poolMax=>{
  const f=await create({poolMax});
  try{t.after(()=>f.dispose());}catch(error){await f.dispose();throw error;}
  return f;
 }));
 const failures=results.filter(r=>r.status==='rejected');
 if(failures.length)throw new AggregateError(failures.map(r=>r.reason),'OWNED_GROUP_SETUP_FAILED');
 return results.map(r=>r.value);
}

test('partial concurrent setup waits for late creation and registers cleanup before reporting failure',async()=>{
 const cleanups=[];let settleLate,finished=false,disposed=0;
 const late=new Promise(resolve=>{settleLate=resolve;}),fixture={dispose:async()=>{disposed++;}};
 const result=createFixtures({after:cleanup=>cleanups.push(cleanup)},async({poolMax})=>{if(poolMax===1)throw Error('synthetic-early-failure');return late;});
 result.then(()=>{finished=true;},()=>{finished=true;});
 try{
  await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false);assert.equal(cleanups.length,0);
  settleLate(fixture);await assert.rejects(result,error=>error.message==='OWNED_GROUP_SETUP_FAILED'&&error.errors.length===1);
  assert.equal(cleanups.length,1);
 }finally{settleLate(fixture);await result.catch(()=>{});for(const cleanup of cleanups)await cleanup();}
 assert.equal(disposed,1);
});

test('a failed cleanup registration immediately disposes each newly created fixture',async()=>{
 const disposed=[];
 await assert.rejects(createFixtures({after:()=>{throw Error('synthetic-hook-failure');}},async({poolMax})=>({dispose:async()=>{disposed.push(poolMax);}})),error=>error.message==='OWNED_GROUP_SETUP_FAILED'&&error.errors.length===2);
 assert.deepEqual(disposed.toSorted(),[1,4]);
});

test('actual owned fixtures isolate identical records and reopen only their own database concurrently',
 {skip:process.env.INTERNAL_WORKSPACE_HTTP_QA===undefined},async t=>{
  const fixtures=await createFixtures(t);
  assert.notEqual(fixtures[0].target.database,fixtures[1].target.database);
  const reopened=[];
  try{
   for(const [index,f] of fixtures.entries()){
    const identity=(await f.pool.query("SELECT current_database() database,current_setting('jit') jit")).rows[0];
    assert.equal(identity.database,f.target.database);assert.equal(identity.jit,'off');assert.match(identity.database,/^bidwise_workspace_qa_[0-9a-f]{32}$/);
    await f.pool.query('CREATE TABLE owned_isolation_probe(id integer PRIMARY KEY,value text NOT NULL)');
    await f.pool.query('INSERT INTO owned_isolation_probe VALUES(1,$1)',['synthetic-'+index]);
    const p=new pg.Pool(f.target);reopened.push(p);
   }
   const values=await Promise.all(reopened.map(p=>p.query('SELECT value FROM owned_isolation_probe WHERE id=1')));
   assert.deepEqual(values.map(r=>r.rows),[[{value:'synthetic-0'}],[{value:'synthetic-1'}]]);
   await reopened[0].query("UPDATE owned_isolation_probe SET value='changed-0' WHERE id=1");
   assert.deepEqual((await fixtures[1].pool.query('SELECT value FROM owned_isolation_probe WHERE id=1')).rows,[{value:'synthetic-1'}]);
  }finally{await Promise.all(reopened.map(p=>p.end()));}
 });
