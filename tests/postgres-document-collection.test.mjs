import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {EventEmitter} from 'node:events';import {createHash} from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {discoverTenderDocuments} from '../src/server/ingestion/tender-documents.mjs';
import {createPostgresDocumentSource} from '../src/server/db/postgres-document-source.mjs';
import {collectPostgresTenderDocuments,parsePostgresCollectionArguments} from '../scripts/deployment/collect-postgres-documents.mjs';
import {assertPostgresDocumentEnvironment} from '../scripts/deployment/process-postgres-documents.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'},key='SYNTHETIC_COLLECTION_KEY';
const sha=b=>createHash('sha256').update(b).digest('hex'),stable=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const day=()=>new Date(Date.now()+32400000).toISOString().slice(0,10),date=v=>v?new Date(v):null;
const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'SYNTHETIC document collection',rgstDt:'2026-09-12 09:00:00'};
const url='https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=&fileSeq=1&prcmBsneSeCd=03';
const envelope=(code='00')=>new Response(JSON.stringify({response:{header:{resultCode:code,resultMsg:'SYNTHETIC PRIVATE TEXT'},body:{pageNo:1,numOfRows:100,totalCount:1,items:[{...upstream,stdNtceDocUrl:url}]}}}));
const bytes=Buffer.from('%PDF-1.4\nSYNTHETIC QUARANTINE ONLY'),downloaded=()=>({bytes,size:bytes.length,sha256:sha(bytes),status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'});
function fake(){
 const record=normalizeLiveItem(upstream,{operationId:'tender-service',fetchedAt:'2026-09-12T00:00:00.000Z'}),revision=sha(record.id+record.payloadHash),sourceId=sha(JSON.stringify(stable({operationId:record.operationId,raw:record.raw})));
 const row={id:record.id,source:record.source,business_type:record.businessType,natural_key:record.naturalKey,notice_no:record.noticeNo,title:record.title,amount:record.amount,deadline:date(record.deadline),source_as_of:date(record.sourceAsOf),collected_at:date(record.collectedAt),record,revision_id:revision,entity_id:record.id,source_record_id:sourceId,payload_hash:record.payloadHash,notice_ord:record.noticeOrd,revision_time:date(record.revisionTime),disposition:'CURRENT',revision_record:record,operation_id:record.operationId,raw:record.raw,redaction:'ALLOWLIST_V1'};
 const state={row,queries:[],parameters:[],role:'Reviewer',used:0,limit:3,policy:{day:day(),enabled:true,services:{tender:{basis:'LOCAL_CAP',limit:3,externalUsed:null}}},operations:['tender-service','tender-goods','tender-construction','tender-foreign'].map(operation_id=>({operation_id,paused_reason:null})),reserveFailure:false,publishFailure:false,afterReserve:()=>{},afterQuery:()=>{}};
 class Client extends EventEmitter{
  async query(input){const text=typeof input==='string'?input:input.text;state.queries.push(text);state.parameters.push({text,values:input.values??[]});state.afterQuery(text);
   if(text.startsWith('BEGIN')){this.pending=null;this.reserve=false;this.locked=false;}
   if(text.includes('pg_advisory_xact_lock_shared'))this.locked=true;
   if(text.includes('document-source:member'))return {rows:state.role?[{role:state.role}]:[]};
   if(text.includes('document-source:sizes'))return {rows:[{t_bytes:1000,r_bytes:1000,s_bytes:1000}]};
   if(text.includes('document-source:history'))return {rows:[{current_count:1,conflict:false}]};
   if(text.includes('document-source:row'))return {rows:[state.row]};
   if(text.includes('document-source:policy'))return {rows:state.policy?[state.policy]:[]};
   if(text.includes('document-source:operations'))return {rows:state.operations};
   if(text.includes('document-source:usage'))return {rows:[{used:state.used,budget_limit:state.limit}]};
   if(text.includes('document-source:reserve')){this.reserve=true;this.pending=state.used+1;return {rows:[{used:this.pending}],rowCount:1};}
   if(text.startsWith('UPDATE ingestion_scheduler_operation')){state.operations.forEach(r=>r.paused_reason='PERMANENT_UPSTREAM');return {rows:[],rowCount:4};}
   if(text==='COMMIT'){
    if(this.reserve&&state.reserveFailure||this.locked&&!this.reserve&&state.publishFailure)return {command:'ROLLBACK'};
    if(this.pending!==null){state.used=this.pending;state.afterReserve();}return {command:'COMMIT'};
   }
   return {rows:[{id:record.id}],command:text.split(' ')[0]};
  }
  release(){}
 }
 return {record,state,pool:{connect:async()=>new Client()},principal,serviceKey:key,tenderId:record.id};
}
async function fixture(t){const f=fake(),cwd=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'document-collection-unit-')));await fs.mkdir(path.join(cwd,'.runtime'),{mode:0o700});t.after(()=>fs.rm(cwd,{recursive:true,force:true}));let calls=0,attempts=0;return {...f,cwd,fetchImpl:async()=>{calls++;assert.equal(f.state.used,1);return envelope();},download:async()=>{attempts++;return downloaded();},counts:()=>({calls,attempts})};}
async function empty(f){const dirs=await fs.readdir(path.join(f.cwd,'.runtime/private-documents')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});assert.deepEqual(dirs,[]);}

test('discovery awaits validated budget hook before timer/network and exposes only denial classification',async()=>{
 const f=fake();let hook=0,calls=0;const failure=Object.assign(Error('FORBIDDEN'),{code:'FORBIDDEN'});
 await assert.rejects(discoverTenderDocuments({record:f.record,serviceKey:key,beforeRequest:async()=>{hook++;throw failure;},fetchImpl:()=>{calls++;}}),e=>e!==failure&&e.code==='FORBIDDEN'&&e.message==='FORBIDDEN'&&e.cause===undefined);assert.equal(hook,1);assert.equal(calls,0);
 await assert.rejects(discoverTenderDocuments({record:f.record,serviceKey:'KEY_MISSING',beforeRequest:()=>{hook++;}}),{code:'KEY_MISSING'});assert.equal(hook,1);
 const m=await discoverTenderDocuments({record:f.record,serviceKey:key,timeoutMs:5,beforeRequest:()=>new Promise(r=>setTimeout(r,15)),fetchImpl:async()=>envelope()});assert.equal(m.documents.length,1);
 for(const [response,denied] of [[new Response('SYNTHETIC PRIVATE',{status:403}),true],[envelope('30'),true],[new Response('PRIVATE',{status:500}),false],[envelope('1'),false]])await assert.rejects(discoverTenderDocuments({record:f.record,serviceKey:key,fetchImpl:async()=>response}),e=>Boolean(e.serviceDenied)===denied&&!e.message.includes('PRIVATE'));
});
test('CLI rejects ambiguous modes/ambient overrides and help performs no key or DB IO',async()=>{
 assert.deepEqual(parsePostgresCollectionArguments([]),{help:true});const a=['--run','--tender','a'.repeat(64),'--organization',principal.organizationId,'--actor',principal.actorId];assert.equal(parsePostgresCollectionArguments(a).limit,1);
 for(const args of [['--check',...a.slice(1)],[...a,'--limit','4'],[...a,'--database','foreign']])assert.throws(()=>parsePostgresCollectionArguments(args),{code:'INVALID_INPUT'});
 assert.throws(()=>assertPostgresDocumentEnvironment({DATA_GO_KR_SERVICE_KEY:'SYNTHETIC'}),{code:'INVALID_INPUT'});
 const r=await promisify(execFile)(process.execPath,['scripts/deployment/collect-postgres-documents.mjs'],{timeout:3000});assert.match(r.stdout,/Trusted internal operator/);assert.equal(r.stderr,'');
});
test('reservation hook deadline aborts never-settling and late hooks without late network',async()=>{
 const f=fake();for(const late of ['resolve','reject']){let resolve,reject,signal,calls=0;const started=performance.now();await assert.rejects(discoverTenderDocuments({record:f.record,serviceKey:key,beforeRequestTimeoutMs:10,beforeRequest:args=>{signal=args.signal;return new Promise((r,j)=>{resolve=r;reject=j;});},fetchImpl:()=>{calls++;}}),{code:'TIMEOUT'});assert.ok(performance.now()-started<1000);assert.equal(signal.aborted,true);if(late==='resolve')resolve();else reject(Error('PRIVATE_LATE_FAILURE'));await new Promise(r=>setImmediate(r));assert.equal(calls,0);}
});
test('hook errors are sanitized and decoded invalid keys never reserve, fetch or pause',async t=>{
 const f=fake();for(const error of [Error('PRIVATE '+key),Object.assign(Error(key),{code:'FORBIDDEN',cause:Error(key)})])await assert.rejects(discoverTenderDocuments({record:f.record,serviceKey:key,beforeRequest:()=>{throw error;}}),e=>['FORBIDDEN','DB_UNAVAILABLE'].includes(e.code)&&e.message===e.code&&e.cause===undefined&&!JSON.stringify(e).includes(key));
 for(const invalid of ['%20','%52EPLACE_ME',' KEY_MISSING ','%59OUR_KEY','CHANGE_ME','abc%0Ddef']){const g=await fixture(t);await assert.rejects(collectPostgresTenderDocuments({...g,serviceKey:invalid}),{code:'KEY_MISSING'});assert.equal(g.state.used,0);assert.deepEqual(g.counts(),{calls:0,attempts:0});assert.equal(g.state.queries.length,0);assert.ok(g.state.operations.every(o=>o.paused_reason===null));}
});
test('PG reservations reject missing/expired/paused/exhausted policy and do not fetch',async t=>{
 for(const [mutate,code] of [[s=>s.policy=null,'POLICY_MISSING'],[s=>s.policy.day='2000-01-01','POLICY_EXPIRED'],[s=>s.policy.enabled=false,'PAUSED'],[s=>s.operations.pop(),'STATE_INVALID'],[s=>s.operations[0].paused_reason='PERMANENT_UPSTREAM','PAUSED'],[s=>s.policy.services.tender.externalUsed=0,'STATE_INVALID'],[s=>s.used=3,'DAILY_BUDGET_EXCEEDED'],[s=>s.role='Viewer','FORBIDDEN'],[s=>s.role=null,'NOT_FOUND'],[s=>s.reserveFailure=true,'DB_UNAVAILABLE']]){
  const f=await fixture(t);mutate(f.state);const used=f.state.used;await assert.rejects(collectPostgresTenderDocuments(f),{code});assert.deepEqual(f.counts(),{calls:0,attempts:0});assert.equal(f.state.used,used);await empty(f);
 }
});
test('reservation occurs once before fetch; private PG evidence remains unapproved and no JSON is created',async t=>{
 const f=await fixture(t),r=await collectPostgresTenderDocuments(f);assert.deepEqual(f.counts(),{calls:1,attempts:1});assert.equal(f.state.used,1);assert.equal(r.status,'QUARANTINED');assert.equal(r.sourceIntegrity.kind,'POSTGRESQL');assert.equal(r.reservation.reserved,1);assert.equal(r.reservation.externalUsed,null);
 const directory=path.join(f.cwd,'.runtime/private-documents',r.quarantineRun);assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory,'collection.json'))),r);assert.equal((await fs.lstat(directory)).mode&0o777,0o700);assert.equal((await fs.lstat(path.join(directory,'collection.json'))).mode&0o777,0o600);assert.ok(!JSON.stringify(r).includes(key));assert.equal(r.analysisReady,false);assert.equal(r.externalAITransfer,false);await assert.rejects(fs.access(path.join(f.cwd,'.runtime/live/ingestion.json')),{code:'ENOENT'});
 const p=fake(),source=createPostgresDocumentSource({pool:p.pool,principal}),snapshot=await source.read(p.record.id);await source.reserveRequest(snapshot);await assert.rejects(source.reserveRequest(snapshot),{code:'REQUEST_BUDGET_EXCEEDED'});assert.equal(p.state.used,1);
});
test('upstream denial pauses service after consuming one request; errors are never refunded or retried',async t=>{
 const f=await fixture(t);let calls=0;f.fetchImpl=async()=>{calls++;return envelope('30');};await assert.rejects(collectPostgresTenderDocuments(f),{code:'RESPONSE_INVALID'});assert.equal(calls,1);assert.equal(f.state.used,1);assert.ok(f.state.operations.every(r=>r.paused_reason==='PERMANENT_UPSTREAM'));await empty(f);
 const g=await fixture(t);g.fetchImpl=async()=>{throw Error('PRIVATE '+key);};await assert.rejects(collectPostgresTenderDocuments(g),{code:'NETWORK_ERROR'});assert.equal(g.state.used,1);assert.ok(g.state.operations.every(r=>r.paused_reason===null));await empty(g);
});
test('day rollover after committed reservation prevents network without refund',async t=>{
 const f=await fixture(t),now=Date.now();let advanced=false;f.state.afterReserve=()=>{advanced=true;};const mock=t.mock.method(Date,'now',()=>now+(advanced?86400000:0));
 try{await assert.rejects(collectPostgresTenderDocuments(f),{code:'POLICY_EXPIRED'});assert.equal(f.state.used,1);assert.deepEqual(f.counts(),{calls:0,attempts:0});await empty(f);}finally{mock.mock.restore();}
});
test('one captured KST day binds policy/usage/update; crossing midnight before commit rolls back',async t=>{
 for(const phase of ['document-source:policy','document-source:usage','document-source:reserve']){
  const f=await fixture(t),now=Date.now(),originalDay=day();let advanced=false;f.state.afterQuery=text=>{if(text.includes(phase))advanced=true;};const mock=t.mock.method(Date,'now',()=>now+(advanced?86400000:0));
  try{await assert.rejects(collectPostgresTenderDocuments(f),{code:'POLICY_EXPIRED'});assert.equal(f.state.used,0);assert.deepEqual(f.counts(),{calls:0,attempts:0});for(const q of f.state.parameters.filter(q=>/document-source:(usage|reserve)/.test(q.text)))assert.equal(q.values[0],originalDay);}finally{mock.mock.restore();}
 }
});
test('source/member changes and final commit failure remove only this collection while keeping charge',async t=>{
 for(const [change,code] of [[s=>s.role=null,'NOT_FOUND'],[s=>s.row.title='SYNTHETIC TAMPER','STATE_INVALID'],[s=>s.publishFailure=true,'DB_UNAVAILABLE']]){
  const f=await fixture(t);f.download=async()=>{change(f.state);return downloaded();};await assert.rejects(collectPostgresTenderDocuments(f),{code});assert.equal(f.state.used,1);await empty(f);
 }
});
test('partial collection receipt write and simultaneous lock-release failure fail closed',async t=>{
 for(const double of [false,true]){
  const f=await fixture(t),write=fs.writeFile,rmdir=fs.rmdir,lock=path.join(f.cwd,'.runtime/document-generation.lock');
  const wm=t.mock.method(fs,'writeFile',async function(file,...args){if(file.endsWith('/collection.json')){await write.call(this,file,'PARTIAL',{mode:0o600});throw Error('PRIVATE_FS_ERROR');}return write.call(this,file,...args);});
  const rm=double?t.mock.method(fs,'rmdir',async function(file,...args){if(file===lock)throw Error('PRIVATE_LOCK_ERROR');return rmdir.call(this,file,...args);}):null;syncBuiltinESMExports();
  try{await assert.rejects(collectPostgresTenderDocuments(f),{code:double?'CLEANUP_FAILED':'DB_UNAVAILABLE'});await empty(f);assert.equal(f.state.used,1);if(double)assert.ok((await fs.lstat(lock)).isDirectory());}finally{wm.mock.restore();rm?.mock.restore();syncBuiltinESMExports();}
 }
});
test('quarantine cleanup failure takes precedence over a pre-download source gate error',async t=>{
 const f=await fixture(t),original=fs.rm,originalQuery=f.state.afterQuery;let checks=0;
 f.state.afterQuery=text=>{originalQuery(text);if(text.includes('document-source:member')&&++checks===4)f.state.role=null;};
 const unrelated=path.join(f.cwd,'.runtime/private-documents','unrelated');await fs.mkdir(unrelated,{recursive:true,mode:0o700});await fs.writeFile(path.join(unrelated,'keep'),'UNCHANGED',{mode:0o600});
 const mock=t.mock.method(fs,'rm',async function(file,...args){if(file.startsWith(path.join(f.cwd,'.runtime/private-documents/run-')))throw Error('PRIVATE_CLEANUP_FAILURE');return original.call(this,file,...args);});syncBuiltinESMExports();
 try{await assert.rejects(collectPostgresTenderDocuments(f),{code:'CLEANUP_FAILED'});assert.equal(f.state.used,1);assert.equal((await fs.readFile(path.join(unrelated,'keep'))).toString(),'UNCHANGED');assert.equal(f.counts().attempts,0);assert.ok((await fs.readdir(path.dirname(unrelated))).some(n=>n.startsWith('run-')));}finally{mock.mock.restore();syncBuiltinESMExports();}
});
