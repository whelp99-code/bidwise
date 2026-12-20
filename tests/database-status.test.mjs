import test from 'node:test';
import assert from 'node:assert/strict';
import {compareMigrations,databaseStatus} from '../scripts/database-status.mjs';
import {expectedMigrationManifest} from '../src/server/db/postgres-live.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import pg from 'pg';
import {spawnSync,spawn} from 'node:child_process';
import {randomUUID,randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {QA_TARGET,createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
test('migration ledger differentiates missing, current, mismatch, unknown and duplicate',()=>{
 const e=[{version:'a',checksum:'one'},{version:'b',checksum:'two'}];
 assert.equal(compareMigrations(e,e).status,'CURRENT');assert.deepEqual(compareMigrations(e,[e[0]]).pending,['b']);
 for(const a of [[{version:'a',checksum:'wrong'}],[{version:'foreign',checksum:'two'}],[e[0],e[0]]])assert.equal(compareMigrations(e,a).status,'DRIFT');
});
test('read-only snapshot checks exact production manifest without DDL or data changes',async()=>{
 const expected=await expectedMigrationManifest(),queries=[];let release;
 const client={query:async({text})=>{queries.push(text);return text.includes('to_regclass')?{rows:[{name:'schema_migration'}]}:text.startsWith('SELECT version')?{rows:expected}:{command:text==='COMMIT'?'COMMIT':'OK'};},release:e=>release=e};
 const result=await databaseStatus({connect:async()=>client});assert.equal(result.status,'CURRENT');assert.equal(result.runtimeReady,'NOT_VERIFIED');assert.equal(release,undefined);
 assert.equal(queries[0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');assert.ok(queries.every(q=>/^(BEGIN|SET LOCAL|SELECT|COMMIT)/.test(q)));
});
test('failed transaction is discarded and private driver error never escapes',async()=>{
 let released;await assert.rejects(databaseStatus({connect:async()=>({query:async()=>{throw Error('PRIVATE_CREDENTIAL');},release:e=>released=e})}),e=>e.code==='DB_STATUS_UNAVAILABLE'&&!e.stack.includes('PRIVATE_CREDENTIAL'));assert.ok(released instanceof Error);
});
test('owned PostgreSQL empty/current/drift states preserve the inspected ledger',{skip:process.env.DATABASE_STATUS_PG_TEST!=='1',timeout:30000},async t=>{
 const anchor=new pg.Pool({...QA_TARGET,port:Number(QA_TARGET.port),connectionTimeoutMillis:3000});let owned,pool;
 t.after(async()=>{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}});
 owned=await createDisposableQaDatabase(anchor);pool=new pg.Pool({...QA_TARGET,port:Number(QA_TARGET.port),database:owned.name,connectionTimeoutMillis:3000});
 assert.equal((await databaseStatus(pool)).status,'PENDING');
 const dbUser=(await pool.query('SELECT current_user AS name')).rows[0].name;
 const env={AUTH_MODE:'SESSION',DATABASE_URL:`postgresql://${encodeURIComponent(dbUser)}@localhost/${owned.name}?host=${encodeURIComponent(QA_TARGET.host)}&port=${QA_TARGET.port}`,SESSION_AUTH_SECRET:randomBytes(32).toString('hex'),SESSION_ORGANIZATION_ID:randomUUID(),SESSION_BASE_URL:'http://127.0.0.1:3000',SESSION_ALLOW_INSECURE_LOCALHOST:'true',PORT:'0'};
 const startup=()=>spawnSync(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{env,encoding:'utf8',timeout:10000});
 const pendingStartup=startup();assert.equal(pendingStartup.error,undefined);assert.equal(pendingStartup.status,1);assert.match(pendingStartup.stderr,/SESSION_SCHEMA_PENDING/);assert.equal(pendingStartup.stdout,'');
 assert.equal((await pool.query("SELECT to_regclass('schema_migration') AS name")).rows[0].name,null);
 await createPostgresLiveRepository({pool}).migrate();
 const ledger=async()=>(await pool.query('SELECT version,checksum,applied_at FROM schema_migration ORDER BY version')).rows;
 const before=await ledger();assert.equal((await databaseStatus(pool)).status,'CURRENT');assert.deepEqual(await ledger(),before);
 const running=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{env,stdio:['ignore','pipe','pipe']});
 let timer,diagnostic='';running.stderr.on('data',chunk=>diagnostic+=chunk);const closed=new Promise(resolve=>running.once('close',resolve));
 try{await new Promise((resolve,reject)=>{let output='';timer=setTimeout(()=>reject(Error('STARTUP_TIMEOUT')),10000);running.once('error',reject);running.once('exit',()=>reject(Error('STARTUP_EXITED '+diagnostic.replaceAll(env.SESSION_AUTH_SECRET,'[REDACTED]').replaceAll(env.DATABASE_URL,'[REDACTED]'))));running.stdout.on('data',chunk=>{output+=chunk;if(/LIVE procurement server listening on \d+/.test(output))resolve();});});}
 finally{clearTimeout(timer);running.kill('SIGTERM');await closed;}
 assert.deepEqual(await ledger(),before);
 await pool.query("UPDATE schema_migration SET checksum='synthetic-corruption' WHERE version='001-foundation.sql'");
 const corrupted=await ledger();assert.equal((await databaseStatus(pool)).status,'DRIFT');assert.deepEqual(await ledger(),corrupted);
 const driftStartup=startup();assert.equal(driftStartup.error,undefined);assert.equal(driftStartup.status,1);assert.match(driftStartup.stderr,/SESSION_SCHEMA_DRIFT/);assert.equal(driftStartup.stdout,'');assert.deepEqual(await ledger(),corrupted);
});
