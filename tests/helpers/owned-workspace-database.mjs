import pg from 'pg';
import {randomUUID} from 'node:crypto';

const internal=Object.freeze({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',user:'exampleuser',max:1,connectionTimeoutMillis:5000});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail=code=>new Error(code);

export function assertOwnedWorkspaceEnvironment(env){
 if(env?.INTERNAL_WORKSPACE_HTTP_QA!=='1')throw fail('OWNED_WORKSPACE_OPT_IN_REQUIRED');
 for(const [key,value] of Object.entries(env)){
  if(value && (/^PG/.test(key)||/(?:^|_)DATABASE_URL$/.test(key)||['DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'].includes(key)))throw fail('OWNED_WORKSPACE_AMBIENT_CONFIG_REJECTED');
 }
}

// Test-only fixture: writable target is created by this invocation, never supplied
// by a caller or environment. No FORCE drop, backend termination or schema reset.
export async function createOwnedWorkspaceDatabase({env=process.env,Pool=pg.Pool,randomId=randomUUID,poolMax=10}={}){
 assertOwnedWorkspaceEnvironment(env);
 if(![1,4,10].includes(poolMax))throw fail('OWNED_WORKSPACE_POOL_MAX_INVALID');
 const id=randomId();if(!uuid.test(id))throw fail('OWNED_WORKSPACE_ID_INVALID');
 const name='bidwise_workspace_qa_'+id.replaceAll('-','');
 const anchor=new Pool(internal);
 let pool,created=false,identity,disposePromise;
 const relation=async()=>{
  const rows=(await anchor.query('SELECT oid::text oid,datdba::text owner FROM pg_database WHERE datname=$1',[name])).rows;
  if(rows.length!==1||!/^\d+$/.test(rows[0]?.oid)||!/^\d+$/.test(rows[0]?.owner))throw fail('OWNED_WORKSPACE_IDENTITY_INVALID');
  return rows[0];
 };
 const dispose=()=>disposePromise??=(async()=>{
  let cleanupError;
  try{
   await pool?.end();
   if(created){
    if(!identity)throw fail('OWNED_WORKSPACE_OWNERSHIP_UNCONFIRMED');
    const current=await relation();
    if(current.oid!==identity.oid||current.owner!==identity.owner)throw fail('OWNED_WORKSPACE_OWNERSHIP_CHANGED');
    let peers=true;
    for(let attempt=0;attempt<100;attempt++){
     const activity=await anchor.query('SELECT 1 FROM pg_stat_activity WHERE datid=$1::oid',[identity.oid]);
     if(!Number.isSafeInteger(activity.rowCount)||activity.rowCount<0)throw fail('OWNED_WORKSPACE_ACTIVITY_INVALID');
     peers=activity.rowCount>0;
     if(!peers)break;
     await new Promise(resolve=>setTimeout(resolve,25));
    }
    if(peers)throw fail('OWNED_WORKSPACE_BACKENDS_NOT_DRAINED');
    await anchor.query(`DROP DATABASE "${name}"`);
    if((await anchor.query('SELECT 1 FROM pg_database WHERE datname=$1',[name])).rowCount!==0)throw fail('OWNED_WORKSPACE_REMOVAL_UNCONFIRMED');
   }
  }catch{cleanupError=fail('OWNED_WORKSPACE_CLEANUP_UNCONFIRMED');}
  finally{try{await anchor.end();}catch{cleanupError=fail('OWNED_WORKSPACE_CLEANUP_UNCONFIRMED');}}
  if(cleanupError)throw cleanupError;
 })();
 try{
  const rows=(await anchor.query("SELECT current_database() database,current_setting('port') port,current_user db_user,(SELECT oid::text FROM pg_roles WHERE rolname=current_user) owner")).rows;
  if(rows.length!==1||rows[0]?.database!==internal.database||rows[0]?.port!=='55439'||rows[0]?.db_user!==internal.user||!/^\d+$/.test(rows[0]?.owner))throw fail('OWNED_WORKSPACE_ANCHOR_INVALID');
  await anchor.query(`CREATE DATABASE "${name}" TEMPLATE template0`);created=true;
  const createdIdentity=await relation();if(createdIdentity.owner!==rows[0].owner)throw fail('OWNED_WORKSPACE_OWNER_INVALID');identity=createdIdentity;
  await anchor.query(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
  await anchor.query(`ALTER DATABASE "${name}" SET jit TO off`);
  const target={...internal,database:name,max:poolMax,application_name:'workspace-http-'+id};
  pool=new Pool(target);
  const actual=(await pool.query("SELECT current_database() database,current_setting('port') port,current_user db_user,current_setting('jit') jit")).rows;
  if(actual.length!==1||actual[0]?.database!==name||actual[0]?.port!=='55439'||actual[0]?.db_user!=='exampleuser'||actual[0]?.jit!=='off')throw fail('OWNED_WORKSPACE_TARGET_INVALID');
  return {pool,target:Object.freeze(target),dispose};
 }catch{
  const setupFailure=code=>Object.assign(fail(code),{ownedDatabase:created?name:null,candidateDatabase:name});
  try{await dispose();}catch{throw setupFailure('OWNED_WORKSPACE_CLEANUP_UNCONFIRMED');}
  throw setupFailure('OWNED_WORKSPACE_SETUP_FAILED');
 }
}
