import test from 'node:test';import assert from 'node:assert/strict';import{createServer}from'node:http';
import {createOpenAIResponsesTransport,OPENAI_RESPONSES_ENDPOINT} from '../src/server/providers/openai-responses.mjs';
import {GenerativeError} from '../src/server/generative-contract.mjs';
import {transportFixture,envelope,generativeOutput,apiKey,model} from './helpers/generative-fixture.mjs';
test('one native HTTP request carries minimized approved content and settles verified generation without enabling publication',async t=>{
 let received;const server=createServer(async(req,res)=>{const parts=[];for await(const p of req)parts.push(p);received={body:JSON.parse(Buffer.concat(parts)),key:req.headers.authorization};res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(envelope()));});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const f=transportFixture({fetchImpl:async(url,o)=>{assert.equal(url,OPENAI_RESPONSES_ENDPOINT);assert.equal(o.redirect,'error');return fetch(`http://127.0.0.1:${server.address().port}`,o);}}),r=await createOpenAIResponsesTransport(f.options)(f.request);
 assert.equal(received.key,'Bearer '+apiKey);assert.equal(received.body.model,model);assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.method,'GENERATIVE');assert.equal(r.semanticValidation,'NOT_RUN');assert.equal(r.analysisReady,false);assert.equal(r.publicationAllowed,false);assert.equal(r.externalTransfer,true);assert.equal(f.settled.length,1);assert.equal(f.settled[0].usage.totalTokens,180);assert.equal(f.settled[0].chargeStatus,'USAGE_REPORTED');assert.ok(!JSON.stringify(f.settled).includes(apiKey));assert.ok(!JSON.stringify(f.reserved).includes(f.request.input.sources[0].text));
});
test('missing config unsafe input policy denial expired or mismatched grants never invoke the transport',async()=>{
 assert.throws(()=>createOpenAIResponsesTransport(),{code:'CONFIG_INVALID'});
 for(const change of [g=>g.binding.inputHash='f'.repeat(64),g=>g.binding.model='other',g=>g.binding.credentialFingerprint='f'.repeat(64),g=>g.validUntil='2000-01-01T00:00:00.000Z',g=>g.dataControlsAcknowledged=false,g=>g.reservationId='bad']){const f=transportFixture(),auth=f.options.authorizeAndReserve;f.options.authorizeAndReserve=async b=>{const g=await auth(b);change(g);return g;};await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'RESERVATION_INVALID'});assert.equal(f.calls.length,0);}
 const f=transportFixture({authorizeAndReserve:async()=>{throw Error('PRIVATE_POLICY');}});await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code==='POLICY_DENIED'&&!e.message.includes('PRIVATE'));assert.equal(f.calls.length,0);
});
test('caller mutation during authorization cannot change the bound wire content',async()=>{
 const f=transportFixture(),auth=f.options.authorizeAndReserve;f.options.authorizeAndReserve=async binding=>{f.request.input.sources[0].text='PRIVATE_CHANGED';return auth(binding);};await createOpenAIResponsesTransport(f.options)(f.request);assert.ok(!f.calls[0].options.body.includes('PRIVATE_CHANGED'));assert.equal(f.settled[0].inputHash,f.reserved[0].inputHash);
});
test('refusal incomplete tools model mismatch corrupt output and unsafe content are settled and never retried',async()=>{
 for(const [code,change]of [['REFUSED',x=>x.output[1].content=[{type:'refusal',refusal:'PRIVATE_REFUSAL'}]],['INCOMPLETE',x=>x.status='incomplete'],['TOOL_OUTPUT_REJECTED',x=>x.output.push({type:'function_call',arguments:'PRIVATE_ARGS'})],['MODEL_MISMATCH',x=>x.model='other'],['OUTPUT_INVALID',x=>x.store=true],['OUTPUT_INVALID',x=>x.output[1].content[0].text='bad'],['OUTPUT_INVALID',x=>x.usage.output_tokens=9000]]){
  const f=transportFixture(),x=envelope();change(x);f.options.fetchImpl=async()=>{f.calls.push(1);return Response.json(x);};await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code===code&&e.attempted===true&&!e.message.includes('PRIVATE'));assert.equal(f.calls.length,1);assert.equal(f.settled.length,1);assert.equal(f.settled[0].status,'FAILED');
 }
});
test('HTTP/network failures do not read private error bodies and unknown usage is not zero cost',async()=>{
 for(const failure of ['http','network']){let canceled=false;const f=transportFixture({fetchImpl:async()=>{if(failure==='network')throw Error('PRIVATE_NETWORK');return new Response(new ReadableStream({cancel(){canceled=true;}}),{status:429});}});await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code===(failure==='http'?'HTTP_ERROR':'NETWORK_ERROR')&&!e.message.includes('PRIVATE'));assert.equal(f.settled[0].usage,null);assert.equal(f.settled[0].chargeStatus,'UNKNOWN');if(failure==='http')assert.equal(canceled,true);}
});
test('deadline covers a stalled body and cancels it; external abort also terminates promptly',async()=>{
 for(const external of [false,true]){let canceled=false;const controller=new AbortController(),f=transportFixture({timeoutMs:external?1000:40,fetchImpl:async()=>new Response(new ReadableStream({cancel(){canceled=true;}}),{headers:{'content-type':'application/json'}})});const start=performance.now(),pending=createOpenAIResponsesTransport(f.options)({...f.request,signal:controller.signal});if(external)setTimeout(()=>controller.abort(),10);await assert.rejects(pending,{code:external?'CANCELLED':'TIMEOUT'});assert.ok(performance.now()-start<500);assert.equal(canceled,true);assert.equal(f.settled.length,1);assert.equal(f.settled[0].chargeStatus,'UNKNOWN');}
});
test('late fetch completion cannot publish or leak an unread body after a timeout',async()=>{
 let finish,canceled=false;const f=transportFixture({timeoutMs:25,fetchImpl:()=>new Promise(r=>finish=r)}),pending=createOpenAIResponsesTransport(f.options)(f.request);await assert.rejects(pending,{code:'TIMEOUT'});finish(new Response(new ReadableStream({cancel(){canceled=true;}}),{headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,10));assert.equal(canceled,true);assert.equal(f.settled.length,1);
});
test('body bytes are bounded independent of Content-Length and failure is audited',async()=>{
 const f=transportFixture({fetchImpl:async()=>new Response(' '.repeat(262145),{headers:{'content-type':'application/json'}})});await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'RESPONSE_TOO_LARGE'});assert.equal(f.settled.length,1);
});
test('settlement failure hides model results and preserves attempted state for reconciliation',async()=>{
 const f=transportFixture({settle:async()=>{throw Error('PRIVATE_DATABASE');}});await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code==='AUDIT_UNAVAILABLE'&&e.attempted&&!e.message.includes('PRIVATE'));
});
test('cross-section private output is rejected while reported usage is settled without source text',async()=>{
 const f=transportFixture(),x=envelope(),v=generativeOutput(f.request.input),template=v.analyses[0].items[0];['010','1234','5678'].forEach((value,i)=>v.analyses[i].items=[{...template,value}]);x.output[1].content[0].text=JSON.stringify(v);f.options.fetchImpl=async()=>Response.json(x);
 await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'OUTPUT_UNSAFE',attempted:true});assert.equal(f.settled.length,1);assert.equal(f.settled[0].usage.totalTokens,180);assert.equal(f.settled[0].chargeStatus,'USAGE_REPORTED');assert.ok(!JSON.stringify(f.settled).includes('"value":"010"'));assert.equal(Object.hasOwn(f.settled[0],'analyses'),false);
});
test('a key echoed in successful response metadata cannot enter audit or returned errors',async()=>{
 for(const place of ['id','text','usage']){
  const f=transportFixture(),x=envelope();if(place==='id')x.id='resp_'+apiKey;else if(place==='text')x.output[1].content[0].text=apiKey;else x.usage.privateEcho=apiKey;
  f.options.fetchImpl=async()=>Response.json(x);await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code==='OUTPUT_UNSAFE'&&!e.message.includes(apiKey));assert.equal(f.settled.length,1);assert.ok(!JSON.stringify(f.settled).includes(apiKey));assert.equal(f.settled[0].providerResponseId,null);assert.deepEqual(f.settled[0].usage,{inputTokens:100,outputTokens:80,totalTokens:180});assert.equal(f.settled[0].chargeStatus,'USAGE_REPORTED');
 }
 const f=transportFixture(),x=envelope();x.id='resp_'+apiKey;x.usage.total_tokens=181;f.options.fetchImpl=async()=>Response.json(x);await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'OUTPUT_UNSAFE'});assert.equal(f.settled[0].usage,null);assert.equal(f.settled[0].chargeStatus,'UNKNOWN');assert.equal(f.settled[0].providerResponseId,null);
});
test('cancellation before send still settles the reservation as NOT_SENT',async()=>{
 const controller=new AbortController(),f=transportFixture(),auth=f.options.authorizeAndReserve;f.options.authorizeAndReserve=async b=>{const g=await auth(b);controller.abort();return g;};await assert.rejects(createOpenAIResponsesTransport(f.options)({...f.request,signal:controller.signal}),{code:'CANCELLED'});assert.equal(f.calls.length,0);assert.equal(f.settled[0].chargeStatus,'NOT_SENT');assert.equal(f.settled[0].attempted,false);
});
test('native redirects never forward the synthetic authorization header to another endpoint',async t=>{
 let hits=0;const server=createServer((req,res)=>{if(req.url==='/trap'){hits++;res.end('unexpected');}else{res.writeHead(302,{location:'/trap'});res.end();}});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const f=transportFixture({fetchImpl:(_,opts)=>fetch(`http://127.0.0.1:${server.address().port}/start`,opts)});await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'NETWORK_ERROR'});assert.equal(hits,0);assert.equal(f.settled.length,1);assert.equal(f.settled[0].chargeStatus,'UNKNOWN');
});
test('authorization callback timeout never starts a request, even if reservation arrives late',{timeout:8000},async()=>{
 let release;const f=transportFixture(),auth=f.options.authorizeAndReserve;f.options.authorizeAndReserve=b=>new Promise(r=>release=async()=>r(await auth(b)));const start=performance.now();await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'AUTHORIZATION_UNAVAILABLE'});assert.ok(performance.now()-start>=4900&&performance.now()-start<7500);await release();await new Promise(r=>setTimeout(r,10));assert.equal(f.calls.length,0);assert.equal(f.settled.length,0); // Durable hook must reconcile this reservation; no budget refund is inferred.
});
test('stalled settlement is bounded and cannot return generated content',{timeout:8000},async()=>{
 const f=transportFixture({settle:()=>new Promise(()=>{})}),start=performance.now();await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),e=>e.code==='AUDIT_UNAVAILABLE'&&e.attempted);assert.ok(performance.now()-start>=4900&&performance.now()-start<7500);assert.equal(f.calls.length,1);
});
test('synchronous fetch stalls cannot evade the monotonic response deadline',async()=>{
 const f=transportFixture({timeoutMs:25,fetchImpl:async()=>{const until=performance.now()+50;while(performance.now()<until){}return Response.json(envelope());}});
 await assert.rejects(createOpenAIResponsesTransport(f.options)(f.request),{code:'TIMEOUT',attempted:true});assert.equal(f.settled.length,1);assert.equal(f.settled[0].status,'FAILED');assert.equal(f.settled[0].chargeStatus,'UNKNOWN');
});
test('cancellation or grant expiry during settlement prevents result issuance after its durable success audit',async()=>{
 for(const change of ['cancel','expire']){const controller=new AbortController(),f=transportFixture(),auth=f.options.authorizeAndReserve,settle=f.options.settle;
  f.options.authorizeAndReserve=async b=>{const g=await auth(b);if(change==='expire')g.validUntil=new Date(Date.now()+60).toISOString();return g;};
  f.options.settle=async o=>{const ack=await settle(o);if(change==='cancel')controller.abort();else await new Promise(r=>setTimeout(r,90));return ack;};
  await assert.rejects(createOpenAIResponsesTransport(f.options)({...f.request,signal:controller.signal}),{code:change==='cancel'?'CANCELLED':'POLICY_DENIED',attempted:true});assert.equal(f.settled[0].status,'SUCCEEDED');assert.equal(f.settled[0].chargeStatus,'USAGE_REPORTED');
 }
});
