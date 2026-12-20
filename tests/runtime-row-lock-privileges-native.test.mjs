import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import {createPrivateRoleCluster} from './helpers/private-role-cluster.mjs';

const enabled=process.platform==='linux'&&process.env.PRIVATE_ROLE_CLUSTER_QA==='1';
test('private PG16 demonstrates PUBLIC and row-lock privilege boundaries; not operating grants',{skip:enabled?false:'Private Linux instance opt-in required',timeout:90000},async t=>{
 const c=await createPrivateRoleCluster();
 t.after(async()=>{const r=await c.dispose();assert.equal(r.status,'STOPPED');assert.equal((await fs.lstat(c.identity.dataDirectory)).mode&0o777,0o700);await assert.rejects(fs.lstat(c.identity.socket+'/.s.PGSQL.55441'),{code:'ENOENT'});t.diagnostic(JSON.stringify(r));});
 const a=c.admin,password=randomBytes(32).toString('hex');
 await a.query(`CREATE ROLE role_probe LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '${password}'`);
 await a.query('CREATE TABLE public.lock_probe(id integer PRIMARY KEY,payload text NOT NULL)');
 await a.query("INSERT INTO public.lock_probe VALUES(1,'SYNTHETIC')");
 const r=c.runtimePool(password);
 await t.test('NOINHERIT still receives PUBLIC temporary privilege',async()=>{
  assert.equal((await r.query("SELECT has_database_privilege(current_user,current_database(),'TEMP') allowed")).rows[0].allowed,true);
  await a.query('REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC');
  assert.equal((await r.query("SELECT has_database_privilege(current_user,current_database(),'TEMP') allowed")).rows[0].allowed,false);
  await assert.rejects(r.query('CREATE TEMP TABLE forbidden_temp(id integer)'),e=>e.code==='42501');
 });
 await t.test('SELECT alone cannot acquire FOR SHARE used by document publication',async()=>{
  await a.query('GRANT USAGE ON SCHEMA public TO role_probe');
  await a.query('GRANT SELECT ON public.lock_probe TO role_probe');
  assert.equal((await r.query('SELECT id FROM public.lock_probe')).rowCount,1);
  await assert.rejects(r.query('SELECT id FROM public.lock_probe FOR SHARE'),e=>e.code==='42501');
 });
 await t.test('column UPDATE enables locking but is not a lock-only privilege',async()=>{
  await a.query('GRANT UPDATE(id) ON public.lock_probe TO role_probe');
  const client=await r.connect();
  try{
   await client.query('BEGIN');
   assert.equal((await client.query('SELECT id FROM public.lock_probe FOR SHARE')).rowCount,1);
   assert.equal((await client.query('UPDATE public.lock_probe SET id=2 WHERE id=1')).rowCount,1);
   await client.query('ROLLBACK');
  }finally{client.release();}
  assert.deepEqual((await a.query('SELECT id,payload FROM public.lock_probe')).rows,[{id:1,payload:'SYNTHETIC'}]);
  await assert.rejects(r.query("UPDATE public.lock_probe SET payload='forbidden'"),e=>e.code==='42501');
  await assert.rejects(r.query('DELETE FROM public.lock_probe'),e=>e.code==='42501');
 });
 await t.test('restricted role cannot mutate administrator or schema',async()=>{
  for(const sql of ['CREATE ROLE forbidden_role','SET ROLE exampleuser','CREATE TABLE public.forbidden_table(id integer)','TRUNCATE public.lock_probe',"SELECT rolpassword FROM pg_authid"])
   await assert.rejects(r.query(sql),e=>e.code==='42501');
 });
 t.diagnostic(JSON.stringify({status:'PRIVILEGE_BOUNDARIES_VERIFIED',scope:'FRESH_PRIVATE_INSTANCE',operatingGrantsApplied:false,finalPolicyApproved:false,lockOnlyUpdateCapability:false}));
});
