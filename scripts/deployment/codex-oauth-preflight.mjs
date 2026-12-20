import { spawn } from 'node:child_process';
// Read-only protocol probe: no thread, turn, login, refresh or model call.
const child = spawn('codex', ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buffer = '', finished = false;
let authentication='UNKNOWN';
const timer = setTimeout(() => finish({ status: 'FAILED', code: 'PREFLIGHT_TIMEOUT' }, 1), 15000);
function finish(value, code = 0) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  console.log(JSON.stringify(value));
  process.exitCode = code;
  child.stdin.end();
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 1000);
  kill.unref();
}
function send(value) { child.stdin.write(JSON.stringify(value) + '\n'); }
child.stderr.on('data', () => {}); // Never forward possible account/config details.
child.on('error', () => finish({ status: 'FAILED', code: 'SPAWN_FAILED' }, 1));
child.stdin.on('error', () => finish({ status: 'FAILED', code: 'PIPE_FAILED' }, 1));
child.on('exit', () => { if (!finished) finish({ status: 'FAILED', code: 'EARLY_EXIT' }, 1); });
child.stdout.on('data', chunk => {
  buffer += chunk.toString();
  if (buffer.length > 1024 * 1024) return finish({ status: 'FAILED', code: 'OUTPUT_LIMIT' }, 1);
  while (buffer.includes('\n') && !finished) {
    const index = buffer.indexOf('\n'), line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let message;
    try { message = JSON.parse(line); } catch { return finish({ status: 'FAILED', code: 'PROTOCOL_INVALID' }, 1); }
    if (message.id === 1) {
      if (message.error) return finish({ status: 'FAILED', code: 'INITIALIZE_FAILED' }, 1);
      send({ method: 'initialized', params: {} });
      send({ id: 2, method: 'account/read', params: { refreshToken: false } });
    } else if (message.id === 2) {
      if (message.error) return finish({ status: 'FAILED', code: 'ACCOUNT_READ_FAILED' }, 1);
      const type = message.result?.account?.type;
      authentication=type === 'chatgpt' ? 'CHATGPT' : type === 'apiKey' ? 'API_KEY' : type == null ? 'NOT_LOGGED_IN' : 'OTHER';
      send({id:3,method:'account/rateLimits/read',params:{}});
    } else if(message.id===3) {
      const windows=[];
      const visit=(v)=>{if(!v||typeof v!=='object')return;if(Number.isFinite(v.usedPercent))windows.push({usedPercent:v.usedPercent,windowDurationMins:Number.isFinite(v.windowDurationMins)?v.windowDurationMins:null,resetsAt:Number.isFinite(v.resetsAt)?v.resetsAt:null});for(const child of Object.values(v))if(child&&typeof child==='object')visit(child);};
      if(!message.error)visit(message.result);
      finish({status:'PROTOCOL_VERIFIED',authentication,rateLimits:message.error?'UNAVAILABLE':windows,inference:'NOT_RUN',credentialsExported:false});
    } else if (message.id !== undefined && message.method) {
      send({ id: message.id, error: { code: -32601, message: 'Unsupported in read-only preflight' } });
    }
  }
});
send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'bidwise_oauth_preflight', version: '0.1.0' }, capabilities: {} } });
