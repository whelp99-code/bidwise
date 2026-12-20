import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import pg from 'pg';
import {assertPostgresDocumentEnvironment,resolvePostgresDocumentOperator,withPostgresDocumentOperator} from '../scripts/deployment/postgres-document-operator.mjs';

const roots={exampleuser:'/home/exampleuser/example/projects/bidwise-internal/app',bidwise_runtime:'/var/lib/bidwise-runtime/app'};
function fixture(t,name='bidwise_runtime'){
 const platform=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{...platform,value:'linux'});t.after(()=>Object.defineProperty(process,'platform',platform));
 const s={name,uid:991,euid:991,gid:991,egid:991,userUid:991,userGid:991,cwd:roots[name],mode:0o700,owner:991,symlink:false,real:roots[name],reads:[],created:0,ended:0,released:0,actions:0,queries:[],failure:null,
  row:{db_user:name,session_user:name,database:'bidwise_internal',port:'55439',rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,rolinherit:false,has_memberships:false}};
 t.mock.method(process,'getuid',()=>s.uid);t.mock.method(process,'geteuid',()=>s.euid);t.mock.method(process,'getgid',()=>s.gid);t.mock.method(process,'getegid',()=>s.egid);t.mock.method(process,'cwd',()=>s.cwd);
 t.mock.method(os,'userInfo',()=>({uid:s.userUid,gid:s.userGid,username:s.name}));
 t.mock.method(fs,'lstat',async p=>{s.reads.push(p);await s.onStat?.();return {isDirectory:()=>true,isSymbolicLink:()=>s.symlink,uid:s.owner,mode:s.mode};});
 t.mock.method(fs,'realpath',async()=>s.real);
 class Client extends EventEmitter{
  async query(sql){s.queries.push(sql);if(sql.includes(s.failure??'NEVER_MATCH'))throw Error('PRIVATE_QUERY_FAILURE');if(sql.includes('current_user'))return {rows:s.rows??[s.row]};return {command:sql.split(' ')[0]};}
  release(error){s.released++;s.discarded=Boolean(error);if(s.failure==='release')throw Error('PRIVATE_RELEASE_FAILURE');}
 }
 class Pool extends EventEmitter{
  constructor(config){super();s.created++;s.config=config;s.pool=this;if(s.failure==='constructor')throw Error('PRIVATE_POOL_FAILURE');}
  async connect(){if(s.failure==='connect')throw Error('PRIVATE_CONNECT_FAILURE');const c=new Client();s.client=c;return c;}
  async end(){s.ended++;if(s.failure==='end')throw Error('PRIVATE_END_FAILURE');if(s.failure==='idle')this.emit('error',Error('PRIVATE_IDLE_FAILURE'));}
 }
 t.mock.method(pg,'Pool',function(config){return new Pool(config);});
 s.run=()=>withPostgresDocumentOperator('collector',async c=>{s.actions++;s.context=c;return {status:'SYNTHETIC_RECEIPT'};});
 return s;
}
function envValue(t,key,value){const previous=process.env[key];process.env[key]=value;t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});}

test('actual OS identity selects only fixed legacy or service profiles and pg uses the exact target',async t=>{
 for(const name of Object.keys(roots))await t.test(name,async t=>{
  const s=fixture(t,name);envValue(t,'USER',name==='exampleuser'?'bidwise_runtime':'exampleuser');envValue(t,'HOME','/SYNTHETIC_WRONG_HOME');
  for(const operation of ['collector','processor','candidates']){
   const c=await resolvePostgresDocumentOperator(operation);assert.equal(c.cwd,roots[name]);assert.equal(c.secretFile,roots[name]+'/.env.local');assert.equal(c.legacyAdministrator,name==='exampleuser');assert.equal(c.poolConfig.user,name);
   const actual=new pg.Client(c.poolConfig).connectionParameters;
   for(const key of ['host','port','database','user','application_name'])assert.equal(actual[key],c.poolConfig[key],key);
   assert.equal(c.poolConfig.max,1);assert.equal(c.poolConfig.query_timeout,6000);assert.equal(typeof actual.password,'function');assert.throws(()=>actual.password(),{code:'FORBIDDEN'});
   assert.ok(Object.isFrozen(c));assert.ok(Object.isFrozen(c.poolConfig));
  }
  assert.deepEqual(s.reads,[roots[name],roots[name],roots[name]]);assert.equal(s.created,0);
 });
});
test('root, unknown, set-id and inconsistent OS identities reject before filesystem or pool access',async t=>{
 for(const patch of [{name:'root',uid:0,euid:0,userUid:0},{name:'__proto__'},{name:'foreign'},{uid:0},{euid:992},{userUid:992},{egid:992},{userGid:992}])await t.test(JSON.stringify(patch),async t=>{
  const s=fixture(t);Object.assign(s,patch);await assert.rejects(s.run(),{code:'FORBIDDEN'});assert.equal(s.reads.length,0);assert.equal(s.created,0);assert.equal(s.actions,0);
 });
});
test('wrong, shared, foreign-owned and redirected working directories cannot use a fixed key or database',async t=>{
 for(const patch of [{cwd:roots.exampleuser},{cwd:'/tmp/candidate'},{mode:0o750},{owner:0},{symlink:true},{real:'/tmp/redirected'}])await t.test(JSON.stringify(patch),async t=>{
  const s=fixture(t);Object.assign(s,patch);await assert.rejects(s.run(),{code:'FORBIDDEN'});assert.equal(s.created,0);assert.equal(s.actions,0);
 });
});
test('ambient database/credential overrides are refused and help semantics remain separate',async t=>{
 for(const value of [null,undefined,[],1])assert.throws(()=>assertPostgresDocumentEnvironment(value),{code:'INVALID_INPUT'});
 const s=fixture(t);
 for(const key of ['PGHOST','PGPASSFILE','PGOPTIONS','PGUSER','DATABASE_URL','LIVE_DATABASE_URL','DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'])await t.test(key,async t=>{
  envValue(t,key,'PRIVATE_SENTINEL');await assert.rejects(s.run(),{code:'INVALID_INPUT'});
 });
 assert.equal(s.reads.length,0);assert.equal(s.created,0);
 for(const operation of ['unknown','__proto__',null,{},''])await assert.rejects(resolvePostgresDocumentOperator(operation),{code:'INVALID_INPUT'});
});
test('a configuration change during filesystem validation is caught before pg construction',async t=>{
 const s=fixture(t);s.onStat=()=>envValue(t,'PGOPTIONS','PRIVATE_SENTINEL');await assert.rejects(s.run(),{code:'INVALID_INPUT'});assert.equal(s.created,0);assert.equal(s.actions,0);
});
test('server-observed identity, role attributes and inherited memberships gate all document actions',async t=>{
 const cases=[{db_user:'exampleuser'},{session_user:'exampleuser'},{database:'other'},{port:'5432'},...['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','rolinherit','has_memberships'].map(k=>({[k]:true})),{rolsuper:undefined},{has_memberships:null}];
 for(const patch of cases)await t.test(JSON.stringify(patch),async t=>{
  const s=fixture(t);Object.assign(s.row,patch);await assert.rejects(s.run(),{code:'FORBIDDEN'});assert.equal(s.actions,0);assert.equal(s.ended,1);assert.equal(s.released,1);assert.equal(s.queries.at(-1),'ROLLBACK');
 });
});
test('successful preflight rolls back and releases before callback; close precedes returned success',async t=>{
 const s=fixture(t),r=await withPostgresDocumentOperator('processor',async c=>{assert.equal(s.released,1);assert.equal(s.queries.at(-1),'ROLLBACK');assert.equal(s.ended,0);assert.equal(c.cwd,roots.bidwise_runtime);return 'DONE';});
 assert.equal(r,'DONE');assert.equal(s.ended,1);assert.equal(s.queries[0],'BEGIN READ ONLY');assert.ok(!s.queries.some(q=>/^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)/.test(q)));
});
test('legacy administrator profile is explicitly preserved but still verifies its exact connection',async t=>{
 const s=fixture(t,'exampleuser');s.row.rolsuper=true;s.row.rolcreatedb=true;s.row.rolcreaterole=true;s.row.rolinherit=true;
 assert.equal((await s.run()).status,'SYNTHETIC_RECEIPT');assert.equal(s.context.legacyAdministrator,true);assert.equal(s.actions,1);
 s.row.db_user='bidwise_runtime';await assert.rejects(s.run(),{code:'FORBIDDEN'});assert.equal(s.actions,1);
});
test('preflight and cleanup failures cannot report success or reveal raw database details',async t=>{
 for(const failure of ['constructor','connect','BEGIN','SET LOCAL','current_user','ROLLBACK','release','end','idle'])await t.test(failure,async t=>{
  const s=fixture(t);s.failure=failure;
  await assert.rejects(s.run(),e=>e.code==='DB_UNAVAILABLE'&&e.message==='DB_UNAVAILABLE'&&!e.stack.includes('PRIVATE_'));
  assert.equal(s.actions,['end','idle'].includes(failure)?1:0);assert.equal(s.ended,failure==='constructor'?0:1);
 });
});
test('malformed server role rows fail before action',async t=>{
 for(const rows of [[],[null],[{},{}],{}])await t.test(JSON.stringify(rows),async t=>{
  const s=fixture(t);s.rows=rows;await assert.rejects(s.run(),{code:'FORBIDDEN'});assert.equal(s.actions,0);assert.equal(s.ended,1);
 });
});
test('all actual CLI entry points reject inherited overrides with only fixed output',()=>{
 const identity=['--organization','11111111-1111-4111-8111-111111111111','--actor','22222222-2222-4222-8222-222222222222'];
 for(const [name,args] of [['collect-postgres-documents.mjs',['--run','--tender','a'.repeat(64)]],['process-postgres-documents.mjs',['--check','--quarantine','run-test']],['prepare-postgres-document-candidates.mjs',['--run','--processing','run-test']]]){
  const file=new URL('../scripts/deployment/'+name,import.meta.url).pathname;
  const r=spawnSync(process.execPath,[file,...args,...identity],{env:{PATH:process.env.PATH,HOME:process.env.HOME,PGOPTIONS:'PRIVATE_SENTINEL'},encoding:'utf8',timeout:5000});
  assert.equal(r.status,1);assert.equal(r.stderr.trim(),'INVALID_INPUT');assert.equal(r.stdout,'');
  const help=spawnSync(process.execPath,[file,'--help'],{env:{PGHOST:'PRIVATE_SENTINEL'},encoding:'utf8',timeout:5000});assert.equal(help.status,0);assert.match(help.stdout,/Trusted internal operator/);assert.equal(help.stderr,'');assert.ok(!help.stdout.includes('PRIVATE_SENTINEL'));
 }
});
