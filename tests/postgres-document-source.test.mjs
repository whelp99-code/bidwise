import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {createPostgresDocumentSource,isPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {parsePostgresDocumentArguments,assertPostgresDocumentEnvironment} from '../scripts/deployment/process-postgres-documents.mjs';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
import {processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'};
const sha=b=>createHash('sha256').update(b).digest('hex'),stable=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
function poolFixture(){
 const record=normalizeLiveItem({bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC PG source',rgstDt:'2026-09-10 09:00:00'},{operationId:'tender-service',fetchedAt:'2026-09-10T01:00:00.000Z'});
 const revision=sha(record.id+record.payloadHash),sourceId=sha(JSON.stringify(stable({operationId:record.operationId,raw:record.raw}))),date=v=>v?new Date(v):null;
 const row={id:record.id,source:record.source,business_type:record.businessType,natural_key:record.naturalKey,notice_no:record.noticeNo,title:record.title,amount:record.amount,deadline:date(record.deadline),source_as_of:date(record.sourceAsOf),collected_at:date(record.collectedAt),record,revision_id:revision,entity_id:record.id,source_record_id:sourceId,payload_hash:record.payloadHash,notice_ord:record.noticeOrd,revision_time:date(record.revisionTime),disposition:'CURRENT',revision_record:record,operation_id:record.operationId,raw:record.raw,redaction:'ALLOWLIST_V1'};
 const state={row,role:'Reviewer',history:{current_count:1,conflict:false},sizes:{t_bytes:1000,r_bytes:1000,s_bytes:500},connections:0,releases:0,queries:[],finalFailure:null,rejectConnection:null};
 class Client extends EventEmitter{
  constructor(){super();this.number=++state.connections;this.final=false;}
  async query(input){const text=typeof input==='string'?input:input.text;state.queries.push(text);if(text.includes('pg_advisory_xact_lock_shared'))this.final=true;
   if(text.includes('document-source:member'))return {rows:this.number===state.rejectConnection||state.role===null?[]:[{role:state.role}]};
   if(text.includes('document-source:sizes'))return {rows:[state.sizes]};if(text.includes('document-source:history'))return {rows:[state.history]};if(text.includes('document-source:row'))return {rows:[state.row]};
   if(text==='COMMIT'&&this.final){if(state.finalFailure==='commit')return {command:'ROLLBACK'};if(state.finalFailure==='connection'){this.emit('error',Error('PRIVATE_DB_DIAGNOSTIC'));throw Error('PRIVATE_DB_DIAGNOSTIC');}}
   return {rows:[{id:record.id}],command:text.split(' ')[0]};
  }
  release(){state.releases++;if(this.final&&state.finalFailure==='release')throw Error('PRIVATE_RELEASE_DIAGNOSTIC');}
 }
 const pool={connect:async()=>new Client()};return {pool,state,record,source:createPostgresDocumentSource({pool,principal}),Client};
}
async function processingFixture(t){const f=poolFixture(),cwd=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'pg-source-unit-')));t.after(()=>fs.rm(cwd,{recursive:true,force:true}));const bytes=Buffer.from('%PDF-1.4 SYNTHETIC ONLY'),manifest=buildDocumentManifest({record:f.record,upstream:{...f.record.raw,stdNtceDocUrl:'https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03'},serviceKey:'SYNTHETIC_KEY',observedAt:new Date().toISOString()});
 const saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record:f.record,manifest,download:async()=>({bytes,size:bytes.length,sha256:sha(bytes),mime:'application/pdf',status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN'})});
 return {...f,documentSource:f.source,cwd,run:path.basename(saved.directory),blob:path.join(saved.directory,saved.receipt.results[0].blob),bytes};}
async function emptyOutput(f){const dirs=await fs.readdir(path.join(f.cwd,'.runtime/private-document-analysis')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});assert.deepEqual(dirs,[]);assert.deepEqual(await fs.readFile(f.blob),f.bytes);}
test('capabilities and snapshot identity reject arbitrary callers before database IO',async()=>{
 const f=poolFixture();assert.equal(isPostgresDocumentSource(f.source),true);assert.equal(isPostgresDocumentSource({read:async()=>({})}),false);
 for(const p of [{...principal,extra:true},{...principal,actorId:'bad'},null])assert.throws(()=>createPostgresDocumentSource({pool:f.pool,principal:p}),{code:'INVALID_INPUT'});
 await assert.rejects(f.source.read('../bad'),{code:'INVALID_INPUT'});await assert.rejects(f.source.check({}),{code:'INVALID_INPUT'});assert.equal(f.state.connections,0);
 const snap=await f.source.read(f.record.id);assert.ok(Object.isFrozen(snap.record.raw));assert.equal(snap.integrity.kind,'POSTGRESQL');await f.source.check(snap);await assert.rejects(poolFixture().source.check(snap),{code:'INVALID_INPUT'});
 assert.ok(f.state.queries.find(q=>q.includes('document-source:sizes')));assert.ok(f.state.queries.every(q=>!/^(?:INSERT|UPDATE|DELETE|TRUNCATE)/.test(q)));assert.equal(f.state.releases,2);
});
test('read/check/publish preserve permission, conflict, corruption and bound failures',async()=>{
 for(const [change,code] of [[s=>s.role=null,'NOT_FOUND'],[s=>s.role='Viewer','FORBIDDEN'],[s=>s.history.conflict=true,'SOURCE_CONFLICT'],[s=>s.history.current_count=2,'STATE_INVALID'],[s=>s.sizes.t_bytes=1048577,'STATE_INVALID'],[s=>s.row.title='tampered','STATE_INVALID']]){
  for(const phase of ['read','check','publish']){const f=poolFixture(),snap=phase==='read'?null:await f.source.read(f.record.id);change(f.state);let calls=0;await assert.rejects(phase==='read'?f.source.read(f.record.id):phase==='check'?f.source.check(snap):f.source.publish(snap,()=>{calls++;}),{code});assert.equal(calls,0);}
 }
 const f=poolFixture(),snap=await f.source.read(f.record.id);f.state.role='Admin';await assert.rejects(f.source.check(snap),{code:'SOURCE_CHANGED'});
});
test('snapshot expiry fails closed and late acquisition is returned without a leak',async t=>{
 const f=poolFixture(),snap=await f.source.read(f.record.id),now=Date.now();const mocked=t.mock.method(Date,'now',()=>now+600001);await assert.rejects(f.source.check(snap),{code:'SOURCE_CHANGED'});mocked.mock.restore();
 let resolve;const pool={connect:()=>new Promise(r=>{resolve=r;})},source=createPostgresDocumentSource({pool,principal});await assert.rejects(source.read(f.record.id),{code:'DB_UNAVAILABLE'});const client=new f.Client();resolve(client);await Promise.resolve();await Promise.resolve();assert.equal(f.state.releases,2);
});
test('CLI is explicit, fixed-target and rejects ambient credential/database overrides',async()=>{
 assert.deepEqual(parsePostgresDocumentArguments([]),{help:true});assert.deepEqual(parsePostgresDocumentArguments(['--help']),{help:true});
 const args=['--check','--quarantine','run-test','--organization',principal.organizationId,'--actor',principal.actorId];assert.equal(parsePostgresDocumentArguments(args).check,true);
 for(const a of [[...args,'--document','a'.repeat(64)],['--run'],[...args,'--database','other']])assert.throws(()=>parsePostgresDocumentArguments(a),{code:'INVALID_INPUT'});
 for(const key of ['PGHOST','DATABASE_URL','DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY'])assert.throws(()=>assertPostgresDocumentEnvironment({[key]:'SYNTHETIC'}),{code:'INVALID_INPUT'});
 const r=await promisify(execFile)(process.execPath,['scripts/deployment/process-postgres-documents.mjs'],{timeout:3000});assert.match(r.stdout,/Trusted internal operator/);assert.equal(r.stderr,'');
});
test('actual processor surfaces PG read and per-document check failure; no JSON fallback',async t=>{
 for(const connection of [1,2]){const f=await processingFixture(t);f.state.rejectConnection=connection;await assert.rejects(processQuarantinedRun(f),{code:'NOT_FOUND'});await emptyOutput(f);await assert.rejects(fs.access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});}
 await assert.rejects(processQuarantinedRun({cwd:process.cwd(),run:'run-test',documentSource:{}}),{code:'INVALID_INPUT'});
});
test('actual processor removes its output on refused COMMIT, connection failure and client release failure',async t=>{
 for(const cause of ['commit','connection','release']){const f=await processingFixture(t);f.state.finalFailure=cause;await assert.rejects(processQuarantinedRun(f),{code:'DB_UNAVAILABLE'});await emptyOutput(f);}
});
test('actual processor cleans partial receipt and outer lock-release failure without stealing the lock',async t=>{
 for(const operation of ['writeFile','rmdir']){
  const f=await processingFixture(t),original=fs[operation],target=operation==='rmdir'?path.join(f.cwd,'.runtime/document-generation.lock'):null;
  const mocked=t.mock.method(fs,operation,async function(file,...args){if(operation==='rmdir'&&file===target)throw Error('SYNTHETIC_LOCK_CLEANUP');if(operation==='writeFile'&&file.includes('/private-document-analysis/')&&file.endsWith('/receipt.json')){await original.call(this,file,'PARTIAL',{mode:0o600});throw Error('SYNTHETIC_WRITE_FAILED');}return original.call(this,file,...args);});syncBuiltinESMExports();
  try{await assert.rejects(processQuarantinedRun(f),{code:operation==='rmdir'?'CLEANUP_FAILED':'DB_UNAVAILABLE'});await emptyOutput(f);if(target)assert.equal((await fs.lstat(target)).isDirectory(),true);}finally{mocked.mock.restore();syncBuiltinESMExports();}
 }
});
test('simultaneous processing and generation-lock cleanup failure is CLEANUP_FAILED',async t=>{
 const f=await processingFixture(t),target=path.join(f.cwd,'.runtime/document-generation.lock');f.state.finalFailure='commit';
 const original=fs.rmdir,mocked=t.mock.method(fs,'rmdir',async function(file,...args){if(file===target)throw Error('SYNTHETIC_DOUBLE_FAILURE');return original.call(this,file,...args);});syncBuiltinESMExports();
 try{await assert.rejects(processQuarantinedRun(f),{code:'CLEANUP_FAILED'});await emptyOutput(f);assert.equal((await fs.lstat(target)).isDirectory(),true);}finally{mocked.mock.restore();syncBuiltinESMExports();}
});
