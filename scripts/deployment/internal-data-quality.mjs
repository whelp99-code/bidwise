import pg from 'pg';
import {auditStoredData} from './stored-data-quality.mjs';

// Fixed read-only internal target. No credentials, user records, raw data,
// procurement IDs or source URLs are written to stdout.
let pool;
try{
 if(process.argv.slice(2).join(' ')!=='--run'||process.env.INTERNAL_DATA_QUALITY_QA!=='1')throw Error('QUALITY_OPT_IN_REQUIRED');
 for(const [name,value]of Object.entries(process.env))if(value&&(/^PG/.test(name)||/(?:^|_)DATABASE_URL$/.test(name)||['DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'].includes(name)))throw Error('QUALITY_AMBIENT_CONFIG_REJECTED');
 pool=new pg.Pool({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',user:'exampleuser',max:1,connectionTimeoutMillis:5000,application_name:'bidwise-readonly-quality'});
 console.log(JSON.stringify(await auditStoredData(pool)));
}catch(error){const code=['QUALITY_OPT_IN_REQUIRED','QUALITY_AMBIENT_CONFIG_REJECTED','QUALITY_TARGET_REJECTED','QUALITY_LIMIT_EXCEEDED','QUALITY_BYTES_LIMIT_EXCEEDED','QUALITY_TIME_LIMIT_EXCEEDED'].includes(error.message)?error.message:'QUALITY_AUDIT_FAILED';console.error(JSON.stringify({status:'FAILED',code}));process.exitCode=1;}
finally{await pool?.end();}
