import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {verifySourceBundle} from '../scripts/deployment/build-source-bundle.mjs';

const candidate=process.env.DOCUMENT_SOURCE_CANDIDATE;
test('actual packaged document CLI entrypoints start with only packaged source and installed dependencies',{
 skip:process.platform==='linux'&&candidate?false:'Explicit Linux source candidate required',timeout:60000
},async t=>{
 assert.match(candidate,/^\/home\/exampleuser\/example\/projects\/bidwise-internal\/document-source-candidate\.[A-Za-z0-9]+$/);
 const before=await verifySourceBundle(candidate),run=promisify(execFile);
 for(const script of ['scripts/deployment/collect-postgres-documents.mjs','scripts/deployment/process-postgres-documents.mjs','scripts/deployment/prepare-postgres-document-candidates.mjs','scripts/deployment/prepare-document-runtime.mjs','scripts/collect-tender-documents.mjs','scripts/process-tender-documents.mjs','scripts/prepare-document-candidates.mjs']){
  await t.test(script,async()=>{
   const {stdout,stderr}=await run(process.execPath,[script,'--help'],{cwd:candidate,env:{PATH:'/usr/bin:/bin',HOME:candidate,LANG:'C',PGHOST:'SYNTHETIC_MUST_NOT_CONNECT'},timeout:5000,maxBuffer:32768});
   assert.ok(stdout.trim().length>0);assert.equal(stderr,'');assert.ok(!stdout.includes('SYNTHETIC_MUST_NOT_CONNECT'));
  });
 }
 assert.deepEqual(await verifySourceBundle(candidate),before);
 t.diagnostic(JSON.stringify({sourceHash:before.sourceHash,files:before.files,sourceUnchanged:true,cliMode:'HELP_ONLY',actualDocumentProcessing:'NOT_RUN',newServiceIdentity:'NOT_VERIFIED'}));
});
