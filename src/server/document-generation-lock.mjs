import {mkdir,lstat,realpath,rmdir} from 'node:fs/promises';import path from 'node:path';
import {WorkflowError} from '../domain/workflow.mjs';
// Cooperative cross-process lock: all supported processing publishers and decision
// writers participate. Never steal an orphan: operator verifies dead processes.
// Does not defend against a hostile same-UID writer (production isolation gate).
export async function withDocumentGenerationLock(cwd,work){
 if(!path.isAbsolute(cwd)||typeof work!=='function')throw new WorkflowError('VALIDATION_ERROR');
 const root=path.join(cwd,'.runtime'),lock=path.join(root,'document-generation.lock');let owned=false,working=false;
 try{
  const r=await lstat(root);if(!r.isDirectory()||r.isSymbolicLink()||r.uid!==process.getuid()||(r.mode&0o022)||await realpath(root)!==root)throw new WorkflowError('STATE_INVALID');
  try{await mkdir(lock,{mode:0o700});owned=true;}catch(e){if(e.code==='EEXIST')throw new WorkflowError('SYNC_BUSY');throw e;}
  working=true;return await work();
 }catch(e){if(working||e instanceof WorkflowError)throw e;throw new WorkflowError('STATE_INVALID');}
 finally{if(owned)try{await rmdir(lock);}catch{throw new WorkflowError('DB_UNAVAILABLE');}}
}
