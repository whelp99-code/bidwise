import pg from 'pg';
import {pathToFileURL} from 'node:url';

const SOCKET='/home/exampleuser/example/projects/bidwise-internal/socket';
const ROLE=/^[a-z_][a-z0-9_]{0,62}$/;
const failure=code=>({status:'FAILED',scope:'POSTGRES_JIT_CAPABILITY',code});
const configError=code=>Object.assign(new Error(code),{code});
function rejectPgDefaults(env){
 for(const [key,value] of Object.entries(env))if(value&&/^PG/.test(key))throw configError('AMBIENT_PG_CONFIG_REJECTED');
}

// Same DATABASE_URL as the service, restricted to this existing internal target.
// Do not let pg URL query overrides, inherited libpq defaults or implicit user
// selection silently check another role. Never include raw configuration in output.
export function internalDatabaseRuntimeConfiguration(env){
 if(!env||typeof env!=='object'||Array.isArray(env))throw configError('DB_CONFIG_INVALID');
 rejectPgDefaults(env);
 const raw=env.DATABASE_URL;
 if(raw===undefined||raw==='')throw configError('DB_CONFIG_MISSING');
 try{
  if(typeof raw!=='string'||raw.length>8192||/[\x00-\x20\x7f]/.test(raw))throw Error();
  const url=new URL(raw),params=url.searchParams,keys=[...params.keys()];
  const user=decodeURIComponent(url.username);decodeURIComponent(url.password);
  if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='localhost'||url.port||url.pathname!=='/bidwise_internal'||url.hash||!ROLE.test(user)||keys.length!==new Set(keys).size||keys.some(k=>!['host','port','application_name'].includes(k))||params.get('host')!==SOCKET||params.get('port')!=='55439'||params.has('application_name')&&!/^[a-zA-Z0-9_-]{1,63}$/.test(params.get('application_name')))throw Error();
  return {poolConfig:{connectionString:raw,connectionTimeoutMillis:5000,max:1},expectedUser:user};
 }catch{throw configError('DB_CONFIG_INVALID');}
}

// Read-only capability check. It never changes jit, schemas, policies or credentials.
export async function checkInternalDatabaseRuntime(pool,{expectedUser}={}){
 if(!pool||typeof pool.connect!=='function'||expectedUser!==undefined&&(typeof expectedUser!=='string'||!ROLE.test(expectedUser)))return failure('INVALID_INPUT');
 let client,inTransaction=false,poison=false,result=failure('DB_UNAVAILABLE'),stage='CONNECT';
 try{
  client=await pool.connect();if(!client||typeof client.query!=='function'||typeof client.release!=='function')throw Error('CLIENT_INVALID');
  await client.query('BEGIN READ ONLY');inTransaction=true;await client.query("SET LOCAL statement_timeout='5s'");
  stage='IDENTITY';const rows=(await client.query("SELECT current_database() database,current_user db_user,current_setting('port') port,current_setting('jit') jit")).rows;
  if(!Array.isArray(rows)||rows.length!==1||rows[0]?.database!=='bidwise_internal'||rows[0]?.port!=='55439'||expectedUser!==undefined&&rows[0]?.db_user!==expectedUser){result=failure('TARGET_INVALID');throw Error('TARGET_INVALID');}
  const {jit}=rows[0];if(!['on','off'].includes(jit)){result=failure('JIT_SETTING_INVALID');throw Error('JIT_SETTING_INVALID');}
  let available=null;
  if(jit==='on'){
   stage='JIT_PROVIDER';const provider=(await client.query('SELECT pg_jit_available() available')).rows;
   if(!Array.isArray(provider)||provider.length!==1||typeof provider[0].available!=='boolean'){result=failure('JIT_PROVIDER_INVALID');throw Error('JIT_PROVIDER_INVALID');}
   available=provider[0].available;if(!available){result=failure('JIT_PROVIDER_UNAVAILABLE');throw Error('JIT_PROVIDER_UNAVAILABLE');}
  }
  result={status:'VERIFIED',scope:'POSTGRES_JIT_CAPABILITY',database:'bidwise_internal',port:55439,jit,providerAvailable:available,code:null,...(expectedUser===undefined?{}:{connectionUserMatched:true})};
 }catch(error){if(stage==='JIT_PROVIDER'&&error?.code==='58P01')result=failure('JIT_DEPENDENCY_MISSING');}
 finally{
  if(inTransaction)try{await client.query('ROLLBACK');}catch{poison=true;result=failure('DB_UNAVAILABLE');}
  if(client)try{client.release(poison?new Error('discard'):undefined);}catch{result=failure('DB_UNAVAILABLE');}
 }
 return result;
}

export async function checkConfiguredInternalDatabaseRuntime(env,{createPool=config=>new pg.Pool(config)}={}){
 let pool,idleError=false,result=failure('DB_UNAVAILABLE');
 try{
  // pg reads the process environment, even when the caller supplied a different
  // env object for configuration. Check both before constructing a real pool.
  rejectPgDefaults(process.env);
  const {poolConfig,expectedUser}=internalDatabaseRuntimeConfiguration(env);
  pool=createPool(poolConfig);pool.on('error',()=>{idleError=true;});
  result=await checkInternalDatabaseRuntime(pool,{expectedUser});
 }catch(error){result=failure(['DB_CONFIG_MISSING','DB_CONFIG_INVALID','AMBIENT_PG_CONFIG_REJECTED'].includes(error?.code)?error.code:'DB_UNAVAILABLE');}
 finally{if(pool)try{await pool.end();}catch{result=failure('DB_UNAVAILABLE');}}
 return idleError?failure('DB_UNAVAILABLE'):result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 if(process.argv.length!==3||process.argv[2]!=='--verify-internal'){console.error(JSON.stringify(failure('EXPLICIT_INTERNAL_TARGET_REQUIRED')));process.exitCode=1;}
 else{const result=await checkConfiguredInternalDatabaseRuntime(process.env);console.log(JSON.stringify(result));if(result.status!=='VERIFIED')process.exitCode=1;}
}
