import test from 'node:test';
import assert from 'node:assert/strict';
import {createOwnedSupplementFixture} from './helpers/owned-supplement-fixture.mjs';
const name='bidwise_workspace_qa_'+'1'.repeat(32),target={host:'/synthetic',port:55439,database:name,max:10};
function harness({registerFails=false,childFails=false,identity=name}={}){
 const calls=[],configs=[],hooks=[];let creates=0;
 class Pool{constructor(config){configs.push(config);}async end(){calls.push('child');if(childFails)throw Error('synthetic-child-close');}}
 const createOwned=async()=>{creates++;return{target,pool:{query:async()=>({rows:[{name:identity}]})},dispose:async()=>{calls.push('owner');}};};
 const registerCleanup=f=>{if(registerFails)throw Error('synthetic-hook');hooks.push(f);};
 return{args:{createOwned,Pool,registerCleanup},calls,configs,hooks,get creates(){return creates;}};
}
test('supplement fixture requires cleanup registration before creating an owned database',async()=>{
 const h=harness();await assert.rejects(createOwnedSupplementFixture({...h.args,registerCleanup:undefined}),/CLEANUP_REQUIRED/);assert.equal(h.creates,0);
});
test('all child pools stay on the owned target and close once before their owner',async()=>{
 const h=harness(),f=await createOwnedSupplementFixture(h.args);const a=f.createPool({max:1,application_name:'b2a2-t4-revision'}),b=f.createPool({max:1});
 assert(h.configs.every(c=>c.database===name&&c.host===target.host&&c.port===target.port));assert(h.configs.every(c=>c.max===1));await f.reset();await a.end();await Promise.all([f.close(),f.close(),h.hooks[0](),b.end()]);assert.deepEqual(h.calls,['child','child','owner']);assert.throws(()=>f.createPool(),/CLOSED/);
});
test('host overrides and unapproved child options fail before creating a pool',async()=>{
 const h=harness(),f=await createOwnedSupplementFixture(h.args);for(const options of [{host:'other'},{database:'live'},{connectionString:'private'},{max:2},{application_name:'bad'},{application_name:1},null,[]])assert.throws(()=>f.createPool(options),/OPTIONS_INVALID/);assert.equal(h.configs.length,0);await f.close();
});
test('registration failure disposes the owner; child failure is retained after all cleanup attempts',async()=>{
 const a=harness({registerFails:true});await assert.rejects(createOwnedSupplementFixture(a.args),/synthetic-hook/);assert.deepEqual(a.calls,['owner']);
 const b=harness({childFails:true}),f=await createOwnedSupplementFixture(b.args);f.createPool();f.createPool();await assert.rejects(f.close(),error=>error.message==='SUPPLEMENT_FIXTURE_CLEANUP_FAILED'&&error.errors.length===2);assert.deepEqual(b.calls,['child','child','owner']);
});
test('reset verifies exact database identity and cannot reset a foreign schema',async()=>{
 const h=harness({identity:'bidwise_internal'}),f=await createOwnedSupplementFixture(h.args);await assert.rejects(f.reset(),/IDENTITY_CHANGED/);await f.close();
});
