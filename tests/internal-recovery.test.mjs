import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,writeFile,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {internalRecoveryManifest,RECOVERY_LIMITS,internalRecoveryEnvironment,runInternalRecoveryCommand,verifyInternalRecovery,safeInternalRecoveryError} from '../scripts/deployment/internal-recovery-core.mjs';
import {main} from '../scripts/deployment/internal-recovery.mjs';

const config={host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,user:'exampleuser',database:'bidwise_internal'};
const name='bidwise_workspace_qa_'+'a'.repeat(32);
async function directory(t){const dir=await mkdtemp(join(tmpdir(),'recovery-unit-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}
function client({database=config.database,value='{"value":"synthetic"}',kind='r',version='160014',jit='off',empty=false,sequence=false}={}){
 const c=new EventEmitter();let fetched=false;c.calls=[];c.released=0;
 c.query=async sql=>{c.calls.push(sql);
  if(sql.startsWith('SELECT current_database'))return {rows:[{database,db_user:'exampleuser',port:'55439',jit,read_only:'on',version}]};
  if(sql.startsWith('SELECT pg_export_snapshot'))return {rows:[{snapshot:'00000001-00000002-1',at:new Date('2026-09-12T00:00:00Z')}]};
  if(sql.startsWith('SELECT count(*)::text'))return {rows:[{count:'1',max_bytes:String(Buffer.byteLength(value)),total_bytes:String(Buffer.byteLength(value))}]};
  if(sql.startsWith('SELECT count(*)'))return {rows:[{n:empty?0:1}]};
  if(sql.startsWith('SELECT relname,relkind'))return {rows:[{relname:'sample',relkind:kind},...(sequence?[{relname:'sample_seq',relkind:'S'}]:[])]};
  if(sql.startsWith('DECLARE')){fetched=false;return {rows:[]};}
  if(sql.startsWith('FETCH')){if(fetched)return {rows:[]};fetched=true;return {rows:[{value}]};}
  if(sql.startsWith('SELECT last_value'))return {rows:[{last_value:'1',is_called:true}]};
  return {rows:[]};
 };c.release=()=>{c.released++;};return c;
}
function pool(c){const p=new EventEmitter();p.connect=async()=>c;return p;}
async function harness(t,options={}){
 const source=client(options.source),restored=client({database:name,empty:true,...options.restored}),sourcePool=pool(source),targetPool=pool(restored),commands=[];let created=0,disposed=0;
 const args={sourcePool,sourceTarget:config,backupRoot:await directory(t),createTarget:async()=>{created++;return {pool:targetPool,target:{...config,database:name},dispose:async()=>{disposed++;if(options.cleanupError)throw Error('PRIVATE CLEANUP');}};},command:async(binary,argv)=>{
  commands.push({binary,argv});if(argv.includes('--version'))return (binary.endsWith('pg_dump')?'pg_dump':'pg_restore')+' (PostgreSQL) 16.14';
  if(binary.endsWith('pg_dump'))await writeFile(argv.find(v=>v.startsWith('--file=')).slice(7),'synthetic archive');
  if(binary.endsWith('pg_restore')&&options.restoreError)throw Error('PRIVATE RESTORE SQL');return '';
 }};
 return {args,source,restored,sourcePool,targetPool,commands,counts:()=>({created,disposed})};
}

test('CLI import/help/invalid arguments cannot run recovery; raw errors never escape',async()=>{
 let n=0,out='',err='';const stdout={write:v=>{out+=v;}},stderr={write:v=>{err+=v;}};
 for(const args of [[],['--wrong'],['--verify-internal','extra']])await main(args,stdout,stderr,()=>{n++;});assert.equal(n,0);assert.match(out,/Usage/);
 out='';err='';assert.equal(await main(['--verify-internal'],stdout,stderr,()=>{throw Error('SECRET SQL');}),1);assert.equal(out,'');assert.ok(!err.includes('SECRET'));
 assert.equal(safeInternalRecoveryError({code:'EVIL',ownedDatabase:'bidwise_internal'}).ownedRestoreDatabase,undefined);
});
test('child environment has fixed runtime library and excludes inherited key/PG routing',()=>{
 const env=internalRecoveryEnvironment({PGPASSWORD:'SECRET',OPENAI_API_KEY:'SECRET',LD_LIBRARY_PATH:'/evil'});
 assert.equal(env.PGPASSWORD,undefined);assert.equal(env.OPENAI_API_KEY,undefined);assert.equal(env.HOME,undefined);assert.match(env.LD_LIBRARY_PATH,/extract16/);assert.ok(!JSON.stringify(env).includes('SECRET'));
});
test('child output failures sanitized and uncooperative timed-out child closes before return',async()=>{
 await assert.rejects(runInternalRecoveryCommand(process.execPath,['-e','process.stderr.write("SECRET");process.exit(1)']),{code:'INTERNAL_RECOVERY_TOOL_FAILED'});
 const start=performance.now();await assert.rejects(runInternalRecoveryCommand(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{timeoutMs:200}),{code:'INTERNAL_RECOVERY_TOOL_TIMEOUT'});assert.ok(performance.now()-start>=200);assert.ok(performance.now()-start<5000);
 await assert.rejects(runInternalRecoveryCommand('/definitely-not-a-binary',[]),{code:'INTERNAL_RECOVERY_TOOL_UNAVAILABLE'});
});
test('manifest streams rows with stable length framing and returns no raw data',async()=>{
 const c=client(),r=await internalRecoveryManifest(c);assert.equal(r.rowCount,1);assert.equal(r.tables.length,1);assert.match(r.tables[0].hash,/^[a-f0-9]{64}$/);assert.ok(c.calls.some(s=>s==='FETCH FORWARD 500 FROM recovery_rows'));assert.ok(c.calls.includes('CLOSE recovery_rows'));assert.ok(!JSON.stringify(r).includes('synthetic'));
 const other=await internalRecoveryManifest(client({value:'{"value":"other"}'}));assert.notEqual(r.tables[0].hash,other.tables[0].hash);
});
test('unsupported schema and byte/row limits fail before cursor payload is requested',async()=>{
 await assert.rejects(internalRecoveryManifest(client({kind:'p'})),{code:'INTERNAL_RECOVERY_SCHEMA_UNSUPPORTED'});
 for(const patch of [{rows:0},{bytes:1},{rowBytes:1}]){const c=client();await assert.rejects(internalRecoveryManifest(c,{limits:{...RECOVERY_LIMITS,...patch}}),{code:'INTERNAL_RECOVERY_SCAN_LIMIT'});assert.ok(!c.calls.some(s=>/^(DECLARE|FETCH)/.test(s)));}
});
test('preflight maximum row bytes bounds each FETCH batch before receiving payload',async()=>{
 const c=client({value:'x'.repeat(32)});await internalRecoveryManifest(c,{limits:{...RECOVERY_LIMITS,batchBytes:64}});assert.ok(c.calls.includes('FETCH FORWARD 2 FROM recovery_rows'));
});
test('schema fingerprints include RLS/policies, identity/generated/collation and sequence ownership',async()=>{
 const baseline=await internalRecoveryManifest(client());
 for(const marker of ['a.attidentity','relforcerowsecurity','pg_policies','d.deptype']){const c=client(),query=c.query;c.query=async sql=>sql.includes(marker)?{rows:[{changed:marker}]}:query(sql);const changed=await internalRecoveryManifest(c);assert.notEqual(changed.schemaHash,baseline.schemaHash,marker);}
});
test('unacknowledged target creation is reported for manual inspection without unproven drop',async t=>{
 const h=await harness(t);h.args.createTarget=()=>{throw Object.assign(Error('OWNED_WORKSPACE_SETUP_FAILED'),{ownedDatabase:null,candidateDatabase:name});};
 await assert.rejects(verifyInternalRecovery(h.args),e=>{const result=safeInternalRecoveryError(e);assert.equal(result.code,'INTERNAL_RECOVERY_TARGET_CREATION_UNCONFIRMED');assert.equal(result.candidateRestoreDatabase,name);assert.equal(result.creationAndCleanup,'UNCONFIRMED_MANUAL_INSPECTION_REQUIRED');return true;});assert.deepEqual(h.counts(),{created:0,disposed:0});
});
test('source identity or runtime mismatch prevents backup and target creation',async t=>{
 for(const source of [{database:'other'},{jit:'on'},{version:'140023'}]){const h=await harness(t,{source});await assert.rejects(verifyInternalRecovery(h.args),{code:'INTERNAL_RECOVERY_TARGET_INVALID'});assert.equal(h.commands.length,0);assert.deepEqual(h.counts(),{created:0,disposed:0});assert.equal(h.source.released,1);}
});
test('same exported snapshot passed to dump; no source-after equality; target only cleanup',async t=>{
 const h=await harness(t);const r=await verifyInternalRecovery(h.args);assert.equal(r.status,'VERIFIED_SNAPSHOT_RESTORE');assert.equal(r.rtoRpo,'NOT_VERIFIED');assert.equal(r.cleanup,'VERIFIED_OWNED_TARGET_REMOVED');assert.deepEqual(h.counts(),{created:1,disposed:1});
 const dump=h.commands.find(c=>c.argv.includes('--format=custom')),restore=h.commands.find(c=>c.argv.includes('--single-transaction'));
 assert.ok(dump.argv.includes('--snapshot=00000001-00000002-1'));assert.ok(restore.argv.includes('--dbname='+name));assert.ok(!restore.argv.includes('--dbname=bidwise_internal'));assert.ok(!h.source.calls.some(s=>/^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)/.test(s)));assert.equal(h.source.calls.filter(s=>s.startsWith('DECLARE')).length,1);assert.equal(h.sourcePool.listenerCount('error'),0);assert.equal(h.restored.listenerCount('error'),0);
});
test('restore or verification failure always disposes owned target and never returns success',async t=>{
 for(const option of [{restoreError:true},{restored:{value:'{"different":true}'}}]){const h=await harness(t,option);await assert.rejects(verifyInternalRecovery(h.args));assert.deepEqual(h.counts(),{created:1,disposed:1});assert.equal(h.sourcePool.listenerCount('error'),0);}
});
test('archive changed after dump fails before target creation',async t=>{
 const h=await harness(t);h.args.afterBackup=({backup})=>appendFile(backup,'tampered');await assert.rejects(verifyInternalRecovery(h.args),{code:'INTERNAL_RECOVERY_ARCHIVE_CHANGED'});assert.deepEqual(h.counts(),{created:0,disposed:0});
});
test('target cleanup failure preserves only owned identity and blocks verified result',async t=>{
 const h=await harness(t,{cleanupError:true});await assert.rejects(verifyInternalRecovery(h.args),e=>{assert.equal(e.code,'INTERNAL_RECOVERY_CLEANUP_UNCONFIRMED');assert.equal(safeInternalRecoveryError(e).ownedRestoreDatabase,name);assert.ok(!JSON.stringify(safeInternalRecoveryError(e)).includes('PRIVATE'));return true;});
});
test('idle source failure prevents continuing into a backup or target mutation',async t=>{
 const h=await harness(t);h.args.afterSnapshot=()=>h.sourcePool.emit('error',Error('PRIVATE'));await assert.rejects(verifyInternalRecovery(h.args),{code:'INTERNAL_RECOVERY_CONNECTION_FAILED'});assert.deepEqual(h.counts(),{created:0,disposed:0});
});
