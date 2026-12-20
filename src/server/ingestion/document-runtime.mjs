import {constants} from 'node:fs';
import {open, lstat, realpath} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const CLAM_RELEASE = Object.freeze({version:'1.5.4',
  packageSha256:'28d6efc5b4423e7830c3559339552eb53870a9eac51ac4efb37d60530d329886',
  signatureSha256:'1fa7a94df398345b89aeaf8eb4098834946296560266ff17b4cd05f9d8679a15',
  keySha256:'5bfca75f112f04b89cd992f5f925018e8dfc28e0e7f6e33f6a4c33ed9e29d911',
  fingerprint:'5BADCA2665EF59DCF8A23D8B707F0DB480836771'});
export const CLAM_FILES = Object.freeze({
  'bin/clamscan':'usr/local/bin/clamscan', 'bin/sigtool':'usr/local/bin/sigtool', 'bin/freshclam':'usr/local/bin/freshclam',
  'lib/libclamav.so.12':'usr/local/lib/libclamav.so.12.1.0', 'lib/libclammspack.so.0':'usr/local/lib/libclammspack.so.0.8.0',
  'lib/libclamunrar.so.12':'usr/local/lib/libclamunrar.so.12.1.0', 'lib/libclamunrar_iface.so.12':'usr/local/lib/libclamunrar_iface.so.12.1.0',
  'lib/libfreshclam.so.4':'usr/local/lib/libfreshclam.so.4.0.0', 'certs/clamav.crt':'usr/local/etc/certs/clamav.crt'
});
const verified = new WeakSet(), hash = s => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
export const runtimeError = code => Object.assign(new Error(code),{code});
export const runtimeRoot = cwd => path.join(cwd,'.runtime/document-scanner/runtime');
export async function assertPrivateDirectory(dir) {
  if(typeof dir!=='string'||!path.isAbsolute(dir)||path.normalize(dir)!==dir||/[\x00-\x1f\x7f"\\]/.test(dir))throw runtimeError('INVALID_INPUT');
  const st=await lstat(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)||await realpath(dir)!==dir)throw runtimeError('RUNTIME_UNSAFE');
}
export async function inspectPrivateRuntimeFile(file,maxBytes,{read=false,privateMode=true}={}) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>256*1024*1024)throw runtimeError('INVALID_INPUT');
  if(await realpath(file)!==file)throw runtimeError('RUNTIME_UNSAFE');
  const h=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const st=await h.stat();
    if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(privateMode?(st.mode&0o077):(st.mode&0o022))||st.size<1||st.size>maxBytes)throw runtimeError('RUNTIME_UNSAFE');
    const digest=createHash('sha256'),chunks=[],buffer=Buffer.alloc(65536);let size=0;
    for(;;){const r=await h.read(buffer,0,buffer.length,null);if(!r.bytesRead)break;size+=r.bytesRead;if(size>st.size||size>maxBytes)throw runtimeError('RUNTIME_UNSAFE');const b=buffer.subarray(0,r.bytesRead);digest.update(b);if(read)chunks.push(Buffer.from(b));}
    const after=await h.stat();
    if(size!==st.size||st.size!==after.size||st.mtimeMs!==after.mtimeMs||st.ctimeMs!==after.ctimeMs)throw runtimeError('RUNTIME_CHANGED');
    return {size,sha256:digest.digest('hex'),mode:st.mode&0o777,...(read?{bytes:Buffer.concat(chunks)}:{})};
  } finally {await h.close();}
}
export function validateRuntimeManifest(m) {
  if(!m||m.schemaVersion!==1||m.platform!=='linux'||m.arch!=='x64'||Object.entries(CLAM_RELEASE).some(([k,v])=>m[k]!==v)||
    !m.files||Object.keys(m.files).length!==Object.keys(CLAM_FILES).length)throw runtimeError('RUNTIME_UNSAFE');
  let total=0;
  for(const name of Object.keys(CLAM_FILES)){const f=m.files[name];if(!f||!hash(f.sha256)||!Number.isSafeInteger(f.size)||f.size<1||f.size>64*1024*1024)throw runtimeError('RUNTIME_UNSAFE');total+=f.size;}
  if(total>128*1024*1024)throw runtimeError('RUNTIME_UNSAFE');
  return m;
}
export function selectOfficialSignatureFiles(names) {
  const result={},fixed=['main.cvd','daily.cvd','bytecode.cvd','freshclam.dat','preparation-receipt.json'];
  if(!Array.isArray(names)||names.length<6||names.length>8||new Set(names).size!==names.length)throw runtimeError('SIGNATURE_INVALID');
  for(const name of names){
    if(fixed.includes(name))continue;
    const m=typeof name==='string'&&name.match(/^(main|daily|bytecode)-([1-9]\d{0,9})\.cvd\.sign$/);
    if(!m||result[m[1]+'.cvd'])throw runtimeError('SIGNATURE_INVALID');result[m[1]+'.cvd']=name;
  }
  if(['main.cvd','daily.cvd','bytecode.cvd'].some(n=>!names.includes(n)||!result[n]))throw runtimeError('SIGNATURE_INVALID');
  return result;
}
export function validateDetachedSignatureVerification(r) {
  if(r.exitCode!==0||r.signal||r.stderr||!/^verify: Successfully verified file .* signed by 'ClamAV_datafiles_release'\s*$/m.test(r.stdout))throw runtimeError('SIGNATURE_INVALID');
}
async function systemExecutable(file) {
  const executable=await realpath(file),st=await lstat(executable);
  if(!st.isFile()||!(st.mode&0o111)||(st.mode&0o022))throw runtimeError('RUNTIME_UNSAFE');
  return executable;
}
async function linuxManifest(root) {
  await assertPrivateDirectory(root);
  for(const dir of ['bin','lib','certs'])await assertPrivateDirectory(path.join(root,dir));
  const raw=await inspectPrivateRuntimeFile(path.join(root,'manifest.json'),16384,{read:true});
  const m=validateRuntimeManifest(JSON.parse(raw.bytes));
  for(const name of Object.keys(CLAM_FILES)){
    const info=await inspectPrivateRuntimeFile(path.join(root,name),64*1024*1024);
    if(info.sha256!==m.files[name].sha256||info.size!==m.files[name].size||info.mode!==(name.startsWith('bin/')?0o500:0o400))throw runtimeError('RUNTIME_CHANGED');
  }
  return {manifest:m,manifestSha256:raw.sha256};
}
export async function resolveDocumentRuntime({cwd=process.cwd()}={}) {
  if(typeof cwd!=='string'||!path.isAbsolute(cwd)||path.normalize(cwd)!==cwd)throw runtimeError('INVALID_INPUT');
  try {
    let result;
    if(process.platform==='darwin') {
      const tools={};for(const name of ['clamscan','sigtool'])tools[name]=await systemExecutable('/opt/homebrew/bin/'+name);
      result={platform:'darwin',isolation:'MACOS_LOCAL_NETWORK_AND_HOME_CONFINEMENT',tools};
    } else if(process.platform==='linux'&&process.arch==='x64') {
      const root=runtimeRoot(cwd),snapshot=await linuxManifest(root),tools={};
      result={platform:'linux',root,...snapshot,loader:await systemExecutable('/lib64/ld-linux-x86-64.so.2'),tools,isolation:'LINUX_NAMESPACES_CGROUP_V1'};
    } else throw runtimeError('RUNTIME_UNAVAILABLE');
    Object.freeze(result.tools);Object.freeze(result);verified.add(result);return result;
  } catch(e) {throw runtimeError(['INVALID_INPUT','RUNTIME_UNSAFE','RUNTIME_CHANGED'].includes(e.code)?e.code:'RUNTIME_UNAVAILABLE');}
}
export async function resolvePdfRuntime(runtime) {
  if(!verified.has(runtime))throw runtimeError('INVALID_INPUT');
  const tools={...runtime.tools};
  try{for(const name of ['pdfinfo','pdftotext'])tools[name]=await systemExecutable((runtime.platform==='darwin'?'/opt/homebrew/bin/':'/usr/bin/')+name);}
  catch{throw runtimeError('RUNTIME_UNAVAILABLE');}
  const result=Object.freeze({...runtime,tools:Object.freeze(tools)});verified.add(result);return result;
}
export function runtimeInvocation(runtime,name,args=[]) {
  if(!verified.has(runtime)||!['clamscan','sigtool','freshclam','pdfinfo','pdftotext'].includes(name)||!Array.isArray(args)||args.some(a=>typeof a!=='string'||a.includes('\0')))throw runtimeError('INVALID_INPUT');
  if(runtime.platform==='linux'&&['clamscan','sigtool','freshclam'].includes(name))return {
    executable:runtime.loader,args:['--library-path',path.join(runtime.root,'lib'),path.join(runtime.root,'bin',name),'--cvdcertsdir',path.join(runtime.root,'certs'),...args],readPaths:[runtime.root]};
  if(!runtime.tools[name])throw runtimeError('RUNTIME_UNAVAILABLE');
  return {executable:runtime.tools[name],args:[...args],readPaths:[]};
}
export async function verifyDocumentRuntime(runtime) {
  if(!verified.has(runtime))throw runtimeError('INVALID_INPUT');
  if(runtime.platform==='linux'&&(await linuxManifest(runtime.root)).manifestSha256!==runtime.manifestSha256)throw runtimeError('RUNTIME_CHANGED');
}
