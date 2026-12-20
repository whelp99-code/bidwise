import pg from 'pg';
import {pathToFileURL} from 'node:url';
import {assertOwnedWorkspaceEnvironment,createOwnedWorkspaceDatabase} from '../../tests/helpers/owned-workspace-database.mjs';
import {verifyInternalRecovery,safeInternalRecoveryError} from './internal-recovery-core.mjs';

const root='/home/exampleuser/example/projects/bidwise-internal';
const config=Object.freeze({host:root+'/socket',port:55439,database:'bidwise_internal',user:'exampleuser',max:1,connectionTimeoutMillis:5000,application_name:'internal-recovery-readonly'});
// Operator verification command, not a production backup scheduler. Reuses the
// explicit owned-test capability; never accepts an existing restore target.
export async function runInternalRecovery(){
 const env={...process.env,INTERNAL_WORKSPACE_HTTP_QA:'1'};assertOwnedWorkspaceEnvironment(env);
 const source=new pg.Pool(config);let result,error,poolFailed=false;source.on('error',()=>{poolFailed=true;});
 try{result=await verifyInternalRecovery({sourcePool:source,sourceTarget:config,createTarget:()=>createOwnedWorkspaceDatabase({env,poolMax:1}),backupRoot:root+'/backups'});}catch(e){error=e;}
 finally{try{await source.end();}catch{error={code:'INTERNAL_RECOVERY_SOURCE_CLEANUP_UNCONFIRMED'};}}
 if(poolFailed&&!error)error={code:'INTERNAL_RECOVERY_CONNECTION_FAILED'};if(error)throw error;return result;
}
export async function main(args=process.argv.slice(2),stdout=process.stdout,stderr=process.stderr,run=runInternalRecovery){
 if(args.length===0){stdout.write('Usage: node scripts/deployment/internal-recovery.mjs --verify-internal\n');return 0;}
 if(args.length!==1||args[0]!=='--verify-internal'){stderr.write(JSON.stringify({status:'FAILED',code:'EXPLICIT_INTERNAL_TARGET_REQUIRED'})+'\n');return 1;}
 try{stdout.write(JSON.stringify(await run())+'\n');return 0;}catch(error){stderr.write(JSON.stringify(safeInternalRecoveryError(error))+'\n');return 1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)process.exitCode=await main();
