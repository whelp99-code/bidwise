import {WorkflowError} from '../../domain/workflow.mjs';
import {invitationDomains,invitationInput,validateInvitationAcceptance,createInvitationVault,invitationExpiredAt} from '../invitations.mjs';
import {hashPassword} from '../auth/password.mjs';
import {randomUUID} from 'node:crypto';
import {savedFilterObject as exact,savedFilterUuid as uuid} from '../saved-filters.mjs';
import {USER_ROLES} from '../user-management.mjs';
import {projectManagedMember} from './postgres-user-management.mjs';
const fail=code=>{throw new WorkflowError(code);};
const memberProof=`(SELECT to_jsonb(u) FROM user_management_revision u WHERE u.organization_id=m.organization_id AND u.target_id=m.actor_id ORDER BY version DESC LIMIT 1)`;
const issuerSql=`(SELECT jsonb_build_object('role',m.role,'active',m.active,'event',${memberProof}) FROM workflow_member m WHERE m.organization_id=i.organization_id AND m.actor_id=i.created_by)`;
const readSql=`SELECT i.*,(SELECT a.accepted_at FROM invitation_acceptance a WHERE a.organization_id=i.organization_id AND a.invitation_id=i.id) accepted_at,(SELECT to_jsonb(e) FROM invitation_event e WHERE e.organization_id=i.organization_id AND e.invitation_id=i.id ORDER BY version DESC LIMIT 1) event,(SELECT to_jsonb(e) FROM invitation_event e WHERE e.organization_id=i.organization_id AND e.invitation_id=i.id AND e.version=1) issued,${issuerSql} issuer FROM invitation_record i`;
export function createPostgresInvitationRepository({pool,secret,keyring,allowedDomains,internalQaTokenSink,internalQa=false,organizationId}={}){
 if(typeof pool?.connect!=='function'||(secret===undefined)===(keyring===undefined)||secret!==undefined&&typeof secret!=='string'||keyring!==undefined&&(!keyring||typeof keyring!=='object'))throw TypeError('INVITATION_CONFIG_INVALID');const domains=invitationDomains(allowedDomains),vault=createInvitationVault(keyring===undefined?secret:keyring);
 function event(row,org){let c;try{c=exact(row.command,['type','id','requestId','expectedVersion','payload']);const payload=exact(c.payload,c.type==='ISSUE'?['role','recipientHash']:[]);if(!['ISSUE','REVOKE'].includes(c.type)||!uuid(c.id)||!uuid(c.requestId)||!uuid(row.actor_id)||c.expectedVersion!==(c.type==='ISSUE'?0:1)||c.type==='ISSUE'&&(!USER_ROLES.includes(payload.role)||!/^[0-9a-f]{64}$/.test(payload.recipientHash)))fail('STATE_INVALID');}catch{fail('STATE_INVALID');}
  if(row.organization_id!==org||row.invitation_id!==c.id||row.request_id!==c.requestId||row.actor_role!=='Admin'||row.kind!==c.type||row.version!==c.expectedVersion+1||vault.digest({organizationId:org,actorId:row.actor_id},c)!==row.command_hash||!Number.isFinite(+new Date(row.created_at))||(c.type==='ISSUE'?!/^[0-9a-f]{64}$/.test(row.issuance_hash):row.issuance_hash!==null))fail('STATE_INVALID');return {id:row.invitation_id,version:row.version,status:c.type==='ISSUE'?'PENDING_DELIVERY':'REVOKED'};
 }
 function project(row,org,now){
  if(row.organization_id!==org||!uuid(row.id)||!uuid(row.created_by)||!USER_ROLES.includes(row.role)||!Number.isInteger(row.issuer_version)||row.issuer_version<0||![1,2].includes(row.version)||!Number.isFinite(+new Date(row.created_at))||new Date(row.expires_at)-new Date(row.created_at)!==86400000||row.version===1&&row.revoked_at!==null||row.version===2&&(!row.revoked_at||!Number.isFinite(+new Date(row.revoked_at))||new Date(row.revoked_at)<new Date(row.created_at)))fail('STATE_INVALID');
  const {email}=vault.inspect(org,row.id,row),e=event(row.event,org),issued=event(row.issued,org);if(e.version!==row.version||e.id!==row.id||issued.version!==1||issued.id!==row.id||row.issued.actor_id!==row.created_by||row.issued.command.payload.role!==row.role||row.issued.command.payload.recipientHash!==row.recipient_hash||row.issued.issuance_hash!==vault.recordDigest(row))fail('STATE_INVALID');
  if(!row.issuer)fail('STATE_INVALID');const issuer=projectManagedMember(row.issuer,org,row.created_by),issuerValid=issuer.active&&issuer.role==='Admin'&&issuer.version===row.issuer_version;
  const status=row.accepted_at?'ACCEPTED':row.revoked_at?'REVOKED':invitationExpiredAt(row.expires_at,now)?'EXPIRED':!domains.includes(email.split('@')[1])?'DOMAIN_CHANGED':!issuerValid?'ISSUER_CHANGED':'PENDING_DELIVERY';
  return {id:row.id,email,role:row.role,version:row.version,status,createdAt:new Date(row.created_at).toISOString(),expiresAt:new Date(row.expires_at).toISOString(),createdBy:row.created_by};
 }
 async function work(p,write,run){let client,timer,expired=false,poisoned=false,begun=false;const onError=()=>{poisoned=true;};const connecting=Promise.resolve().then(()=>pool.connect());void connecting.then(c=>{if(expired)try{c.release(Error('late invitation client'));}catch{}},()=>{});
  try{client=await Promise.race([connecting,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');try{const result=await client.query({text,values,query_timeout:6000});if(poisoned)fail('DB_UNAVAILABLE');return result;}catch(e){poisoned=true;throw e;}};
   await q(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
   if(write&&!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[p.organizationId])).rowCount)fail('NOT_FOUND');const member=(await q(`SELECT m.role,m.active,${memberProof} event FROM workflow_member m WHERE m.organization_id=$1 AND m.actor_id=$2 AND m.active=true`+(write?' FOR SHARE OF m':''),[p.organizationId,p.actorId])).rows[0];if(!member||!USER_ROLES.includes(member.role))fail('NOT_FOUND');if(member.role!=='Admin')fail('FORBIDDEN');const proof=projectManagedMember(member,p.organizationId,p.actorId);
   const out=await run(q,proof.version);if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');begun=false;return out;
  }catch(e){if(client&&begun)try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{poisoned=true;e=new WorkflowError('DB_UNAVAILABLE');}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(poisoned?Error('invitation client discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function list(raw){const {principal:p,afterId}=invitationInput(raw,false);return work(p,false,async q=>{const now=(await q('SELECT clock_timestamp() at')).rows[0].at,rows=(await q(readSql+' LEFT JOIN invitation_acceptance a ON a.organization_id=i.organization_id AND a.invitation_id=i.id WHERE i.organization_id=$1 AND ($2::uuid IS NULL OR i.id>$2) ORDER BY i.id LIMIT 101',[p.organizationId,afterId])).rows,items=rows.slice(0,100).map(r=>project(r,p.organizationId,now));return {organizationId:p.organizationId,asOf:now.toISOString(),items,nextAfterId:rows.length>100?items.at(-1).id:null,delivery:'NOT_CONFIGURED',accountProvisioning:internalQa===true?'INTERNAL_QA_ONLY':'NOT_IMPLEMENTED'};});}
 async function execute(raw){const {principal:p,command:c}=invitationInput(raw,true),privateCommand=vault.privateCommand(p.organizationId,c),hash=vault.digest(p,privateCommand);return work(p,true,async(q,issuerVersion)=>{
  let internalQaToken;
  const previous=(await q('SELECT * FROM invitation_event WHERE organization_id=$1 AND request_id=$2',[p.organizationId,c.requestId])).rows[0];if(previous){const original=event(previous,p.organizationId);if(previous.actor_id!==p.actorId||previous.command_hash!==hash)fail('IDEMPOTENCY_CONFLICT');const stored=(await q(readSql+' WHERE i.organization_id=$1 AND i.id=$2',[p.organizationId,c.id])).rows[0];if(!stored)fail('STATE_INVALID');project(stored,p.organizationId,(await q('SELECT clock_timestamp() at')).rows[0].at);return {item:original,replayed:true};}
  const exists=(await q(readSql+' WHERE i.organization_id=$1 AND i.id=$2 FOR UPDATE OF i',[p.organizationId,c.id])).rows[0],now=(await q('SELECT clock_timestamp() at')).rows[0].at;
  const existing=exists?project(exists,p.organizationId,now):null;let issuanceHash=null;if(c.type==='ISSUE'){
   if(exists)fail('STALE_VERSION');if(!domains.includes(c.payload.email.split('@')[1]))fail('VALIDATION_ERROR');
   if((await q('SELECT 1 FROM auth_user WHERE lower(email)=$1 LIMIT 1',[c.payload.email])).rowCount)fail('INVITATION_CONFLICT');
   // Capacity conservatively counts all unrevoked, unexpired records, even
   // after domain/issuer policy changes. Explicit revocation frees capacity.
   const pending=(await q(readSql+' WHERE i.organization_id=$1 AND i.revoked_at IS NULL AND i.expires_at>$2 ORDER BY i.id LIMIT 101',[p.organizationId,now])).rows;
   const projected=pending.map(r=>project(r,p.organizationId,now));if(projected.some(r=>r.email===c.payload.email&&r.status==='PENDING_DELIVERY'))fail('INVITATION_CONFLICT');if(pending.length>=100)fail('INVITATION_LIMIT');
   const prepared=vault.prepare(p.organizationId,c.id,c.payload.email),version=issuerVersion;if(internalQa===true)internalQaToken=prepared.token;if(internalQaTokenSink!==undefined){if(typeof internalQaTokenSink!=='function')fail('INVITATION_CONFIG_INVALID');internalQaTokenSink({id:c.id,token:prepared.token});}
   const record=(await q('INSERT INTO invitation_record(organization_id,id,recipient_hash,email_cipher,token_hash,token_cipher,role,created_by,issuer_version,created_at,expires_at,version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10::timestamptz+interval \'24 hours\',1) RETURNING *',[p.organizationId,c.id,prepared.recipientHash,prepared.emailCipher,prepared.tokenHash,prepared.tokenCipher,c.payload.role,p.actorId,version,now])).rows[0];issuanceHash=vault.recordDigest(record);
  }else{if(!existing)fail('NOT_FOUND');if(existing.status==='ACCEPTED')fail('INVITATION_CONFLICT');if(existing.version!==c.expectedVersion)fail('STALE_VERSION');await q('UPDATE invitation_record SET version=2,revoked_at=$3 WHERE organization_id=$1 AND id=$2',[p.organizationId,c.id,now]);}
  const e=(await q('INSERT INTO invitation_event(organization_id,invitation_id,version,actor_id,actor_role,request_id,command_hash,command,kind,issuance_hash) VALUES($1,$2,$3,$4,\'Admin\',$5,$6,$7,$8,$9) RETURNING *',[p.organizationId,c.id,c.expectedVersion+1,p.actorId,c.requestId,hash,privateCommand,c.type,issuanceHash])).rows[0];return {item:event(e,p.organizationId),replayed:false,...(internalQaToken?{internalQaToken}: {})};
  });}
 async function accept(raw){const a=validateInvitationAcceptance(raw);let client,committed=false;try{client=await pool.connect();const q=(text,values=[])=>client.query({text,values,query_timeout:6000});await q('BEGIN');await q("SET LOCAL statement_timeout='10s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='15s'");
   const existing=(await q('SELECT * FROM invitation_acceptance WHERE request_id=$1',[a.requestId])).rows[0];if(existing){
    if(organizationId&&existing.organization_id!==organizationId)fail('INVITATION_INVALID');
    if(existing.invitation_id!==a.invitationId)fail('IDEMPOTENCY_CONFLICT');
    const proof=(await q('SELECT * FROM invitation_acceptance_event WHERE organization_id=$1 AND invitation_id=$2 AND request_id=$3',[existing.organization_id,existing.invitation_id,a.requestId])).rows[0];
    const expected=vault.digest({organizationId:existing.organization_id,invitationId:a.invitationId},a);
    if(!proof||proof.user_id!==existing.user_id||proof.command_hash!==expected)fail('IDEMPOTENCY_CONFLICT');
    await q('COMMIT');committed=true;return {status:'ACCEPTED',userId:existing.user_id,replayed:true};}
   const targets=(await q('SELECT organization_id FROM invitation_record WHERE id=$1',[a.invitationId])).rows;
   if(targets.length!==1||organizationId&&targets[0].organization_id!==organizationId)fail('INVITATION_INVALID');
   await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[targets[0].organization_id]);
   const rows=(await q(readSql+' WHERE i.id=$1 AND i.organization_id=$2 AND i.revoked_at IS NULL FOR UPDATE OF i',[a.invitationId,targets[0].organization_id])).rows;
   if(rows.length!==1)fail('INVITATION_INVALID');
   const row=rows[0];const now=(await q('SELECT clock_timestamp() at')).rows[0].at;
   if(project(row,row.organization_id,now).status!=='PENDING_DELIVERY')fail('INVITATION_INVALID');
   const {email}=vault.inspectToken(row.organization_id,row.id,row,a.token);
   const user=(await q('SELECT id FROM auth_user WHERE lower(email)=$1 LIMIT 1',[email])).rows[0];if(user)fail('INVITATION_CONFLICT');const userId=randomUUID(),password=await hashPassword(a.password);
   await q('INSERT INTO auth_user(id,name,email,"emailVerified","twoFactorEnabled") VALUES($1,$2,$3,true,false)',[userId,a.name,email]);
   await q('INSERT INTO auth_account("accountId","providerId","userId",password,"updatedAt") VALUES($1,\'credential\',$2,$3,$4)',[userId,userId,password,now]);
   await q('INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,true)',[row.organization_id,userId,row.role]);
   await q('INSERT INTO invitation_acceptance(organization_id,invitation_id,recipient_hash,accepted_at,user_id,request_id) VALUES($1,$2,$3,$4,$5,$6)',[row.organization_id,row.id,row.recipient_hash,now,userId,a.requestId]);
   const commandHash=vault.digest({organizationId:row.organization_id,invitationId:row.id},a);await q('INSERT INTO invitation_acceptance_event(organization_id,invitation_id,version,user_id,request_id,command_hash) VALUES($1,$2,1,$3,$4,$5)',[row.organization_id,row.id,userId,a.requestId,commandHash]);await q('COMMIT');committed=true;return {status:'ACCEPTED',userId,replayed:false};
  }catch(e){if(!committed&&client)try{await client.query('ROLLBACK');}catch{}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}finally{if(client)client.release(!committed?new Error('invitation acceptance rollback'):undefined);}}
 return {list,execute,...(internalQa===true||internalQaTokenSink?{accept}:{})};
}
