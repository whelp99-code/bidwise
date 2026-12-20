import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {performance} from 'node:perf_hooks';
import {createCodexEventStream} from './codex-event-stream.mjs';
import {createCodexDiagnosticCollector} from './codex-diagnostics.mjs';
import {isUuid} from '../../src/server/generative-contract.mjs';

// Internal transport candidate only, not authorization or durable execution proof.
// The caller must approve disclosure before invocation. Never expose this runner
// directly to HTTP. HOME still grants access to managed CLI auth: not FS isolation.
export function createCodexJsonExecutor({binary='/usr/bin/codex',tempRoot=tmpdir(),timeoutMs=55000,spawnImpl=spawn}={}) {
 if(process.platform==='win32'||!isAbsolute(binary)||!isAbsolute(tempRoot)||!Number.isInteger(timeoutMs)||timeoutMs<25||timeoutMs>55000||typeof spawnImpl!=='function')throw Error('CODEX_EXEC_CONFIG_INVALID');
 return async function execute({requestId,prompt,outputSchema,validateOutput,signal}={}) {
  if(!isUuid(requestId)||typeof prompt!=='string'||!prompt||Buffer.byteLength(prompt)>131072||typeof validateOutput!=='function'||signal!==undefined&&!(signal instanceof AbortSignal))throw Error('CODEX_EXEC_INPUT_INVALID');
  let schema;try{schema=JSON.stringify(outputSchema);}catch{throw Error('CODEX_EXEC_INPUT_INVALID');}
  if(!schema||Buffer.byteLength(schema)>131072||outputSchema?.type!=='object')throw Error('CODEX_EXEC_INPUT_INVALID');
  const startedAt=new Date().toISOString();let cwd,attempted=false,code=null,exitCode=null,output=null,usage=null,completed=false,cleanup='NOT_NEEDED',terminationUnconfirmed=false;
  const diagnostics=createCodexDiagnosticCollector();
  try {
   if(signal?.aborted){code='CANCELLED';return;}
   cwd=await mkdtemp(join(tempRoot,'bidwise-codex-json-'));cleanup='PENDING';
   const schemaPath=join(cwd,'output-schema.json');await writeFile(schemaPath,schema,{mode:0o600,flag:'wx'});
   if(signal?.aborted){code='CANCELLED';return;}
   await new Promise(resolve=>{
    let child,timer,killTimer,escapeTimer,closed=false,thread=false,turn=false,message=false,bytes=0,stderrBytes=0;
    const deadline=performance.now()+timeoutMs;
    const signalGroup=name=>{if(child?.pid)try{process.kill(-child.pid,name);}catch{try{child.kill(name);}catch{}}};
    const stop=reason=>{
     code??=reason;
     if(child&&!closed){signalGroup('SIGTERM');if(!killTimer)killTimer=setTimeout(()=>signalGroup('SIGKILL'),1000);
      if(!escapeTimer)escapeTimer=setTimeout(()=>{
       terminationUnconfirmed=true;code='PROCESS_TERMINATION_UNCONFIRMED';
       child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();child.unref();finish();
      },2000);
     }
    };
    const onAbort=()=>stop('CANCELLED');
    const env=Object.fromEntries(['HOME','PATH','LANG','SSL_CERT_FILE','SSL_CERT_DIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
    env.TMPDIR=cwd;
    const stream=createCodexEventStream(event=>{
     if(code)return;
     if(!event||typeof event!=='object'||completed){stop('PROTOCOL_INVALID');return;}
     if(event.type==='error'||event.type==='turn.failed'){diagnostics.push(JSON.stringify(event));stop('PROVIDER_FAILED');return;}
     if(event.type==='thread.started'){
      // Codex emits UUIDv7 thread IDs; the product request-ID validator only
      // accepts v1-v5 and must not be reused for this provider-owned field.
      if(thread||turn||typeof event.thread_id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(event.thread_id)){stop('PROTOCOL_INVALID');return;}thread=true;
     }else if(event.type==='turn.started'){
      if(!thread||turn){stop('PROTOCOL_INVALID');return;}turn=true;
     }else if(['item.started','item.updated','item.completed'].includes(event.type)){
      if(!turn||!event.item||!['agent_message','reasoning','todo_list'].includes(event.item.type)){stop('TOOL_OR_ITEM_REJECTED');return;}
      if(event.type==='item.completed'&&event.item.type==='agent_message'){
       if(message||typeof event.item.text!=='string'){stop('PROTOCOL_INVALID');return;}
       message=true;try{
        const parsed=JSON.parse(event.item.text);
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||validateOutput(structuredClone(parsed))!==true)throw Error('INVALID');
        output=parsed;
       }catch{stop('OUTPUT_INVALID');}
      }
     }else if(event.type==='turn.completed'){
      if(!turn||!message){stop('PROTOCOL_INVALID');return;}
      const u=event.usage;
      if(u&&['input_tokens','cached_input_tokens','output_tokens'].every(k=>Number.isSafeInteger(u[k])&&u[k]>=0)&&u.cached_input_tokens<=u.input_tokens)
       usage={inputTokens:u.input_tokens,cachedInputTokens:u.cached_input_tokens,outputTokens:u.output_tokens};
      completed=true;
     }else stop('PROTOCOL_INVALID');
    });
    const finish=()=>{
     if(closed)return;
     // Parent close does not imply its descendants exited. Complete escalation
     // for the owned group before cancelling timers, including pipe-free children.
     signalGroup('SIGKILL');
     closed=true;clearTimeout(timer);clearTimeout(killTimer);clearTimeout(escapeTimer);signal?.removeEventListener('abort',onAbort);
     if(performance.now()>=deadline)code??='TIMEOUT';
     if(!stream.finish().valid||!completed)code??='PROTOCOL_INVALID';
     if(exitCode!==0)code??='PROCESS_FAILED';
     resolve();
    };
    try{
     child=spawnImpl(binary,['exec','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','--sandbox','read-only','-c','features.shell_tool=false','-c','features.unified_exec=false','-c','web_search="disabled"','--output-schema',schemaPath,'--json','-'],{cwd,env,detached:true,stdio:['pipe','pipe','pipe']});
     child.once('spawn',()=>{if(signal?.aborted||code){stop(code??'CANCELLED');return;}attempted=true;child.stdin.end(prompt);});
     child.once('error',()=>{code??='SPAWN_FAILED';});
     child.once('close',value=>{exitCode=value;finish();});
     child.stdin.on('error',()=>stop('PIPE_FAILED'));
     child.stdout.on('data',chunk=>{if(code)return;bytes+=chunk.byteLength;if(bytes>1048576){stop('OUTPUT_LIMIT');return;}if(performance.now()>=deadline){stop('TIMEOUT');return;}if(!stream.push(chunk))stop('PROTOCOL_INVALID');});
     child.stderr.on('data',chunk=>{if(code)return;stderrBytes+=chunk.byteLength;if(stderrBytes>1048576){stop('OUTPUT_LIMIT');return;}diagnostics.push(chunk.toString());});
     signal?.addEventListener('abort',onAbort,{once:true});
     timer=setTimeout(()=>stop('TIMEOUT'),timeoutMs);if(signal?.aborted)onAbort();
    }catch{code??='SPAWN_FAILED';finish();}
   });
  }catch{code??='TEMP_UNAVAILABLE';}
  finally {
   if(cwd&&terminationUnconfirmed)cleanup='RETAINED_TERMINATION_UNCONFIRMED';
   else if(cwd)try{await rm(cwd,{recursive:true,force:true});cleanup='CONFIRMED';}catch{cleanup='UNCONFIRMED';code='CLEANUP_FAILED';}
   const diagnosticCategories=diagnostics.result();diagnostics.clear();
   if(signal?.aborted)code??='CANCELLED';
   // No raw stderr or intermediate model text, even on failure. An attempted
   // process is only possible disclosure, never proof of a billable model turn.
   return {status:code?'FAILED':'SUCCEEDED',requestId,startedAt,finishedAt:new Date().toISOString(),code,attempted,exitCode,completed,usage,
    output:code?null:output,diagnosticCategories:diagnosticCategories.filter(c=>c!=='UNCLASSIFIED'),cleanup,
    processTreeIsolation:'NOT_PROVEN',durableEvidence:false,publicationAllowed:false,billingBasis:'UNKNOWN',automaticRetry:false};
  }
 };
}
