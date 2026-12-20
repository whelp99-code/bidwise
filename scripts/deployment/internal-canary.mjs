import pg from 'pg';
import {syncPostgres} from '../../src/server/ingestion/postgres-sync.mjs';
const pool=new pg.Pool({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000});
try{
 const identity=(await pool.query("SELECT current_database() AS name,current_setting('port') AS port")).rows[0];
 if(identity.name!=='bidwise_internal'||identity.port!=='55439'||!process.env.DATA_GO_KR_SERVICE_KEY)throw Error('CANARY_CONFIG_INVALID');
 const contractOnly=process.argv[2]==='--contract-minute';
 if(process.argv.length>(contractOnly?3:2))throw Error('CANARY_CONFIG_INVALID');
 for(const operationId of contractOnly?['contract-service']:['tender-service','award-service','contract-service']){
  const result=await syncPostgres({pool,operationId,serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,window:{start:'202609090900',end:contractOnly?'202609090901':'202609090910'},rows:10,maxRequests:2,dailyLimit:6});
  console.log(JSON.stringify({operationId,status:result.status,code:result.code??null}));
  if(result.status!=='SUCCEEDED')process.exitCode=1;
 }
 const counts=(await pool.query('SELECT (SELECT count(*) FROM tender)::int AS tenders,(SELECT count(*) FROM award)::int AS awards,(SELECT count(*) FROM contract)::int AS contracts')).rows[0];console.log(JSON.stringify({counts}));
}catch{console.error('INTERNAL_CANARY_FAILED');process.exitCode=1;}finally{await pool.end();}
