import { Pool } from 'pg';
import { syncFinalWinner } from '../src/server/ingestion/postgres-final-winner.mjs';
import { companyIdentitySecretFromEnvironment } from '../src/server/company-identity-codec.mjs';

// No automatic migration, policy changes, key provisioning or WIN mutation.
const args=process.argv.slice(2);
if(!args.length||args.length===1&&args[0]==='--help'){
 console.log('usage: node --env-file=.env.local scripts/final-winner-sync.mjs --run --tender <64hex-id> --organization <uuid> --actor <uuid>');
}else{
 let pool;
 try{
  if(args.length!==7||args[0]!=='--run'||args[1]!=='--tender'||args[3]!=='--organization'||args[5]!=='--actor'||!process.env.DATABASE_URL)throw Error('INVALID_INPUT');
  const identitySecret=companyIdentitySecretFromEnvironment(process.env);
  pool=new Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:5000,statement_timeout:5000});
  const result=await syncFinalWinner({pool,identitySecret,serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,tenderId:args[2],principal:{organizationId:args[4],actorId:args[6]}});
  console.log(JSON.stringify(result));if(result.status!=='SUCCEEDED')process.exitCode=1;
 }catch{console.error('FINAL_WINNER_SYNC_FAILED');process.exitCode=1;}finally{await pool?.end();}
}
