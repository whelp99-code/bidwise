import {spawn} from 'node:child_process';
import {mkdtemp,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {preparePrivateBackupDirectory,reservePrivateBackupFile} from './private-backup-file.mjs';

const binaryRoot='/home/exampleuser/.local/pg-bootstrap/extract16/usr/lib/postgresql/16/bin/';
const libraryRoot='/home/exampleuser/.local/pg-bootstrap/extract16/usr/lib/x86_64-linux-gnu';
const ownedName=/^bidwise_workspace_qa_[a-f0-9]{32}$/;
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail=code=>{throw Object.assign(Error(code),{code});};
const elapsed=start=>Math.round((performance.now()-start)*1000)/1000;
export const RECOVERY_LIMITS=Object.freeze({tables:200,rows:500000,bytes:512*1024*1024,batch:500,batchBytes:8*1024*1024,rowBytes:8*1024*1024,archiveBytes:512*1024*1024,betweenStepsMs:180000});

export function internalRecoveryEnvironment(){
 return {PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C',LD_LIBRARY_PATH:libraryRoot,PGCONNECT_TIMEOUT:'5',PGOPTIONS:'-c jit=off -c timezone=UTC -c statement_timeout=60000 -c lock_timeout=2000'};
}

// A timeout becomes terminal only after the child closes. Never return raw stderr.
export function runInternalRecoveryCommand(binary,args,{timeoutMs=60000,spawnImpl=spawn}={}){
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>60000)fail('INTERNAL_RECOVERY_TOOL_CONFIG_INVALID');
 return new Promise((resolve,reject)=>{
  const child=spawnImpl(binary,args,{shell:false,env:internalRecoveryEnvironment(),stdio:['ignore','pipe','pipe']});
  let stdout='',stderr=false,overflow=false,timedOut=false,unavailable=false,killer;
  const stop=()=>{child.kill('SIGTERM');killer??=setTimeout(()=>child.kill('SIGKILL'),500);};
  child.stdout.on('data',b=>{if(Buffer.byteLength(stdout)+b.length>4096){overflow=true;stop();}else stdout+=b.toString('utf8');});
  child.stderr.on('data',()=>{stderr=true;});
  const timer=setTimeout(()=>{timedOut=true;stop();},timeoutMs);
  child.on('error',()=>{unavailable=true;});
  child.on('close',code=>{clearTimeout(timer);clearTimeout(killer);const error=unavailable?'INTERNAL_RECOVERY_TOOL_UNAVAILABLE':timedOut?'INTERNAL_RECOVERY_TOOL_TIMEOUT':code!==0||overflow||stderr?'INTERNAL_RECOVERY_TOOL_FAILED':null;if(error)reject(Object.assign(Error(error),{code:error}));else resolve(stdout.trim());});
 });
}

const schemaQueries=[
 "SELECT c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) type,a.attnotnull,a.attidentity,a.attgenerated,a.attcollation::regcollation::text collation,pg_get_expr(d.adbin,d.adrelid) expression FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','S') AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum",
 "SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,k.conname",
 "SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY tablename,indexname",
 "SELECT c.relname,t.tgname,pg_get_triggerdef(t.oid) definition,t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal ORDER BY c.relname,t.tgname",
 "SELECT p.proname,pg_get_function_identity_arguments(p.oid) arguments,pg_get_functiondef(p.oid) definition FROM pg_proc p WHERE p.pronamespace='public'::regnamespace ORDER BY p.proname,arguments",
 "SELECT c.relname,s.seqstart,s.seqincrement,s.seqmax,s.seqmin,s.seqcache,s.seqcycle FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname",
 "SELECT relname,relpersistence,relrowsecurity,relforcerowsecurity,relreplident,reloptions FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname",
 "SELECT tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='public' ORDER BY tablename,policyname",
 "SELECT s.relname sequence_name,t.relname owned_relation,a.attname owned_column,d.deptype FROM pg_depend d JOIN pg_class s ON s.oid=d.objid JOIN pg_class t ON t.oid=d.refobjid LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid WHERE d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass AND s.relnamespace='public'::regnamespace AND s.relkind='S' AND d.deptype IN ('a','i') ORDER BY s.relname,t.relname,a.attname,d.deptype"
];
async function sequences(client,names){
 const out=[];for(const name of names){const values=(await client.query('SELECT last_value::text,is_called FROM public.'+quote(name))).rows;out.push({name,hash:digest(values)});}return out;
}

// Caller owns the RR transaction. Only aggregate hashes/counts leave this scan.
export async function internalRecoveryManifest(client,{check=()=>{},limits=RECOVERY_LIMITS}={}){
 const objects=(await client.query("SELECT relname,relkind FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','f','S') ORDER BY relname")).rows;
 if(!objects.length||objects.length>limits.tables||objects.some(r=>!['r','S'].includes(r.relkind)||typeof r.relname!=='string'))fail('INTERNAL_RECOVERY_SCHEMA_UNSUPPORTED');
 const schema=[];for(const sql of schemaQueries){check();schema.push((await client.query(sql)).rows);}
 const tables=[];let rowCount=0,bytes=0;
 for(const {relname,relkind}of objects){
  if(relkind==='S')continue;
  check();const size=(await client.query('SELECT count(*)::text count,coalesce(max(octet_length(to_jsonb(t)::text)),0)::text max_bytes,coalesce(sum(octet_length(to_jsonb(t)::text)),0)::text total_bytes FROM public.'+quote(relname)+' t')).rows[0];
  if(!size||!['count','max_bytes','total_bytes'].every(k=>/^\d+$/.test(size[k])&&Number.isSafeInteger(Number(size[k]))))fail('INTERNAL_RECOVERY_SCAN_INVALID');
  const expected=Number(size.count),maxBytes=Number(size.max_bytes),totalBytes=Number(size.total_bytes);
  if(expected+rowCount>limits.rows||maxBytes>limits.rowBytes||totalBytes+bytes>limits.bytes)fail('INTERNAL_RECOVERY_SCAN_LIMIT');
  const batch=Math.min(limits.batch,Math.max(1,Math.floor(limits.batchBytes/Math.max(1,maxBytes))));
  await client.query('DECLARE recovery_rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS value FROM public.'+quote(relname)+' t ORDER BY (to_jsonb(t)::text) COLLATE "C"');
  const hash=createHash('sha256'),bytesBefore=bytes;let count=0;
  try{for(;;){check();const rows=(await client.query('FETCH FORWARD '+batch+' FROM recovery_rows')).rows;
   if(rows.length>batch)fail('INTERNAL_RECOVERY_SCAN_INVALID');if(!rows.length)break;
   for(const {value}of rows){if(typeof value!=='string')fail('INTERNAL_RECOVERY_SCAN_INVALID');const n=Buffer.byteLength(value);bytes+=n;rowCount++;count++;if(n>limits.rowBytes||bytes>limits.bytes||rowCount>limits.rows)fail('INTERNAL_RECOVERY_SCAN_LIMIT');if(n>maxBytes)fail('INTERNAL_RECOVERY_SCAN_INVALID');hash.update(String(n)+':').update(value);}
  }}finally{await client.query('CLOSE recovery_rows');}
  if(count!==expected||bytes-bytesBefore!==totalBytes)fail('INTERNAL_RECOVERY_SCAN_INVALID');tables.push({name:relname,count,hash:hash.digest('hex')});
 }
 return {schemaHash:digest(schema),tables,sequences:await sequences(client,objects.filter(o=>o.relkind==='S').map(o=>o.relname)),rowCount,bytes};
}

async function archiveIdentity(file){
 const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const stat=await handle.stat();if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600||stat.nlink!==1||stat.size<1||stat.size>RECOVERY_LIMITS.archiveBytes)fail('INTERNAL_RECOVERY_ARCHIVE_INVALID');
  const hash=createHash('sha256');for await(const chunk of handle.createReadStream({autoClose:false}))hash.update(chunk);
  return {sha256:hash.digest('hex'),bytes:stat.size,dev:stat.dev,ino:stat.ino};
 }finally{await handle.close();}
}

async function begin(pool,expected){
 const client=await pool.connect();
 try{await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await client.query("SET LOCAL statement_timeout='10s'");await client.query("SET LOCAL lock_timeout='2s'");await client.query("SET LOCAL idle_in_transaction_session_timeout='90s'");await client.query("SET LOCAL timezone='UTC'");
  const rows=(await client.query("SELECT current_database() database,current_user db_user,current_setting('port') port,current_setting('jit') jit,current_setting('transaction_read_only') read_only,current_setting('server_version_num') version")).rows;
  if(rows.length!==1||rows[0].database!==expected.database||rows[0].port!==String(expected.port)||rows[0].db_user!==expected.user||rows[0].jit!=='off'||rows[0].read_only!=='on'||!/^160\d{3}$/.test(rows[0].version))fail('INTERNAL_RECOVERY_TARGET_INVALID');
  return {client,version:Number(rows[0].version)};
 }catch(e){try{await client.query('ROLLBACK');client.release();}catch{client.release(Error('discard recovery client'));}throw e;}
}

export function safeInternalRecoveryError(error){
 const candidate=ownedName.test(error?.candidateDatabase??'')?error.candidateDatabase:null;
 const uncertainCreation=candidate&&/^OWNED_WORKSPACE_(SETUP_FAILED|CLEANUP_UNCONFIRMED)$/.test(error?.message??'');
 const code=uncertainCreation?'INTERNAL_RECOVERY_TARGET_CREATION_UNCONFIRMED':/^INTERNAL_RECOVERY_[A-Z_]+$/.test(error?.code??'')?error.code:'INTERNAL_RECOVERY_FAILED';
 const name=error?.ownedDatabase;
 return {status:'FAILED',code,...(ownedName.test(name??'')?{ownedRestoreDatabase:name}:{}),...(uncertainCreation?{candidateRestoreDatabase:candidate,creationAndCleanup:'UNCONFIRMED_MANUAL_INSPECTION_REQUIRED'}:{}),fullRecovery:'UNKNOWN'};
}

// Trusted operator/test API only. CLI never accepts a database, archive or hook.
export async function verifyInternalRecovery({sourcePool,sourceTarget,createTarget,backupRoot,command=runInternalRecoveryCommand,afterSnapshot,afterBackup,verifyRestored}={}){
 let snapshotClient,target,restoreClient,result,error,backup,failedConnection=false;const start=performance.now();
 const onError=()=>{failedConnection=true;};const watched=[];
 const watch=value=>{value?.on?.('error',onError);watched.push(value);};
 const check=()=>{if(failedConnection)fail('INTERNAL_RECOVERY_CONNECTION_FAILED');if(performance.now()-start>RECOVERY_LIMITS.betweenStepsMs)fail('INTERNAL_RECOVERY_TIME_LIMIT');};
 const connectArgs=t=>['--host='+t.host,'--port='+t.port,'--username='+t.user,'--dbname='+t.database,'--no-password'];
 watch(sourcePool);
 try{
  if(!sourcePool||typeof createTarget!=='function'||typeof backupRoot!=='string'||!sourceTarget||sourceTarget.host!=='/home/exampleuser/example/projects/bidwise-internal/socket'||sourceTarget.port!==55439||sourceTarget.user!=='exampleuser'||!(sourceTarget.database==='bidwise_internal'||ownedName.test(sourceTarget.database)))fail('INTERNAL_RECOVERY_INPUT_INVALID');
  const begun=await begin(sourcePool,sourceTarget);snapshotClient=begun.client;watch(snapshotClient);
  const tools={pgDump:await command(binaryRoot+'pg_dump',['--version']),pgRestore:await command(binaryRoot+'pg_restore',['--version']),serverVersion:begun.version};
  if(![tools.pgDump,tools.pgRestore].every(v=>/^pg_(dump|restore) \(PostgreSQL\) 16\./.test(v)))fail('INTERNAL_RECOVERY_VERSION_MISMATCH');
  const snap=(await snapshotClient.query('SELECT pg_export_snapshot() snapshot,transaction_timestamp() at')).rows[0];
  if(!snap||!/^[0-9A-F-]+$/.test(snap.snapshot)||!(snap.at instanceof Date))fail('INTERNAL_RECOVERY_SNAPSHOT_INVALID');
  const before=await internalRecoveryManifest(snapshotClient,{check});
  await afterSnapshot?.();check();
  await preparePrivateBackupDirectory(backupRoot);const dir=await mkdtemp(join(backupRoot,'snapshot-'));backup=join(dir,'snapshot.dump');await reservePrivateBackupFile(backup);
  let clock=performance.now();await command(binaryRoot+'pg_dump',[...connectArgs(sourceTarget),'--format=custom','--snapshot='+snap.snapshot,'--file='+backup,'--no-privileges']);check();const backupMs=elapsed(clock),archive=await archiveIdentity(backup);
  // Sequence values are not MVCC: refuse concurrent change rather than claim
  // they share the exported row snapshot. A quiet interval is still not PITR.
  if(digest(await sequences(snapshotClient,before.sequences.map(s=>s.name)))!==digest(before.sequences))fail('INTERNAL_RECOVERY_SEQUENCE_CHANGED');
  await snapshotClient.query('COMMIT');snapshotClient.release();snapshotClient=null;
  await afterBackup?.({backup});check();if(digest(await archiveIdentity(backup))!==digest(archive))fail('INTERNAL_RECOVERY_ARCHIVE_CHANGED');
  target=await createTarget();watch(target?.pool);
  if(!target?.target||!ownedName.test(target.target.database)||target.target.database===sourceTarget.database||target.target.host!==sourceTarget.host||target.target.port!==55439||target.target.user!=='exampleuser'||typeof target.dispose!=='function')fail('INTERNAL_RECOVERY_RESTORE_TARGET_INVALID');
  restoreClient=(await begin(target.pool,target.target)).client;watch(restoreClient);
  const n=(await restoreClient.query("SELECT count(*)::int n FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','S','v','m','f')")).rows[0]?.n;if(n!==0)fail('INTERNAL_RECOVERY_RESTORE_NOT_EMPTY');
  await restoreClient.query('COMMIT');restoreClient.release();restoreClient=null;
  clock=performance.now();await command(binaryRoot+'pg_restore',[...connectArgs(target.target),'--single-transaction','--exit-on-error','--no-owner','--no-privileges',backup]);check();const restoreMs=elapsed(clock);
  clock=performance.now();restoreClient=(await begin(target.pool,target.target)).client;watch(restoreClient);const restored=await internalRecoveryManifest(restoreClient,{check});await restoreClient.query('COMMIT');restoreClient.release();restoreClient=null;
  if(digest(before)!==digest(restored))fail('INTERNAL_RECOVERY_MANIFEST_MISMATCH');
  await verifyRestored?.(target.pool);check();
  result={status:'VERIFIED_SNAPSHOT_RESTORE',scope:'PUBLIC_SCHEMA_ROWS_SEQUENCES',sourceClass:sourceTarget.database==='bidwise_internal'?'INTERNAL_LIVE_DATABASE':'OWNED_SYNTHETIC',snapshotAt:snap.at.toISOString(),completedAt:new Date().toISOString(),tools,manifest:before,archive:{path:backup,sha256:archive.sha256,bytes:archive.bytes},timings:{backupMs,restoreMs,verificationMs:elapsed(clock),totalMs:elapsed(start)},limits:RECOVERY_LIMITS,runtime:{jit:'off',sourceSettingsChanged:false,targetSettings:'Owned fixture explicitly sets jit=off; not restored from dump'},rtoRpo:'NOT_VERIFIED',fullRecovery:'UNKNOWN',limitations:['No source cutover, periodic backup, off-host encryption or actual RTO/RPO acceptance','Native documents, database/role ACL, cluster roles and external secrets not recovered','Concurrent sequence changes fail closed; sequence atomicity under hostile resets/DDL not guaranteed','Trusted same-UID directories, source superuser and isolated operator; owned-name/OID cleanup cannot prevent privileged rename races','180s limit is checked between steps, not a preemptive whole-operation deadline']};
 }catch(e){error=e;}
 finally{
  let cleanup=false;
  for(const c of [restoreClient,snapshotClient])if(c){try{await c.query('ROLLBACK');c.release();}catch{try{c.release(Error('discard recovery client'));}catch{}cleanup=true;}}
  try{await target?.dispose();}catch{cleanup=true;}
  for(const value of watched)value?.removeListener?.('error',onError);
  if(cleanup)error=Object.assign(Error('INTERNAL_RECOVERY_CLEANUP_UNCONFIRMED'),{code:'INTERNAL_RECOVERY_CLEANUP_UNCONFIRMED',ownedDatabase:target?.target?.database});
  if(failedConnection&&!error)error=Object.assign(Error('INTERNAL_RECOVERY_CONNECTION_FAILED'),{code:'INTERNAL_RECOVERY_CONNECTION_FAILED'});
 }
 if(error){if(error?.ownedDatabase&&!ownedName.test(error.ownedDatabase))delete error.ownedDatabase;throw error;}result.cleanup='VERIFIED_OWNED_TARGET_REMOVED';return result;
}
