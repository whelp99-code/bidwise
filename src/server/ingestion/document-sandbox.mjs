import {spawn} from 'node:child_process';
import path from 'node:path';

const CODES = new Set(['INVALID_INPUT', 'SANDBOX_UNAVAILABLE', 'PROCESS_FAILED', 'TIMEOUT', 'OUTPUT_LIMIT', 'SANDBOX_BUSY', 'CLEANUP_FAILED']);
export class SandboxError extends Error {
  constructor(code) { super(CODES.has(code) ? code : 'PROCESS_FAILED'); this.code = this.message; }
}
const validPath = value => typeof value === 'string' && path.isAbsolute(value) && !/[\x00-\x1f\x7f"\\]/.test(value);

// Local macOS worker, NOT a production container/UID isolation claim. Networking,
// home-directory reads, all filesystem writes and other executable launches are
// denied except the explicit job/runtime allowances. System paths remain readable
// for dyld and native libraries. Do not use this to run arbitrary user commands.
export function documentSandboxProfile({job, executable, readPaths = []}) {
  if (![job, executable, ...readPaths].every(validPath) || readPaths.length > 8 || job === '/') throw new SandboxError('INVALID_INPUT');
  const literal = value => `(literal ${JSON.stringify(value)})`;
  const subtree = value => `(subpath ${JSON.stringify(value)})`;
  // Native canonicalize/readlink traverses ancestor directory entries. Allow
  // those directories literally, never their sibling files or subtrees.
  const ancestors = new Set();
  for (const root of [job, ...readPaths, executable]) {
    let p = path.dirname(root); while (p !== '/') { ancestors.add(p); p = path.dirname(p); }
  }
  return `(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny file-read-data file-read-xattr (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders") (subpath "/private/var/root") (subpath "/private/tmp"))
(allow file-read-data file-read-xattr file-read-metadata ${[job, ...readPaths].map(subtree).join(' ')} ${literal(executable)} ${[...ancestors].map(literal).join(' ')})
(deny file-write*)
(allow file-write* ${subtree(job)} (literal "/dev/null"))
(deny process-exec)
(allow process-exec ${literal(executable)})`;
}

export async function runDocumentCommand({job, executable, args = [], readPaths = [], timeoutMs = 30000, maxOutput = 4 * 1024 * 1024}) {
  if (process.platform === 'linux') {
    try {
      const {runLinuxDocumentCommand} = await import('./linux-document-sandbox.mjs');
      return await runLinuxDocumentCommand({job, executable, args, readPaths, timeoutMs, maxOutput});
    } catch (error) {
      const mapped = new SandboxError(error.code);
      if (error.code === 'CLEANUP_FAILED') mapped.unit = error.unit;
      throw mapped;
    }
  }
  if (process.platform !== 'darwin') throw new SandboxError('SANDBOX_UNAVAILABLE');
  if (!Array.isArray(args) || args.some(x => typeof x !== 'string' || x.includes('\0')) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || !Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > 4 * 1024 * 1024) throw new SandboxError('INVALID_INPUT');
  const profile = documentSandboxProfile({job, executable, readPaths});
  return new Promise((resolve, reject) => {
    let child, timer, failure, bytes = 0;
    const stdout = [], stderr = [];
    const kill = code => {
      failure ??= new SandboxError(code);
      if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
    };
    try {
      child = spawn('/usr/bin/sandbox-exec', ['-p', profile, executable, ...args], {
        cwd: job, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        // Deliberately DO NOT inherit service keys, proxy, DYLD, NODE_OPTIONS,
        // credentials, auth session or developer shell configuration.
        env: {PATH: '/usr/bin:/bin', HOME: job, TMPDIR: job, LANG: 'C', LC_ALL: 'C'}
      });
    } catch { reject(new SandboxError('PROCESS_FAILED')); return; }
    const consume = chunks => chunk => { bytes += chunk.length; if (bytes > maxOutput) kill('OUTPUT_LIMIT'); else if (!failure) chunks.push(chunk); };
    child.stdout.on('data', consume(stdout)); child.stderr.on('data', consume(stderr));
    child.on('error', () => { failure ??= new SandboxError('SANDBOX_UNAVAILABLE'); });
    timer = setTimeout(() => kill('TIMEOUT'), timeoutMs);
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve({exitCode, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8')});
    });
  });
}
