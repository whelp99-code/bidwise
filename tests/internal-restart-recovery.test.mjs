import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import pg from 'pg';
import {createOTP} from '@better-auth/utils/otp';
import {base32} from '@better-auth/utils/base32';
import {QA_TARGET,qaWorkspaceRole} from '../scripts/lib/qa-workspace-guard.mjs';
import {rehearsePostgresRecovery} from '../scripts/lib/postgres-recovery-drill.mjs';
import {populateContractLinkFixture} from './helpers/contract-link-fixture.mjs';
import {createPostgresInvitationRepository} from '../src/server/db/postgres-invitations.mjs';

test('restart SESSION with QA disabled on restored database',{skip:process.env.INTERNAL_RESTART_TEST!=='1',timeout:90000},async t=>{
 qaWorkspaceRole(process.env);
 const anchorPool=new pg.Pool({...QA_TARGET,port:Number(QA_TARGET.port),connectionTimeoutMillis:3000});
 t.after(()=>anchorPool.end());
 const key=()=>randomBytes(32).toString('base64url');
 const ring={activeKeyId:'qa',encryptionKeys:[{id:'qa',key:key()}],auditKey:key()};
 const secret=randomBytes(32).toString('hex'),password=randomUUID()+'Qa!',email='restart@example.invalid';
 const socket=createServer().listen(0,'127.0.0.1');
 await once(socket,'listening');
 const port=String(socket.address().port),origin='http://127.0.0.1:'+port;
 await new Promise(resolve=>socket.close(resolve));
 let stage='seed';
 async function run(pool,org,enabled,check){
  const db=pool.options.database;
  assert.match(db,/^bidwise_qa_[a-f0-9]{32}$/);
  const child=spawn(process.execPath,['src/server.mjs'],{stdio:['ignore','pipe','pipe'],env:{
   USER:process.env.USER,PATH:process.env.PATH,PORT:port,AUTH_MODE:'SESSION',SESSION_BASE_URL:origin,SESSION_ALLOW_INSECURE_LOCALHOST:'true',
   SESSION_AUTH_SECRET:secret,SESSION_ORGANIZATION_ID:org,INVITATION_ALLOWED_DOMAINS:'example.invalid',
   INVITATION_KEYRING_JSON:JSON.stringify(ring),...(enabled?{BIDWISE_INTERNAL_QA_MODE:'1'}:{}),
   DATABASE_URL:'postgresql:///'+db+'?host='+encodeURIComponent(QA_TARGET.host)+'&port='+QA_TARGET.port
  }});
  child.stderr.on('data',data=>{const code=String(data).match(/(?:Error|TypeError): ([A-Z_]{4,})/);if(code)t.diagnostic(code[1]);});
  const closed=once(child,'close');
  try{
   stage=enabled?'start':'restart';
   const ready=await Promise.race([once(child.stdout,'data',{signal:AbortSignal.timeout(10000)}),closed]);
   assert.match(String(ready[0]),/LIVE procurement server listening/);
   const jar=new Map();
   async function api(path,body,status=200){
    stage=path+' expected '+status;
    const r=await fetch(origin+path,{method:body?'POST':'GET',headers:{origin,'content-type':'application/json',cookie:[...jar.values()].join('; ')},body:JSON.stringify(body),signal:AbortSignal.timeout(7000)});
    for(const c of r.headers.getSetCookie())jar.set(c.split('=')[0],c.split(';')[0]);
    stage+=' received '+r.status;
    assert.equal(r.status,status);
    return r.json();
   }
   return await check(api);
  }finally{
   child.kill('SIGTERM');
   const timer=setTimeout(()=>child.kill('SIGKILL'),3000);
   const [,signal]=await closed;
   clearTimeout(timer);
   assert.equal(signal,'SIGTERM');
  }
 }
 const seed=async pool=>{
  const {principal}=await populateContractLinkFixture(pool);
  await pool.query("UPDATE workflow_member SET role='Admin' WHERE actor_id=$1",[principal.actorId]);
  const repo=createPostgresInvitationRepository({pool,keyring:ring,allowedDomains:['example.invalid'],internalQa:true,organizationId:principal.organizationId});
  async function issue(address){
   const id=randomUUID();
   const out=await repo.execute({principal,command:{id,type:'ISSUE',expectedVersion:0,requestId:randomUUID(),payload:{email:address,role:'Analyst'}}});
   return {invitationId:id,token:out.internalQaToken,name:'QA Restart',password,requestId:randomUUID()};
  }
  const first=await issue(email),pending=await issue('pending@example.invalid');
  return run(pool,principal.organizationId,true,async api=>{
   const {userId}=await api('/api/v1/invitations/accept',first);
   assert.equal((await api('/api/auth/sign-in/email',{email,password})).next,'ENROLL_MFA');
   const setup=await api('/api/auth/two-factor/enable',{password});
   const otp=createOTP(new TextDecoder().decode(base32.decode(new URL(setup.totpURI).searchParams.get('secret'))));
   await api('/api/auth/two-factor/verify-totp',{code:await otp.totp()});
   await api('/api/v1/session');
   await api('/api/auth/sign-out',{});
   return {userId,org:principal.organizationId,pending,code:setup.backupCodes[0],db:pool.options.database};
  });
 };
 const verifyRestored=async(pool,c)=>{
  assert.notEqual(pool.options.database,c.db);
  await run(pool,c.org,false,async api=>{
   assert.equal((await api('/api/v1/invitations/accept',c.pending,503)).error.code,'INVITATIONS_NOT_CONFIGURED');
   assert.equal((await api('/api/auth/sign-in/email',{email,password})).next,'VERIFY_MFA');
   await api('/api/auth/two-factor/verify-backup-code',{code:c.code});
   await api('/api/v1/session');
   await api('/api/auth/sign-out',{});
   await api('/api/v1/session',undefined,401);
   stage='restored membership and acceptance audit';
   assert.equal((await pool.query("SELECT 1 FROM invitation_acceptance_event e JOIN workflow_member m ON m.organization_id=e.organization_id AND m.actor_id=e.user_id WHERE e.organization_id=$1 AND e.user_id=$2 AND m.active AND m.role='Analyst'",[c.org,c.userId])).rowCount,1);
   assert.equal((await pool.query('SELECT 1 FROM invitation_acceptance')).rowCount,1);
  });
 };
 try{
  const report=await rehearsePostgresRecovery({anchorPool,seed,verifyRestored});
  assert.equal(report.manifestsMatch,true);
  assert.equal(report.cleanup,'PASS');
  t.diagnostic(JSON.stringify(report.timings));
 }finally{t.diagnostic(stage);}
});
