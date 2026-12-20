import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,chmod,rm,symlink,readFile} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {qaWorkspaceRole,qaCredentialRoot,createDisposableQaDatabase,QA_TARGET} from '../scripts/lib/qa-workspace-guard.mjs';
const env={PGTEST_HOST:QA_TARGET.host,PGTEST_PORT:QA_TARGET.port,PGWORKFLOW_TEST_DATABASE:QA_TARGET.database};
test('QA target and role allowlist is explicit, default Analyst preserved',()=>{
 assert.equal(qaWorkspaceRole(env),'Analyst');for(const role of ['Viewer','Reviewer'])assert.equal(qaWorkspaceRole({...env,QA_ROLE:role}),role);
 for(const bad of [{QA_ROLE:'Admin'},{PGTEST_PORT:'5432'},{PGWORKFLOW_TEST_DATABASE:'production'},{PGTEST_HOST:'localhost'}])assert.throws(()=>qaWorkspaceRole({...env,...bad}));
});
test('QA uses only a generated disposable database; never resets the shared anchor or terminates peers',async()=>{
 const calls=[],pool={query:async sql=>{calls.push(sql);return {rows:[{database:QA_TARGET.database,port:QA_TARGET.port}]};}};
 const db=await createDisposableQaDatabase(pool);assert.match(db.name,/^bidwise_qa_[a-f0-9]{32}$/);assert.equal(calls.filter(s=>s.startsWith('CREATE DATABASE')).length,1);await db.drop();await db.drop();assert.equal(calls.filter(s=>s.startsWith('DROP DATABASE')).length,1);
 assert.ok(calls.every(s=>!s.includes('DROP SCHEMA')&&!s.includes('FORCE')&&!s.includes('terminate')));assert.ok(calls.filter(s=>/^(CREATE|DROP|REVOKE)/.test(s)).every(s=>s.includes('"'+db.name+'"')&&!s.includes(QA_TARGET.database)));
 for(const identity of [{database:'production',port:QA_TARGET.port},{database:QA_TARGET.database,port:'5432'}]){const q=[];await assert.rejects(createDisposableQaDatabase({query:async sql=>{q.push(sql);return {rows:[identity]};}}));assert.equal(q.length,1);assert.ok(q[0].startsWith('SELECT'));}
});
test('failed creation never authorizes DROP; failed grant cleans only the newly created database',async()=>{
 for(const failure of ['CREATE','REVOKE']){const calls=[];await assert.rejects(createDisposableQaDatabase({query:async sql=>{calls.push(sql);if(sql.startsWith(failure))throw Error('synthetic');return {rows:[{database:QA_TARGET.database,port:QA_TARGET.port}]};}}));assert.equal(calls.filter(s=>s.startsWith('DROP')).length,failure==='CREATE'?0:1);}
});
test('failed cleanup reports only confirmed-created database for manual recovery',async()=>{
 let name;await assert.rejects(createDisposableQaDatabase({query:async sql=>{if(sql.startsWith('CREATE'))name=sql.match(/"([^"]+)"/)[1];if(/^(REVOKE|DROP)/.test(sql))throw Error('PRIVATE_DATABASE_ERROR');return {rows:[{database:QA_TARGET.database,port:QA_TARGET.port}]};}}),e=>e.message==='QA_DATABASE_CLEANUP_FAILED'&&e.recovery.created===true&&e.recovery.database===name&&!JSON.stringify(e).includes('PRIVATE_DATABASE_ERROR'));
});
test('launcher migration and cleanup stay on disposable pool and never restore a shared-schema reset',async()=>{
 const s=await readFile(new URL('../scripts/qa-workspace.mjs',import.meta.url),'utf8');assert.ok(!s.includes('DROP SCHEMA'));assert.match(s,/database: disposable.name/);assert.match(s,/createPostgresLiveRepository\(\{ pool \}\)/);assert.ok(s.indexOf('await pool.end()')<s.indexOf('await disposable.drop()'));assert.ok(s.indexOf('await disposable.drop()')<s.indexOf('await anchorPool.end()'));assert.match(s,/createInterface\(\{input:process.stdin/);
});
test('credential root is private owner directory, never world readable or symlinked',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'qa-guard-'));t.after(()=>rm(dir,{recursive:true,force:true}));assert.ok(path.isAbsolute(await qaCredentialRoot(dir)));await chmod(dir,0o755);await assert.rejects(qaCredentialRoot(dir));await chmod(dir,0o700);const link=dir+'-link';await symlink(dir,link);t.after(()=>rm(link,{force:true}));await assert.rejects(qaCredentialRoot(link));await assert.rejects(qaCredentialRoot('relative'));
});
test('scheduler fixture keeps destructive recovery and auxiliary connections off the shared anchor',async()=>{
 const source=await readFile(new URL('./scheduled-runner.test.mjs',import.meta.url),'utf8');
 assert.doesNotMatch(source,/DROP\s+SCHEMA/i);
 assert.match(source,/owned=await createDisposableQaDatabase\(anchor\)/);
 assert.match(source,/database:owned\.name/);
 assert.match(source,/postgresql:\/\/\/\$\{db\.name\}/);
 const pools=source.split('\n').filter(line=>line.includes('new pg.Pool'));
 assert.equal(pools.filter(line=>line.includes('database:target.database')).length,1);
 for(const line of pools.filter(line=>!line.includes('const anchor=')))assert.match(line,/database:(?:owned\.name| db\.name)/);
 assert.match(source,/WHERE datname=current_database\(\) AND application_name='b2b-scheduler-terminate'/);
});
