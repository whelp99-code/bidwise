import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,realpath,writeFile,rm,chmod,symlink,link,lstat} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {CLAM_RELEASE,CLAM_FILES,validateRuntimeManifest,inspectPrivateRuntimeFile,assertPrivateDirectory,runtimeInvocation,resolveDocumentRuntime,selectOfficialSignatureFiles,resolvePdfRuntime,validateDetachedSignatureVerification} from '../src/server/ingestion/document-runtime.mjs';
import {parseRuntimeArguments,installDocumentRuntime,prepareDocumentSignatures,trustedProcess} from '../scripts/deployment/prepare-document-runtime.mjs';
const manifest=()=>({schemaVersion:1,platform:'linux',arch:'x64',...CLAM_RELEASE,files:Object.fromEntries(Object.keys(CLAM_FILES).map(n=>[n,{size:100,sha256:'a'.repeat(64)}]))});
test('runtime manifest requires pinned official package/key/release and all bounded files',()=>{
 assert.equal(validateRuntimeManifest(manifest()).version,'1.5.4');
 for(const change of [{version:'1.5.3'},{fingerprint:'wrong'},{packageSha256:'b'.repeat(64)},{arch:'arm64'},{files:{}},{schemaVersion:2}])assert.throws(()=>validateRuntimeManifest({...manifest(),...change}),{code:'RUNTIME_UNSAFE'});
 for(const size of [0,64*1024*1024+1,NaN]){const m=manifest();m.files['bin/clamscan'].size=size;assert.throws(()=>validateRuntimeManifest(m),{code:'RUNTIME_UNSAFE'});}
 const m=manifest();for(const f of Object.values(m.files))f.size=64*1024*1024;assert.throws(()=>validateRuntimeManifest(m),{code:'RUNTIME_UNSAFE'});
});
test('unverified caller runtime descriptor cannot select executables or supply environment',()=>{
 for(const r of [null,{}, {platform:'linux',root:'/tmp',loader:'/bin/sh'}])assert.throws(()=>runtimeInvocation(r,'clamscan'),{code:'INVALID_INPUT'});
});
test('official detached signatures require exactly one bounded version per database',()=>{
 const valid=['main.cvd','daily.cvd','bytecode.cvd','main-63.cvd.sign','daily-28120.cvd.sign','bytecode-339.cvd.sign'];
 assert.equal(selectOfficialSignatureFiles(valid)['daily.cvd'],'daily-28120.cvd.sign');
 for(const list of [valid.slice(0,-1),[...valid,'main-64.cvd.sign'],[...valid,'extra.cvd'],valid.map(n=>n==='daily-28120.cvd.sign'?'daily.cvd.sign':n),[...valid,valid[0]]])assert.throws(()=>selectOfficialSignatureFiles(list),{code:'SIGNATURE_INVALID'});
});
test('detached verification requires explicit success and the expected signer, not legacy info',()=>{
 const r={exitCode:0,signal:null,stderr:'',stdout:"verify: Successfully verified file '/SYNTHETIC/daily.cvd' with signature '/SYNTHETIC/daily-1.cvd.sign', signed by 'ClamAV_datafiles_release'\n"};
 validateDetachedSignatureVerification(r);
 for(const change of [{exitCode:1},{signal:'SIGKILL'},{stderr:'WARNING'},{stdout:'Verification OK.'},{stdout:r.stdout.replace('ClamAV_datafiles_release','Other signer')}])assert.throws(()=>validateDetachedSignatureVerification({...r,...change}),{code:'SIGNATURE_INVALID'});
});
test('rejected preparation commands retain bounded diagnostics without exposing environment',async()=>{
 await assert.rejects(trustedProcess(process.execPath,['-e','process.stdout.write("SYNTHETIC_TIMEOUT");setInterval(()=>{},1000)'],{cwd:process.cwd(),timeoutMs:200}),e=>e.code==='TIMEOUT'&&e.diagnostic.stdout==='SYNTHETIC_TIMEOUT');
 await assert.rejects(trustedProcess(process.execPath,['-e','process.stderr.write("SYNTHETIC_LIMIT");process.stdout.write("X".repeat(5*1024*1024));setInterval(()=>{},1000)'],{cwd:process.cwd(),timeoutMs:3000}),e=>e.code==='OUTPUT_LIMIT'&&e.diagnostic.stderr==='SYNTHETIC_LIMIT'&&e.diagnostic.stdout.length<=8192);
 await assert.rejects(resolvePdfRuntime({}),{code:'INVALID_INPUT'});
});
test('CLI modes are explicit mutually exclusive and default to no operation',async()=>{
 assert.deepEqual(parseRuntimeArguments([]),{help:true});assert.deepEqual(parseRuntimeArguments(['--help']),{help:true});
 assert.deepEqual(parseRuntimeArguments(['--package-dir','/private/package','--cwd','/private/project']),{packageDir:'/private/package',cwd:'/private/project'});
 assert.deepEqual(parseRuntimeArguments(['--prepare-signatures','--cwd','/private/project']),{prepare:true,cwd:'/private/project'});
 assert.deepEqual(parseRuntimeArguments(['--verify-signatures','/private/data','--cwd','/private/project']),{prepare:true,stagedData:'/private/data',cwd:'/private/project'});
 assert.deepEqual(parseRuntimeArguments(['--refresh-signatures','--cwd','/private/project']),{prepare:true,refresh:true,cwd:'/private/project'});
 assert.deepEqual(parseRuntimeArguments(['--refresh-signatures-from','/private/data','--cwd','/private/project']),{prepare:true,refresh:true,stagedData:'/private/data',cwd:'/private/project'});
 for(const a of [['--run'],['--cwd','/x'],['--prepare-signatures','--package-dir','/x','--cwd','/x']])assert.throws(()=>parseRuntimeArguments(a),{code:'INVALID_INPUT'});
 const r=await promisify(execFile)(process.execPath,['scripts/deployment/prepare-document-runtime.mjs'],{timeout:3000});assert.match(r.stdout,/Offline install:/);assert.equal(r.stderr,'');
});
test('private runtime files reject symlink, link aliases, broad permissions and oversize',async t=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-runtime-unit-')));t.after(()=>rm(root,{recursive:true,force:true}));const file=path.join(root,'file');
 await writeFile(file,'SYNTHETIC',{mode:0o600});assert.equal((await inspectPrivateRuntimeFile(file,32,{read:true})).bytes.toString(),'SYNTHETIC');
 await assert.rejects(inspectPrivateRuntimeFile(file,2),{code:'RUNTIME_UNSAFE'});await chmod(file,0o644);await assert.rejects(inspectPrivateRuntimeFile(file,32),{code:'RUNTIME_UNSAFE'});await chmod(file,0o600);
 await symlink(file,path.join(root,'alias'));await assert.rejects(inspectPrivateRuntimeFile(path.join(root,'alias'),32),{code:'RUNTIME_UNSAFE'});
 await link(file,path.join(root,'hard'));await assert.rejects(inspectPrivateRuntimeFile(file,32),{code:'RUNTIME_UNSAFE'});
 await chmod(root,0o755);await assert.rejects(assertPrivateDirectory(root),{code:'RUNTIME_UNSAFE'});
 for(const dir of ['relative','/tmp/a\nDatabaseMirror evil','/tmp/a/../b'])await assert.rejects(assertPrivateDirectory(dir),{code:'INVALID_INPUT'});
});
test('Linux missing runtime and tampered package fail before publication',async t=>{
 if(process.platform!=='linux')return t.skip('Linux package/preparation gate');
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-runtime-unit-'))),packageDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'bidwise-package-unit-')));
 t.after(()=>Promise.all([rm(cwd,{recursive:true,force:true}),rm(packageDir,{recursive:true,force:true})]));
 await assert.rejects(resolveDocumentRuntime({cwd}),{code:'RUNTIME_UNAVAILABLE'});
 await assert.rejects(prepareDocumentSignatures({cwd}),{code:'RUNTIME_UNAVAILABLE'});
 await writeFile(path.join(packageDir,'clamav.deb'),'CORRUPTED_SYNTHETIC',{mode:0o600});
 await assert.rejects(installDocumentRuntime({cwd,packageDir}),{code:'PACKAGE_MISMATCH'});
 await assert.rejects(lstat(path.join(cwd,'.runtime/document-scanner/runtime')),{code:'ENOENT'});
});
