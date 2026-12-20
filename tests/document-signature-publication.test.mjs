import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {createHash} from 'node:crypto';
import {inspectSignaturePublication,publishSignatureRefresh} from '../src/server/ingestion/signature-publication.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
// Synthetic filesystem receipts only; native tests own cryptographic validation.
async function set(directory,v,tag){await fs.mkdir(directory,{mode:0o700});const files={};for(const db of ['main','daily','bytecode'])for(const name of [db+'.cvd',`${db}-${v}.cvd.sign`]){const data=Buffer.from(`SYNTHETIC ${tag} ${name}`);await fs.writeFile(path.join(directory,name),data,{mode:0o600,flag:'wx'});files[name]={size:data.length,sha256:sha(data)};}await fs.writeFile(path.join(directory,'preparation-receipt.json'),JSON.stringify({status:'SIGNATURES_PREPARED',files,daily:{version:v,builtAt:`2026-09-${String(v+1).padStart(2,'0')}T00:00:00.000Z`}}),{mode:0o600,flag:'wx'});}
async function fixture(t){const parent=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'signature-publish-')));t.after(()=>fs.rm(parent,{recursive:true,force:true}));const target=path.join(parent,'signatures'),scratch=await fs.mkdtemp(path.join(parent,'.signatures-')),publish=path.join(scratch,'publish');await set(target,1,'OLD');await set(publish,2,'NEW');return {parent,target,publish};}
const backups=async f=>(await fs.readdir(f.parent)).filter(n=>n.startsWith('.signature-previous-'));
test('explicit publication preserves complete old set and commits a verified new set',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),next=await inspectSignaturePublication(f.publish),r=await publishSignatureRefresh(f);
 assert.equal(r.status,'SIGNATURES_REFRESHED');assert.equal(r.previousReceiptSha256,old.receiptSha256);assert.deepEqual(await inspectSignaturePublication(f.target),next);const backup=path.join(f.parent,r.backupDirectory);
 assert.deepEqual(await inspectSignaturePublication(path.join(backup,'signatures')),old);assert.equal((await fs.lstat(backup)).mode&0o777,0o700);assert.equal((await fs.lstat(path.join(backup,'intent.json'))).mode&0o777,0o600);assert.equal(JSON.parse(await fs.readFile(path.join(backup,'complete.json'))).status,'REFRESH_COMPLETED');await assert.rejects(fs.lstat(f.publish),{code:'ENOENT'});
});
test('downgrade or inconsistent receipt fails before moving either set',async t=>{
 for(const mode of ['downgrade','tamper','extra'])await t.test(mode,async child=>{const f=await fixture(child),old=await inspectSignaturePublication(f.target);
  if(mode==='downgrade'){await fs.rm(f.publish,{recursive:true});await set(f.publish,1,'OLD_AGAIN');const p=path.join(f.publish,'preparation-receipt.json'),r=JSON.parse(await fs.readFile(p));r.daily.builtAt='2026-09-01T00:00:00.000Z';await fs.writeFile(p,JSON.stringify(r));}
  if(mode==='tamper')await fs.writeFile(path.join(f.publish,'daily.cvd'),'TAMPERED');
  if(mode==='extra')await fs.writeFile(path.join(f.publish,'evil.conf'),'SYNTHETIC');
  await assert.rejects(publishSignatureRefresh(f),{code:mode==='downgrade'?'SIGNATURE_DOWNGRADE':'SIGNATURE_INVALID'});assert.deepEqual(await inspectSignaturePublication(f.target),old);assert.deepEqual(await backups(f),[]);
 });
});
test('failed second rename restores old bytes and retains new staging',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),next=await inspectSignaturePublication(f.publish),rename=fs.rename;
 t.mock.method(fs,'rename',async(a,b)=>{if(a===f.publish&&b===f.target)throw Object.assign(Error('SYNTHETIC_RENAME_FAILURE'),{code:'EIO'});return rename(a,b);});
 await assert.rejects(publishSignatureRefresh(f),e=>e.code==='SIGNATURE_REFRESH_FAILED'&&e.previousRestored===true);assert.deepEqual(await inspectSignaturePublication(f.target),old);assert.deepEqual(await inspectSignaturePublication(f.publish),next);assert.equal((await backups(f)).length,1);assert.equal(JSON.parse(await fs.readFile(path.join(f.parent,(await backups(f))[0],'rolled-back.json'))).status,'REFRESH_ROLLED_BACK');
});
test('first rename failure leaves current signatures unchanged',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target);t.mock.method(fs,'rename',async()=>{throw Error('SYNTHETIC_FAILURE');});await assert.rejects(publishSignatureRefresh(f),e=>e.code==='SIGNATURE_REFRESH_FAILED'&&e.previousRestored===false);assert.deepEqual(await inspectSignaturePublication(f.target),old);await fs.lstat(f.publish);
});
test('first rename response loss recovers by filesystem identity or reports uncertainty',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),rename=fs.rename;t.mock.method(fs,'rename',async(a,b)=>{await rename(a,b);if(a===f.target)throw Error('SYNTHETIC_RENAME_RESPONSE_LOSS');});
 await assert.rejects(publishSignatureRefresh(f),e=>e.code==='SIGNATURE_REFRESH_FAILED'&&e.previousRestored===true);assert.deepEqual(await inspectSignaturePublication(f.target),old);
});
test('second rename response loss restores both identified directories',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),next=await inspectSignaturePublication(f.publish),rename=fs.rename;t.mock.method(fs,'rename',async(a,b)=>{await rename(a,b);if(a===f.publish)throw Error('SYNTHETIC_RENAME_RESPONSE_LOSS');});
 await assert.rejects(publishSignatureRefresh(f),e=>e.code==='SIGNATURE_REFRESH_FAILED'&&e.previousRestored===true);assert.deepEqual(await inspectSignaturePublication(f.target),old);assert.deepEqual(await inspectSignaturePublication(f.publish),next);
});
test('a lower database version is rejected even if its declared build time is newer',async t=>{
 const f=await fixture(t);await fs.rm(f.target,{recursive:true});await set(f.target,3,'NEWER');const p=path.join(f.publish,'preparation-receipt.json'),r=JSON.parse(await fs.readFile(p));r.daily.builtAt='2026-09-10T00:00:00.000Z';await fs.writeFile(p,JSON.stringify(r));await assert.rejects(publishSignatureRefresh(f),{code:'SIGNATURE_DOWNGRADE'});assert.deepEqual(await backups(f),[]);
});
test('uncertain completion write is followed by a distinct rollback journal',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),write=fs.writeFile;t.mock.method(fs,'writeFile',async(p,...args)=>{await write(p,...args);if(p.endsWith('/complete.json'))throw Error('SYNTHETIC_WRITE_RESPONSE_LOSS');});
 await assert.rejects(publishSignatureRefresh(f),{code:'SIGNATURE_REFRESH_FAILED'});assert.deepEqual(await inspectSignaturePublication(f.target),old);const backup=path.join(f.parent,(await backups(f))[0]);await fs.lstat(path.join(backup,'complete.json'));assert.equal(JSON.parse(await fs.readFile(path.join(backup,'rolled-back.json'))).status,'REFRESH_ROLLED_BACK');
});
test('rollback failure is CLEANUP_FAILED and never erases the only old copy',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),rename=fs.rename;
 t.mock.method(fs,'rename',async(a,b)=>{if(b===f.target)throw Object.assign(Error('SYNTHETIC_FAILURE'),{code:'EIO'});return rename(a,b);});
 let error;try{await publishSignatureRefresh(f);}catch(e){error=e;}assert.equal(error.code,'CLEANUP_FAILED');assert.equal(error.preserveScratch,true);await assert.rejects(fs.lstat(f.target),{code:'ENOENT'});assert.deepEqual(await inspectSignaturePublication(path.join(f.parent,error.backupDirectory,'signatures')),old);await fs.lstat(f.publish);
});
test('post-publication validation failure rolls back instead of reporting success',async t=>{
 const f=await fixture(t),old=await inspectSignaturePublication(f.target),rename=fs.rename;
 t.mock.method(fs,'rename',async(a,b)=>{await rename(a,b);if(a===f.publish&&b===f.target)await fs.writeFile(path.join(f.target,'daily.cvd'),'SYNTHETIC_DAMAGE');});
 await assert.rejects(publishSignatureRefresh(f),{code:'SIGNATURE_REFRESH_FAILED'});assert.deepEqual(await inspectSignaturePublication(f.target),old);assert.equal((await backups(f)).length,1);
});
test('missing target, unsafe symlink, and unrelated staging cannot become refresh',async t=>{
 for(const mode of ['missing','symlink','outside'])await t.test(mode,async child=>{const f=await fixture(child);if(mode==='missing')await fs.rename(f.target,path.join(f.parent,'retained'));if(mode==='symlink'){await fs.rename(f.target,path.join(f.parent,'retained'));await fs.symlink(path.join(f.parent,'retained'),f.target);}if(mode==='outside'){const other=path.join(f.parent,'other');await fs.rename(f.publish,other);f.publish=other;}
  await assert.rejects(publishSignatureRefresh(f),{code:mode==='missing'?'SIGNATURES_MISSING':mode==='symlink'?'RUNTIME_UNSAFE':'INVALID_INPUT'});assert.deepEqual(await backups(f),[]);
 });
});
