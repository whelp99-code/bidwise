import fs from 'node:fs/promises';
import os from 'node:os';
import pg from 'pg';
import {DocumentSourceError} from '../../src/server/db/postgres-document-source.mjs';

const PROFILES=Object.freeze({
 exampleuser:Object.freeze({cwd:'/home/exampleuser/example/projects/bidwise-internal/app',legacyAdministrator:true}),
 bidwise_runtime:Object.freeze({cwd:'/var/lib/bidwise-runtime/app',legacyAdministrator:false})
});
const APPLICATIONS=Object.freeze({
 collector:'bidwise-document-collector',processor:'bidwise-document-operator',candidates:'bidwise-document-candidate-operator'
});
const fail=code=>{throw new DocumentSourceError(code);};

export function assertPostgresDocumentEnvironment(env){
 if(!env||typeof env!=='object'||Array.isArray(env))fail('INVALID_INPUT');
 for(const [key,value] of Object.entries(env))if(value&&(/^PG/.test(key)||/(?:^|_)DATABASE_URL$/.test(key)||['DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'].includes(key)))fail('INVALID_INPUT');
}

// No caller-supplied identity, root, connection URL or secret path. USER/HOME
// are not identity evidence. These are compatibility profiles, not OS/DB grants.
export async function resolvePostgresDocumentOperator(operation){
 assertPostgresDocumentEnvironment(process.env);
 if(typeof operation!=='string'||!Object.hasOwn(APPLICATIONS,operation)||process.platform!=='linux')fail('INVALID_INPUT');
 let user,uid,profile,cwd;
 try{
  user=os.userInfo();uid=process.getuid();cwd=process.cwd();
  if(!Number.isSafeInteger(uid)||uid<=0||process.geteuid()!==uid||user.uid!==uid||process.getgid()!==process.getegid()||user.gid!==process.getgid()||!Object.hasOwn(PROFILES,user.username))fail('FORBIDDEN');
  profile=PROFILES[user.username];
  if(cwd!==profile.cwd)fail('FORBIDDEN');
  const st=await fs.lstat(cwd);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==uid||(st.mode&0o077)||await fs.realpath(cwd)!==cwd)fail('FORBIDDEN');
 }catch(e){if(e instanceof DocumentSourceError)throw e;fail('FORBIDDEN');}
 return Object.freeze({cwd,secretFile:cwd+'/.env.local',legacyAdministrator:profile.legacyAdministrator,
  poolConfig:Object.freeze({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',user:user.username,max:1,connectionTimeoutMillis:5000,query_timeout:6000,application_name:APPLICATIONS[operation],
   // This operator requires peer auth. A password challenge must not cause pg
   // to read an implicit .pgpass file or silently use another credential path.
   password:()=>fail('FORBIDDEN')})});
}

async function verifyConnection(pool,configuration){
 let client,begun=false,bad=false,failure;
 const onError=()=>{bad=true;};
 try{
  client=await pool.connect();client.on('error',onError);
  await client.query('BEGIN READ ONLY');begun=true;
  await client.query("SET LOCAL statement_timeout='5s'");
  const rows=(await client.query(`SELECT current_user db_user,session_user session_user,current_database() database,current_setting('port') port,
   r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.rolinherit,
   EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) has_memberships
   FROM pg_roles r WHERE r.rolname=current_user`)).rows;
  const r=rows?.[0],expected=configuration.poolConfig;
  if(!Array.isArray(rows)||rows.length!==1||!r||r.db_user!==expected.user||r.session_user!==expected.user||r.database!==expected.database||r.port!==String(expected.port))fail('FORBIDDEN');
  if(!configuration.legacyAdministrator&&['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','rolinherit','has_memberships'].some(k=>r[k]!==false))fail('FORBIDDEN');
 }catch(e){failure=e instanceof DocumentSourceError?e:new DocumentSourceError('DB_UNAVAILABLE');}
 finally{
  if(begun)try{await client.query('ROLLBACK');}catch{bad=true;}
  if(client){client.removeListener('error',onError);try{client.release(bad?new Error('document operator discard'):undefined);}catch{bad=true;}}
 }
 if(bad)fail('DB_UNAVAILABLE');if(failure)throw failure;
}

// Validate before the callback can read the key, make an API request or write
// document files. The callback must return its receipt; print only after end().
export async function withPostgresDocumentOperator(operation,action){
 if(typeof action!=='function')fail('INVALID_INPUT');
 const configuration=await resolvePostgresDocumentOperator(operation);
 let pool,result,failure,idleError=false,enteredAction=false;
 try{
  // Recheck the real environment after filesystem awaits, before pg reads it.
  assertPostgresDocumentEnvironment(process.env);
  pool=new pg.Pool(configuration.poolConfig);pool.on('error',()=>{idleError=true;});
  await verifyConnection(pool,configuration);if(idleError)fail('DB_UNAVAILABLE');
  enteredAction=true;result=await action(Object.freeze({...configuration,pool}));
 }catch(e){failure=enteredAction||e instanceof DocumentSourceError?e:new DocumentSourceError('DB_UNAVAILABLE');}
 finally{if(pool)try{await pool.end();}catch{idleError=true;}}
 if(idleError)fail('DB_UNAVAILABLE');if(failure)throw failure;return result;
}
