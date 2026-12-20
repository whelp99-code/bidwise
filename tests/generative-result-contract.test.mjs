import test from 'node:test';import assert from 'node:assert/strict';
import {detachGenerativeData,validateStoredGenerativeResult} from '../src/server/generative-result.mjs';
import {createOpenAIResponsesTransport,verifiedGenerativeResult} from '../src/server/providers/openai-responses.mjs';
import {transportFixture} from './helpers/generative-fixture.mjs';
test('only the same-process issued recursively immutable generation carries the transport binding',async()=>{
 const f=transportFixture(),r=await createOpenAIResponsesTransport(f.options)(f.request),b=verifiedGenerativeResult(r);
 assert.equal(b.requestId,f.request.requestId);assert.ok(Object.isFrozen(b));assert.ok(Object.isFrozen(r.analyses[0].items[0].citations[0]));assert.throws(()=>r.audit.status='FAILED',TypeError);
 assert.throws(()=>verifiedGenerativeResult(structuredClone(r)),{code:'INPUT_INVALID'});assert.deepEqual(validateStoredGenerativeResult(structuredClone(r),f.request.input,b),r);
});
test('stored generation rejects altered flags source model quote hash and extra citation properties',async()=>{
 const f=transportFixture(),r=await createOpenAIResponsesTransport(f.options)(f.request),b=verifiedGenerativeResult(r);
 for(const change of [x=>x.analysisReady=true,x=>x.modelVersion='other',x=>x.inputHash='f'.repeat(64),x=>x.analyses[0].items[0].citations[0].quoteHash='f'.repeat(64),x=>x.analyses[0].items[0].citations[0].extra='unsafe',x=>x.audit.requestId='11111111-1111-4111-8111-111111111111']){const altered=structuredClone(r);change(altered);assert.throws(()=>validateStoredGenerativeResult(altered,f.request.input,b),{code:'OUTPUT_INVALID'});}
});
test('bounded JSON detachment rejects getters proxies cycles sparse arrays deep trees and non-finite numbers without executing accessors',()=>{
 let touches=0;const getter={get x(){touches++;return 1;}},proxy=new Proxy({},{getOwnPropertyDescriptor(){touches++;throw Error('executed');}}),cycle={};cycle.self=cycle;
 let deep={};for(let i=0;i<20;i++)deep={next:deep};const disguised=[];disguised.length=1;disguised['4294967295']='not an index';
 for(const v of [getter,proxy,cycle,new Array(2),disguised,deep,{n:NaN},{x:'a'.repeat(100)}])assert.throws(()=>detachGenerativeData(v,64),{code:'OUTPUT_INVALID'});
 assert.equal(touches,0);assert.deepEqual(detachGenerativeData({a:[1,null,true,'한글']}),{a:[1,null,true,'한글']});
});
