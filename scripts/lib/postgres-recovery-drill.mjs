import pg from 'pg';
import {spawn} from 'node:child_process';
import {mkdtemp,open,readFile,lstat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {QA_TARGET,createDisposableQaDatabase} from './qa-workspace-guard.mjs';
class RecoveryError extends Error{constructor(code,details){super(code);this.code=code;if(details)this.recovery=details;}}
const fail=code=>{throw new RecoveryError(code);};
const hash=v=>createHash('sha256').update(v).digest('hex');
const digest=v=>hash(JSON.stringify(v));
const quote=v=>'"'+v.replaceAll('"','""')+'"';
const elapsed=start=>Math.round((performance.now()-start)*1000)/1000;
export function recoveryProcessEnvironment(env=process.env){
 const pathParts=[];
 if(typeof env.PG_BIN_DIR==='string'&&env.PG_BIN_DIR)pathParts.push(env.PG_BIN_DIR);
 pathParts.push(env.PATH??'/usr/bin:/bin');
 const child={PATH:pathParts.join(':'),LANG:'C',LC_ALL:'C',PGCONNECT_TIMEOUT:'5',PGOPTIONS:'-c statement_timeout=10000 -c lock_timeout=2000'};
 if(typeof env.PG_LIBRARY_DIR==='string'&&env.PG_LIBRARY_DIR)child.LD_LIBRARY_PATH=env.PG_LIBRARY_DIR;
 return child;
}
export async function runRecoveryCommand(binary,args,{timeoutMs=30000}={}){
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000)fail('RECOVERY_TOOL_CONFIG_INVALID');
 return new Promise((resolve,reject)=>{
  const child=spawn(binary,args,{shell:false,env:recoveryProcessEnvironment(),stdio:['ignore','pipe','pipe']});let stdout='',stderr=false,overflow=false,timedOut=false,killer;
  child.stdout.on('data',b=>{if(stdout.length+b.length>4096){overflow=true;child.kill('SIGTERM');}else stdout+=b.toString('utf8');});child.stderr.on('data',()=>{stderr=true;});
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');killer=setTimeout(()=>child.kill('SIGKILL'),500);},timeoutMs);
  child.on('error',()=>{clearTimeout(timer);clearTimeout(killer);reject(new RecoveryError('RECOVERY_TOOL_UNAVAILABLE'));});
  child.on('close',code=>{clearTimeout(timer);clearTimeout(killer);if(timedOut)reject(new RecoveryError('RECOVERY_TOOL_TIMEOUT'));else if(code!==0||overflow||stderr)reject(new RecoveryError('RECOVERY_TOOL_FAILED'));else resolve(stdout.trim());});
 });
}
const command=runRecoveryCommand;
const query=(client,text,values=[])=>client.query({text,values,query_timeout:5000});
async function manifest(client){
 const objects=(await query(client,"SELECT relname,relkind FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','f','S') ORDER BY relname")).rows;
 if(objects.length>200||objects.some(r=>!['r','S'].includes(r.relkind)))fail('RECOVERY_SCHEMA_UNSUPPORTED');
 const schemaQueries=[
  "SELECT c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) type,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) expression FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','S') AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum",
  "SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,k.conname",
  "SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY tablename,indexname",
  "SELECT c.relname,t.tgname,pg_get_triggerdef(t.oid) definition,t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal ORDER BY c.relname,t.tgname",
  "SELECT p.proname,pg_get_function_identity_arguments(p.oid) arguments,pg_get_functiondef(p.oid) definition FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY p.proname,arguments",
  "SELECT c.relname,s.seqstart,s.seqincrement,s.seqmax,s.seqmin,s.seqcache,s.seqcycle FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname"
 ];
 const schema=[];for(const sql of schemaQueries)schema.push((await query(client,sql)).rows);
 const tables=[],sequences=[];let bytes=0;
 for(const o of objects){
  if(o.relkind==='S'){const r=(await query(client,`SELECT last_value::text,is_called FROM public.${quote(o.relname)}`)).rows;sequences.push({name:o.relname,hash:digest(r)});continue;}
  const rows=(await query(client,`SELECT to_jsonb(t)::text AS value FROM public.${quote(o.relname)} t LIMIT 10001`)).rows.map(r=>r.value).sort();
  if(rows.length>10000)fail('RECOVERY_FIXTURE_TOO_LARGE');for(const row of rows){bytes+=Buffer.byteLength(row);if(bytes>16*1024*1024)fail('RECOVERY_FIXTURE_TOO_LARGE');}
  tables.push({name:o.relname,count:rows.length,hash:digest(rows)});
 }
 return {schemaHash:digest(schema),tables,sequences};
}
async function archiveHash(file){const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o777)!==0o600||s.size<1||s.size>32*1024*1024)fail('RECOVERY_ARCHIVE_INVALID');return hash(await readFile(file));}
// Developer-only drill: both source and restore target are minted here. There is
// deliberately no input for an existing database, connection URL or dump file.
export async function rehearsePostgresRecovery({anchorPool,seed,verifyRestored,afterBackup}={}){
 if(anchorPool?.options?.host!==QA_TARGET.host||String(anchorPool?.options?.port)!==QA_TARGET.port||anchorPool?.options?.database!==QA_TARGET.database||typeof seed!=='function'||typeof verifyRestored!=='function'||afterBackup!==undefined&&typeof afterBackup!=='function')fail('RECOVERY_TARGET_INVALID');
 const owned=[],pools=[];let snapshotClient,root,result,error,phase='setup',poolFailed=false;const start=performance.now();
 const poolError=()=>{poolFailed=true;},healthy=()=>{if(poolFailed)fail('RECOVERY_CONNECTION_FAILED');};anchorPool.on('error',poolError);
 const mint=async()=>{try{const o=await createDisposableQaDatabase(anchorPool);owned.push(o);return o;}catch(e){const r=e?.recovery;if(e?.message==='QA_DATABASE_CLEANUP_FAILED'&&r?.created===true&&typeof r.database==='string'&&/^bidwise_qa_[a-f0-9]{32}$/.test(r.database))throw new RecoveryError('RECOVERY_CLEANUP_FAILED',{remaining:[r.database]});throw e;}};
 try{
  const dumpVersion=await command('pg_dump',['--version']),restoreVersion=await command('pg_restore',['--version']);
  const server=(await query(anchorPool,'SHOW server_version_num')).rows[0]?.server_version_num;
  if(!/^\d{6}$/.test(server)||![dumpVersion,restoreVersion].every(v=>Number(v.match(/PostgreSQL\) (\d+)\./)?.[1])===Math.floor(Number(server)/10000)))fail('RECOVERY_TOOL_VERSION_MISMATCH');
  healthy();const source=await mint(),target=await mint();
  const connect=name=>{const p=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:name,connectionTimeoutMillis:3000,idleTimeoutMillis:1000,max:3});p.on('error',poolError);pools.push(p);return p;};
  const sourcePool=connect(source.name),targetPool=connect(target.name),context=await seed(sourcePool);
  root=await mkdtemp(path.join(tmpdir(),'bidwise-recovery-'));const archivePath=path.join(root,'source.dump'),file=await open(archivePath,'wx',0o600);await file.close();
  healthy();snapshotClient=await sourcePool.connect();snapshotClient.on('error',poolError);await query(snapshotClient,'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await query(snapshotClient,"SET LOCAL timezone='UTC'");await query(snapshotClient,"SET LOCAL idle_in_transaction_session_timeout='60s'");
  const snap=(await query(snapshotClient,'SELECT pg_export_snapshot() snapshot,clock_timestamp() at')).rows[0];
  if(typeof snap.snapshot!=='string'||!/^[A-F0-9-]+$/.test(snap.snapshot)||!(snap.at instanceof Date))fail('RECOVERY_SNAPSHOT_INVALID');
  const before=await manifest(snapshotClient);phase='backup';let clock=performance.now();
  const connection=name=>['--host='+QA_TARGET.host,'--port='+QA_TARGET.port,'--dbname='+name,'--no-password'];
  await command('pg_dump',[...connection(source.name),'--format=custom','--snapshot='+snap.snapshot,'--file='+archivePath,'--no-privileges']);healthy();const backupMs=elapsed(clock),archiveChecksum=await archiveHash(archivePath);
  await query(snapshotClient,'COMMIT');snapshotClient.removeListener('error',poolError);snapshotClient.release();snapshotClient=null;
  await afterBackup?.({archivePath,sourcePool,context});healthy();if(await archiveHash(archivePath)!==archiveChecksum)fail('RECOVERY_ARCHIVE_INVALID');
  if((await query(targetPool,"SELECT count(*)::integer n FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','S','v','m','p','f')")).rows[0].n!==0)fail('RECOVERY_TARGET_NOT_EMPTY');
  phase='restore';clock=performance.now();await command('pg_restore',[...connection(target.name),'--single-transaction','--exit-on-error','--no-owner','--no-privileges',archivePath]);healthy();const restoreMs=elapsed(clock);
  phase='verification';clock=performance.now();const c=await targetPool.connect();let restored;
  c.on('error',poolError);try{await query(c,'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await query(c,"SET LOCAL timezone='UTC'");restored=await manifest(c);await query(c,'COMMIT');}finally{try{await query(c,'ROLLBACK');}finally{c.removeListener('error',poolError);c.release();}}
  if(digest(before)!==digest(restored))fail('RECOVERY_MANIFEST_MISMATCH');await verifyRestored(targetPool,context);healthy();const verificationMs=elapsed(clock);
  result={status:'PASS_BOUNDED_SYNTHETIC',productionReady:false,productionRto:'UNKNOWN',productionRpo:'UNKNOWN',fullRecovery:'UNKNOWN',sourceClass:'SYNTHETIC_ONLY',snapshotAt:snap.at.toISOString(),completedAt:new Date().toISOString(),tools:{serverVersion:Number(server),pgDump:dumpVersion,pgRestore:restoreVersion},archiveHash:archiveChecksum,...before,manifestsMatch:true,productChecks:'PASS',timings:{backupMs,restoreMs,verificationMs,drillMs:elapsed(start)},limitations:['No production size or service cutover measured','No production backup age/RPO schedule tested','Cluster roles, database ACL and secrets not recovered','Native documents and object storage not recovered','Sequence values are compared in a quiescent synthetic fixture, not an atomic concurrent sequence snapshot']};
 }catch(e){error=e instanceof RecoveryError?e:new RecoveryError(phase==='verification'?'RECOVERY_VERIFICATION_FAILED':'RECOVERY_DRILL_FAILED');}
 finally{
  const cleanup=error?.code==='RECOVERY_CLEANUP_FAILED'?[...error.recovery.remaining]:[];
  if(snapshotClient){try{await query(snapshotClient,'ROLLBACK');snapshotClient.removeListener('error',poolError);snapshotClient.release();}catch{try{snapshotClient.removeListener('error',poolError);snapshotClient.release(Error('discard recovery client'));}catch{}cleanup.push('connection');}}
  for(const p of pools.reverse())try{await p.end();}catch{cleanup.push('pool');}
  for(const o of owned.reverse())try{await o.drop();}catch{cleanup.push(o.name);}
  if(root)try{await rm(root,{recursive:true,force:true});}catch{cleanup.push('private-files');}
  anchorPool.removeListener('error',poolError);if(poolFailed&&!error)error=new RecoveryError('RECOVERY_CONNECTION_FAILED');if(cleanup.length)error=new RecoveryError('RECOVERY_CLEANUP_FAILED',{remaining:[...new Set(cleanup)]});
 }
 if(error)throw error;result.cleanup='PASS';return result;
}
