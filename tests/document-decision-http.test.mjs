import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';import {randomUUID} from 'node:crypto';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
const principal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'},sessionId='33333333-3333-4333-8333-333333333333',tid='a'.repeat(64),did='b'.repeat(64);
test('document decision HTTP requires current session CSRF origin and exact document query before mutation',async t=>{
 let origin,signed=true,calls=0;const kernel={resolvePrincipal:async()=>signed?principal:null,auth:{api:{getSession:async()=>({user:{id:principal.actorId},session:{id:sessionId}})}}};
 const repo={get:async()=>({version:0}),execute:async v=>{calls++;assert.deepEqual(v.principal,principal);assert.equal(v.tenderId,tid);assert.equal(v.documentId,did);return {recorded:{version:1}};}};
 const server=createServer(async(req,res)=>{const h=createWorkspaceHttp({kernel,readRepository:{list:async()=>{},get:async()=>{}},workflowRepository:{execute:async()=>{}},documentDecisionRepository:repo,origin,csrfSecret:'synthetic-test-secret-at-least-32-chars'});await h.handle(req,res,{pathname:new URL(req.url,origin).pathname,requestId:randomUUID()});});await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;t.after(()=>new Promise(r=>server.close(r)));
 const route=origin+`/api/v1/tenders/${tid}/document-decisions?documentId=${did}`,csrf=(await (await fetch(origin+'/api/v1/session')).json()).csrfToken;
 const post=(headers={})=>fetch(route,{method:'POST',headers:{'content-type':'application/json',...headers},body:'{}'});
 assert.equal((await post()).status,403);assert.equal((await post({origin})).status,403);assert.equal((await post({origin:'https://outside.invalid','x-csrf-token':csrf})).status,403);assert.equal(calls,0);
 const r=await post({origin,'x-csrf-token':csrf});assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);assert.equal(calls,1);
 for(const suffix of ['&offset=0','&documentId='+did])assert.equal((await fetch(route+suffix)).status,400);
 assert.equal((await fetch(route,{method:'DELETE'})).status,405);signed=false;assert.equal((await post({origin,'x-csrf-token':csrf})).status,401);assert.equal(calls,1);
});
