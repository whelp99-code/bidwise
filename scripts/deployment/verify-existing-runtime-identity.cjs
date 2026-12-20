'use strict';
// Read-only verification of the already-created identity, NOT bootstrap resume.
const fs=require('node:fs');
const os=require('node:os');
const {spawnSync}=require('node:child_process');
function requireAccess(io,path,mode,allowed){
 let error;
 try{io.accessSync(path,mode);}catch(e){error=e;}
 if(allowed){if(error)throw new Error('REQUIRED_ACCESS_FAILED');return;}
 if(!error||!['EACCES','EPERM'].includes(error.code))throw new Error('DENIAL_NOT_PROVEN');
}
function main(){
 const uid=997,gid=973,home='/var/lib/bidwise-runtime';
 const old='/home/exampleuser/example/projects/bidwise-internal';
 const user=os.userInfo();
 if(process.platform!=='linux'||os.hostname()!=='qa-host-example'||user.username!=='bidwise_runtime'||process.getuid()!==uid||process.geteuid()!==uid||process.getgid()!==gid||process.getegid()!==gid||process.getgroups().some(g=>g!==gid))throw new Error('IDENTITY_MISMATCH');
 for(const path of [home,home+'/app']){
  const st=fs.lstatSync(path);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==uid||st.gid!==gid||(st.mode&0o777)!==0o700||fs.realpathSync(path)!==path)throw new Error('PRIVATE_DIRECTORY_MISMATCH');
 }
 // Actual chdir and access use kernel ACL evaluation, not mode-bit inference.
 process.chdir(old+'/socket');
 requireAccess(fs,old+'/socket',fs.constants.X_OK,true);
 if(!fs.lstatSync(old+'/socket/.s.PGSQL.55439').isSocket())throw new Error('DB_SOCKET_MISSING');
 requireAccess(fs,old+'/socket',fs.constants.R_OK,false);
 requireAccess(fs,old+'/app',fs.constants.X_OK,false);
 requireAccess(fs,old+'/app/.env.local',fs.constants.R_OK,false);
 requireAccess(fs,old+'/pgdata',fs.constants.X_OK,false);
 const bus=fs.lstatSync('/run/user/997/bus');
 if(!bus.isSocket()||bus.uid!==uid)throw new Error('USER_BUS_MISMATCH');
 process.chdir(home);
 const result=spawnSync('/usr/bin/systemctl',['--user','show-environment'],{timeout:10000,stdio:'ignore',env:{PATH:'/usr/bin:/bin',HOME:home,XDG_RUNTIME_DIR:'/run/user/997',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/997/bus'}});
 if(result.error||result.status!==0)throw new Error('USER_BUS_ACCESS_FAILED');
 console.log(JSON.stringify({status:'EXISTING_IDENTITY_VERIFIED',uid,gid,socketTraversal:true,oldAppAndKeyDenied:true,pgdataDenied:true,userBus:true,mutations:false,dbRoleVerified:false,applicationDeployed:false}));
}
module.exports={requireAccess};
if(require.main===module||process.argv[1]==='-'){try{main();}catch(e){console.error('IDENTITY_VERIFY_FAILED: '+(e.code||e.message));process.exitCode=1;}}
