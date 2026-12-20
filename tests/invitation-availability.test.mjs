import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
import {WorkflowError} from '../src/domain/workflow.mjs';
import {validateInvitationPage} from '../public/invitations.js';

async function fixture(t,{authenticated=true,accessError,accessResult,configured=false}={}){
 const principal={organizationId:randomUUID(),actorId:randomUUID()},sessionId=randomUUID(),calls={access:0,list:0,execute:0};let handler;
 const server=createServer((req,res)=>handler.handle(req,res,{pathname:new URL(req.url,origin).pathname,requestId:randomUUID()}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`;
 handler=createWorkspaceHttp({origin,csrfSecret:'synthetic-only-secret-longer-than-32',kernel:{resolvePrincipal:async()=>authenticated?principal:null,auth:{api:{getSession:async()=>({user:{id:principal.actorId},session:{id:sessionId}})}}},readRepository:{list(){},get(){}},workflowRepository:{execute(){}},userManagementRepository:{list(){},execute(){},async checkAccess(input){calls.access++;assert.deepEqual(input,{principal,afterId:null});if(accessError)throw accessError;return accessResult??{organizationId:principal.organizationId,asOf:'2026-09-12T00:00:00.000Z'};}},invitationRepository:configured?{async list(){calls.list++;throw Error('private database');},async execute(){calls.execute++;throw Error('private database');}}:undefined});
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const call=async(path='/api/v1/invitations',options={})=>{const r=await fetch(origin+path,{...options,headers:{origin,...options.headers}});return {status:r.status,headers:r.headers,body:await r.json()};};return {call,calls,principal};
}
test('unconfigured GET returns authenticated capability state, not a fake list or DB outage',async t=>{
 const x=await fixture(t),r=await x.call();assert.equal(r.status,200);assert.equal(validateInvitationPage(r.body).availability,'NOT_CONFIGURED');assert(!Object.hasOwn(r.body,'items'));assert.match(r.headers.get('cache-control'),/no-store/);assert.deepEqual(x.calls,{access:1,list:0,execute:0});assert.equal((await x.call('/api/v1/invitations?afterId=bad')).status,400);
});
test('unconfigured state still requires authentication and current Admin access',async t=>{
 for(const [options,status]of [[{authenticated:false},401],[{accessError:new WorkflowError('FORBIDDEN')},403],[{accessError:new WorkflowError('NOT_FOUND')},404],[{accessError:Error('private auth db')},503]]){const x=await fixture(t,options),r=await x.call();assert.equal(r.status,status);assert(!JSON.stringify(r.body).includes('private'));assert(!Object.hasOwn(r.body,'availability'));}
});
test('disabled POST validates CSRF and payload, then returns an explicit non-configured error without writes',async t=>{
 const x=await fixture(t),csrf=(await x.call('/api/v1/session')).body.csrfToken,body=JSON.stringify({type:'ISSUE',id:randomUUID(),requestId:randomUUID(),expectedVersion:0,payload:{email:'qa@example.invalid',role:'Viewer'}}),options={method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body};
 assert.equal((await x.call('/api/v1/invitations',{...options,headers:{'content-type':'application/json'}})).status,403);assert.equal((await x.call('/api/v1/invitations',{...options,body:'{'})).status,400);
 const r=await x.call('/api/v1/invitations',options);assert.equal(r.status,503);assert.equal(r.body.error.code,'INVITATIONS_NOT_CONFIGURED');assert.equal(new WorkflowError('INVITATIONS_NOT_CONFIGURED').status,503);assert.equal(x.calls.execute,0);
});
test('configured repository failure remains DB_UNAVAILABLE and malformed access proof cannot pass',async t=>{
 const x=await fixture(t,{configured:true}),r=await x.call();assert.equal(r.status,503);assert.equal(r.body.error.code,'DB_UNAVAILABLE');assert.equal(x.calls.access,0);
 for(const accessResult of [{organizationId:randomUUID(),asOf:'2026-09-12T00:00:00.000Z'},{}, {asOf:'not a date'}]){const f=await fixture(t,{accessResult}),result=await f.call();assert.equal(result.status,503);assert.equal(result.body.error.code,'DB_UNAVAILABLE');}
});
