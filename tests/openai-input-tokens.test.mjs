import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {setTimeout as sleep} from 'node:timers/promises';
import {createOpenAIInputTokenCounter,verifiedTokenCountReceipt} from '../src/server/providers/openai-input-tokens.mjs';
import {prepareGenerativeWire,OPENAI_INPUT_TOKENS_ENDPOINT} from '../src/server/generative-wire.mjs';import {sha} from '../src/server/generative-contract.mjs';
import {generativeInput,model,apiKey} from './helpers/generative-fixture.mjs';
import {createServer} from 'node:http';
import {spawnSync} from 'node:child_process';
function fixture(extra={}){const calls=[],grants=[],audits=[],request={requestId:randomUUID(),input:generativeInput(),sourceScopeHash:sha('synthetic current source scope')};const options={apiKey,model,maxOutputTokens:256,timeoutMs:1000,authorizeDisclosure:async binding=>{grants.push(binding);return {operationId:randomUUID(),policyId:sha('synthetic disclosure consent'),binding,validUntil:new Date(Date.now()+60000).toISOString(),sourceValidUntil:new Date(Date.now()+60000).toISOString(),dataControlsAcknowledged:true,countChargeAcknowledged:true};},auditCount:async outcome=>{audits.push(outcome);return true;},fetchImpl:async(url,opts)=>{calls.push({url,opts});return Response.json({object:'response.input_tokens',input_tokens:123});},...extra};return {options,request,calls,grants,audits};}
test('exact approved context is counted once, audited without content, and issued as immutable wire-compatible evidence',async()=>{
 const x=fixture(),run=createOpenAIInputTokenCounter(x.options),result=await run(x.request),r=verifiedTokenCountReceipt(result),wire=prepareGenerativeWire(x.request.input,{model,maxOutputTokens:256});assert.equal(x.calls.length,1);assert.equal(x.calls[0].url,OPENAI_INPUT_TOKENS_ENDPOINT);assert.equal(x.calls[0].opts.body,wire.tokenCountBody);assert.equal(x.calls[0].opts.redirect,'error');assert.equal(r.requestBodyHash,wire.requestBodyHash);assert.equal(r.tokenCountBodyHash,wire.tokenCountBodyHash);assert.equal(r.inputTokens,123);assert.equal(r.credentialFingerprint,sha(apiKey));assert.equal(result.generationPerformed,false);assert.equal(result.executionAllowed,false);assert.equal(result.modelBinding,'REQUEST_ONLY');assert.equal(x.audits[0].chargeStatus,'UNKNOWN');assert.ok(!JSON.stringify([...x.grants,...x.audits]).includes('영상 장비'));assert.ok(!JSON.stringify(result).includes(apiKey));assert.ok(Object.isFrozen(r));assert.throws(()=>verifiedTokenCountReceipt(structuredClone(result)),{code:'INPUT_INVALID'});await assert.rejects(run(x.request),{code:'POLICY_DENIED'});assert.equal(x.calls.length,1);
});
test('missing configuration, unsafe input, denied or mismatched consent never sends',async()=>{
 for(const key of ['apiKey','model','authorizeDisclosure','auditCount']){const x=fixture();delete x.options[key];assert.throws(()=>createOpenAIInputTokenCounter(x.options),{code:'CONFIG_INVALID'});}
 for(const mutation of [g=>g.binding.sourceScopeHash='0'.repeat(64),g=>g.binding.endpoint='https://example.invalid',g=>g.countChargeAcknowledged=false,g=>g.dataControlsAcknowledged=false,g=>g.binding.model='wrong']){const x=fixture(),auth=x.options.authorizeDisclosure;x.options.authorizeDisclosure=async b=>{const g=await auth(b);mutation(g);return g;};await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'RESERVATION_INVALID'});assert.equal(x.calls.length,0);}
 const denied=fixture({authorizeDisclosure:async()=>{throw Error('PRIVATE_SENTINEL');}});await assert.rejects(createOpenAIInputTokenCounter(denied.options)(denied.request),{code:'POLICY_DENIED'});assert.equal(denied.calls.length,0);
 const bad=fixture();bad.request.input=generativeInput(['password: hidden-secret']);await assert.rejects(createOpenAIInputTokenCounter(bad.options)(bad.request),{code:'INPUT_UNSAFE'});assert.equal(bad.grants.length,0);
});
test('expired source/consent and cancellation after authorization audit NOT_SENT',async()=>{
 for(const field of ['validUntil','sourceValidUntil']){const x=fixture(),auth=x.options.authorizeDisclosure;x.options.authorizeDisclosure=async b=>({...await auth(b),[field]:new Date(Date.now()-1).toISOString()});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'POLICY_DENIED',attempted:false});assert.equal(x.calls.length,0);assert.equal(x.audits[0].chargeStatus,'NOT_SENT');}
 const controller=new AbortController(),x=fixture(),auth=x.options.authorizeDisclosure;x.options.authorizeDisclosure=async b=>{const g=await auth(b);controller.abort();return g;};await assert.rejects(createOpenAIInputTokenCounter(x.options)({...x.request,signal:controller.signal}),{code:'CANCELLED',attempted:false});assert.equal(x.calls.length,0);assert.equal(x.audits[0].chargeStatus,'NOT_SENT');
});
test('caller mutation during authorization cannot alter the hashed wire request',async()=>{
 const x=fixture(),before=prepareGenerativeWire(x.request.input,{model,maxOutputTokens:256}),auth=x.options.authorizeDisclosure;x.options.authorizeDisclosure=async b=>{x.request.input.sources[0].text='Changed';return auth(b);};await createOpenAIInputTokenCounter(x.options)(x.request);assert.equal(x.calls[0].opts.body,before.tokenCountBody);
});
test('malformed, contaminated and oversized responses are audited failures, never count receipts',async()=>{
 const responses=[()=>Response.json({object:'response.input_tokens',input_tokens:-1}),()=>Response.json({object:'response.input_tokens',input_tokens:1.5}),()=>Response.json({object:'response.input_tokens',input_tokens:8388609}),()=>Response.json({object:'wrong',input_tokens:1}),()=>Response.json({object:'response.input_tokens',input_tokens:1,model:'unexpected'}),()=>new Response('{'),()=>new Response(new Uint8Array([255]),{headers:{'content-type':'application/json'}}),()=>new Response(' '.repeat(4097),{headers:{'content-type':'application/json'}}),()=>Response.json({object:apiKey,input_tokens:10})];
 for(const response of responses){const x=fixture({fetchImpl:async()=>response()});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),e=>['OUTPUT_INVALID','OUTPUT_UNSAFE','RESPONSE_TOO_LARGE'].includes(e.code)&&e.attempted===true);assert.equal(x.audits.length,1);assert.equal(x.audits[0].status,'FAILED');assert.equal(x.audits[0].chargeStatus,'UNKNOWN');assert.equal(x.audits[0].inputTokens,null);assert.ok(!JSON.stringify(x.audits).includes(apiKey));}
});
test('HTTP failure skips private error body; network failures retain unknown charge and never retry',async()=>{
 let read=false;const x=fixture({fetchImpl:async()=>({ok:false,body:{cancel:async()=>{}},text:async()=>{read=true;return 'PRIVATE';}})});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'HTTP_ERROR',attempted:true});assert.equal(read,false);const y=fixture({fetchImpl:async()=>{throw Error('PRIVATE');}});await assert.rejects(createOpenAIInputTokenCounter(y.options)(y.request),{code:'NETWORK_ERROR',attempted:true});assert.equal(y.audits[0].chargeStatus,'UNKNOWN');
});
test('deadline includes body; late fetches and externally cancelled reads cannot issue evidence',async()=>{
 let cancelled=0;const x=fixture({timeoutMs:25,fetchImpl:async()=>new Response(new ReadableStream({cancel(){cancelled++;}}),{headers:{'content-type':'application/json'}})});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'TIMEOUT',attempted:true});assert.ok(cancelled>0);assert.equal(x.audits[0].inputTokens,null);
 const gate=Promise.withResolvers(),y=fixture({timeoutMs:25,fetchImpl:()=>gate.promise});await assert.rejects(createOpenAIInputTokenCounter(y.options)(y.request),{code:'TIMEOUT'});gate.resolve(new Response(new ReadableStream({cancel(){cancelled++;}})));await sleep(10);assert.equal(y.audits[0].inputTokens,null);assert.ok(cancelled>=2);
 const c=new AbortController(),z=fixture({fetchImpl:async()=>{c.abort();return Response.json({object:'response.input_tokens',input_tokens:10});}});await assert.rejects(createOpenAIInputTokenCounter(z.options)({...z.request,signal:c.signal}),{code:'CANCELLED',attempted:true});assert.equal(z.audits[0].inputTokens,null);
});
test('audit failure or consent expiry during audit withholds otherwise valid measured counts',async()=>{
 for(const auditCount of [async()=>false,async()=>{throw Error('PRIVATE');}]){const x=fixture({auditCount});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'AUDIT_UNAVAILABLE',attempted:true});}
 const x=fixture(),auth=x.options.authorizeDisclosure;x.options.authorizeDisclosure=async b=>({...await auth(b),validUntil:new Date(Date.now()+40).toISOString()});x.options.auditCount=async()=>{await sleep(60);return true;};await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'POLICY_DENIED',attempted:true});
});
test('authorization and audit callbacks have bounded waits; late acknowledgments cannot publish', {timeout:15000},async()=>{
 const x=fixture({authorizeDisclosure:()=>new Promise(()=>{})});await assert.rejects(createOpenAIInputTokenCounter(x.options)(x.request),{code:'AUTHORIZATION_UNAVAILABLE'});assert.equal(x.calls.length,0);const y=fixture({auditCount:()=>new Promise(()=>{})});await assert.rejects(createOpenAIInputTokenCounter(y.options)(y.request),{code:'AUDIT_UNAVAILABLE',attempted:true});
});
test('overdue synchronous completions cannot outrun timers or publish late measurements',{timeout:15000},async()=>{
 const block=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
 const a=fixture(),auth=a.options.authorizeDisclosure;a.options.authorizeDisclosure=async b=>{block(5050);return auth(b);};
 await assert.rejects(createOpenAIInputTokenCounter(a.options)(a.request),{code:'AUTHORIZATION_UNAVAILABLE',attempted:false});assert.equal(a.calls.length,0);assert.equal(a.audits.length,0);
 const n=fixture({timeoutMs:25,fetchImpl:async()=>{block(80);return Response.json({object:'response.input_tokens',input_tokens:123});}});
 await assert.rejects(createOpenAIInputTokenCounter(n.options)(n.request),{code:'TIMEOUT',attempted:true});assert.equal(n.audits[0].status,'FAILED');assert.equal(n.audits[0].inputTokens,null);assert.equal(n.audits[0].responseHash,null);
 const a2=fixture({auditCount:async()=>{block(5050);return true;}});await assert.rejects(createOpenAIInputTokenCounter(a2.options)(a2.request),{code:'AUDIT_UNAVAILABLE',attempted:true});assert.equal(a2.calls.length,1);
});
test('pre-network wall rollback and overdue monotonic start do not create unhandled abort rejections',()=>{
 for(const mode of ['wall','monotonic']){
  const script=`
   import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {performance} from 'node:perf_hooks';
   import {createOpenAIInputTokenCounter} from './src/server/providers/openai-input-tokens.mjs';import {sha} from './src/server/generative-contract.mjs';import {generativeInput,model,apiKey} from './tests/helpers/generative-fixture.mjs';
   const at=Date.now(),until=new Date(at+60000).toISOString();let clockReads=0,sends=0,audits=[];
   const run=createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens:256,timeoutMs:25,authorizeDisclosure:async binding=>({operationId:randomUUID(),policyId:sha('synthetic'),binding,validUntil:until,sourceValidUntil:until,dataControlsAcknowledged:true,countChargeAcknowledged:true}),auditCount:async o=>{audits.push(o);return true;},fetchImpl:async()=>{sends++;throw Error('unexpected send');}});
   const input=generativeInput();
   if(${JSON.stringify(mode)}==='wall')Date.now=()=>++clockReads>=3?at-1:at;
   else Object.defineProperty(performance,'now',{configurable:true,value:()=>++clockReads>=5?100:0});
   await assert.rejects(run({requestId:randomUUID(),input,sourceScopeHash:sha('synthetic scope')}),{code:${JSON.stringify(mode==='wall'?'POLICY_DENIED':'TIMEOUT')},attempted:false});
   await new Promise(resolve=>setImmediate(resolve));assert.equal(sends,0);assert.equal(audits.length,1);assert.equal(audits[0].chargeStatus,'NOT_SENT');assert.equal(audits[0].inputTokens,null);console.log('STRICT_CHILD_PASS');
  `;
  const child=spawnSync(process.execPath,['--unhandled-rejections=strict','--input-type=module','-e',script],{cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:10000});assert.equal(child.error,undefined);assert.equal(child.status,0,child.stderr);assert.equal(child.stdout.trim(),'STRICT_CHILD_PASS');
 }
});
test('real loopback HTTP sends the exact count body and rejects redirects without forwarding credentials',async t=>{
 const received=[];let redirected=0;
 const server=createServer(async(req,res)=>{
  if(req.url==='/redirect-target'){redirected++;res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
  let body='';for await(const chunk of req)body+=chunk;
  received.push({url:req.url,body,authorization:req.headers.authorization,method:req.method});
  if(req.url==='/redirect'){res.writeHead(307,{location:'/redirect-target'});res.end();return;}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'response.input_tokens',input_tokens:321}));
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const base=`http://127.0.0.1:${server.address().port}`;
 for(const path of ['/count','/redirect']){
  const x=fixture({fetchImpl:(url,options)=>{assert.equal(url,OPENAI_INPUT_TOKENS_ENDPOINT);assert.equal(options.redirect,'error');return fetch(base+path,options);}}),run=createOpenAIInputTokenCounter(x.options);
  if(path==='/count'){const result=await run(x.request);assert.equal(verifiedTokenCountReceipt(result).inputTokens,321);assert.equal(x.audits[0].status,'SUCCEEDED');}
  else{await assert.rejects(run(x.request),{code:'NETWORK_ERROR',attempted:true});assert.equal(x.audits[0].chargeStatus,'UNKNOWN');}
  assert.equal(received.at(-1).body,prepareGenerativeWire(x.request.input,{model,maxOutputTokens:256}).tokenCountBody);
  assert.equal(received.at(-1).authorization,`Bearer ${apiKey}`);assert.equal(received.at(-1).method,'POST');
 }
 assert.equal(received.length,2);assert.equal(redirected,0);
});
