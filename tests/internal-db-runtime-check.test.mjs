import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import pg from 'pg';
import {checkInternalDatabaseRuntime,internalDatabaseRuntimeConfiguration,checkConfiguredInternalDatabaseRuntime} from '../scripts/deployment/internal-db-runtime-check.mjs';

function fixture({jit='off',available=true,identity,identityRows,providerRows,failAt,providerError,rollbackError=false,releaseError=false}={}){
 const queries=[],releases=[];const client={async query(sql){queries.push(sql);if(failAt&&sql.includes(failAt))throw Error('private query');if(sql==='ROLLBACK'&&rollbackError)throw Error('private rollback');if(sql.includes('current_database'))return {rows:identityRows===undefined?[identity??{database:'bidwise_internal',port:'55439',jit}]:identityRows};if(sql.includes('pg_jit_available')){if(providerError)throw providerError;return {rows:providerRows===undefined?[{available}]:providerRows};}return {rows:[]};},release(error){releases.push(Boolean(error));if(releaseError)throw Error('private release');}};
 return {pool:{connect:async()=>client},queries,releases};
}
test('disabled JIT passes without provider loading and uses a read-only rollback',async()=>{
 const f=fixture(),r=await checkInternalDatabaseRuntime(f.pool);assert.deepEqual(r,{status:'VERIFIED',scope:'POSTGRES_JIT_CAPABILITY',database:'bidwise_internal',port:55439,jit:'off',providerAvailable:null,code:null});assert.equal(f.queries[0],'BEGIN READ ONLY');assert.equal(f.queries.at(-1),'ROLLBACK');assert.ok(!f.queries.some(q=>q.includes('pg_jit_available')));assert.deepEqual(f.releases,[false]);assert.ok(!f.queries.some(q=>/ALTER|INSERT|UPDATE|DELETE|DROP/.test(q)));
});
test('enabled JIT requires an available provider',async()=>{
 for(const available of [true,false]){const f=fixture({jit:'on',available}),r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.status,available?'VERIFIED':'FAILED');if(!available)assert.equal(r.code,'JIT_PROVIDER_UNAVAILABLE');assert.equal(f.queries.filter(q=>q.includes('pg_jit_available')).length,1);assert.deepEqual(f.releases,[false]);}
});
test('missing JIT library is an explicit sanitized failure, other errors remain DB failures',async()=>{
 for(const code of ['58P01','08006']){const f=fixture({jit:'on',providerError:Object.assign(Error('private-library-path'),{code})}),r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.code,code==='58P01'?'JIT_DEPENDENCY_MISSING':'DB_UNAVAILABLE');assert.ok(!JSON.stringify(r).includes('private'));assert.equal(f.queries.at(-1),'ROLLBACK');}
});
test('foreign identity and malformed setting never load a provider',async()=>{
 for(const identity of [{database:'other',port:'55439',jit:'on'},{database:'bidwise_internal',port:'5432',jit:'on'},{database:'bidwise_internal',port:'55439',jit:'unknown'}]){const f=fixture({identity}),r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.status,'FAILED');assert.ok(!f.queries.some(q=>q.includes('pg_jit_available')));assert.deepEqual(f.releases,[false]);}
});
test('cleanup failures cannot report verified and invalid pools do no work',async()=>{
 for(const args of [{rollbackError:true},{releaseError:true}]){const f=fixture(args),r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.code,'DB_UNAVAILABLE');if(args.rollbackError)assert.deepEqual(f.releases,[true]);}
 assert.equal((await checkInternalDatabaseRuntime(null)).code,'INVALID_INPUT');assert.equal((await checkInternalDatabaseRuntime({connect:async()=>{throw Error('private');}})).code,'DB_UNAVAILABLE');
});
test('malformed identity and provider responses fail closed',async()=>{
 for(const rows of [null,[],[null],[{},{}],{}]){
  const identity=fixture({identityRows:rows}),provider=fixture({jit:'on',providerRows:rows});
  for(const f of [identity,provider]){const r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.status,'FAILED');assert.equal(f.queries.at(-1),'ROLLBACK');assert.deepEqual(f.releases,[false]);}
 }
 for(const available of ['true',1,null])assert.equal((await checkInternalDatabaseRuntime(fixture({jit:'on',available}).pool)).code,'JIT_PROVIDER_INVALID');
});
test('query setup and identity failures return sanitized failure with cleanup',async()=>{
 for(const failAt of ['BEGIN','SET LOCAL','current_database']){
  const f=fixture({failAt}),r=await checkInternalDatabaseRuntime(f.pool);assert.equal(r.code,'DB_UNAVAILABLE');assert.ok(!JSON.stringify(r).includes('private'));assert.deepEqual(f.releases,[false]);assert.equal(f.queries.includes('ROLLBACK'),failAt!=='BEGIN');
 }
});
test('invalid clients cannot return a successful capability result',async()=>{
 for(const client of [null,{}, {query:async()=>({rows:[]})}, {release(){}}])assert.equal((await checkInternalDatabaseRuntime({connect:async()=>client})).code,'DB_UNAVAILABLE');
});
test('CLI rejects missing, wrong or additional target flags without connecting',()=>{
 for(const args of [[],['--other'],['--verify-internal','--extra']]){
  const r=spawnSync(process.execPath,[new URL('../scripts/deployment/internal-db-runtime-check.mjs',import.meta.url).pathname,...args],{encoding:'utf8',timeout:5000});assert.equal(r.status,1);assert.equal(r.stdout,'');assert.deepEqual(JSON.parse(r.stderr),{status:'FAILED',scope:'POSTGRES_JIT_CAPABILITY',code:'EXPLICIT_INTERNAL_TARGET_REQUIRED'});
 }
});

const databaseUrl='postgresql://role_probe@localhost/bidwise_internal?host=/home/exampleuser/example/projects/bidwise-internal/socket&port=55439';
test('configured check uses the exact application connection string and explicit database role',()=>{
 for(const raw of [databaseUrl,databaseUrl.replace('role_probe@','role_probe:synthetic%40password@')+'&application_name=runtime-check-test']){
  const {poolConfig,expectedUser}=internalDatabaseRuntimeConfiguration({DATABASE_URL:raw});
  assert.equal(expectedUser,'role_probe');assert.equal(poolConfig.connectionString,raw);assert.equal(poolConfig.max,1);assert.equal(poolConfig.connectionTimeoutMillis,5000);
  const app=new pg.Client({connectionString:raw}).connectionParameters,check=new pg.Client(poolConfig).connectionParameters;
  for(const key of ['host','port','database','user','password','application_name'])assert.equal(check[key],app[key],key);
 }
});

test('foreign, ambiguous, implicit-user and option-injecting database URLs are rejected before pool creation',async()=>{
 const invalid=[undefined,'',databaseUrl.replace('role_probe@',''),databaseUrl.replace('localhost','example.invalid'),databaseUrl.replace('localhost','localhost:55439'),databaseUrl.replace('/bidwise_internal?','/other?'),databaseUrl.replace('55439','5432'),databaseUrl.replace('/socket','/other-socket'),databaseUrl+'&user=exampleuser',databaseUrl+'&password=hidden',databaseUrl+'&host=/tmp',databaseUrl+'&port=55439',databaseUrl+'&options=-c%20role%3Djm',databaseUrl+'&sslkey=/private-key',databaseUrl+'#secret',databaseUrl.replace('role_probe@','%invalid@'),' '+databaseUrl,databaseUrl+'\n',databaseUrl+'&application_name='+ 'a'.repeat(64)];
 for(const DATABASE_URL of invalid){let calls=0;const result=await checkConfiguredInternalDatabaseRuntime({DATABASE_URL},{createPool:()=>{calls++;throw Error('RAW_SECRET');}});assert.equal(result.status,'FAILED');assert.equal(calls,0);assert.ok(!JSON.stringify(result).includes('RAW_SECRET'));}
});

test('ambient libpq defaults cannot change a configured preflight connection',async()=>{
 for(const key of ['PGUSER','PGPASSWORD','PGHOST','PGPORT','PGDATABASE','PGOPTIONS','PGSSLMODE','PGSERVICE','PGPASSFILE']){
  let calls=0;const result=await checkConfiguredInternalDatabaseRuntime({DATABASE_URL:databaseUrl,[key]:'PRIVATE_VALUE'},{createPool:()=>{calls++;}});
  assert.equal(result.code,'AMBIENT_PG_CONFIG_REJECTED');assert.equal(calls,0);assert.ok(!JSON.stringify(result).includes('PRIVATE_VALUE'));
 }
});

test('a passed env object cannot hide real process PG defaults from the pool factory',()=>{
 const moduleUrl=new URL('../scripts/deployment/internal-db-runtime-check.mjs',import.meta.url).href;
 const code=`import pg from 'pg';import {checkConfiguredInternalDatabaseRuntime} from ${JSON.stringify(moduleUrl)};let calls=0,optionsChanged=false;const result=await checkConfiguredInternalDatabaseRuntime({DATABASE_URL:${JSON.stringify(databaseUrl)}},{createPool:config=>{calls++;optionsChanged=Boolean(new pg.Client(config).connectionParameters.options);return {on(){},async connect(){throw Error('PRIVATE_VALUE');},async end(){}};}});console.log(JSON.stringify({calls,optionsChanged,result}));`;
 for(const key of ['PGOPTIONS','PGPASSWORD','PGSERVICE']){
  const r=spawnSync(process.execPath,['--input-type=module','-e',code],{env:{PATH:process.env.PATH,HOME:process.env.HOME,[key]:key==='PGOPTIONS'?'-c jit=off':'PRIVATE_VALUE'},encoding:'utf8',timeout:5000});
  assert.equal(r.status,0);assert.equal(r.stderr,'');const value=JSON.parse(r.stdout);assert.equal(value.calls,0,key);assert.equal(value.optionsChanged,false);assert.equal(value.result.code,'AMBIENT_PG_CONFIG_REJECTED');assert.ok(!r.stdout.includes('PRIVATE_VALUE'));
 }
});

test('configured check verifies the server-observed role and closes its pool before reporting success',async()=>{
 for(const db_user of ['role_probe','exampleuser',undefined]){
  const f=fixture({identity:{database:'bidwise_internal',port:'55439',jit:'off',db_user}});let ended=false,observed;
  const result=await checkConfiguredInternalDatabaseRuntime({DATABASE_URL:databaseUrl},{createPool:config=>{observed=config;return {...f.pool,on(){},async end(){ended=true;}};}});
  assert.equal(observed.connectionString,databaseUrl);assert.equal(ended,true);
  assert.equal(result.status,db_user==='role_probe'?'VERIFIED':'FAILED');assert.equal(result.connectionUserMatched,db_user==='role_probe'?true:undefined);
  if(db_user!=='role_probe')assert.equal(result.code,'TARGET_INVALID');
  assert.equal(f.queries.at(-1),'ROLLBACK');assert.ok(f.queries.some(q=>q.includes('current_user')));
 }
});

test('configured constructor, pool shutdown and idle errors remain sanitized failures',async()=>{
 for(const mode of ['construct','close','idle']){
  const f=fixture({identity:{database:'bidwise_internal',port:'55439',jit:'off',db_user:'role_probe'}});let listener;
  const result=await checkConfiguredInternalDatabaseRuntime({DATABASE_URL:databaseUrl},{createPool:()=>{if(mode==='construct')throw Error('PRIVATE_CREDENTIAL');return {...f.pool,on(event,fn){assert.equal(event,'error');listener=fn;},async end(){if(mode==='close')throw Error('PRIVATE_CREDENTIAL');if(mode==='idle')listener(Error('PRIVATE_CREDENTIAL'));}};}});
  assert.equal(result.code,'DB_UNAVAILABLE');assert.ok(!JSON.stringify(result).includes('PRIVATE_CREDENTIAL'));
 }
});

test('CLI missing or foreign DATABASE_URL fails with fixed output before a database connection',()=>{
 for(const DATABASE_URL of ['',databaseUrl.replace('localhost','example.invalid')]){
  const r=spawnSync(process.execPath,[new URL('../scripts/deployment/internal-db-runtime-check.mjs',import.meta.url).pathname,'--verify-internal'],{env:{PATH:process.env.PATH,HOME:process.env.HOME,DATABASE_URL},encoding:'utf8',timeout:5000});
  assert.equal(r.status,1);assert.equal(r.stderr,'');const result=JSON.parse(r.stdout);assert.equal(result.status,'FAILED');assert.equal(result.code,DATABASE_URL?'DB_CONFIG_INVALID':'DB_CONFIG_MISSING');assert.ok(!r.stdout.includes('example.invalid'));
 }
});
