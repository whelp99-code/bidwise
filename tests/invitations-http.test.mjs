import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {contractLinkHttpFixture} from './helpers/contract-link-fixture.mjs';
import {validateInvitationPage} from '../public/invitations.js';
import {createServer} from 'node:http';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
const enabled=process.env.INVITATION_PG_TEST==='1';
test('internal invitation acceptance HTTP route validates origin, method, and exact payload',async t=>{
 const origin='http://127.0.0.1:0',accepted={invitationId:randomUUID(),token:'t'.repeat(43),name:'Internal QA',password:'qa-password-123',requestId:randomUUID()};
 let calls=0;
 const server=createServer(async(req,res)=>{
  const actual=`http://127.0.0.1:${server.address().port}`;
  const workspace=createWorkspaceHttp({origin:actual,csrfSecret:'synthetic-secret-at-least-32-chars',kernel:{resolvePrincipal:async()=>null,auth:{api:{getSession:async()=>null}}},invitationRepository:{accept:async value=>{calls++;assert.deepEqual(value,accepted);return {status:'ACCEPTED'};},list:async()=>({}),execute:async()=>({})},readRepository:{list:async()=>({items:[]}),get:async()=>({})},workflowRepository:{execute:async()=>{}}});
  await workspace.handle(req,res,{pathname:new URL(req.url,actual).pathname,requestId:randomUUID()});
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base=`http://127.0.0.1:${server.address().port}/api/v1/invitations/accept`,post=(body,extra={})=>fetch(base,{method:'POST',headers:{origin:base.slice(0,base.indexOf('/api')),host:`127.0.0.1:${server.address().port}`,'content-type':'application/json',...extra},body:JSON.stringify(body)});
 assert.equal((await fetch(base)).status,405);
 assert.equal((await post({...accepted,extra:true})).status,400);
 assert.equal((await post(accepted)).status,200);assert.equal(calls,1);
 assert.equal((await post(accepted,{origin:'https://other.invalid'})).status,403);assert.equal(calls,1);
});
test('browser invitation validator accepts real authenticated HTTP list before and after revoke',{skip:!enabled,timeout:60000},async t=>{
 const x=await contractLinkHttpFixture(t),cookie=await httpLogin(x);
 await x.role('Admin');
 const get=path=>fetch(x.origin+path,{headers:{cookie}});
 const csrf=(await(await get('/api/v1/session')).json()).csrfToken;
 const read=async()=>{
  const response=await get('/api/v1/invitations');assert.equal(response.status,200);
  return validateInvitationPage(await response.json(),{organizationId:x.principal.organizationId});
 };
 assert.equal((await read()).items.length,0);
 const id=randomUUID();
 for(const [type,expectedVersion,payload,status] of [
  ['ISSUE',0,{email:'ui-contract@example.invalid',role:'Viewer'},'PENDING_DELIVERY'],
  ['REVOKE',1,{},'REVOKED'],
 ]){
  const response=await fetch(x.origin+'/api/v1/invitations',{method:'POST',headers:{cookie,origin:x.origin,'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify({type,id,expectedVersion,requestId:randomUUID(),payload})});
  assert.equal(response.status,200);
  const result=await read();assert.equal(result.items.length,1);
  assert.equal(result.items[0].id,id);assert.equal(result.items[0].status,status);
  assert.equal(result.items[0].version,expectedVersion+1);
 }
});
async function httpLogin(x){const jar=new Map();const auth=async(path,body)=>{const r=await fetch(x.origin+path,{method:'POST',headers:{origin:x.origin,'content-type':'application/json',cookie:[...jar].map(([k,v])=>k+'='+v).join('; ')},body:JSON.stringify(body)});for(const s of r.headers.getSetCookie()){const pair=s.split(';')[0],eq=pair.indexOf('='),key=pair.slice(0,eq),value=pair.slice(eq+1);if(value)jar.set(key,value);else jar.delete(key);}assert.equal(r.status,200);return r.json();};
 assert.equal((await auth('/api/auth/sign-in/email',{email:x.user.email,password:x.password})).next,'ENROLL_MFA');await auth('/api/auth/two-factor/enable',{password:x.password});assert.equal((await auth('/api/auth/two-factor/verify-totp',{code:await x.otp()})).next,'CHECK_SESSION');const cookie=[...jar].map(([k,v])=>k+'='+v).join('; ');assert.equal((await(await fetch(x.origin+'/api/session',{headers:{cookie}})).json()).state,'READY');return cookie;}
test('internal QA HTTP acceptance provisions account before MFA enrollment',{skip:!enabled,timeout:60000},async t=>{
 const x=await contractLinkHttpFixture(t,{internalQa:true}),adminCookie=await httpLogin(x);await x.role('Admin');const csrf=(await(await fetch(x.origin+'/api/v1/session',{headers:{cookie:adminCookie}})).json()).csrfToken,command={type:'ISSUE',id:randomUUID(),expectedVersion:0,requestId:randomUUID(),payload:{email:'http-accepted@example.invalid',role:'Analyst'}};
 const issued=await fetch(x.origin+'/api/v1/invitations',{method:'POST',headers:{cookie:adminCookie,origin:x.origin,'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(command)});assert.equal(issued.status,200);const issuedBody=await issued.json();assert.equal(typeof issuedBody.internalQaToken,'string');
 const accepted=await fetch(x.origin+'/api/v1/invitations/accept',{method:'POST',headers:{origin:x.origin,'content-type':'application/json'},body:JSON.stringify({invitationId:command.id,token:issuedBody.internalQaToken,name:'HTTP Accepted QA',password:'qa-password-123',requestId:randomUUID()})});assert.equal(accepted.status,200);const result=await accepted.json();assert.equal(result.status,'ACCEPTED');assert.equal((await x.pool.query('SELECT m.role,m.active,u."twoFactorEnabled" FROM workflow_member m JOIN auth_user u ON u.id=m.actor_id WHERE u.email=$1',[command.payload.email])).rows[0].role,'Analyst');
});
test('real SESSION HTTP login/MFA then invitation ISSUE/list/replay/REVOKE with no raw secrets',{skip:!enabled,timeout:60000},async t=>{const x=await contractLinkHttpFixture(t),url=x.origin+'/api/v1/invitations';assert.equal((await fetch(url)).status,401);const cookie=await httpLogin(x),get=route=>fetch(route??url,{headers:{cookie}});assert.equal((await get()).status,403);await x.role('Admin');const csrf=(await(await get(x.origin+'/api/v1/session')).json()).csrfToken,headers={cookie,origin:x.origin,'content-type':'application/json','x-csrf-token':csrf},post=(command,extra={})=>fetch(url,{method:'POST',headers:{...headers,...extra},body:typeof command==='string'?command:JSON.stringify(command)}),c={type:'ISSUE',id:randomUUID(),expectedVersion:0,requestId:randomUUID(),payload:{email:'new-person@example.invalid',role:'Analyst'}};
 for(const route of ['?organizationId='+randomUUID(),'?role=Admin','?afterId=x','?afterId='+randomUUID()+'&afterId='+randomUUID()])assert.equal((await get(url+route)).status,400);assert.equal((await fetch(url,{method:'DELETE',headers:{cookie}})).status,405);assert.equal((await post(c,{'x-csrf-token':''})).status,403);assert.equal((await post(c,{origin:'https://other.invalid'})).status,403);assert.equal((await post(c,{'sec-fetch-site':'cross-site'})).status,403);assert.equal((await post(c,{'content-type':'text/plain'})).status,415);assert.equal((await post('{')).status,400);assert.equal((await post(' '.repeat(17*1024))).status,413);assert.equal((await post({...c,principal:x.principal})).status,400);assert.equal((await post({...c,payload:{...c.payload,email:'new-person@other.invalid'}})).status,400);
 const countBefore=(await x.pool.query('SELECT count(*)::int n FROM auth_user')).rows[0].n,responses=[];let r=await post(c);assert.equal(r.status,200);responses.push(await r.json());assert.equal(responses[0].item.status,'PENDING_DELIVERY');r=await get();assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);responses.push(await r.json());assert.equal(responses[1].delivery,'NOT_CONFIGURED');assert.equal(responses[1].accountProvisioning,'NOT_IMPLEMENTED');assert.equal(responses[1].items[0].email,c.payload.email);assert.deepEqual(Object.keys(responses[1].items[0]).sort(),['createdAt','createdBy','email','expiresAt','id','role','status','version']);responses.push(await(await post(c)).json());assert.equal(responses[2].replayed,true);
 r=await post({...c,id:randomUUID(),requestId:randomUUID()});assert.equal(r.status,409);responses.push(await r.json());assert.equal(responses.at(-1).error.code,'INVITATION_CONFLICT');const cancel={type:'REVOKE',id:c.id,expectedVersion:1,requestId:randomUUID(),payload:{}};r=await post(cancel);assert.equal(r.status,200);responses.push(await r.json());responses.push(await(await post(c)).json());assert.equal(responses.at(-1).item.status,'PENDING_DELIVERY');assert.equal((await(await get()).json()).items[0].status,'REVOKED');const record=(await x.pool.query('SELECT * FROM invitation_record')).rows[0];for(const body of responses){const s=JSON.stringify(body);for(const value of [record.email_cipher,record.token_cipher,record.token_hash,record.recipient_hash])assert(!s.includes(value));assert(!/[A-Za-z0-9_-]{43}/.test(s));}assert.equal((await x.pool.query('SELECT count(*)::int n FROM auth_user')).rows[0].n,countBefore);await x.role('Viewer');assert.equal((await get()).status,403);assert.equal((await post(c)).status,403);
});
test('unconfigured invitation repository is disabled without affecting actual SESSION HTTP authentication',{skip:!enabled,timeout:60000},async t=>{
 const x=await contractLinkHttpFixture(t,{invitations:false}),url=x.origin+'/api/v1/invitations';assert.equal((await fetch(url)).status,401);const cookie=await httpLogin(x);assert.equal((await fetch(url,{headers:{cookie}})).status,403);await x.role('Admin');
 const csrf=(await(await fetch(x.origin+'/api/v1/session',{headers:{cookie}})).json()).csrfToken;
 const disabled=await fetch(url,{headers:{cookie}});assert.equal(disabled.status,200);const state=validateInvitationPage(await disabled.json());assert.equal(state.availability,'NOT_CONFIGURED');assert(!Object.hasOwn(state,'items'));assert.equal(state.organizationId,x.principal.organizationId);
 const command={type:'ISSUE',id:randomUUID(),requestId:randomUUID(),expectedVersion:0,payload:{email:'qa@example.invalid',role:'Viewer'}},post=await fetch(url,{method:'POST',headers:{cookie,origin:x.origin,'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(command)});assert.equal(post.status,503);assert.equal((await post.json()).error.code,'INVITATIONS_NOT_CONFIGURED');
 assert.equal((await(await fetch(x.origin+'/api/session',{headers:{cookie}})).json()).state,'READY');assert.equal((await x.pool.query('SELECT count(*)::int n FROM invitation_record')).rows[0].n,0);assert.equal((await x.pool.query('SELECT count(*)::int n FROM invitation_event')).rows[0].n,0);
 await x.role('Viewer');assert.equal((await fetch(url,{headers:{cookie}})).status,403);
});
