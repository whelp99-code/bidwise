import {lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
export const QA_TARGET=Object.freeze({host:'/tmp/bidwise-pg-live03-socket',port:'55437',database:'bidwise_product01_test'});
export function qaWorkspaceRole(env){
 if(env.PGTEST_HOST!==QA_TARGET.host||env.PGTEST_PORT!==QA_TARGET.port||env.PGWORKFLOW_TEST_DATABASE!==QA_TARGET.database)throw new Error('TARGET_INVALID');
 const role=env.QA_ROLE??'Analyst';if(!['Analyst','Viewer','Reviewer'].includes(role))throw new Error('ROLE_INVALID');return role;
}
export async function qaCredentialRoot(dir){
 if(typeof dir!=='string'||!path.isAbsolute(dir))throw new Error('CREDENTIAL_DIR_REQUIRED');
 const s=await lstat(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077))throw new Error('CREDENTIAL_DIR_UNSAFE');
 return realpath(dir);
}
export async function createDisposableQaDatabase(pool){
 const identity=(await pool.query("SELECT current_database() AS database, current_setting('port') AS port")).rows;
 if(identity.length!==1||identity[0].database!==QA_TARGET.database||identity[0].port!==QA_TARGET.port)throw new Error('DATABASE_GUARD_FAILED');
 // Never reset the reused anchor. A peer snapshot cannot make DROP SCHEMA safe.
 // The name is generated here, not supplied by the caller, and cleanup authority
 // is obtained only after this exact CREATE succeeds. No FORCE/peer termination.
 const name='bidwise_qa_'+randomUUID().replaceAll('-','');
 await pool.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
 const recoveryError=()=>Object.assign(new Error('QA_DATABASE_CLEANUP_FAILED'),{recovery:{database:name,created:true}});
 let dropped=false;const drop=async()=>{if(!dropped){try{await pool.query(`DROP DATABASE "${name}"`);}catch{throw recoveryError();}dropped=true;}};
 try{await pool.query(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);return {name,drop};}
 catch{try{await drop();}catch{throw recoveryError();}throw new Error('QA_DATABASE_SETUP_FAILED');}
}
