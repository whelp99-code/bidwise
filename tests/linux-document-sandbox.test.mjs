import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLinuxDocumentPlan, validateLinuxCgroup, linuxBubblewrapArgs, linuxStartIsUncertain, cancelLinuxUnacknowledgedStart} from '../src/server/ingestion/linux-document-sandbox.mjs';

const request = {job: '/tmp/private/job', executable: '/usr/bin/node', args: ['-e', '0'], readPaths: ['/opt/private/worker']};
const unit = 'bidwise-doc-' + 'a'.repeat(32) + '.service';
const context = {unit, uid: 1000, now: 1000};
const group = {unit, cgroup: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`, memory: '2147483648\n', swap: '0\n', pids: '64\n', cpu: '100000 100000\n'};
test('Linux plan has bounded defaults, detached argument copies and private generated names', () => {
  const plan = buildLinuxDocumentPlan(request, context);
  assert.equal(plan.deadline, 31000); assert.equal(plan.maxOutput, 4194304); assert.equal(plan.version, 1);
  assert.notEqual(plan.args, request.args); assert.notEqual(plan.readPaths, request.readPaths);
  assert.match(buildLinuxDocumentPlan(request, {uid: 1000}).unit, /^bidwise-doc-[a-f0-9]{32}\.service$/);
});
for (const job of ['/', '/tmp', 'relative', '/tmp/a/../b', '/tmp/x\n', '/tmp/"', '/tmp/\\']) {
  test(`rejects invalid job ${JSON.stringify(job)}`, () => assert.throws(() => buildLinuxDocumentPlan({...request, job}, context), {code: 'INVALID_INPUT'}));
}
test('rejects broad, overlapping, IPC and excessive read mounts', () => {
  for (const readPaths of [['/'], ['/home'], ['/tmp/private'], ['/tmp/private/job/child'], ['/run/user/1000'], ['/proc/self'], ['/sys/fs/cgroup'], ['/dev/shm'], Array(9).fill('/opt/worker')]) {
    assert.throws(() => buildLinuxDocumentPlan({...request, readPaths}, context), {code: 'INVALID_INPUT'});
  }
});
test('rejects argument, owner, deadline and output bound violations', () => {
  for (const change of [{args: ['\0']}, {args: [1]}, {args: 'bad'}, {args: Array(129).fill('a')}, {args: ['x'.repeat(65537)]}, {timeoutMs: 0}, {timeoutMs: 120001}, {maxOutput: 0}, {maxOutput: 4194305}]) {
    assert.throws(() => buildLinuxDocumentPlan({...request, ...change}, context), {code: 'INVALID_INPUT'});
  }
  for (const change of [{uid: 0}, {unit: 'other.service'}, {now: NaN}]) assert.throws(() => buildLinuxDocumentPlan(request, {...context, ...change}), {code: 'INVALID_INPUT'});
});
test('effective cgroup limits accept stricter nonzero bounds', () => {
  assert.deepEqual(validateLinuxCgroup(group), {location: group.cgroup.trim().slice(3), memory: 2147483648, swap: 0, pids: 64, cpuQuota: 100000, cpuPeriod: 100000});
  assert.equal(validateLinuxCgroup({...group, memory: '1048576', pids: '16', cpu: '50000 100000'}).pids, 16);
});
test('effective cgroup limits reject missing, unlimited, weak and malformed bounds', () => {
  for (const change of [{memory: 'max'}, {memory: '2147483649'}, {memory: '0'}, {swap: 'max'}, {swap: '1'}, {pids: '65'}, {pids: '0'}, {cpu: 'max 100000'}, {cpu: '100001 100000'}, {cpu: '1 0'}, {cpu: '1 1 1'}, {memory: null}]) {
    assert.throws(() => validateLinuxCgroup({...group, ...change}), {code: 'SANDBOX_UNAVAILABLE'});
  }
});
test('cgroup path must be exact v2 own unit without traversal or control bytes', () => {
  for (const cgroup of [`0::/other.service`, `0::/x/../${unit}`, `0::/x//${unit}`, `1:cpu:/${unit}`, `0::/x\n0::/${unit}`, `0::/x\0/${unit}`]) {
    assert.throws(() => validateLinuxCgroup({...group, cgroup}), {code: 'SANDBOX_UNAVAILABLE'});
  }
});
test('mount contract: fresh namespace, readonly root/input, ephemeral job, relative cwd, no host sockets', () => {
  const plan = buildLinuxDocumentPlan(request, context), args = linuxBubblewrapArgs(plan);
  for (const flag of ['--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--disable-userns', '--assert-userns-disabled', '--clearenv']) assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--chdir') + 1], request.job);
  assert.equal(args[args.indexOf('--remount-ro') + 1], '/');
  const mounts = args.flatMap((flag, i) => ['--ro-bind', '--tmpfs'].includes(flag) ? [[flag, args[i + 1]]] : []);
  assert.ok(mounts.some(([flag, p]) => flag === '--tmpfs' && p === request.job));
  assert.ok(mounts.some(([flag, p]) => flag === '--ro-bind' && p === request.job + '/input.bin'));
  assert.ok(!mounts.some(([flag, p]) => flag === '--ro-bind' && p === request.job));
  assert.ok(!args.some(p => p === '/run' || p === '/sys' || p.includes('bus') || p.includes('SERVICE_KEY')));
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['/usr/bin/node', '-e', '0']);
});
test('already-closed unacknowledged launcher remains uncertain, unlike definitive spawn failure', () => {
  assert.equal(linuxStartIsUncertain({ready: false, closed: true, child: {pid: 123}}), true);
  assert.equal(linuxStartIsUncertain({ready: false, closed: false, child: {pid: 123}}), true);
  assert.equal(linuxStartIsUncertain({ready: true, closed: false, child: {pid: 123}}), false);
  assert.equal(linuxStartIsUncertain({ready: false, closed: true, child: {pid: undefined}}), false);
  assert.equal(linuxStartIsUncertain({ready: false, closed: true, child: null}), false);
  let kills = 0;
  assert.equal(cancelLinuxUnacknowledgedStart({ready: false, closed: true, child: {pid: 123}}, () => kills++), true);
  assert.equal(kills, 0, 'already closed launcher is never signalled, uncertainty remains');
  assert.equal(cancelLinuxUnacknowledgedStart({ready: false, closed: false, child: {pid: 123}}, () => kills++), true);
  assert.equal(kills, 1, 'only the live unacknowledged launcher is signalled');
});
