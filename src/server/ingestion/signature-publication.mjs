import fs from 'node:fs/promises';
import path from 'node:path';
import {assertPrivateDirectory,inspectPrivateRuntimeFile,selectOfficialSignatureFiles,runtimeError} from './document-runtime.mjs';

const exists=async p=>{try{await fs.lstat(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const syncDirectory=async p=>{const h=await fs.open(p,'r');try{await h.sync();}finally{await h.close();}};
const version=name=>Number(name.match(/-([1-9]\d*)\.cvd\.sign$/)?.[1]);
const fingerprint=s=>JSON.stringify([s.receiptSha256,...Object.entries(s.files).sort(([a],[b])=>a.localeCompare(b))]);
const state=async p=>{try{return await fs.lstat(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const same=(a,b)=>a?.isDirectory()&&!a.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino;

// Filesystem consistency proof, NOT cryptographic authorization. Only the trusted
// preparer calls publication, after detached verification and a real clean scan.
export async function inspectSignaturePublication(directory){
 await assertPrivateDirectory(directory);
 const names=await fs.readdir(directory),detached=selectOfficialSignatureFiles(names);
 if(!names.includes('preparation-receipt.json'))throw runtimeError('SIGNATURE_INVALID');
 const raw=await inspectPrivateRuntimeFile(path.join(directory,'preparation-receipt.json'),16384,{read:true});
 let receipt;try{receipt=JSON.parse(raw.bytes);}catch{throw runtimeError('SIGNATURE_INVALID');}
 if(receipt?.status!=='SIGNATURES_PREPARED'||!receipt.files||Object.keys(receipt.files).length!==6||!Number.isFinite(Date.parse(receipt.daily?.builtAt))||receipt.daily?.version!==version(detached['daily.cvd']))throw runtimeError('SIGNATURE_INVALID');
 const files={};let total=0;
 for(const name of [...Object.keys(detached),...Object.values(detached)]){
  const info=await inspectPrivateRuntimeFile(path.join(directory,name),256*1024*1024);total+=info.size;
  if(total>512*1024*1024||receipt.files[name]?.sha256!==info.sha256||receipt.files[name]?.size!==info.size)throw runtimeError('SIGNATURE_INVALID');
  files[name]={size:info.size,sha256:info.sha256};
 }
 return {receiptSha256:raw.sha256,files,daily:receipt.daily,versions:Object.fromEntries(Object.entries(detached).map(([name,file])=>[name,version(file)]))};
}

// Caller owns the cooperative generation lock. Two renames are NOT a single
// atomic exchange. Preserve a journal and old bytes before moving anything;
// never steal locks or auto-recover a process/host crash.
export async function publishSignatureRefresh({parent,publish}){
 await assertPrivateDirectory(parent);await assertPrivateDirectory(publish);
 if(path.dirname(path.dirname(publish))!==parent||path.basename(publish)!=='publish'||!/^\.signatures-[A-Za-z0-9]+$/.test(path.basename(path.dirname(publish))))throw runtimeError('INVALID_INPUT');
 const target=path.join(parent,'signatures');
 if(!await exists(target))throw runtimeError('SIGNATURES_MISSING');
 const previous=await inspectSignaturePublication(target),next=await inspectSignaturePublication(publish);
 if(Object.entries(previous.versions).some(([name,v])=>next.versions[name]<v)||Date.parse(next.daily.builtAt)<Date.parse(previous.daily.builtAt))throw runtimeError('SIGNATURE_DOWNGRADE');
 const identity=await fs.lstat(publish),previousIdentity=await fs.lstat(target),backup=await fs.mkdtemp(path.join(parent,'.signature-previous-')),old=path.join(backup,'signatures');
 const journal={schemaVersion:1,status:'REFRESH_INTENT',previousReceiptSha256:previous.receiptSha256,currentReceiptSha256:next.receiptSha256,observedAt:new Date().toISOString()};
 await fs.writeFile(path.join(backup,'intent.json'),JSON.stringify(journal),{flag:'wx',mode:0o600,flush:true});await syncDirectory(backup);await syncDirectory(parent);
 const details={backupDirectory:path.basename(backup),previousReceiptSha256:previous.receiptSha256,currentReceiptSha256:next.receiptSha256};
 let movedOld=false,movedNew=false;
 try{
  if(fingerprint(await inspectSignaturePublication(target))!==fingerprint(previous)||fingerprint(await inspectSignaturePublication(publish))!==fingerprint(next))throw runtimeError('RUNTIME_CHANGED');
  await fs.rename(target,old);movedOld=true;
  await fs.rename(publish,target);movedNew=true;
  if(fingerprint(await inspectSignaturePublication(target))!==fingerprint(next)||fingerprint(await inspectSignaturePublication(old))!==fingerprint(previous))throw runtimeError('RUNTIME_CHANGED');
  await syncDirectory(backup);await syncDirectory(parent);
  await fs.writeFile(path.join(backup,'complete.json'),JSON.stringify({...journal,status:'REFRESH_COMPLETED'}),{flag:'wx',mode:0o600,flush:true});await syncDirectory(backup);
  return {status:'SIGNATURES_REFRESHED',...details};
 }catch{
  // A syscall may have taken effect before an error reached us. Recover only
  // from a fully identified layout; never equate a rejected promise with no IO.
  try{
   const current=await state(target),retained=await state(old),staged=await state(publish);
   if(same(current,previousIdentity)&&retained===null&&same(staged,identity)){
    if(fingerprint(await inspectSignaturePublication(target))!==fingerprint(previous))throw runtimeError('RUNTIME_CHANGED');movedOld=false;movedNew=false;
   }else if(same(retained,previousIdentity)&&current===null&&same(staged,identity)){movedOld=true;movedNew=false;}
   else if(same(retained,previousIdentity)&&same(current,identity)&&staged===null){movedOld=true;movedNew=true;}
   else throw runtimeError('RUNTIME_CHANGED');
  }catch{throw Object.assign(runtimeError('CLEANUP_FAILED'),details,{preserveScratch:true});}
  if(movedOld){
   try{
    if(movedNew){const current=await fs.lstat(target);if(current.dev!==identity.dev||current.ino!==identity.ino||await exists(publish))throw runtimeError('RUNTIME_CHANGED');await fs.rename(target,publish);}
    if(await exists(target))throw runtimeError('RUNTIME_CHANGED');
    await fs.rename(old,target);
    if(fingerprint(await inspectSignaturePublication(target))!==fingerprint(previous))throw runtimeError('RUNTIME_CHANGED');
    await syncDirectory(parent);
    await fs.writeFile(path.join(backup,'rolled-back.json'),JSON.stringify({...journal,status:'REFRESH_ROLLED_BACK'}),{flag:'wx',mode:0o600,flush:true});await syncDirectory(backup);
   }catch{throw Object.assign(runtimeError('CLEANUP_FAILED'),details,{preserveScratch:true});}
  }
  throw Object.assign(runtimeError('SIGNATURE_REFRESH_FAILED'),details,{previousRestored:movedOld,preserveScratch:true});
 }
}
