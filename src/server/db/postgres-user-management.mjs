import {createHash} from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import {USER_ROLES,validateUserManagementInput,validateUserManagementCommand} from '../user-management.mjs';
import {savedFilterObject as exact,savedFilterUuid as uuid} from '../saved-filters.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=(principal,command)=>createHash('sha256').update(JSON.stringify(stable({principal,command}))).digest('hex');
function state(raw){let v;try{v=exact(raw,['role','active']);}catch{fail('STATE_INVALID');}if(!USER_ROLES.includes(v.role)||typeof v.active!=='boolean')fail('STATE_INVALID');return v;}
function project(row,organizationId){
 let c;try{c=validateUserManagementCommand(row.command);}catch{fail('STATE_INVALID');}
 const before=state(row.before_state),after=state(row.after_state),at=new Date(row.created_at);
 if(row.organization_id!==organizationId||row.target_id!==c.actorId||row.request_id!==c.requestId||row.version!==c.expectedVersion+1||row.actor_role!=='Admin'||!uuid(row.actor_id)||row.command_hash!==digest({organizationId,actorId:row.actor_id},c)||after.role!==c.payload.role||after.active!==c.payload.active||before.role===after.role&&before.active===after.active||!Number.isFinite(+at))fail('STATE_INVALID');
 return {id:row.target_id,version:row.version,...after,updatedAt:at.toISOString(),updatedBy:row.actor_id};
}
export const projectManagedMember=(row,org,targetId)=>{const s=state({role:row.role,active:row.active});if(!row.event)return {...s,version:0};const event=project(row.event,org);if(event.id!==targetId||event.role!==s.role||event.active!==s.active)fail('STATE_INVALID');return {...s,version:event.version};};
export function createPostgresUserManagementRepository({pool,mfaRequired=true}={}){
 if(typeof pool?.connect!=='function'||typeof mfaRequired!=='boolean')throw TypeError('USER_MANAGEMENT_CONFIG_INVALID');
 const mfaJoin=mfaRequired?' JOIN auth_two_factor f ON f."userId"=u.id':'',mfaReady=mfaRequired?' AND u."twoFactorEnabled"=true AND f.verified=true AND length(f.secret)>0':'',locked=mfaRequired?'u,a,f':'u,a';
 async function work(p,write,run){
  let client,timer,expired=false,poisoned=false,begun=false;const onError=()=>{poisoned=true;};
  const connecting=Promise.resolve().then(()=>pool.connect());void connecting.then(c=>{if(expired)try{c.release(Error('late user management client'));}catch{}},()=>{});
  try{
   client=await Promise.race([connecting,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(poisoned)fail('DB_UNAVAILABLE');return r;}catch(e){poisoned=true;throw e;}};
   await q(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
   if(write&&!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[p.organizationId])).rowCount)fail('NOT_FOUND');
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true'+(write?' FOR SHARE':''),[p.organizationId,p.actorId])).rows[0]?.role;
   if(!USER_ROLES.includes(role))fail('NOT_FOUND');if(role!=='Admin')fail('FORBIDDEN');
   const result=await run(q);if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');begun=false;return result;
  }catch(e){if(client&&begun)try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{poisoned=true;e=new WorkflowError('DB_UNAVAILABLE');}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(poisoned?Error('user management discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function checkAccess(raw){const {principal:p}=validateUserManagementInput(raw,false);return work(p,false,async q=>({organizationId:p.organizationId,asOf:(await q('SELECT transaction_timestamp() at')).rows[0].at.toISOString()}));}
 async function list(raw){const {principal:p,afterId}=validateUserManagementInput(raw,false);return work(p,false,async q=>{
  const rows=(await q(`SELECT m.actor_id,m.role,m.active,u.name,u.email,u."emailVerified",u."twoFactorEnabled",(SELECT to_jsonb(r) FROM user_management_revision r WHERE r.organization_id=m.organization_id AND r.target_id=m.actor_id ORDER BY version DESC LIMIT 1) event FROM workflow_member m JOIN auth_user u ON u.id=m.actor_id WHERE m.organization_id=$1 AND m.role=ANY($2::text[]) AND ($3::uuid IS NULL OR m.actor_id>$3) ORDER BY m.actor_id LIMIT 101`,[p.organizationId,USER_ROLES,afterId])).rows;
  const items=rows.slice(0,100).map(r=>({id:r.actor_id,name:r.name,email:r.email,emailVerified:r.emailVerified,mfaEnabled:r.twoFactorEnabled===true,...projectManagedMember(r,p.organizationId,r.actor_id)}));
  return {organizationId:p.organizationId,actorId:p.actorId,asOf:(await q('SELECT transaction_timestamp() at')).rows[0].at.toISOString(),items,nextAfterId:rows.length>100?items.at(-1).id:null};
 });}
 async function execute(raw){const {principal:p,command:c}=validateUserManagementInput(raw,true);return work(p,true,async q=>{
  const replay=(await q('SELECT * FROM user_management_revision WHERE organization_id=$1 AND request_id=$2',[p.organizationId,c.requestId])).rows[0];
  if(replay){if(replay.actor_id!==p.actorId||replay.command_hash!==digest(p,c))fail('IDEMPOTENCY_CONFLICT');return {item:project(replay,p.organizationId),replayed:true,selfChanged:c.actorId===p.actorId};}
  const row=(await q('SELECT m.role,m.active FROM workflow_member m JOIN auth_user u ON u.id=m.actor_id WHERE m.organization_id=$1 AND m.actor_id=$2 AND m.role=ANY($3::text[]) FOR UPDATE OF m',[p.organizationId,c.actorId,USER_ROLES])).rows[0];if(!row)fail('NOT_FOUND');
  row.event=(await q('SELECT * FROM user_management_revision WHERE organization_id=$1 AND target_id=$2 ORDER BY version DESC LIMIT 1',[p.organizationId,c.actorId])).rows[0];
  const previous=projectManagedMember(row,p.organizationId,c.actorId);if(previous.version!==c.expectedVersion)fail('STALE_VERSION');const next={role:c.payload.role,active:c.payload.active};if(previous.role===next.role&&previous.active===next.active)fail('INVALID_TRANSITION');
  // Preserve an Admin who can still sign in: a supported password hash, plus an
  // enrolled MFA factor when MFA is required. Lock the credential records until
  // COMMIT; setup completeness is not a claim of UAT.
  const eligible=(await q(`SELECT m.actor_id FROM workflow_member m JOIN auth_user u ON u.id=m.actor_id JOIN auth_account a ON a."userId"=u.id${mfaJoin} WHERE m.organization_id=$1 AND u."emailVerified"=true${mfaReady} AND a."providerId"='credential' AND a.password ~ '^scrypt-v1\\$[0-9a-f]{32}\\$[0-9a-f]{128}$' AND CASE WHEN m.actor_id=$2 THEN $3::boolean AND $4='Admin' ELSE m.active AND m.role='Admin' END ORDER BY m.actor_id FOR SHARE OF ${locked}`,[p.organizationId,c.actorId,next.active,next.role])).rows;
  if(new Set(eligible.map(r=>r.actor_id).filter(uuid)).size<1)fail('LAST_ADMIN');
  await q('UPDATE workflow_member SET role=$3,active=$4 WHERE organization_id=$1 AND actor_id=$2',[p.organizationId,c.actorId,next.role,next.active]);
  await q('DELETE FROM auth_session WHERE "userId"=$1',[c.actorId]);
  const event=(await q('INSERT INTO user_management_revision(organization_id,target_id,version,actor_id,actor_role,request_id,command_hash,command,before_state,after_state) VALUES($1,$2,$3,$4,\'Admin\',$5,$6,$7,$8,$9) RETURNING *',[p.organizationId,c.actorId,c.expectedVersion+1,p.actorId,c.requestId,digest(p,c),c,{role:previous.role,active:previous.active},next])).rows[0];
  return {item:project(event,p.organizationId),replayed:false,selfChanged:c.actorId===p.actorId};
 });}
 return {list,execute,checkAccess};
}
