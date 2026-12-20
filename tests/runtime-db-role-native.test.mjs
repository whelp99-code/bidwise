import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createPrivateRoleCluster} from './helpers/private-role-cluster.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkflowRepository} from '../src/server/db/postgres-workflow.mjs';
import {createAuthKernel} from '../src/server/auth/kernel.mjs';
import {hashPassword} from '../src/server/auth/password.mjs';
import {databaseStatus} from '../scripts/database-status.mjs';

const enabled=process.platform==='linux'&&process.env.PRIVATE_ROLE_CLUSTER_QA==='1';
function sample(){
  const at='2026-09-12T00:00:00.000Z';
  const record={id:'entity-1',kind:'tender',source:'DATA_GO_KR',operationId:'tender-service',businessType:'service',naturalKey:'N-1',noticeNo:'N-1',noticeOrd:'1',revisionTime:at,payloadHash:'payload-1',sourceAsOf:at,collectedAt:at,title:'Synthetic tender',agency:'Synthetic agency',amount:null,publishedAt:null,deadline:null,sourceUrl:null,eligibility:'UNKNOWN',raw:{bidNtceNo:'N-1'}};
  return {version:1,sourceRecords:[{id:'source-1',operationId:'tender-service',raw:record.raw,firstObservedAt:at,lastObservedAt:at,redaction:'ALLOWLIST_V1'}],current:{tenders:{'entity-1':record},awards:{},contracts:{}},revisions:[{id:'revision-1',entityId:'entity-1',sourceRecordId:'source-1',noticeOrd:'1',revisionTime:at,payloadHash:'payload-1',disposition:'CURRENT',record:structuredClone(record)}],checkpoints:{'tender-service':{windowEnd:'202609120000',completedAt:at}},fetches:[]};
}

test('non-admin role preserves selected product behavior and rejects administrative capabilities in a new private instance',{skip:enabled?false:'Explicit private instance Linux opt-in',timeout:120000},async t=>{
  const cluster=await createPrivateRoleCluster();
  let stopApp=async()=>{};
  t.after(async()=>{try{await stopApp();}finally{const closed=await cluster.dispose();assert.deepEqual(await cluster.dispose(),closed);assert.throws(()=>process.kill(-cluster.identity.pid,0),{code:'ESRCH'});await assert.rejects(fs.lstat(path.join(cluster.identity.socket,'.s.PGSQL.55441')),{code:'ENOENT'});assert.equal((await fs.lstat(cluster.identity.dataDirectory)).mode&0o777,0o700);t.diagnostic(JSON.stringify({...closed,systemId:cluster.identity.systemId,configuredDatabaseScope:'FRESH_PRIVATE_INSTANCE'}));}});
  const admin=cluster.admin;
  await createPostgresLiveRepository({pool:admin}).migrate();
  assert.equal((await databaseStatus(admin)).status,'CURRENT');
  const password=randomBytes(32).toString('hex');
  // Broad application-DML compatibility candidate, NOT a final least-privilege
  // deployment policy. The role exists only in this new private test instance.
  await admin.query(`CREATE ROLE role_probe LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '${password}'`);
  await admin.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
  await admin.query('GRANT CONNECT ON DATABASE postgres TO role_probe');
  await admin.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  await admin.query('GRANT USAGE ON SCHEMA public TO role_probe');
  const tables=(await admin.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(x=>x.tablename);
  for(const table of tables){assert.match(table,/^[a-z_]+$/);const privileges=table==='schema_migration'?'SELECT':'SELECT,INSERT,UPDATE,DELETE';await admin.query(`GRANT ${privileges} ON TABLE public."${table}" TO role_probe`);}
  await admin.query('GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO role_probe');
  await admin.query('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC');
  const runtime=cluster.runtimePool(password);
  const role=(await runtime.query('SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit FROM pg_roles WHERE rolname=current_user')).rows[0];
  assert.equal(role.name,'role_probe');for(const key of ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','rolinherit'])assert.equal(role[key],false);
  t.diagnostic(JSON.stringify({role:'NON_ADMIN_CANDIDATE',tableCount:tables.length,migrationCount:(await databaseStatus(runtime)).applied,finalLeastPrivilege:false}));

  await t.test('administrative and schema escape operations fail with insufficient privilege',async()=>{
    const denied=[
      'CREATE ROLE unauthorized_role',
      'CREATE DATABASE unauthorized_database',
      'SET ROLE exampleuser',
      'ALTER ROLE role_probe SUPERUSER',
      "ALTER SYSTEM SET work_mem='4MB'",
      'CREATE TABLE public.unauthorized_table(x int)',
      'CREATE TEMP TABLE unauthorized_temp(x int)',
      'ALTER TABLE tender DROP COLUMN title',
      'DROP TABLE ingestion_checkpoint',
      'TRUNCATE tender CASCADE',
      'ALTER TABLE workflow_event DISABLE TRIGGER ALL',
      'UPDATE schema_migration SET checksum=checksum',
      "SET session_replication_role='replica'",
      "SELECT pg_read_file('PG_VERSION')",
      'SELECT rolpassword FROM pg_authid'
    ];
    for(const sql of denied)await assert.rejects(runtime.query(sql),e=>e.code==='42501',sql);
    assert.equal((await databaseStatus(runtime)).status,'CURRENT');
    const wrongPassword=cluster.runtimePool('0'.repeat(64));
    await assert.rejects(wrongPassword.query('SELECT 1'),e=>e.code==='28P01');
  });

  await t.test('ingestion bootstrap import, idempotency and reads use non-admin DML',async()=>{
    const repo=createPostgresLiveRepository({pool:runtime});
    assert.equal((await repo.importState(sample())).status,'IMPORTED');
    assert.equal((await repo.importState(sample())).status,'UNCHANGED');
    const state=await repo.readState();assert.deepEqual(state,sample());
  });

  const organizationId=randomUUID(),actorId=randomUUID(),viewerId=randomUUID();
  await admin.query("INSERT INTO organization(id,slug,name) VALUES($1,'role-probe','Synthetic role probe')",[organizationId]);
  await admin.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Analyst',true),($1,$3,'Viewer',true)",[organizationId,actorId,viewerId]);

  await t.test('workflow writes and append-only audit retain their role checks',async()=>{
    const repo=createPostgresWorkflowRepository({pool:runtime});
    const principal={organizationId,actorId};
    const command=(type,payload,expectedVersion)=>({type,payload,expectedVersion,requestId:randomUUID()});
    const started=await repo.execute({principal,tenderId:'entity-1',command:command('START_REVIEW',{},1)});
    const noted=await repo.execute({principal,tenderId:'entity-1',command:command('ADD_NOTE',{text:'Synthetic non-admin note'},started.state.version)});
    assert.equal(noted.state.notes.length,1);
    await assert.rejects(repo.execute({principal:{organizationId,actorId:viewerId},tenderId:'entity-1',command:command('ADD_NOTE',{text:'DENIED'},noted.state.version)}),{code:'FORBIDDEN'});
    const before=(await runtime.query('SELECT count(*)::int n FROM workflow_event')).rows[0].n;assert.equal(before,2);
    await assert.rejects(runtime.query("UPDATE workflow_event SET detail='{}'::jsonb"),e=>e.code==='P0001');
    assert.equal((await runtime.query('SELECT count(*)::int n FROM workflow_event')).rows[0].n,before);
  });

  await t.test('auth account persistence and password sign-in do not require DB administrator access',async()=>{
    const origin='http://127.0.0.1:34991',kernel=createAuthKernel({pool:runtime,secret:randomBytes(32).toString('hex'),baseURL:origin,organizationId,allowInsecureLocalhost:true});
    const context=await kernel.auth.$context;
    const user=await context.internalAdapter.createUser({name:'Synthetic role user',email:randomUUID()+'@example.invalid',emailVerified:true});
    const userPassword='T!'+randomBytes(20).toString('base64url');
    await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(userPassword)});
    await admin.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Viewer',true)",[organizationId,user.id]);
    const response=await kernel.auth.handler(new Request(origin+'/api/auth/sign-in/email',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({email:user.email,password:userPassword})}));
    assert.equal(response.status,200);
    const cookie=response.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');assert.ok(cookie.length>0);
    assert.equal(await kernel.resolvePrincipal({headers:new Headers({cookie})}),null,'MFA-unverified password sign-in must not become an authorized principal');
    assert.equal((await runtime.query('SELECT count(*)::int n FROM auth_session')).rows[0].n,1);
  });
  await t.test('actual SESSION main starts with the non-admin database connection',async()=>{
    const candidate=process.env.RUNTIME_ROLE_CANDIDATE;
    assert.match(candidate??'',/^\/home\/exampleuser\/example\/projects\/bidwise-internal\/document-source-candidate\.[A-Za-z0-9]+$/);
    const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise((r,j)=>probe.close(e=>e?j(e):r()));const origin=`http://127.0.0.1:${port}`;
    const url=new URL('postgresql://role_probe@localhost/postgres');url.password=password;url.searchParams.set('host',cluster.target.host);url.searchParams.set('port',String(cluster.target.port));url.searchParams.set('application_name','role-main-qa');
    const child=spawn(process.execPath,['src/server.mjs'],{cwd:candidate,env:{PATH:'/usr/bin:/bin',HOME:candidate,LANG:'C.UTF-8',PORT:String(port),AUTH_MODE:'SESSION',DATA_MODE:'LIVE',DATABASE_URL:url.href,SESSION_AUTH_SECRET:randomBytes(32).toString('hex'),SESSION_ORGANIZATION_ID:organizationId,SESSION_BASE_URL:origin,SESSION_ALLOW_INSECURE_LOCALHOST:'true',COMPANY_IDENTITY_HMAC_KEY:randomBytes(32).toString('hex')},stdio:['ignore','pipe','pipe']});
    let terminal=false,output='',bytes=0,stderr=false;const ready=Promise.withResolvers();const closed=new Promise(resolve=>child.once('close',()=>{terminal=true;resolve();ready.reject(Error('ROLE_MAIN_EXITED'));}));
    const drain=async()=>{let timer;try{await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('ROLE_MAIN_STOP_TIMEOUT')),5000);})]);}finally{clearTimeout(timer);}};
    stopApp=async()=>{if(terminal)return;child.kill('SIGTERM');try{await drain();}catch{child.kill('SIGKILL');try{await drain();}catch{child.unref();child.stdout.destroy();child.stderr.destroy();throw Error('ROLE_MAIN_STOP_UNCONFIRMED');}}};
    child.on('error',()=>ready.reject(Error('ROLE_MAIN_START_FAILED')));
    child.stdout.on('data',b=>{bytes+=b.length;if(bytes>65536)return ready.reject(Error('ROLE_MAIN_OUTPUT_LIMIT'));output+=b.toString();if(output.includes(`LIVE procurement server listening on ${port}`))ready.resolve();});child.stderr.on('data',()=>{stderr=true;});
    const timer=setTimeout(()=>ready.reject(Error('ROLE_MAIN_START_TIMEOUT')),15000);
    try{await ready.promise;}finally{clearTimeout(timer);}
    const r=await fetch(origin+'/api/runtime',{signal:AbortSignal.timeout(3000)});assert.equal(r.status,200);const info=await r.json();assert.equal(info.authMode,'SESSION');assert.equal(info.dataMode,'LIVE');
    const connections=(await admin.query("SELECT DISTINCT usename FROM pg_stat_activity WHERE application_name='role-main-qa'")).rows;assert.deepEqual(connections,[{usename:'role_probe'}]);
    assert.equal((await fetch(origin+'/api/v1/tenders/'+ 'a'.repeat(64)+'/document-review',{signal:AbortSignal.timeout(3000)})).status,401);
    assert.equal(stderr,false,'ROLE_MAIN_STDERR_NOT_EMPTY');await stopApp();
  });
  assert.equal((await databaseStatus(runtime)).status,'CURRENT');
});

test('identity-read bootstrap failure stops the created server and preserves closed failure evidence',{skip:enabled?false:'Explicit private instance Linux opt-in',timeout:60000},async t=>{
  const read=fs.readFile;
  t.mock.method(fs,'readFile',async(p,...args)=>{if(String(p).endsWith('/postmaster.pid'))throw Error('PRIVATE_FAULT_DETAIL');return read(p,...args);});
  let failure;
  try{await createPrivateRoleCluster();}catch(e){failure=e;}finally{t.mock.restoreAll();}
  assert.equal(failure?.code,'PRIVATE_ROLE_SETUP_FAILED');assert.ok(!failure.stack.includes('PRIVATE_FAULT_DETAIL'));
  const stopped=JSON.parse(await fs.readFile(path.join(failure.retainedDirectory,'stopped.json')));
  assert.equal(stopped.status,'STOPPED');assert.equal(stopped.processGroupsGone,true);assert.equal(stopped.socketAbsent,true);
  assert.throws(()=>process.kill(-stopped.pid,0),{code:'ESRCH'});
  assert.equal(JSON.parse(await fs.readFile(path.join(failure.retainedDirectory,'failure.json'))).code,'PRIVATE_ROLE_SETUP_FAILED');
  t.diagnostic(JSON.stringify({failure:'PRIVATE_ROLE_SETUP_FAILED',cleanup:'STOPPED',retainedDirectory:failure.retainedDirectory}));
});

test('unconfirmed process-group observation prevents a STOPPED receipt',{skip:enabled?false:'Explicit private instance Linux opt-in',timeout:60000},async t=>{
  const cluster=await createPrivateRoleCluster();
  const kill=process.kill;
  t.mock.method(process,'kill',function(pid,signal){return signal===0?undefined:kill.call(process,pid,signal);});
  let failure;try{await cluster.dispose();}catch(e){failure=e;}finally{t.mock.restoreAll();}
  assert.equal(failure?.code,'PRIVATE_ROLE_STOP_UNCONFIRMED');
  await assert.rejects(fs.lstat(path.join(failure.retainedDirectory,'stopped.json')),{code:'ENOENT'});
  assert.throws(()=>process.kill(-cluster.identity.pid,0),{code:'ESRCH'});
  await assert.rejects(fs.lstat(path.join(cluster.identity.socket,'.s.PGSQL.55441')),{code:'ENOENT'});
  t.diagnostic(JSON.stringify({failure:'PRIVATE_ROLE_STOP_UNCONFIRMED',stoppedReceipt:false,actualTestGroupGone:true,retainedDirectory:failure.retainedDirectory}));
});
