// Operator-only Linux document isolation. Same-UID/runtime trust and kernel
// isolation are prerequisites, not claims of complete production containment.
import {spawn} from 'node:child_process';
import {lstat, realpath, readFile} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const MODULE = fileURLToPath(import.meta.url);
const UNIT = /^bidwise-doc-[a-f0-9]{32}\.service$/;
const LIMIT = 4 * 1024 * 1024;
const FORBIDDEN = new Set(['/', '/home', '/root', '/run', '/proc', '/sys', '/etc', '/dev', '/tmp', '/var', '/usr', '/bin', '/sbin', '/lib', '/lib64']);
const CONTROL_TIMEOUT = 3000, CLEANUP_TIMEOUT = 10000;
const failure = code => Object.assign(new Error(code), {code});
const validPath = p => typeof p === 'string' && path.isAbsolute(p) && path.normalize(p) === p && !/[\x00-\x1f\x7f"\\]/.test(p);
const within = (p, root) => p === root || p.startsWith(root + '/');
let occupied = false; // Intentionally stays locked if cleanup cannot be proved.

function validateRequest({job, executable, args, readPaths, timeoutMs, maxOutput}) {
  if (!validPath(job) || FORBIDDEN.has(job) || !validPath(executable) || !Array.isArray(readPaths) || readPaths.length > 8 ||
      readPaths.some(p => !validPath(p) || FORBIDDEN.has(p) || within(job, p) || within(p, job) || ['/proc', '/sys', '/run', '/dev'].some(root => within(p, root))) ||
      !Array.isArray(args) || args.length > 128 || args.some(a => typeof a !== 'string' || a.includes('\0') || Buffer.byteLength(a) > 65536) ||
      Buffer.byteLength(JSON.stringify(args)) > 120000 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      !Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > LIMIT) throw failure('INVALID_INPUT');
}

export function buildLinuxDocumentPlan({job, executable, args = [], readPaths = [], timeoutMs = 30000, maxOutput = LIMIT}, {uid = process.getuid?.(), now = Date.now(), unit = `bidwise-doc-${randomUUID().replaceAll('-', '')}.service`} = {}) {
  validateRequest({job, executable, args, readPaths, timeoutMs, maxOutput});
  if (!UNIT.test(unit) || !Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(now) || now < 1) throw failure('INVALID_INPUT');
  return {version: 1, unit, uid, job, executable, args: [...args], readPaths: [...new Set(readPaths)], timeoutMs, maxOutput, deadline: now + timeoutMs};
}

function validatePlan(plan) {
  const keys = ['version', 'unit', 'uid', 'job', 'executable', 'args', 'readPaths', 'timeoutMs', 'maxOutput', 'deadline'];
  if (!plan || typeof plan !== 'object' || Object.keys(plan).length !== keys.length || keys.some(k => !Object.hasOwn(plan, k)) ||
      plan.version !== 1 || !UNIT.test(plan.unit) || plan.uid !== process.getuid?.() || plan.uid < 1 ||
      !Number.isSafeInteger(plan.deadline) || plan.deadline > Date.now() + 120000) throw failure('INVALID_INPUT');
  validateRequest(plan);
}

async function canonical(p) {
  if (await realpath(p) !== p) throw failure('INVALID_INPUT');
  return lstat(p);
}

async function validateFiles(plan) {
  try {
    const job = await canonical(plan.job), input = await canonical(path.join(plan.job, 'input.bin')), executable = await canonical(plan.executable);
    if (!job.isDirectory() || job.uid !== plan.uid || (job.mode & 0o777) !== 0o700 ||
        !input.isFile() || input.uid !== plan.uid || input.nlink !== 1 || (input.mode & 0o777) !== 0o600 || input.size > 10 * 1024 * 1024 ||
        !executable.isFile() || !(executable.mode & 0o111) || (executable.mode & 0o022)) throw failure('INVALID_INPUT');
    for (const p of plan.readPaths) {
      const st = await canonical(p);
      if (!(st.isFile() || st.isDirectory()) || (st.mode & 0o022)) throw failure('INVALID_INPUT');
    }
    // This runtime contract is deliberately narrow. Unknown distributions fail
    // closed instead of widening mounts until an arbitrary executable works.
    if (await realpath('/bin') !== '/usr/bin' || await realpath('/lib') !== '/usr/lib' || await realpath('/lib64') !== '/usr/lib64') throw failure('SANDBOX_UNAVAILABLE');
    for (const p of ['/usr/bin/node', '/usr/bin/bwrap', '/usr/bin/systemd-run', '/usr/bin/systemctl', '/usr/bin/env']) {
      // Distribution-managed aliases (e.g. coreutils env) are allowed only to
      // non-group/world-writable regular targets in the trusted /usr runtime.
      const target = await realpath(p);
      if (!within(target, '/usr')) throw failure('SANDBOX_UNAVAILABLE');
      const st = await canonical(target);
      if (!st.isFile() || !(st.mode & 0o111) || (st.mode & 0o022)) throw failure('SANDBOX_UNAVAILABLE');
    }
  } catch (e) { throw failure(e.code === 'INVALID_INPUT' ? e.code : 'SANDBOX_UNAVAILABLE'); }
}

export function validateLinuxCgroup({unit, cgroup, memory, swap, pids, cpu}) {
  if (!UNIT.test(unit) || typeof cgroup !== 'string') throw failure('SANDBOX_UNAVAILABLE');
  const lines = cgroup.trim().split('\n');
  if (lines.length !== 1 || !lines[0].startsWith('0::/')) throw failure('SANDBOX_UNAVAILABLE');
  const location = lines[0].slice(3);
  if (path.posix.normalize(location) !== location || location.split('/').includes('..') || !location.endsWith('/' + unit) || /[\x00-\x1f\x7f]/.test(location)) throw failure('SANDBOX_UNAVAILABLE');
  const number = value => typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  const m = number(memory), s = number(swap), p = number(pids);
  const pair = typeof cpu === 'string' ? cpu.trim().split(/\s+/) : [];
  const quota = number(pair[0]), period = number(pair[1]);
  if (!Number.isSafeInteger(m) || m < 1 || m > 2147483648 || s !== 0 || !Number.isSafeInteger(p) || p < 1 || p > 64 ||
      pair.length !== 2 || !Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota < 1 || period < 1 || quota > period) throw failure('SANDBOX_UNAVAILABLE');
  return {location, memory: m, swap: s, pids: p, cpuQuota: quota, cpuPeriod: period};
}

async function actualCgroup(unit) {
  const cgroup = await readFile('/proc/self/cgroup', 'utf8');
  // Validate the location before using it for any host filesystem read.
  const safe = validateLinuxCgroup({unit, cgroup, memory: '1', swap: '0', pids: '1', cpu: '1 1'});
  const values = await Promise.all(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'].map(name => readFile('/sys/fs/cgroup' + safe.location + '/' + name, 'utf8')));
  return validateLinuxCgroup({unit, cgroup, memory: values[0], swap: values[1], pids: values[2], cpu: values[3]});
}

export function linuxBubblewrapArgs(plan) {
  validateRequest(plan);
  const argv = ['--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--disable-userns', '--assert-userns-disabled', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  for (const p of [...new Set([...plan.readPaths, plan.executable])]) if (!within(p, '/usr')) argv.push('--ro-bind', p, p);
  argv.push('--tmpfs', plan.job, '--ro-bind', path.join(plan.job, 'input.bin'), path.join(plan.job, 'input.bin'),
    '--chdir', plan.job, '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', plan.job, '--setenv', 'TMPDIR', plan.job, '--setenv', 'PWD', plan.job,
    '--setenv', 'LANG', 'C', '--setenv', 'LC_ALL', 'C', '--remount-ro', '/', '--', plan.executable, ...plan.args);
  return argv;
}

function controlEnv(uid) {
  return {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', XDG_RUNTIME_DIR: `/run/user/${uid}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`};
}
function kill(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
}
function boundedControl(args, uid, timeoutMs) {
  return new Promise(resolve => {
    let child, bytes = 0, output = '', timedOut = false;
    try { child = spawn('/usr/bin/systemctl', ['--user', ...args], {env: controlEnv(uid), detached: true, stdio: ['ignore', 'pipe', 'pipe']}); }
    catch { resolve({ok: false, closed: true, output: ''}); return; }
    const timer = setTimeout(() => { timedOut = true; kill(child); }, Math.max(1, timeoutMs - 250));
    const fallback = setTimeout(() => {
      timedOut = true; kill(child);
      child.unref(); child.stdout.unref(); child.stderr.unref();
      resolve({ok: false, closed: false, output: ''});
    }, timeoutMs);
    const consume = chunk => { bytes += chunk.length; if (bytes > 8192) { timedOut = true; kill(child); } else output += chunk.toString('utf8'); };
    child.stdout.on('data', consume); child.stderr.on('data', consume);
    child.on('error', () => { timedOut = true; });
    child.on('close', code => { clearTimeout(timer); clearTimeout(fallback); resolve({ok: !timedOut && code === 0, closed: true, code, output}); });
  });
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export function linuxStartIsUncertain(state) {
  // A close event is not proof that the manager never received a start request.
  // Only a confirmed entry handshake or failure to spawn any launcher is known.
  return !state.ready && Number.isSafeInteger(state.child?.pid) && state.child.pid > 0;
}
export function cancelLinuxUnacknowledgedStart(state, terminate = kill) {
  const uncertain = linuxStartIsUncertain(state);
  // Keep the uncertain-start lock after close, but never signal a stale PID.
  if (uncertain && !state.closed) terminate(state.child);
  return uncertain;
}
async function untilClosed(state, until) {
  while (!state.closed && Date.now() < until) await pause(Math.min(25, Math.max(1, until - Date.now())));
  return state.closed;
}

async function cleanup(plan, state) {
  const deadline = Date.now() + CLEANUP_TIMEOUT;
  const control = args => boundedControl(args, plan.uid, Math.max(1, Math.min(CONTROL_TIMEOUT, deadline - Date.now())));
  // Without an entry acknowledgement a killed launcher might have submitted an
  // as-yet-unobserved D-Bus start request. Never report that race as clean.
  const uncertainStart = cancelLinuxUnacknowledgedStart(state);
  if (uncertainStart && !state.closed) await untilClosed(state, Math.min(deadline, Date.now() + 1000));
  const stop = await control(['stop', plan.unit]);
  if (!stop.closed) return false;
  if (!await untilClosed(state, Math.min(deadline, Date.now() + 2500))) {
    kill(state.child);
    if (!await untilClosed(state, Math.min(deadline, Date.now() + 1000))) return false;
  }
  const status = await control(['show', plan.unit, '--property=LoadState,ActiveState,MainPID,Job']);
  if (!status.closed || Date.now() > deadline || uncertainStart) return false;
  const fields = Object.fromEntries(status.output.trim().split('\n').map(line => line.split('=')));
  return (status.ok || fields.LoadState === 'not-found') && fields.ActiveState === 'inactive' && fields.MainPID === '0' && fields.Job === '';
}

export async function runLinuxDocumentCommand(options) {
  if (process.platform !== 'linux') throw failure('SANDBOX_UNAVAILABLE');
  if (occupied) throw failure('SANDBOX_BUSY');
  occupied = true;
  let plan, state;
  try {
    plan = buildLinuxDocumentPlan(options);
    await validateFiles(plan);
  } catch (e) { occupied = false; throw e; }
  const marker = `BIDWISE_LINUX_READY:${plan.unit}\n`;
  const argv = ['--user', '--pipe', '--wait', '--collect', '--quiet', '--expand-environment=no', '--service-type=exec', `--unit=${plan.unit}`,
    '--property=MemoryMax=2147483648', '--property=MemorySwapMax=0', '--property=TasksMax=64', '--property=CPUQuota=100%',
    '--property=KillMode=control-group', '--property=TimeoutStopSec=2', `--property=RuntimeMaxSec=${Math.ceil(plan.timeoutMs / 1000) + 5}`,
    '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'HOME=/tmp', 'LANG=C', 'LC_ALL=C', '/usr/bin/node', MODULE, '--entry', JSON.stringify(plan)];
  let timer, reason, bytes = 0, header = '', entryError;
  const stdout = [], stderr = [];
  const finished = new Promise(resolve => {
    state = {closed: false, ready: false, child: null, exitCode: null, signal: null};
    const stop = code => { reason ??= code; resolve(); };
    try { state.child = spawn('/usr/bin/systemd-run', argv, {env: controlEnv(plan.uid), cwd: '/', detached: true, stdio: ['ignore', 'pipe', 'pipe']}); }
    catch { state.closed = true; stop('SANDBOX_UNAVAILABLE'); return; }
    const consume = list => chunk => {
      bytes += chunk.length;
      if (bytes > plan.maxOutput) { stop('OUTPUT_LIMIT'); return; }
      if (!reason) list.push(chunk);
    };
    state.child.stdout.on('data', consume(stdout));
    state.child.stderr.on('data', chunk => {
      if (!state.ready) {
        header += chunk.toString('utf8');
        if (header.startsWith(marker)) { state.ready = true; chunk = Buffer.from(header.slice(marker.length)); header = ''; }
        else if (header.length > marker.length || header.includes('\n')) { stop('SANDBOX_UNAVAILABLE'); return; }
        else return;
      }
      if (chunk.length) { consume(stderr)(chunk); }
    });
    state.child.on('error', () => stop('SANDBOX_UNAVAILABLE'));
    state.child.on('close', (exitCode, signal) => { state.closed = true; state.exitCode = exitCode; state.signal = signal; resolve(); });
    timer = setTimeout(() => stop('TIMEOUT'), Math.max(1, plan.deadline - Date.now()));
  });
  await finished;
  clearTimeout(timer);
  const clean = await cleanup(plan, state);
  if (!clean) throw Object.assign(failure('CLEANUP_FAILED'), {unit: plan.unit});
  occupied = false;
  if (bytes > plan.maxOutput) reason = 'OUTPUT_LIMIT';
  if (reason) throw failure(reason);
  if (!state.ready) throw failure('SANDBOX_UNAVAILABLE');
  const errorOutput = Buffer.concat(stderr).toString('utf8');
  entryError = /^BIDWISE_LINUX_ERROR:(INVALID_INPUT|SANDBOX_UNAVAILABLE|TIMEOUT)\n$/.exec(errorOutput);
  if (entryError) throw failure(entryError[1]);
  return {exitCode: state.exitCode, signal: state.signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: errorOutput};
}

async function entry() {
  let plan;
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--entry' || Buffer.byteLength(process.argv[3]) > 128 * 1024) throw failure('INVALID_INPUT');
    plan = JSON.parse(process.argv[3]);
    validatePlan(plan);
    // This handshake is emitted only by the trusted entry inside the new unit.
    await actualCgroup(plan.unit);
    process.stderr.write(`BIDWISE_LINUX_READY:${plan.unit}\n`);
    await validateFiles(plan);
    if (Date.now() >= plan.deadline) throw failure('TIMEOUT');
    await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/bwrap', linuxBubblewrapArgs(plan), {env: {}, cwd: '/', stdio: ['ignore', 'inherit', 'inherit']});
      child.on('error', () => reject(failure('SANDBOX_UNAVAILABLE')));
      child.on('close', (code, signal) => { process.exitCode = Number.isInteger(code) ? code : signal ? 137 : 1; resolve(); });
    });
  } catch (e) {
    process.stderr.write(`BIDWISE_LINUX_ERROR:${['INVALID_INPUT', 'TIMEOUT'].includes(e.code) ? e.code : 'SANDBOX_UNAVAILABLE'}\n`);
    process.exitCode = 125;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === MODULE) await entry();
