import assert from 'node:assert/strict';
import test from 'node:test';
import {assertOwnedWorkspaceEnvironment,createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';

const id='11111111-1111-4111-8111-111111111111',name='bidwise_workspace_qa_'+id.replaceAll('-','');
const env={INTERNAL_WORKSPACE_HTTP_QA:'1'};
function harness({anchorIdentity,targetIdentity,createError=false,revokeError=false,ownerChanged=false,dropError=false,endError=false,activityCount=0,initialOwner='10'}={}){
 const calls=[],configs=[];let relations=0,dropped=false;
 class Pool {
  constructor(config){this.config=config;configs.push(config);}
  async query(sql,params){
   const anchor=this.config.database==='bidwise_internal';calls.push({db:this.config.database,sql,params});
   if(sql.startsWith('CREATE DATABASE')&&createError)throw Error('private-create');
   if(sql.startsWith('REVOKE')&&revokeError)throw Error('private-revoke');
   if(sql.startsWith('DROP DATABASE')){if(dropError)throw Error('private-drop');dropped=true;return {rows:[],rowCount:0};}
   if(sql.includes('current_database'))return {rows:[anchor?(anchorIdentity??{database:'bidwise_internal',port:'55439',db_user:'exampleuser',owner:'10'}):(targetIdentity??{database:name,port:'55439',db_user:'exampleuser',jit:'off'})]};
   if(sql.includes('oid::text oid')){relations++;return {rows:[{oid:ownerChanged&&relations>1?'99':'20',owner:initialOwner}]};}
   if(sql.includes('pg_stat_activity'))return {rows:[],rowCount:activityCount};
   if(sql==='SELECT 1 FROM pg_database WHERE datname=$1')return {rows:dropped?[]:[{}],rowCount:dropped?0:1};
   return {rows:[],rowCount:0};
  }
  async end(){calls.push({db:this.config.database,end:true});if(endError&&this.config.database===name)throw Error('private-end');}
 }
 return {Pool,calls,configs};
}
test('owned workspace fixture requires opt-in and rejects ambient DB or credential configuration before connecting',async()=>{
 for(const e of [{},{INTERNAL_WORKSPACE_HTTP_QA:'0'},{...env,PGHOST:'localhost'},{...env,PGWORKFLOW_TEST_DATABASE:'shared'},{...env,DATABASE_URL:'private'},{...env,OTHER_DATABASE_URL:'private'},{...env,OPENAI_API_KEY:'private'},{...env,DATA_GO_KR_SERVICE_KEY:'private'}]){
  const h=harness();await assert.rejects(createOwnedWorkspaceDatabase({env:e,Pool:h.Pool}),/OWNED_WORKSPACE/);assert.equal(h.configs.length,0);
 }
 assert.doesNotThrow(()=>assertOwnedWorkspaceEnvironment({...env,PGHOST:''}));
});
test('invalid generated identity is rejected before creating a pool',async()=>{
 const h=harness();await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>';DROP DATABASE live'}),/ID_INVALID/);assert.equal(h.configs.length,0);
});
test('owned fixture preserves approved single-connection and ingestion pool sizes without changing its anchor',async()=>{
 for(const poolMax of [1,4]){const h=harness(),f=await createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id,poolMax});assert.equal(f.target.max,poolMax);assert.equal(h.configs[0].max,1);assert.equal(h.configs[1].max,poolMax);assert(Object.isFrozen(f.target));await f.dispose();}
});
test('unapproved pool sizes fail before opening any connection',async()=>{
 for(const poolMax of [0,-1,2,11,1.5,'1',null,NaN,Infinity]){const h=harness();await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id,poolMax}),/POOL_MAX_INVALID/);assert.equal(h.configs.length,0);}
});
test('fresh database target is fixed, current ownership is checked, and cleanup is idempotent',async()=>{
 const h=harness(),f=await createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id});
 assert.equal(f.target.database,name);assert.equal(f.target.port,55439);assert.equal(f.target.user,'exampleuser');assert.equal(f.target.max,10);assert.equal(h.configs[0].database,'bidwise_internal');
 assert.ok(h.calls.some(c=>c.sql===`CREATE DATABASE "${name}" TEMPLATE template0`));assert.ok(h.calls.some(c=>c.sql===`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`));assert.ok(h.calls.some(c=>c.sql===`ALTER DATABASE "${name}" SET jit TO off`));
 await Promise.all([f.dispose(),f.dispose()]);assert.equal(h.calls.filter(c=>c.sql?.startsWith('DROP DATABASE')).length,1);assert.equal(h.calls.filter(c=>c.end).length,2);
 assert.ok(!h.calls.some(c=>/DROP SCHEMA|FORCE|pg_terminate_backend/.test(c.sql)));
});
test('foreign anchor cannot create or drop any database',async()=>{
 for(const anchorIdentity of [{database:'other',port:'55439',db_user:'exampleuser',owner:'10'},{database:'bidwise_internal',port:'5432',db_user:'exampleuser',owner:'10'},{database:'bidwise_internal',port:'55439',db_user:'other',owner:'10'}]){
  const h=harness({anchorIdentity});await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id}),/SETUP_FAILED/);assert.ok(!h.calls.some(c=>/CREATE DATABASE|DROP DATABASE/.test(c.sql)));
 }
});
test('failed create does not drop a database whose creation was not acknowledged',async()=>{
 const h=harness({createError:true});await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id}),/SETUP_FAILED/);assert.ok(!h.calls.some(c=>c.sql?.startsWith('DROP DATABASE')));
});
test('setup failure after proven creation cleans only the owned database',async()=>{
 for(const options of [{revokeError:true},{targetIdentity:{database:'other',port:'55439',db_user:'exampleuser',jit:'off'}}]){
  const h=harness(options);await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id}),/SETUP_FAILED/);assert.deepEqual(h.calls.filter(c=>c.sql?.startsWith('DROP DATABASE')).map(c=>c.sql),[`DROP DATABASE "${name}"`]);
 }
});
test('replaced ownership and pool cleanup errors forbid drop; drop errors cannot report completion',async()=>{
 for(const options of [{ownerChanged:true},{endError:true},{dropError:true}]){
  const h=harness(options),f=await createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id});await assert.rejects(f.dispose(),/CLEANUP_UNCONFIRMED/);if(!options.dropError)assert.ok(!h.calls.some(c=>c.sql?.startsWith('DROP DATABASE')));
 }
});
test('initial owner mismatch leaves the unproven database untouched and reports the generated name',async()=>{
 const h=harness({initialOwner:'99'});await assert.rejects(createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id}),error=>error.message==='OWNED_WORKSPACE_CLEANUP_UNCONFIRMED'&&error.ownedDatabase===name);assert.ok(!h.calls.some(c=>/REVOKE|ALTER DATABASE|DROP DATABASE/.test(c.sql)));
});
test('malformed activity counts are not evidence of an empty database',async()=>{
 for(const activityCount of [null,-1,0.5,'0',NaN]){const h=harness({activityCount}),f=await createOwnedWorkspaceDatabase({env,Pool:h.Pool,randomId:()=>id});await assert.rejects(f.dispose(),/CLEANUP_UNCONFIRMED/);assert.ok(!h.calls.some(c=>c.sql?.startsWith('DROP DATABASE')));}
});
