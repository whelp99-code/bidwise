import pg from 'pg';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {QA_TARGET} from './lib/qa-workspace-guard.mjs';
import {rehearsePostgresRecovery} from './lib/postgres-recovery-drill.mjs';
import {populateContractLinkFixture} from '../tests/helpers/contract-link-fixture.mjs';
import {createPostgresContractLinkRepository} from '../src/server/db/postgres-contract-links.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
export async function seedRecoveryDrill(pool){
 const context=await populateContractLinkFixture(pool);context.command=context.approve();await createPostgresContractLinkRepository({pool}).execute({...context.target,command:context.command});context.sequences=[];
 for(const {relname}of(await pool.query("SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='S'")).rows){const name='public."'+relname.replaceAll('"','""')+'"';await pool.query('SELECT nextval($1::regclass)',[name]);const value=(await pool.query('SELECT nextval($1::regclass)::text value',[name])).rows[0].value;context.sequences.push({name,next:String(BigInt(value)+1n)});}
 return context;
}
export async function verifyRecoveryDrill(pool,context){
 const repo=createPostgresContractLinkRepository({pool}),value=await repo.get(context.target);assert.equal(value.effectiveStatus,'APPROVED');assert.equal(value.recorded.version,1);assert.equal(value.recorded.contractId,context.command.payload.contractId);assert.equal((await repo.execute({...context.target,command:context.command})).replayed,true);
 const viewer={...context.target,principal:{...context.principal,actorId:context.viewer}};assert.equal((await repo.get(viewer)).recorded.reason,null);await assert.rejects(repo.execute({...viewer,command:context.command}),{code:'FORBIDDEN'});
 for(const sql of ['UPDATE contract_link_revision SET version=version','DELETE FROM contract_link_revision','TRUNCATE contract_link_revision'])await assert.rejects(pool.query(sql));
 await createPostgresLiveRepository({pool}).migrate();
 for(const name of ['tender','contract','workflow_member','workflow_record','workflow_event','company_evidence','contract_link_revision','ingestion_checkpoint'])assert.ok((await pool.query(`SELECT count(*)::integer n FROM "${name}"`)).rows[0].n>0);
 for(const {name,next}of context.sequences)assert.equal((await pool.query('SELECT nextval($1::regclass)::text value',[name])).rows[0].value,next);
}
export function anchorCleanupFailure(error){
 const previous=error?.code==='RECOVERY_CLEANUP_FAILED'&&Array.isArray(error.recovery?.remaining)?error.recovery.remaining:[];
 const remaining=previous.filter(v=>typeof v==='string'&&(/^(bidwise_qa_[a-f0-9]{32}|connection|pool|private-files|anchor-connection)$/.test(v)));
 return {code:'RECOVERY_CLEANUP_FAILED',recovery:{remaining:[...new Set([...remaining,'anchor-connection'])]}};
}
export async function main(args=process.argv.slice(2),stdout=process.stdout,stderr=process.stderr){
 if(args.length===0){stdout.write('Usage: node scripts/rehearse-postgres-recovery.mjs --run (owned synthetic DBs only)\n');return 0;}
 if(args.length!==1||args[0]!=='--run'){stderr.write('RECOVERY_ARGUMENT_INVALID\n');return 1;}
 const pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});let report,error,poolFailed=false;pool.on('error',()=>{poolFailed=true;});
 try{report=await rehearsePostgresRecovery({anchorPool:pool,seed:seedRecoveryDrill,verifyRestored:verifyRecoveryDrill});}catch(e){error=e;}
 finally{try{await pool.end();}catch{error=anchorCleanupFailure(error);}}
 if(poolFailed&&!error)error={code:'RECOVERY_CONNECTION_FAILED'};
 if(error){stderr.write(/^RECOVERY_[A-Z_]+$/.test(error.code??'')?error.code+'\n':'RECOVERY_DRILL_FAILED\n');if(error.code==='RECOVERY_CLEANUP_FAILED')stderr.write(JSON.stringify(error.recovery)+'\n');return 1;}
 stdout.write(JSON.stringify(report,null,2)+'\n');return 0;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await main();
