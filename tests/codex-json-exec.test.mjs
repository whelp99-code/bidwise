import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCodexJsonExecutor} from '../scripts/deployment/codex-json-exec.mjs';
const fixture=fileURLToPath(new URL('./helpers/codex-process-fixture.mjs',import.meta.url));
const input=()=>({requestId:randomUUID(),prompt:'합성 검증',outputSchema:{type:'object'},validateOutput:value=>value.ok===true});
async function setup(t,mode,options={}){
 const root=await mkdtemp(join(tmpdir(),'codex-exec-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let calls=0;
 const run=createCodexJsonExecutor({tempRoot:root,timeoutMs:3000,spawnImpl:(_binary,args,opts)=>{
  calls++;assert.ok(args.includes('--ignore-user-config'));assert.ok(args.includes('--ignore-rules'));assert.ok(args.includes('--ephemeral'));
  return spawn(process.execPath,[fixture,mode,join(root,'descendant.pid')],opts);
 },...options});
 return {run,root,calls:()=>calls};
}
test('real child JSON completion preserves private temp, filtered environment and uncertain billing',async t=>{
 const x=await setup(t,'success'),args=input(),r=await x.run(args);
 assert.equal(r.status,'SUCCEEDED');assert.equal(r.requestId,args.requestId);assert.equal(r.attempted,true);assert.equal(r.completed,true);
 assert.equal(r.output.input,args.prompt);assert.equal(r.output.privateTemp,true);assert.equal(r.output.privateSchema,true);assert.equal(r.output.inheritedKey,false);
 assert.deepEqual(r.usage,{inputTokens:10,cachedInputTokens:0,outputTokens:4});assert.equal(r.durableEvidence,false);assert.equal(r.publicationAllowed,false);assert.equal(r.billingBasis,'UNKNOWN');
 assert.equal(x.calls(),1);assert.deepEqual(await readdir(x.root),[]);
});
test('temp preparation fails before spawn and does not expose local paths',async t=>{
 const x=await setup(t,'success',{tempRoot:join(tmpdir(),randomUUID(),'missing')}),r=await x.run(input());
 assert.equal(r.code,'TEMP_UNAVAILABLE');assert.equal(r.attempted,false);assert.equal(x.calls(),0);assert.equal(r.output,null);assert.equal(r.cleanup,'NOT_NEEDED');
});
test('missing binary is bounded and cleaned up',async t=>{
 const x=await setup(t,'success',{binary:'/nonexistent/codex',spawnImpl:spawn}),r=await x.run(input());
 assert.equal(r.code,'SPAWN_FAILED');assert.equal(r.attempted,false);assert.equal(r.cleanup,'CONFIRMED');assert.deepEqual(await readdir(x.root),[]);
});
test('pre-cancellation cannot create temporary files or spawn',async t=>{
 const x=await setup(t,'success'),r=await x.run({...input(),signal:AbortSignal.abort()});assert.equal(r.code,'CANCELLED');assert.equal(x.calls(),0);assert.equal(r.attempted,false);assert.deepEqual(await readdir(x.root),[]);
});
test('timeout waits for forced process termination and removes owned temp',async t=>{
 const x=await setup(t,'hang',{timeoutMs:150}),r=await x.run(input());assert.equal(r.code,'TIMEOUT');assert.equal(r.attempted,true);assert.equal(r.output,null);assert.equal(r.cleanup,'CONFIRMED');assert.deepEqual(await readdir(x.root),[]);
});
test('cancellation after spawn returns uncertainty without a successful output',async t=>{
 const x=await setup(t,'hang'),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),150);
 try{const r=await x.run({...input(),signal:controller.signal});assert.equal(r.code,'CANCELLED');assert.equal(r.attempted,true);assert.equal(r.output,null);assert.equal(r.cleanup,'CONFIRMED');}finally{clearTimeout(timer);}
});
test('protocol and tool failures never release an earlier answer',async t=>{
 for(const mode of ['tool','incomplete','trailing','duplicate','large','limit','null','wrong-shape']){
  const x=await setup(t,mode),r=await x.run(input());assert.equal(r.status,'FAILED',mode);assert.equal(r.output,null,mode);assert.equal(r.automaticRetry,false);assert.equal(x.calls(),1);assert.equal(r.cleanup,'CONFIRMED');
  if(mode==='limit'){assert.deepEqual(r.diagnosticCategories,['LIMIT']);assert.ok(!JSON.stringify(r).includes('private-fixture-value'));}
 }
});
test('invalid stream interrupts a hanging child before the full runtime deadline',async t=>{
 for(const mode of ['invalid-utf8','invalid-json']){const x=await setup(t,mode),r=await x.run(input());assert.equal(r.code,'PROTOCOL_INVALID');assert.equal(r.cleanup,'CONFIRMED');}
});
test('timeout terminates inherited pipes held by a descendant in the owned process group',async t=>{
 const x=await setup(t,'descendant',{timeoutMs:200}),r=await x.run(input());assert.equal(r.code,'TIMEOUT');assert.equal(r.cleanup,'CONFIRMED');assert.deepEqual(await readdir(x.root),[]);
});
test('a product output validator is mandatory',async t=>{
 const x=await setup(t,'success'),args=input();delete args.validateOutput;
 await assert.rejects(x.run(args),/CODEX_EXEC_INPUT_INVALID/);assert.equal(x.calls(),0);
});
test('parent close cannot cancel termination of a pipe-free same-group descendant',async t=>{
 const x=await setup(t,'pipe-free-descendant',{timeoutMs:300});let pid;
 try{
  const r=await x.run(input());pid=Number(await readFile(join(x.root,'descendant.pid'),'utf8'));
  assert.equal(r.code,'TIMEOUT');assert.equal(r.cleanup,'CONFIRMED');
  let alive=true;
  for(let i=0;i<50;i++){
   try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH'){alive=false;break;}throw e;}
   if(process.platform==='linux'){
    try{if((await readFile('/proc/'+pid+'/stat','utf8')).split(') ')[1]?.startsWith('Z ')){alive=false;break;}}catch(e){if(e.code==='ENOENT'){alive=false;break;}throw e;}
   }
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(alive,false,'descendant has terminated');
 }finally{if(pid)try{process.kill(pid,'SIGKILL');}catch{}}
});
