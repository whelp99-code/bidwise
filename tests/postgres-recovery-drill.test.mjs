import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {appendFile,lstat} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {QA_TARGET} from '../scripts/lib/qa-workspace-guard.mjs';
import {rehearsePostgresRecovery,recoveryProcessEnvironment,runRecoveryCommand} from '../scripts/lib/postgres-recovery-drill.mjs';
import {seedRecoveryDrill,verifyRecoveryDrill,anchorCleanupFailure,main} from '../scripts/rehearse-postgres-recovery.mjs';
const enabled=process.env.RECOVERY_PG_TEST==='1';
test('CLI help and invalid arguments do not run; combined cleanup preserves bounded identities',async()=>{
 let out='',err='';const stdout={write:v=>{out+=v;}},stderr={write:v=>{err+=v;}};
 assert.equal(await main([],stdout,stderr),0);assert.match(out,/Usage:/);assert.equal(err,'');
 for(const args of [['--unknown'],['--run','extra']]){out='';err='';assert.equal(await main(args,stdout,stderr),1);assert.equal(out,'');assert.equal(err,'RECOVERY_ARGUMENT_INVALID\n');}
 const name='bidwise_qa_'+'a'.repeat(32);const combined=anchorCleanupFailure({code:'RECOVERY_CLEANUP_FAILED',recovery:{remaining:[name,'pool',name,'PRIVATE_DATA','anchor-connection']}});
 assert.deepEqual(combined,{code:'RECOVERY_CLEANUP_FAILED',recovery:{remaining:[name,'pool','anchor-connection']}});assert.ok(!JSON.stringify(combined).includes('PRIVATE'));
 assert.deepEqual(anchorCleanupFailure(Error('PRIVATE')).recovery.remaining,['anchor-connection']);
});
async function anchor(t){const p=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});t.after(()=>p.end());return p;}
test('invalid anchor is rejected before seed or process; child environment excludes inherited PostgreSQL credentials',async()=>{
 let called=0;await assert.rejects(rehearsePostgresRecovery({anchorPool:{options:{host:'remote.invalid'},query:()=>{called++;}},seed:()=>{called++;},verifyRestored:()=>{called++;}}),{code:'RECOVERY_TARGET_INVALID'});assert.equal(called,0);
 const env=recoveryProcessEnvironment({PATH:'/bin',PGHOST:'remote',PGPASSWORD:'private',PGSERVICE:'production',PGOPTIONS:'-c evil=1',DATABASE_URL:'private'});assert.equal(env.PATH,'/bin');for(const k of ['PGHOST','PGPASSWORD','PGSERVICE','DATABASE_URL'])assert.ok(!Object.hasOwn(env,k));assert.ok(!JSON.stringify(env).includes('private'));assert.ok(!env.PGOPTIONS.includes('evil'));
});
test('creation succeeded but grant and drop failed: preserve only this minted database identity',async()=>{
 const pool=new EventEmitter();pool.options={...QA_TARGET};let minted;
 pool.query=async input=>{const sql=typeof input==='string'?input:input.text;if(sql==='SHOW server_version_num')return {rows:[{server_version_num:process.env.PG_BIN_DIR?'160023':'140023'}]};if(sql.startsWith('SELECT current_database'))return {rows:[{database:QA_TARGET.database,port:QA_TARGET.port}]};if(sql.startsWith('CREATE DATABASE')){minted=sql.match(/"(bidwise_qa_[a-f0-9]{32})"/)[1];return {};}throw Error('PRIVATE DRIVER CREDENTIAL');};
 await assert.rejects(rehearsePostgresRecovery({anchorPool:pool,seed:()=>assert.fail('seed not allowed'),verifyRestored:()=>{}}),e=>{assert.equal(e.code,'RECOVERY_CLEANUP_FAILED');assert.deepEqual(e.recovery.remaining,[minted]);assert.ok(!JSON.stringify(e).includes('PRIVATE'));return true;});assert.equal(pool.listenerCount('error'),0);
});
test('child failure is sanitized and an uncooperative timed out child is reaped before return',async()=>{
 await assert.rejects(runRecoveryCommand(process.execPath,['-e','process.stderr.write("PRIVATE_DATA");process.exit(1)']),{code:'RECOVERY_TOOL_FAILED'});
 const start=performance.now();await assert.rejects(runRecoveryCommand(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{timeoutMs:250}),{code:'RECOVERY_TOOL_TIMEOUT'});assert.ok(performance.now()-start>=250);assert.ok(performance.now()-start<5000);
});
test('owned PostgreSQL full current schema restores rows, cursors, audit and role behavior from exported snapshot',{skip:!enabled,timeout:60000},async t=>{
 const p=await anchor(t);let paths=[],original=false;
 const report=await rehearsePostgresRecovery({anchorPool:p,seed:seedRecoveryDrill,afterBackup:async({archivePath,sourcePool,context})=>{
  paths.push(archivePath);assert.equal((await lstat(archivePath)).mode&0o777,0o600);
  await sourcePool.query('UPDATE workflow_record SET state=jsonb_set(state,\'{favorite}\',\'true\') WHERE organization_id=$1',[context.principal.organizationId]);
 },verifyRestored:async(pool,context)=>{await verifyRecoveryDrill(pool,context);original=(await pool.query('SELECT state FROM workflow_record')).rows[0].state.favorite===false;}});
 assert.equal(report.status,'PASS_BOUNDED_SYNTHETIC');assert.equal(report.productionReady,false);assert.equal(report.productionRto,'UNKNOWN');assert.equal(report.productionRpo,'UNKNOWN');assert.equal(report.fullRecovery,'UNKNOWN');assert.equal(report.cleanup,'PASS');assert.equal(report.manifestsMatch,true);assert.equal(original,true);
 for(const name of ['tender','contract','workflow_member','workflow_record','workflow_event','company_evidence','contract_link_revision','ingestion_checkpoint'])assert.ok(report.tables.find(t=>t.name===name)?.count>0,name);
 assert.ok(report.schemaHash.match(/^[a-f0-9]{64}$/));assert.ok(report.timings.restoreMs>=0);assert.equal(report.productChecks,'PASS');assert.ok(!JSON.stringify(report).includes('Synthetic internal confirmation'));for(const path of paths)await assert.rejects(lstat(path),{code:'ENOENT'});
});
test('corrupt archive and post-restore product failure never return success and owned artifacts are removed',{skip:!enabled,timeout:60000},async t=>{
 const p=await anchor(t);let archive;
 await assert.rejects(rehearsePostgresRecovery({anchorPool:p,seed:seedRecoveryDrill,verifyRestored:verifyRecoveryDrill,afterBackup:async({archivePath})=>{archive=archivePath;await appendFile(archivePath,'SYNTHETIC_CORRUPTION');}}),{code:'RECOVERY_ARCHIVE_INVALID'});await assert.rejects(lstat(archive),{code:'ENOENT'});
 await assert.rejects(rehearsePostgresRecovery({anchorPool:p,seed:seedRecoveryDrill,verifyRestored:()=>{throw Error('private details must not leak');}}),{code:'RECOVERY_VERIFICATION_FAILED'});
 await assert.rejects(rehearsePostgresRecovery({anchorPool:p,seed:seedRecoveryDrill,verifyRestored:verifyRecoveryDrill,afterBackup:async({archivePath,sourcePool})=>{archive=archivePath;sourcePool.emit('error',Error('PRIVATE IDLE CLIENT FAILURE'));}}),{code:'RECOVERY_CONNECTION_FAILED'});await assert.rejects(lstat(archive),{code:'ENOENT'});
});
