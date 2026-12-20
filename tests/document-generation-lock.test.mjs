import test from 'node:test';import assert from 'node:assert/strict';import {mkdir,mkdtemp,realpath,rm,access} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {withDocumentGenerationLock} from '../src/server/document-generation-lock.mjs';
import {processQuarantinedRun} from '../src/server/ingestion/document-processing.mjs';
test('publisher and approval cannot interleave through shared generation lock; releases on success/error',async t=>{
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'document-lock-')));await mkdir(path.join(cwd,'.runtime'),{mode:0o700});t.after(()=>rm(cwd,{recursive:true,force:true}));let resume,entered;const ready=new Promise(r=>entered=r);let committed=false;
 const decision=withDocumentGenerationLock(cwd,async()=>{entered();await new Promise(r=>resume=r);committed=true;});await ready;
 let published=false;await assert.rejects(withDocumentGenerationLock(cwd,async()=>{published=true;}),{code:'SYNC_BUSY'});
 await assert.rejects(processQuarantinedRun({cwd,run:'run-synthetic'}),{code:'SYNC_BUSY'});assert.equal(published,false);assert.equal(committed,false);resume();await decision;assert.equal(committed,true);
 await withDocumentGenerationLock(cwd,async()=>{published=true;});assert.equal(published,true);await assert.rejects(withDocumentGenerationLock(cwd,async()=>{throw new Error('synthetic-callback-error');}),{message:'synthetic-callback-error'});await assert.rejects(access(path.join(cwd,'.runtime/document-generation.lock')),{code:'ENOENT'});
});
test('orphaned lock is never stolen or removed by a competing caller',async t=>{
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'document-lock-')));await mkdir(path.join(cwd,'.runtime/document-generation.lock'),{recursive:true,mode:0o700});t.after(()=>rm(cwd,{recursive:true,force:true}));await assert.rejects(withDocumentGenerationLock(cwd,async()=>{}),{code:'SYNC_BUSY'});await access(path.join(cwd,'.runtime/document-generation.lock'));
});
