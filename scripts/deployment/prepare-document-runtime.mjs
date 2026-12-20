import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,writeFile,readFile,lstat,realpath,copyFile,chmod,rename,rm,readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import {CLAM_RELEASE,CLAM_FILES,runtimeRoot,runtimeError,assertPrivateDirectory,inspectPrivateRuntimeFile,resolveDocumentRuntime,runtimeInvocation,verifyDocumentRuntime,selectOfficialSignatureFiles,validateDetachedSignatureVerification} from '../../src/server/ingestion/document-runtime.mjs';
import {runDocumentCommand} from '../../src/server/ingestion/document-sandbox.mjs';
import {scanDocument,validateDailySignatureInfo} from '../../src/server/ingestion/document-processing.mjs';
import {withDocumentGenerationLock} from '../../src/server/document-generation-lock.mjs';
import {inspectSignaturePublication,publishSignatureRefresh} from '../../src/server/ingestion/signature-publication.mjs';

const HELP='Offline install: --package-dir <private directory> --cwd <private project>\nInitial official signatures: --prepare-signatures --cwd <private project>\nOffline signature recovery: --verify-signatures <private staged data> --cwd <private project>\nExplicit refresh: --refresh-signatures --cwd <private project>\nOffline refresh: --refresh-signatures-from <private staged data> --cwd <private project>\nInitial modes never overwrite. Refresh preserves the previous set and rejects downgrade.';
const exists=async p=>{try{await lstat(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
async function scannerRoot(cwd){await assertPrivateDirectory(cwd);for(const p of [path.join(cwd,'.runtime'),path.join(cwd,'.runtime/document-scanner')]){await mkdir(p,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});await assertPrivateDirectory(p);}return path.join(cwd,'.runtime/document-scanner');}
export function trustedProcess(executable,args,{cwd,timeoutMs=60000,extraEnv={}}={}){
  return new Promise((resolve,reject)=>{
    let child,closed=false,reason,bytes=0;const out=[],err=[];
    const kill=()=>{if(!closed&&child?.pid&&child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}}};
    const failure=code=>Object.assign(runtimeError(code),{diagnostic:{stdout:Buffer.concat(out).subarray(0,8192).toString(),stderr:Buffer.concat(err).subarray(0,8192).toString()}});
    let closeTimer;const stop=code=>{reason??=code;kill();closeTimer??=setTimeout(()=>{child.unref();child.stdout.unref();child.stderr.unref();reject(failure('CLEANUP_FAILED'));},2000);};
    try{child=spawn(executable,args,{cwd,detached:true,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:cwd,LANG:'C',LC_ALL:'C',...extraEnv}});}catch{reject(runtimeError('TOOL_FAILED'));return;}
    const timer=setTimeout(()=>stop('TIMEOUT'),timeoutMs);
    const consume=list=>chunk=>{bytes+=chunk.length;if(bytes>4*1024*1024)stop('OUTPUT_LIMIT');else if(!reason)list.push(chunk);};
    child.stdout.on('data',consume(out));child.stderr.on('data',consume(err));child.on('error',()=>{reason??='TOOL_FAILED';});
    child.on('close',(exitCode,signal)=>{closed=true;clearTimeout(timer);clearTimeout(closeTimer);if(reason)reject(failure(reason));else resolve({exitCode,signal,stdout:Buffer.concat(out).toString(),stderr:Buffer.concat(err).toString()});});
  });
}
async function cleanup(scratch,error){if(error?.preserveScratch||['CLEANUP_FAILED','SIGNATURE_UPDATE_FAILED'].includes(error?.code))return;await rm(scratch,{recursive:true,force:true});}

export async function installDocumentRuntime({packageDir,cwd}){
  if(process.platform!=='linux'||process.arch!=='x64')throw runtimeError('RUNTIME_UNAVAILABLE');
  await assertPrivateDirectory(packageDir);await assertPrivateDirectory(cwd);
  const inputs=[['clamav.deb','packageSha256',128*1024*1024],['clamav.deb.sig','signatureSha256',16384],['talos.asc','keySha256',65536]];
  for(const [name,key,max] of inputs)if((await inspectPrivateRuntimeFile(path.join(packageDir,name),max)).sha256!==CLAM_RELEASE[key])throw runtimeError('PACKAGE_MISMATCH');
  const parent=await scannerRoot(cwd),target=runtimeRoot(cwd);
  if(await exists(target))throw runtimeError('RUNTIME_EXISTS');
  const scratch=await mkdtemp(path.join(parent,'.install-'));let failure;
  try{
    const gnupg=path.join(scratch,'gnupg');await mkdir(gnupg,{mode:0o700});
    const common=['--homedir',gnupg,'--batch','--no-autostart','--no-auto-key-retrieve'];
    const imported=await trustedProcess('/usr/bin/gpg',[...common,'--import',path.join(packageDir,'talos.asc')],{cwd:scratch});
    if(imported.exitCode!==0)throw runtimeError('SIGNATURE_INVALID');
    const checked=await trustedProcess('/usr/bin/gpg',[...common,'--status-fd','1','--verify',path.join(packageDir,'clamav.deb.sig'),path.join(packageDir,'clamav.deb')],{cwd:scratch});
    if(checked.exitCode!==0||!checked.stdout.includes(`[GNUPG:] VALIDSIG ${CLAM_RELEASE.fingerprint} `)||/BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG/.test(checked.stdout))throw runtimeError('SIGNATURE_INVALID');
    const unpack=path.join(scratch,'unpacked');await mkdir(unpack,{mode:0o700});
    const result=await trustedProcess('/usr/bin/dpkg-deb',['--extract',path.join(packageDir,'clamav.deb'),unpack],{cwd:scratch});
    if(result.exitCode!==0)throw runtimeError('EXTRACTION_FAILED');
    const staged=path.join(scratch,'runtime');await mkdir(staged,{mode:0o700});for(const d of ['bin','lib','certs'])await mkdir(path.join(staged,d),{mode:0o700});
    const files={};
    for(const [name,relative] of Object.entries(CLAM_FILES)){
      const source=await realpath(path.join(unpack,relative));if(!source.startsWith(unpack+'/'))throw runtimeError('PACKAGE_MISMATCH');
      const metadata=await inspectPrivateRuntimeFile(source,64*1024*1024,{privateMode:false});
      const destination=path.join(staged,name);await copyFile(source,destination);await chmod(destination,name.startsWith('bin/')?0o500:0o400);
      const copied=await inspectPrivateRuntimeFile(destination,64*1024*1024);if(copied.sha256!==metadata.sha256)throw runtimeError('PACKAGE_MISMATCH');
      files[name]={size:copied.size,sha256:copied.sha256};
    }
    // Recheck the signed inputs before publishing; same-UID hostile replacement
    // is still an operator trust boundary, not a filesystem identity guarantee.
    for(const [name,key,max] of inputs)if((await inspectPrivateRuntimeFile(path.join(packageDir,name),max)).sha256!==CLAM_RELEASE[key])throw runtimeError('PACKAGE_MISMATCH');
    const manifest={schemaVersion:1,platform:'linux',arch:'x64',...CLAM_RELEASE,files};
    await writeFile(path.join(staged,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
    if(await exists(target))throw runtimeError('RUNTIME_EXISTS');await rename(staged,target);
    return {status:'RUNTIME_INSTALLED',...CLAM_RELEASE,files:9,systemInstall:false,daemonStarted:false};
  }catch(e){failure=e;throw e;}finally{await cleanup(scratch,failure);}
}

export async function prepareDocumentSignatures({cwd,stagedData,refresh=false}){
  if(typeof refresh!=='boolean')throw runtimeError('INVALID_INPUT');
  if(process.platform!=='linux')throw runtimeError('RUNTIME_UNAVAILABLE');
  await assertPrivateDirectory(cwd);
  if(stagedData!==undefined)await assertPrivateDirectory(stagedData);
  await resolveDocumentRuntime({cwd}); // Missing runtime is reported before a lock requires .runtime.
  let finished=false,workError;
  try{return await withDocumentGenerationLock(cwd,async()=>{try{
    const runtime=await resolveDocumentRuntime({cwd}),parent=await scannerRoot(cwd),target=path.join(parent,'signatures');
    if(refresh&&stagedData&&(stagedData===target||stagedData.startsWith(target+'/')||target.startsWith(stagedData+'/')))throw runtimeError('INVALID_INPUT');
    if(refresh){if(!await exists(target))throw runtimeError('SIGNATURES_MISSING');await inspectSignaturePublication(target);}
    else if(await exists(target))throw runtimeError('SIGNATURES_EXIST');
    const scratch=await mkdtemp(path.join(parent,'.signatures-'));let failure,phase='UPDATE',diagnostic;
    try{
      const data=stagedData??path.join(scratch,'data'),publish=path.join(scratch,'publish'),job=path.join(scratch,'job');
      for(const dir of [publish,job,...(stagedData?[]:[data])])await mkdir(dir,{mode:0o700});
      if(!stagedData){
      const user=os.userInfo().username;if(!/^[a-z_][a-z0-9_-]*$/.test(user))throw runtimeError('INVALID_INPUT');
      const config=path.join(scratch,'freshclam.conf');
      await writeFile(config,`DatabaseDirectory ${data}\nDatabaseOwner ${user}\nDatabaseMirror database.clamav.net\nMaxAttempts 1\nConnectTimeout 10\nReceiveTimeout 30\nScriptedUpdates no\nTestDatabases yes\nBytecode yes\n`,{flag:'wx',mode:0o600});
      const invocation=runtimeInvocation(runtime,'freshclam',[`--config-file=${config}`]);
      const updated=await trustedProcess('/usr/bin/prlimit',['--as=3221225472','--cpu=120','--fsize=268435456','--nofile=128','--',invocation.executable,...invocation.args],{cwd:scratch,timeoutMs:180000,extraEnv:{CURL_CA_BUNDLE:'/etc/ssl/certs/ca-certificates.crt',CVD_CERTS_DIR:path.join(runtime.root,'certs')}});
      if(updated.exitCode!==0||updated.signal){
        const diagnostics=(updated.stdout+'\n'+updated.stderr).slice(0,16384);
        await writeFile(path.join(scratch,'updater-diagnostic.txt'),diagnostics,{flag:'wx',mode:0o600});
        const e=runtimeError('SIGNATURE_UPDATE_FAILED');e.scratch=scratch;e.exitCode=updated.exitCode;e.signal=updated.signal;throw e;
      }
      }
      phase='FILES_ALLOWLIST';
      const files={},names=['main.cvd','daily.cvd','bytecode.cvd'];let total=0;
      diagnostic={files:await readdir(data)};
      const detached=selectOfficialSignatureFiles(diagnostic.files);
      for(const name of names){for(const item of [name,detached[name]]){
        phase='FILE_'+item;
        const source=path.join(data,item);
        const st=await lstat(source);if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o022))throw runtimeError('SIGNATURE_INVALID');
        const info=await inspectPrivateRuntimeFile(source,256*1024*1024,{privateMode:false});total+=info.size;if(total>512*1024*1024)throw runtimeError('SIGNATURE_INVALID');
        const destination=path.join(publish,item);await copyFile(source,destination);await chmod(destination,0o600);if((await inspectPrivateRuntimeFile(destination,256*1024*1024)).sha256!==info.sha256)throw runtimeError('SIGNATURE_INVALID');files[item]={size:info.size,sha256:info.sha256};
      }}
      await writeFile(path.join(job,'input.bin'),'SYNTHETIC harmless signature publication control.',{flag:'wx',mode:0o600});
      for(const name of names){phase='DETACHED_VERIFY_'+name;await verifyDocumentRuntime(runtime);const command=runtimeInvocation(runtime,'sigtool',[`--verify=${path.join(publish,name)}`]);const r=await runDocumentCommand({job,...command,readPaths:[...command.readPaths,publish]});diagnostic={exitCode:r.exitCode,signal:r.signal,stdout:r.stdout.slice(0,8192),stderr:r.stderr.slice(0,8192)};validateDetachedSignatureVerification(r);}
      for(const name of names){phase='VERIFY_'+name;await verifyDocumentRuntime(runtime);const command=runtimeInvocation(runtime,'sigtool',[`--info=${path.join(publish,name)}`]);const r=await runDocumentCommand({job,...command,readPaths:[...command.readPaths,publish]});diagnostic={exitCode:r.exitCode,signal:r.signal,stdout:r.stdout.slice(0,8192),stderr:r.stderr.slice(0,8192)};if(r.exitCode!==0||r.signal||r.stderr||!/^Verification OK\.$/m.test(r.stdout)||detached[name]!==name.replace('.cvd',`-${r.stdout.match(/^Version: (\d+)$/m)?.[1]}.cvd.sign`))throw runtimeError('SIGNATURE_INVALID');if(name==='daily.cvd')validateDailySignatureInfo(r);}
      phase='CONTROL_SCAN';diagnostic=undefined;
      const scan=await scanDocument({job,signatures:publish,runtime});if(scan.status!=='NO_THREATS_DETECTED')throw runtimeError('SCAN_FAILED');
      for(const [name,info] of Object.entries(files))if((await inspectPrivateRuntimeFile(path.join(publish,name),256*1024*1024)).sha256!==info.sha256)throw runtimeError('SIGNATURE_INVALID');
      const receipt={status:'SIGNATURES_PREPARED',observedAt:new Date().toISOString(),engine:scan.engine,daily:scan.daily,files,networkPurpose:stagedData?'NONE_OFFLINE_VERIFICATION':'OFFICIAL_SIGNATURE_UPDATE_ONLY',daemonStarted:false};
      await writeFile(path.join(publish,'preparation-receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx',mode:0o600});
      await verifyDocumentRuntime(runtime);
      if(refresh){const result={...receipt,...await publishSignatureRefresh({parent,publish})};finished=true;return result;}
      if(await exists(target))throw runtimeError('SIGNATURES_EXIST');await rename(publish,target);finished=true;return receipt;
    }catch(e){failure=e;e.scratch=scratch;e.phase=phase;e.preserveScratch=true;await writeFile(path.join(scratch,'preparation-diagnostic.json'),JSON.stringify({code:e.code,phase,diagnostic:e.diagnostic??diagnostic}),{flag:'wx',mode:0o600}).catch(()=>{});throw e;}finally{await cleanup(scratch,failure);}
  }catch(e){workError=e;throw e;}});}
  catch(e){if(finished||workError&&workError!==e)throw Object.assign(runtimeError('CLEANUP_FAILED'),{preserveScratch:true});throw e;}
}

export function parseRuntimeArguments(args){
  if(args.length===0||(args.length===1&&args[0]==='--help'))return {help:true};
  if(args.length===4&&args[0]==='--package-dir'&&args[2]==='--cwd')return {packageDir:args[1],cwd:args[3]};
  if(args.length===3&&args[0]==='--prepare-signatures'&&args[1]==='--cwd')return {prepare:true,cwd:args[2]};
  if(args.length===4&&args[0]==='--verify-signatures'&&args[2]==='--cwd')return {prepare:true,stagedData:args[1],cwd:args[3]};
  if(args.length===3&&args[0]==='--refresh-signatures'&&args[1]==='--cwd')return {prepare:true,refresh:true,cwd:args[2]};
  if(args.length===4&&args[0]==='--refresh-signatures-from'&&args[2]==='--cwd')return {prepare:true,refresh:true,stagedData:args[1],cwd:args[3]};
  throw runtimeError('INVALID_INPUT');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const a=parseRuntimeArguments(process.argv.slice(2));console.log(a.help?HELP:JSON.stringify(a.prepare?await prepareDocumentSignatures(a):await installDocumentRuntime(a)));}
  catch(e){const allowed=new Set(['INVALID_INPUT','RUNTIME_UNAVAILABLE','RUNTIME_UNSAFE','RUNTIME_CHANGED','RUNTIME_EXISTS','PACKAGE_MISMATCH','SIGNATURE_INVALID','SIGNATURE_UPDATE_FAILED','SIGNATURES_EXIST','SIGNATURES_MISSING','SIGNATURE_DOWNGRADE','SIGNATURE_REFRESH_FAILED','SCAN_FAILED','TIMEOUT','OUTPUT_LIMIT','CLEANUP_FAILED','SYNC_BUSY']);console.error(allowed.has(e.code)?e.code:'RUNTIME_PREPARATION_FAILED');process.exitCode=1;}
}
