import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm, writeFile, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {documentSandboxProfile, runDocumentCommand} from '../src/server/ingestion/document-sandbox.mjs';

async function setup(t) {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bidwise-sandbox-')));
  const job = await mkdtemp(path.join(parent, 'job-'));
  t.after(() => rm(parent, {recursive: true, force: true}));
  return {parent, job, executable: await realpath(process.execPath)};
}
test('profile rejects path/profile injection and excessive allowlists', () => {
  for (const job of ['/', 'relative', '/tmp/" )(allow network*)', '/tmp/\n']) assert.throws(() => documentSandboxProfile({job, executable:'/bin/true'}), {code:'INVALID_INPUT'});
});
test('real local sandbox denies sibling read/write, strips secrets, permits only job IO', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS-specific local sandbox');
  const c = await setup(t), secret = path.join(c.parent, 'synthetic-secret');
  await writeFile(secret, 'SYNTHETIC_SENTINEL');
  const saved = process.env.DATA_GO_KR_SERVICE_KEY; process.env.DATA_GO_KR_SERVICE_KEY = 'SYNTHETIC_ENV';
  let result;
  try { result = await runDocumentCommand({...c, args:['-e', `const fs=require('fs');let r=false,w=false;try{fs.readFileSync(${JSON.stringify(secret)})}catch(e){r=e.code==='EPERM'||e.code==='EACCES'}try{fs.writeFileSync(${JSON.stringify(secret)},'bad')}catch(e){w=e.code==='EPERM'||e.code==='EACCES'}fs.writeFileSync('allowed','ok');console.log(JSON.stringify({r,w,env:process.env.DATA_GO_KR_SERVICE_KEY??null}));`]}); }
  finally { if (saved === undefined) delete process.env.DATA_GO_KR_SERVICE_KEY; else process.env.DATA_GO_KR_SERVICE_KEY = saved; }
  assert.equal(result.exitCode, 0); assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {r:true,w:true,env:null});
  assert.equal(await readFile(secret, 'utf8'), 'SYNTHETIC_SENTINEL');
  assert.equal(await readFile(path.join(c.job,'allowed'), 'utf8'), 'ok');
});
test('real local sandbox cannot reach a live loopback listener or spawn an unlisted executable', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS-specific local sandbox');
  const c = await setup(t); let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  await new Promise(r => server.listen(0,'127.0.0.1',r)); t.after(() => new Promise(r => server.close(r)));
  const code = `const net=require('net'),cp=require('child_process');const p=cp.spawnSync('/bin/echo',['bad']),same=cp.spawnSync(process.execPath,['-e','console.log("bad")']);const s=net.connect(${server.address().port},'127.0.0.1');s.on('error',e=>console.log(JSON.stringify({network:e.code,spawn:p.error?.code??p.status,same:same.error?.code??same.status})));setTimeout(()=>{s.destroy();process.exit(2)},1500).unref();`;
  const r = await runDocumentCommand({...c,args:['-e',code]});
  assert.equal(r.exitCode,0); const proof=JSON.parse(r.stdout); assert.ok(['EPERM','EACCES'].includes(proof.network)); assert.ok(proof.spawn !== 0); assert.ok(proof.same !== 0); assert.equal(connections,0);
});
test('bounded child output and deadline kill the process group', async t => {
  if (process.platform !== 'darwin') return t.skip('macOS-specific local sandbox');
  const c = await setup(t);
  await assert.rejects(runDocumentCommand({...c,args:['-e','setInterval(()=>{},1000)'],timeoutMs:300}), {code:'TIMEOUT'});
  await assert.rejects(runDocumentCommand({...c,args:['-e','console.log("x".repeat(10000))'],maxOutput:100}), {code:'OUTPUT_LIMIT'});
});
