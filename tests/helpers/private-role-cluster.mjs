import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import pg from 'pg';

const ROOT='/home/exampleuser/example/projects/bidwise-internal';
const PACKAGE='/home/exampleuser/.local/pg-bootstrap/extract16/usr';
const BIN=PACKAGE+'/lib/postgresql/16/bin';
const fail=code=>Object.assign(new Error(code),{code});

export function assertPrivateRoleParent(stat,uid,canonical){
  // Existing socket traversal ACL may expose execute/search in the mask.
  // Never allow group/other read or write; fresh child remains private0700.
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==uid||(stat.mode&0o066)||canonical!==ROOT)throw fail('PRIVATE_ROLE_ROOT_UNSAFE');
}

export async function recordPrivateRoleEvidence(base,name,value){
  if(!/^\/home\/exampleuser\/example\/projects\/bidwise-internal\/\.role-qa-[A-Za-z0-9]+$/.test(base)||!['failure.json','stopped.json','bootstrap-diagnostic.log'].includes(name))throw fail('PRIVATE_ROLE_EVIDENCE_INVALID');
  try{await fs.writeFile(path.join(base,name),typeof value==='string'?value:JSON.stringify(value),{flag:'wx',mode:0o600});}
  catch{throw Object.assign(fail('PRIVATE_ROLE_EVIDENCE_WRITE_FAILED'),{retainedDirectory:base});}
}

async function assertGroupGone(pid){
  if(!pid)return;
  for(let attempt=0;attempt<20;attempt++){
    try{process.kill(-pid,0);}catch(e){if(e.code==='ESRCH')return;throw fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}
    await new Promise(r=>setTimeout(r,100));
  }
  throw fail('PRIVATE_ROLE_STOP_UNCONFIRMED');
}

export function assertPrivateRoleEnvironment(env){
  if(env?.PRIVATE_ROLE_CLUSTER_QA!=='1')throw fail('PRIVATE_ROLE_OPT_IN_REQUIRED');
  for(const [key,value] of Object.entries(env)){
    if(value&&(/^PG/.test(key)||/(?:^|_)DATABASE_URL$/.test(key)||['DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'].includes(key)))throw fail('PRIVATE_ROLE_AMBIENT_CONFIG_REJECTED');
  }
}

async function bounded(promise,ms){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('PRIVATE_ROLE_TIMEOUT')),ms);})]);}
  finally{clearTimeout(timer);}
}

// Newly spawned processes, closed environment, own process groups only.
// A PID file is never used to select a signal target. No DROP DATABASE.
function ownedProcess(executable,args,cwd){
  const child=spawn(executable,args,{cwd,detached:true,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:cwd,LANG:'C',LC_ALL:'C',LD_LIBRARY_PATH:PACKAGE+'/lib/x86_64-linux-gnu'}});
  let terminal=false,output='',bytes=0,overflow=false,spawnError=false;
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>{terminal=true;resolve({code,signal});}));
  child.on('error',()=>{spawnError=true;});
  const consume=chunk=>{bytes+=chunk.length;if(bytes>65536){overflow=true;return;}output+=chunk.toString();};
  child.stdout.on('data',consume);child.stderr.on('data',consume);
  const stop=async()=>{
    if(terminal)return;
    child.kill('SIGINT');
    try{await bounded(closed,10000);}catch{
      if(!terminal&&child.pid){try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}}
      try{await bounded(closed,5000);}catch{child.unref();child.stdout.destroy();child.stderr.destroy();throw fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}
    }
  };
  return {child,closed,stop,get terminal(){return terminal;},get diagnostic(){return output;},get invalid(){return overflow||spawnError;}};
}

// Only a fresh instance is a mutation target. Operating55439 and legacy E
// sockets are never connection candidates. Keep private data after shutdown;
// there is deliberately no recursive, pathname-based removal.
export async function createPrivateRoleCluster({env=process.env}={}){
  assertPrivateRoleEnvironment(env);
  if(process.platform!=='linux'||os.userInfo().username!=='exampleuser')throw fail('PRIVATE_ROLE_HOST_UNSUPPORTED');
  const parent=await fs.lstat(ROOT);
  assertPrivateRoleParent(parent,process.getuid(),await fs.realpath(ROOT));
  for(const name of ['initdb','postgres']){
    const p=path.join(BIN,name),s=await fs.lstat(p);
    if(!s.isFile()||!(s.mode&0o111)||(s.mode&0o022)||await fs.realpath(p)!==p)throw fail('PRIVATE_ROLE_BINARY_UNSAFE');
  }
  let base;try{base=await fs.mkdtemp(ROOT+'/.role-qa-');}catch{throw fail('PRIVATE_ROLE_STORAGE_UNAVAILABLE');}
  const data=path.join(base,'data'),socket=path.join(base,'socket');
  const pools=new Set();let boot,server,admin,disposePromise;
  const target=Object.freeze({host:socket,port:55441,database:'postgres',user:'exampleuser',max:3,connectionTimeoutMillis:1000,idleTimeoutMillis:1000,options:'-c statement_timeout=5000 -c lock_timeout=2000'});
  const dispose=()=>disposePromise??=(async()=>{
    let issue;
    try{await bounded(Promise.all([...pools].map(p=>p.end())),7000);}catch{issue=fail('PRIVATE_ROLE_POOL_CLOSE_UNCONFIRMED');}
    for(const process of [server,boot])if(process)try{await process.stop();await assertGroupGone(process.child.pid);}catch{issue=fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}
    try{await fs.lstat(path.join(socket,'.s.PGSQL.55441'));issue=fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}catch(e){if(e.code!=='ENOENT')issue=fail('PRIVATE_ROLE_STOP_UNCONFIRMED');}
    if(issue)throw Object.assign(issue,{retainedDirectory:base});
    await recordPrivateRoleEvidence(base,'stopped.json',{status:'STOPPED',pid:server?.child.pid??null,directoryPreserved:true,processGroupsGone:true,socketAbsent:true});
    return {status:'STOPPED',retainedDirectory:base,pid:server?.child.pid??null};
  })();
  try{
    await fs.chmod(base,0o700);await fs.mkdir(socket,{mode:0o700});
    boot=ownedProcess(BIN+'/initdb',['-D',data,'-L',PACKAGE+'/share/postgresql/16','--username=exampleuser','--auth-local=peer','--auth-host=reject','--no-locale','-E','UTF8'],base);
    const initialized=await bounded(boot.closed,30000);
    if(initialized.code!==0||initialized.signal||boot.invalid)throw fail('PRIVATE_ROLE_INIT_FAILED');
    await fs.writeFile(path.join(data,'pg_hba.conf'),'local all exampleuser peer\nlocal postgres role_probe scram-sha-256\nlocal all all reject\nhost all all 127.0.0.1/32 reject\nhost all all ::1/128 reject\n',{mode:0o600});
    server=ownedProcess(BIN+'/postgres',['-D',data,'-k',socket,'-p','55441','-c','listen_addresses=','-c','shared_buffers=16MB','-c','max_connections=30','-c','jit=off','-c','log_statement=none','-c','log_min_error_statement=panic'],base);
    admin=new pg.Pool(target);pools.add(admin);admin.on('error',()=>{});
    const deadline=Date.now()+15000;let connected=false;
    while(Date.now()<deadline&&!server.terminal&&!server.invalid){
      try{await admin.query('SELECT 1');connected=true;break;}catch{await new Promise(r=>setTimeout(r,100));}
    }
    if(!connected||server.terminal||server.invalid)throw fail('PRIVATE_ROLE_START_FAILED');
    const identity=(await admin.query("SELECT current_database() database,current_user role,current_setting('data_directory') data,current_setting('unix_socket_directories') socket,current_setting('port') port,current_setting('listen_addresses') listen,(pg_control_system()).system_identifier::text system_id")).rows[0];
    const pid=Number((await fs.readFile(path.join(data,'postmaster.pid'),'utf8')).split('\n')[0]);
    if(identity.database!=='postgres'||identity.role!=='exampleuser'||identity.data!==data||identity.socket!==socket||identity.port!=='55441'||identity.listen!==''||!/^[0-9]+$/.test(identity.system_id)||pid!==server.child.pid)throw fail('PRIVATE_ROLE_IDENTITY_MISMATCH');
    const runtimePool=password=>{if(typeof password!=='string'||!/^[a-f0-9]{64}$/.test(password))throw fail('PRIVATE_ROLE_PASSWORD_INVALID');const p=new pg.Pool({...target,user:'role_probe',password,max:5});p.on('error',()=>{});pools.add(p);return p;};
    return {admin,runtimePool,target,identity:Object.freeze({systemId:identity.system_id,pid:server.child.pid,dataDirectory:data,socket}),dispose};
  }catch(error){
    let evidenceFailure,cleanupFailure;
    try{await dispose();}catch(cleanup){cleanupFailure=cleanup;}
    try{await recordPrivateRoleEvidence(base,'failure.json',{code:/^PRIVATE_ROLE_[A-Z_]+$/.test(error.code??'')?error.code:'PRIVATE_ROLE_SETUP_FAILED'});await recordPrivateRoleEvidence(base,'bootstrap-diagnostic.log',boot?.diagnostic??'');}catch(e){evidenceFailure=e;}
    if(cleanupFailure)throw cleanupFailure;
    if(evidenceFailure)throw evidenceFailure;
    throw Object.assign(fail(/^PRIVATE_ROLE_[A-Z_]+$/.test(error.code??'')?error.code:'PRIVATE_ROLE_SETUP_FAILED'),{retainedDirectory:base});
  }
}
