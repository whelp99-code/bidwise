import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import test from 'node:test';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import {toNodeHandler} from 'better-auth/node';
import {createAuthKernel} from '../src/server/auth/kernel.mjs';
import {createPostgresInvitationRepository} from '../src/server/db/postgres-invitations.mjs';
import {contractLinkFixture} from './helpers/contract-link-fixture.mjs';

const enabled=process.env.INVITATION_PG_TEST==='1'&&process.env.PGTEST_HOST==='/tmp/bidwise-pg-live03-socket'&&process.env.PGTEST_PORT==='55437'&&process.env.PGWORKFLOW_TEST_DATABASE==='bidwise_product01_test';
const secret=randomBytes(32).toString('hex');
const issue=(email,role='Analyst')=>({type:'ISSUE',id:randomUUID(),expectedVersion:0,requestId:randomUUID(),payload:{email,role}});
const cookie=response=>response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
async function post(origin,path,body,session){return fetch(`${origin}/api/auth${path}`,{method:'POST',headers:{'content-type':'application/json',origin,...(session?{cookie:session}:{})},body:JSON.stringify(body)});}

test('accepted internal account completes BetterAuth MFA enrollment and verification',{skip:!enabled,timeout:60000},async t=>{
 const x=await contractLinkFixture(t);await x.pool.query("UPDATE workflow_member SET role='Admin' WHERE actor_id=$1",[x.principal.actorId]);let issued;
 const repo=createPostgresInvitationRepository({pool:x.pool,secret,allowedDomains:['example.invalid'],internalQaTokenSink:value=>{issued=value;}});
 const c=issue('accepted.mfa@example.invalid');await repo.execute({principal:x.principal,command:c});
 const accepted=await repo.accept({invitationId:c.id,token:issued.token,name:'Accepted MFA',password:'qa-password-123',requestId:randomUUID()});
 const server=createServer();let handler;server.on('request',(req,res)=>handler(req,res));server.listen(0,'127.0.0.1');await once(server,'listening');const origin=`http://127.0.0.1:${server.address().port}`;
 const app=createAuthKernel({pool:x.pool,secret,baseURL:origin,organizationId:x.principal.organizationId,allowInsecureLocalhost:true});handler=toNodeHandler(app.auth);
 try{
  const login=await post(origin,'/sign-in/email',{email:'accepted.mfa@example.invalid',password:'qa-password-123'});assert.equal(login.status,200);const active=cookie(login);
  const enable=await post(origin,'/two-factor/enable',{password:'qa-password-123',method:'totp'},active);assert.equal(enable.status,200);const setup=await enable.json();assert.equal(setup.backupCodes.length>0,true);
  const encrypted=(await x.pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1',[accepted.userId])).rows[0].secret;const otp=createOTP(await symmetricDecrypt({key:secret,data:encrypted}));
  const verify=await post(origin,'/two-factor/verify-totp',{code:await otp.totp()},active);assert.equal(verify.status,200);const session=await app.auth.api.getSession({headers:new Headers({cookie:cookie(verify)})});assert.ok(session);assert.equal((await x.pool.query('SELECT "twoFactorEnabled" FROM auth_user WHERE id=$1',[accepted.userId])).rows[0].twoFactorEnabled,true);assert.equal((await x.pool.query('SELECT "mfaVerified" FROM auth_session WHERE "userId"=$1 AND "mfaVerified"=true',[accepted.userId])).rowCount,1);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
