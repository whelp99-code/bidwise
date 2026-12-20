import {Pool} from 'pg';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {syncTenderSupplement} from '../src/server/ingestion/postgres-supplement.mjs';

// Operator-only entry point. Does not migrate, provision, modify policy, or
// confirm submission/WIN. Existing current-day award budget is mandatory.
async function main(){
 const args=process.argv.slice(2);
 if(!args.length||args.length===1&&args[0]==='--help'){
  console.log('usage: node --env-file=.env.local scripts/opening-sync.mjs --run --tender <64hex-id>');return;
 }
 if(args.length!==3||args[0]!=='--run'||args[1]!=='--tender'||!/^[0-9a-f]{64}$/.test(args[2]))throw new Error('INVALID_INPUT');
 if(!process.env.DATABASE_URL||!process.env.DATA_GO_KR_SERVICE_KEY)throw new Error('CONFIG_MISSING');
 const pool=new Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:5000,statement_timeout:5000});
 try{
  const result=await syncTenderSupplement({pool,tenderId:args[2],kind:'opening',serviceKey:process.env.DATA_GO_KR_SERVICE_KEY});
  console.log(JSON.stringify(result));if(result.status!=='SUCCEEDED')process.exitCode=1;
 }finally{await pool.end();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(()=>{console.error('OPENING_SYNC_FAILED');process.exitCode=1;});
