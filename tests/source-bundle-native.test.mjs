import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import net from 'node:net';import {spawn} from 'node:child_process';import {once} from 'node:events';import {pathToFileURL} from 'node:url';import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';
import {verifySourceBundle} from '../scripts/deployment/build-source-bundle.mjs';
const enabled=process.platform==='linux'&&process.env.INTERNAL_WORKSPACE_HTTP_QA==='1'&&Boolean(process.env.BUNDLE_CANDIDATE);
function serverEnvironment(candidate,db,origin,port){const url=new URL(`postgresql://exampleuser@localhost/${db.target.database}`);url.searchParams.set('host',db.target.host);url.searchParams.set('port',String(db.target.port));url.searchParams.set('application_name','source-bundle-qa');return {PATH:'/usr/bin:/bin',HOME:candidate,LANG:'C.UTF-8',PORT:String(port),AUTH_MODE:'SESSION',DATA_MODE:'LIVE',DATABASE_URL:url.href,SESSION_AUTH_SECRET:randomBytes(32).toString('hex'),SESSION_ORGANIZATION_ID:randomUUID(),SESSION_BASE_URL:origin,SESSION_ALLOW_INSECURE_LOCALHOST:'true',COMPANY_IDENTITY_HMAC_KEY:randomBytes(32).toString('hex')};}
test('fresh candidate uses the real SESSION entrypoint with its migration gate and exact static assets',{skip:enabled?false:'Explicit owned Linux source-bundle gate',timeout:60000},async t=>{
 const candidate=process.env.BUNDLE_CANDIDATE;if(!/^\/home\/exampleuser\/example\/projects\/bidwise-internal\/document-source-candidate\.[A-Za-z0-9]+$/.test(candidate))throw Error('CANDIDATE_PATH_INVALID');
 const before=await verifySourceBundle(candidate),db=await createOwnedWorkspaceDatabase();let stop=async()=>{};t.after(async()=>{try{await stop();}finally{await db.dispose();}});
 const {createPostgresLiveRepository}=await import(pathToFileURL(path.join(candidate,'src/server/db/postgres-live.mjs')).href);await createPostgresLiveRepository({pool:db.pool}).migrate();
 const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise((r,j)=>probe.close(e=>e?j(e):r()));const origin=`http://127.0.0.1:${port}`;
 const child=spawn(process.execPath,['src/server.mjs'],{cwd:candidate,env:serverEnvironment(candidate,db,origin,port),stdio:['ignore','pipe','pipe']});
 const closed=new Promise(resolve=>child.once('close',resolve));let terminal=false;closed.then(()=>terminal=true);
 const drain=async()=>{let timer;try{await Promise.race([closed,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('CHILD_STOP_TIMEOUT')),5000))]);}finally{clearTimeout(timer);}};
 stop=async()=>{if(terminal)return;child.kill('SIGTERM');try{await drain();}catch{child.kill('SIGKILL');try{await drain();}catch{child.unref();child.stdout.destroy();child.stderr.destroy();throw Error('BUNDLE_CHILD_CLEANUP_UNCONFIRMED');}}};
 let output='',errors='',size=0;const ready=Promise.withResolvers();const timer=setTimeout(()=>ready.reject(Error('BUNDLE_START_TIMEOUT')),15000);
 child.stdout.on('data',b=>{size+=b.length;if(size>65536)return ready.reject(Error('BUNDLE_OUTPUT_LIMIT'));output+=b.toString();if(output.includes(`LIVE procurement server listening on ${port}`))ready.resolve();});child.stderr.on('data',b=>{size+=b.length;if(size>65536)return ready.reject(Error('BUNDLE_OUTPUT_LIMIT'));errors+=b.toString();});child.on('error',()=>ready.reject(Error('BUNDLE_START_FAILED')));child.on('close',()=>ready.reject(Error('BUNDLE_START_FAILED')));
 try{await ready.promise;}finally{clearTimeout(timer);}
 const get=route=>fetch(origin+route,{signal:AbortSignal.timeout(5000)});
 const runtime=await get('/api/runtime');assert.equal(runtime.status,200);const r=await runtime.json();assert.equal(r.authMode,'SESSION');assert.equal(r.dataMode,'LIVE');assert.equal(r.workspaceReady,true);
 assert.equal((await (await get('/api/session')).json()).state,'SIGN_IN');assert.equal((await get('/')).status,200);
 const script=await get('/document-review.js');assert.equal(script.status,200);const manifest=JSON.parse(await fs.readFile(path.join(candidate,'bundle-manifest.json')));assert.equal(createHash('sha256').update(await script.text()).digest('hex'),manifest.files.find(f=>f.path==='public/document-review.js').sha256);
 assert.equal((await get('/api/v1/tenders/'+ 'a'.repeat(64)+'/document-review')).status,401);for(const route of ['/.env.local','/.runtime/private-documents/anything'])assert.notEqual((await get(route)).status,200);
 assert.equal(errors,'');await stop();assert.deepEqual(await verifySourceBundle(candidate),before);
});

test('real SESSION entrypoint refuses pending and drifted migration ledgers before HTTP readiness',{skip:enabled?false:'Explicit owned Linux source-bundle gate',timeout:60000},async t=>{
 const candidate=process.env.BUNDLE_CANDIDATE;if(!/^\/home\/exampleuser\/example\/projects\/bidwise-internal\/document-source-candidate\.[A-Za-z0-9]+$/.test(candidate))throw Error('CANDIDATE_PATH_INVALID');
 const before=await verifySourceBundle(candidate),db=await createOwnedWorkspaceDatabase();let stop=async()=>{};t.after(async()=>{try{await stop();}finally{await db.dispose();}});
 for(const state of ['PENDING','DRIFT']){
  if(state==='DRIFT'){const {createPostgresLiveRepository}=await import(pathToFileURL(path.join(candidate,'src/server/db/postgres-live.mjs')).href);await createPostgresLiveRepository({pool:db.pool}).migrate();const version=(await db.pool.query('SELECT version FROM schema_migration ORDER BY version LIMIT 1')).rows[0].version;assert.equal((await db.pool.query('UPDATE schema_migration SET checksum=$1 WHERE version=$2',['0'.repeat(64),version])).rowCount,1);}
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise((r,j)=>probe.close(e=>e?j(e):r()));const origin=`http://127.0.0.1:${port}`;
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:candidate,env:serverEnvironment(candidate,db,origin,port),stdio:['ignore','pipe','pipe']});let terminal=false,output='',errors='',size=0,limit=false,spawnError=false;
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>{terminal=true;resolve({code,signal});}));child.on('error',()=>{spawnError=true;});
  const drain=async()=>{let timer;try{return await Promise.race([closed,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('BUNDLE_REFUSAL_TIMEOUT')),5000))]);}finally{clearTimeout(timer);}};
  stop=async()=>{if(terminal)return;child.kill('SIGTERM');try{await drain();}catch{child.kill('SIGKILL');try{await drain();}catch{child.unref();child.stdout.destroy();child.stderr.destroy();throw Error('BUNDLE_CHILD_CLEANUP_UNCONFIRMED');}}};
  child.stdout.on('data',b=>{size+=b.length;if(size>65536){limit=true;return;}output+=b.toString();});child.stderr.on('data',b=>{size+=b.length;if(size>65536){limit=true;return;}errors+=b.toString();});
  const result=await drain();assert.equal(spawnError,false);assert.equal(limit,false);assert.equal(result.code,1);assert.equal(result.signal,null);assert.match(errors,new RegExp('Error: SESSION_SCHEMA_'+state));assert.ok(!output.includes('procurement server listening'));await assert.rejects(fetch(origin+'/api/runtime',{signal:AbortSignal.timeout(1000)}));
 }
 assert.deepEqual(await verifySourceBundle(candidate),before);
});
