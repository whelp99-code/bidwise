import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm, writeFile, readFile, lstat, symlink, chmod, link, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer, createConnection} from 'node:net';
import {fileURLToPath} from 'node:url';
import {runDocumentCommand} from '../src/server/ingestion/document-sandbox.mjs';
import {buildLinuxDocumentPlan} from '../src/server/ingestion/linux-document-sandbox.mjs';

const enabled = process.platform === 'linux' && process.env.DOCUMENT_LINUX_NATIVE_TEST === '1';
const native = (name, fn) => test(name, {skip: enabled ? false : 'explicit Linux native opt-in required', timeout: 30000}, fn);
const exec = promisify(execFile);
const modulePath = fileURLToPath(new URL('../src/server/ingestion/linux-document-sandbox.mjs', import.meta.url));
const dispatcherPath = fileURLToPath(new URL('../src/server/ingestion/document-sandbox.mjs', import.meta.url));
const delay = ms => new Promise(r => setTimeout(r, ms));
async function setup(t) {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bidwise-linux-native-')));
  const job = await mkdtemp(path.join(parent, 'job-'));
  await writeFile(path.join(job, 'input.bin'), 'SYNTHETIC_INPUT', {mode: 0o600});
  t.after(() => rm(parent, {recursive: true, force: true}));
  return {parent, job, executable: await realpath(process.execPath)};
}
async function units() {
  const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', 'bidwise-doc-*.service'], {timeout: 3000});
  return stdout.trim().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/)[0]);
}
async function ownUnit(before) {
  for (let n = 0; n < 30; n++) {
    const added = (await units()).filter(u => !before.includes(u));
    if (added.length === 1) return added[0];
    assert.ok(added.length <= 1, 'ambiguous concurrent unit; no peer mutation');
    await delay(25);
  }
  assert.fail('own synthetic unit did not become observable');
}
async function properties(unit) {
  const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'show', unit, '--property=ControlGroup,MainPID'], {timeout: 3000});
  return Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=')));
}
async function assertGone(unit, pids = []) {
  assert.ok(!(await units()).includes(unit), 'own transient unit must be collected');
  for (const pid of pids) await assert.rejects(lstat('/proc/' + pid), {code: 'ENOENT'});
}

native('Linux relative IO works; sibling/home/socket access and host writes denied; environment stripped', async t => {
  const c = await setup(t), sentinel = path.join(c.parent, 'sentinel');
  await writeFile(sentinel, 'SYNTHETIC_SECRET');
  assert.ok((await lstat('/home/exampleuser/example/projects/bidwise-internal/socket/.s.PGSQL.55439')).isSocket());
  assert.ok((await lstat(`/run/user/${process.getuid()}/bus`)).isSocket());
  const before = await units(), saved = process.env.SYNTHETIC_DOCUMENT_SECRET;
  process.env.SYNTHETIC_DOCUMENT_SECRET = 'MUST_NOT_REACH_PARSER';
  let r;
  try {
    r = await runDocumentCommand({...c, args: ['-e', `const fs=require('fs');const denied=p=>{try{fs.readFileSync(p);return false}catch{return true}};let immutable=false,root=false;try{fs.writeFileSync('input.bin','BAD')}catch{immutable=true}try{fs.writeFileSync('/usr/synthetic-host-write','BAD')}catch{root=true}fs.writeFileSync('scratch','ok');console.log(JSON.stringify({input:fs.readFileSync('input.bin','utf8'),scratch:fs.readFileSync('scratch','utf8'),sibling:denied(${JSON.stringify(sentinel)}),home:denied(${JSON.stringify(path.join(os.homedir(), '.ssh/config'))}),socket:!fs.existsSync('/home/exampleuser/example/projects/bidwise-internal/socket/.s.PGSQL.55439'),bus:!fs.existsSync('/run/user/${process.getuid()}/bus'),sys:!fs.existsSync('/sys/fs/cgroup'),immutable,root,env:Object.keys(process.env).sort(),secret:process.env.SYNTHETIC_DOCUMENT_SECRET??null,cwd:process.cwd()}));`]});
  } finally { if (saved === undefined) delete process.env.SYNTHETIC_DOCUMENT_SECRET; else process.env.SYNTHETIC_DOCUMENT_SECRET = saved; }
  assert.equal(r.exitCode, 0, r.stderr); assert.equal(r.stderr, '');
  const proof = JSON.parse(r.stdout);
  assert.deepEqual(proof, {input: 'SYNTHETIC_INPUT', scratch: 'ok', sibling: true, home: true, socket: true, bus: true, sys: true, immutable: true, root: true, env: ['HOME', 'LANG', 'LC_ALL', 'PATH', 'PWD', 'TMPDIR'], secret: null, cwd: c.job});
  assert.equal(await readFile(sentinel, 'utf8'), 'SYNTHETIC_SECRET');
  assert.equal(await readFile(path.join(c.job, 'input.bin'), 'utf8'), 'SYNTHETIC_INPUT');
  await assert.rejects(lstat(path.join(c.job, 'scratch')), {code: 'ENOENT'});
  assert.deepEqual(await units(), before);
});
native('Linux cannot connect to a real host loopback listener', async t => {
  const c = await setup(t); let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => server.close(r)));
  const r = await runDocumentCommand({...c, args: ['-e', `const net=require('net');const s=net.connect(${server.address().port},'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');s.destroy()});s.on('error',e=>console.log(e.code));setTimeout(()=>{s.destroy();process.exit(2)},1500).unref();`]});
  assert.equal(r.exitCode, 0, r.stderr); assert.match(r.stdout.trim(), /^(ECONNREFUSED|ENETUNREACH|EACCES|EPERM)$/); assert.equal(connections, 0);
});
native('Linux actual cgroup limits are active before parser; concurrent invocation rejected', async t => {
  const c = await setup(t), before = await units();
  const pending = runDocumentCommand({...c, args: ['-e', 'setTimeout(()=>console.log("DONE"),1500)']});
  pending.catch(() => {}); // Assertions still await/rethrow; no unhandled rejection during observation.
  const unit = await ownUnit(before), props = await properties(unit);
  assert.ok(props.ControlGroup.endsWith('/' + unit));
  const root = '/sys/fs/cgroup' + props.ControlGroup;
  const limits = await Promise.all(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'].map(p => readFile(root + '/' + p, 'utf8')));
  assert.deepEqual(limits.map(v => v.trim()), ['2147483648', '0', '64', '100000 100000']);
  await assert.rejects(runDocumentCommand({...c, args: ['-e', '0']}), {code: 'SANDBOX_BUSY'});
  const r = await pending; assert.equal(r.exitCode, 0, r.stderr); assert.equal(r.stdout, 'DONE\n'); await assertGone(unit);
});
native('Linux timeout reaps own service and nested processes', async t => {
  const c = await setup(t), before = await units();
  const pending = runDocumentCommand({...c, args: ['-e', `require('child_process').spawn('/usr/bin/node',['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});setInterval(()=>{},1000)`], timeoutMs: 1400});
  const outcome = pending.then(() => null, e => e.code);
  const unit = await ownUnit(before); await delay(350);
  const props = await properties(unit), pids = (await readFile('/sys/fs/cgroup' + props.ControlGroup + '/cgroup.procs', 'utf8')).trim().split('\n');
  assert.ok(pids.length >= 3, 'entry, bwrap/parser and descendant observed');
  assert.equal(await outcome, 'TIMEOUT'); await assertGone(unit, pids);
});
native('Linux output overflow reaps descendants and leaves next invocation usable', async t => {
  const c = await setup(t), before = await units();
  const pending = runDocumentCommand({...c, args: ['-e', `require('child_process').spawn('/usr/bin/node',['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});setTimeout(()=>console.log('x'.repeat(10000)),650);setInterval(()=>{},1000)`], maxOutput: 100});
  const outcome = pending.then(() => null, e => e.code);
  const unit = await ownUnit(before); await delay(300);
  const props = await properties(unit), pids = (await readFile('/sys/fs/cgroup' + props.ControlGroup + '/cgroup.procs', 'utf8')).trim().split('\n');
  assert.equal(await outcome, 'OUTPUT_LIMIT'); await assertGone(unit, pids);
  assert.equal((await runDocumentCommand({...c, args: ['-e', '0']})).exitCode, 0);
});
native('Linux rejects symlink jobs, private mode violations and hardlinked inputs before execution', async t => {
  const c = await setup(t), alias = path.join(c.parent, 'alias'); await symlink(c.job, alias);
  await assert.rejects(runDocumentCommand({...c, job: alias}), {code: 'INVALID_INPUT'});
  await chmod(c.job, 0o755); await assert.rejects(runDocumentCommand(c), {code: 'INVALID_INPUT'}); await chmod(c.job, 0o700);
  await chmod(path.join(c.job, 'input.bin'), 0o644); await assert.rejects(runDocumentCommand(c), {code: 'INVALID_INPUT'}); await chmod(path.join(c.job, 'input.bin'), 0o600);
  await link(path.join(c.job, 'input.bin'), path.join(c.parent, 'linked'));
  await assert.rejects(runDocumentCommand(c), {code: 'INVALID_INPUT'});
});
native('Linux entry outside required cgroup fails closed, never executes requested command', async t => {
  const c = await setup(t), marker = path.join(c.job, 'SHOULD_NOT_EXIST');
  const plan = buildLinuxDocumentPlan({...c, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'BAD')`]});
  let result; try { result = await exec(process.execPath, [modulePath, '--entry', JSON.stringify(plan)], {timeout: 3000}); } catch (e) { result = e; }
  assert.equal(result.code, 125); assert.equal(result.stdout, ''); assert.equal(result.stderr, 'BIDWISE_LINUX_ERROR:SANDBOX_UNAVAILABLE\n');
  await assert.rejects(lstat(marker), {code: 'ENOENT'});
});
native('Linux unacknowledged startup timeout fails closed and poisons only its runner process', async t => {
  const c = await setup(t), before = await units();
  const script = `const {runDocumentCommand}=await import(${JSON.stringify(dispatcherPath)});const c=${JSON.stringify(c)};let a,b;try{await runDocumentCommand({...c,args:['-e','setInterval(()=>{},1000)'],timeoutMs:1})}catch(e){a=e.code}try{await runDocumentCommand({...c,args:['-e','0']})}catch(e){b=e.code}console.log(JSON.stringify({a,b}));`;
  const result = await exec(process.execPath, ['--input-type=module', '-e', script], {timeout: 15000});
  assert.deepEqual(JSON.parse(result.stdout), {a: 'CLEANUP_FAILED', b: 'SANDBOX_BUSY'});
  await delay(3500); assert.deepEqual(await units(), before);
});
native('Linux explicit trusted runtime is readonly and does not expose its siblings', async t => {
  const c = await setup(t), runtime = path.join(c.parent, 'runtime');
  await mkdir(runtime, {mode: 0o700}); await writeFile(path.join(runtime, 'helper.cjs'), 'module.exports="SYNTHETIC_RUNTIME"', {mode: 0o600});
  const r = await runDocumentCommand({...c, readPaths: [runtime], args: ['-e', `const fs=require('fs');let readonly=false;try{fs.writeFileSync(${JSON.stringify(path.join(runtime, 'helper.cjs'))},'BAD')}catch{readonly=true}console.log(JSON.stringify({value:require(${JSON.stringify(path.join(runtime, 'helper.cjs'))}),readonly,pwd:process.env.PWD===process.cwd()}))`]});
  assert.equal(r.exitCode, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), {value: 'SYNTHETIC_RUNTIME', readonly: true, pwd: true});
});
native('Linux independent RuntimeMax reaps service after runner is abruptly killed', async t => {
  const c = await setup(t), before = await units();
  const script = `const {runDocumentCommand}=await import(${JSON.stringify(dispatcherPath)});await runDocumentCommand({...${JSON.stringify(c)},args:['-e',"require('child_process').spawn('/usr/bin/node',['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});setInterval(()=>{},1000)"],timeoutMs:2000});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {stdio: 'ignore'});
  const closed = new Promise(r => child.once('close', r));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const unit = await ownUnit(before); await delay(300);
  const props = await properties(unit), pids = (await readFile('/sys/fs/cgroup' + props.ControlGroup + '/cgroup.procs', 'utf8')).trim().split('\n');
  child.kill('SIGKILL'); await closed;
  for (let n = 0; n < 100 && (await units()).includes(unit); n++) await delay(100);
  await assertGone(unit, pids);
});
native('Linux denies proven-readable synthetic home file and proven-connectable Unix listener', async t => {
  const c = await setup(t), home = await realpath(await mkdtemp(path.join(os.homedir(), '.bidwise-native-home-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const secret = path.join(home, 'sentinel'), socketPath = path.join(home, 'listener.sock');
  await writeFile(secret, 'SYNTHETIC_HOME_CONTROL', {mode: 0o600});
  assert.equal(await readFile(secret, 'utf8'), 'SYNTHETIC_HOME_CONTROL');
  let connections = 0;
  const server = createServer(socket => { connections++; socket.end('SYNTHETIC_UNIX_CONTROL'); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const positive = await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath); let data = '';
    socket.setTimeout(1000, () => socket.destroy(new Error('positive control timeout')));
    socket.on('data', chunk => { data += chunk; }); socket.on('error', reject); socket.on('end', () => resolve(data));
  });
  assert.equal(positive, 'SYNTHETIC_UNIX_CONTROL'); assert.equal(connections, 1);
  const result = await runDocumentCommand({...c, args: ['-e', `const fs=require('fs'),net=require('net');let read=false,write=false;try{fs.readFileSync(${JSON.stringify(secret)})}catch{read=true}try{fs.writeFileSync(${JSON.stringify(secret)},'BAD')}catch{write=true}const s=net.connect(${JSON.stringify(socketPath)});s.on('connect',()=>{console.log('UNEXPECTED_CONNECT');s.destroy()});s.on('error',e=>console.log(JSON.stringify({read,write,socket:e.code})));setTimeout(()=>{s.destroy();process.exit(2)},1000).unref();`]});
  assert.equal(result.exitCode, 0, result.stderr);
  const proof = JSON.parse(result.stdout); assert.equal(proof.read, true); assert.equal(proof.write, true); assert.ok(['ENOENT', 'EACCES', 'EPERM'].includes(proof.socket));
  assert.equal(connections, 1); assert.equal(await readFile(secret, 'utf8'), 'SYNTHETIC_HOME_CONTROL');
});
