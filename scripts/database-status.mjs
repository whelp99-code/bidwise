import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {expectedMigrationManifest} from '../src/server/db/postgres-live.mjs';

export function compareMigrations(expected, actual) {
 const known=new Map(expected.map(r=>[r.version,r.checksum])),seen=new Set();
 for(const row of actual){if(seen.has(row.version)||known.get(row.version)!==row.checksum)return {status:'DRIFT',expected:expected.length,applied:actual.length};seen.add(row.version);}
 const pending=expected.filter(r=>!seen.has(r.version)).map(r=>r.version);
 return {status:pending.length?'PENDING':'CURRENT',expected:expected.length,applied:actual.length,pending};
}
export async function databaseStatus(pool) {
 let client,committed=false;
 try{
  const expected=await expectedMigrationManifest();client=await pool.connect();
  const q=(text)=>client.query({text,query_timeout:3000});
  await q('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await q("SET LOCAL statement_timeout='2s'");
  const exists=(await q("SELECT to_regclass('schema_migration') AS name")).rows[0]?.name;
  const rows=exists?(await q('SELECT version, checksum FROM schema_migration ORDER BY version')).rows:[];
  const report=compareMigrations(expected,rows);
  if((await q('COMMIT')).command!=='COMMIT')throw Error();committed=true;return {...report,scope:'MIGRATION_LEDGER_ONLY',runtimeReady:'NOT_VERIFIED'};
 }catch{throw Object.assign(Error('DB_STATUS_UNAVAILABLE'),{code:'DB_STATUS_UNAVAILABLE'});}
 finally{client?.release(committed?undefined:Error('discard status transaction'));}
}
async function main(){
 if(process.argv.length!==2){console.error(JSON.stringify({error:{code:'INVALID_INPUT'}}));process.exitCode=2;return;}
 if(!process.env.DATABASE_URL?.trim()){console.error(JSON.stringify({error:{code:'DB_CONFIG_MISSING'}}));process.exitCode=2;return;}
 let pool;try{const {Pool}=await import('pg');pool=new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000,max:1});pool.on('error',()=>{});const result=await databaseStatus(pool);console.log(JSON.stringify(result));process.exitCode=result.status==='CURRENT'?0:1;}
 catch{console.error(JSON.stringify({error:{code:'DB_STATUS_UNAVAILABLE'}}));process.exitCode=1;}finally{await pool?.end().catch(()=>{});}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
