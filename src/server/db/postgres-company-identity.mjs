import { createHash } from 'node:crypto';
import { WorkflowError } from '../../domain/workflow.mjs';
import { validateCompanyProfilePrincipal } from '../../domain/company-profile.mjs';
import { validateCompanyIdentityCommand, isIdentityDate } from '../../domain/company-identity.mjs';
import { createCompanyIdentityCodec } from '../company-identity-codec.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const reviewers=['Reviewer','Admin'];
const latest=async(q,p)=>(await q('SELECT * FROM company_identity_revision WHERE organization_id=$1 ORDER BY version DESC LIMIT 1',[p.organizationId])).rows[0];
const at=async q=>{const v=(await q('SELECT clock_timestamp() at')).rows[0]?.at;if(!(v instanceof Date)||!Number.isFinite(v.getTime()))fail('STATE_INVALID');return v.toISOString();};
function commandFromRow(row){
 const p=row.payload;
 return {requestId:row.request_id,expectedVersion:row.version-1,action:row.action,payload:row.action==='REVOKE'?{reason:p.reason}:{evidenceId:p.evidenceId,reason:p.reason,validUntil:p.validUntil,acknowledged:true,fingerprint:p.fingerprint,keyId:p.keyId}};
}
// Raw business numbers are replaced before any SQL parameter or idempotency hash.
function privateCommand(p,c,codec){
 if(c.action==='REVOKE')return c;
 const {businessRegistrationNumber,...rest}=c.payload;
 return {...c,payload:{...rest,fingerprint:codec.fingerprint(p.organizationId,businessRegistrationNumber),keyId:codec.keyId}};
}
async function checked(q,p,row,readEvidence){
 if(!row)return null;
 const v=row.payload;
 try{
  if(!v||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).sort().join(',')!==['evidenceHash','evidenceId','fingerprint','keyId','reason','validUntil'].sort().join(',')||!digest(v.evidenceHash)||!digest(v.fingerprint)||!digest(v.keyId)||!isIdentityDate(v.validUntil)||v.evidenceId!==row.evidence_id)fail('STATE_INVALID');
  validateCompanyProfilePrincipal({organizationId:row.organization_id,actorId:row.actor_id});
  // Reuse public validator for the nonsecret fields; never invent a raw number
  // from the fingerprint. This literal is only a format-validation placeholder.
  validateCompanyIdentityCommand({requestId:row.request_id,expectedVersion:row.version-1,action:row.action,payload:row.action==='REVOKE'?{reason:v.reason}:{businessRegistrationNumber:'0000000000',evidenceId:v.evidenceId,reason:v.reason,validUntil:v.validUntil,acknowledged:true}});
 }catch{fail('STATE_INVALID');}
 if(row.organization_id!==p.organizationId||!reviewers.includes(row.actor_role)||hash(v)!==row.payload_hash||hash({organizationId:p.organizationId,actorId:row.actor_id,command:commandFromRow(row)})!==row.command_hash||!(row.created_at instanceof Date)||!Number.isFinite(row.created_at.getTime()))fail('STATE_INVALID');
 const d=await readEvidence(q,p.organizationId,row.evidence_id);
 if(d.contentHash!==v.evidenceHash)fail('STATE_INVALID');
 return row;
}
function status(row,codec,asOf){
 if(!row)return 'NOT_RECORDED';
 if(row.action==='REVOKE')return 'REVOKED';
 if(row.payload.validUntil<=asOf)return 'EXPIRED';
 if(!codec.configured)return 'KEY_UNAVAILABLE';
 if(row.payload.keyId!==codec.keyId)return 'STALE_KEY';
 return 'APPROVED';
}
function recorded(row,role){
 if(!row)return null;
 return {version:row.version,action:row.action,recordedStatus:row.action==='APPROVE'?'APPROVED':'REVOKED',evidenceId:row.evidence_id,validUntil:row.payload.validUntil,
  reason:reviewers.includes(role)?row.payload.reason:null,reviewerId:row.actor_id,reviewedAt:row.created_at.toISOString()};
}
// Internal only: caller owns an authorized transaction and organization lock.
// Do not return this private comparison material through an HTTP DTO.
export async function readApprovedCompanyIdentity(q,{principal,codec,readEvidence}){
 const p=validateCompanyProfilePrincipal(principal);
 const row=await checked(q,p,await latest(q,p),readEvidence),asOf=await at(q);
 if(status(row,codec,asOf)!=='APPROVED')fail('EVIDENCE_UNAVAILABLE');
 return {version:row.version,payloadHash:row.payload_hash,fingerprint:row.payload.fingerprint,keyId:row.payload.keyId,validUntil:row.payload.validUntil};
}
// Reuses the company repository's bounded transactions, organization write lock,
// active member recheck and private immutable evidence verifier. No network I/O.
export function createCompanyIdentityMethods({work,readEvidence,identitySecret}){
 const codec=createCompanyIdentityCodec(identitySecret);
 async function getIdentity({principal}={}){
  const p=validateCompanyProfilePrincipal(principal);
  return work(p,false,async(q,role,asOf)=>{
   if(!isIdentityDate(asOf))fail('STATE_INVALID');
   const row=await checked(q,p,await latest(q,p),readEvidence);
   return {organizationId:p.organizationId,asOf,observation:'TRANSACTION_SNAPSHOT',scope:'HUMAN_ATTESTED_COMPANY_IDENTITY',registrationValidation:'UNKNOWN',awardVerification:'UNKNOWN',
    effectiveStatus:status(row,codec,asOf),recorded:recorded(row,role),capabilities:{approve:reviewers.includes(role)&&codec.configured,revoke:reviewers.includes(role)&&row?.action==='APPROVE'}};
  },null,true);
 }
 async function reviewIdentity({principal,command}={}){
  const p=validateCompanyProfilePrincipal(principal),c=validateCompanyIdentityCommand(command);
  return work(p,true,async(q,role)=>{
   const normalized=privateCommand(p,c,codec),commandHash=hash({organizationId:p.organizationId,actorId:p.actorId,command:normalized});
   const current=await checked(q,p,await latest(q,p),readEvidence);
   const previous=await checked(q,p,(await q('SELECT * FROM company_identity_revision WHERE organization_id=$1 AND request_id=$2',[p.organizationId,c.requestId])).rows[0],readEvidence);
   if(previous){
    if(previous.command_hash!==commandHash)fail('IDEMPOTENCY_CONFLICT');
    const asOf=await at(q);return {recorded:recorded(previous,role),effectiveVersion:current.version,effectiveStatus:status(current,codec,asOf),asOf,replayed:true};
   }
   if((current?.version??0)!==c.expectedVersion)fail('STALE_VERSION');
   if(c.action==='REVOKE'&&current?.action!=='APPROVE')fail('INVALID_TRANSITION');
   const asOf=await at(q);
   if(c.action==='APPROVE'&&c.payload.validUntil<=asOf)fail('STALE_SOURCE');
   const document=c.action==='APPROVE'?await readEvidence(q,p.organizationId,c.payload.evidenceId):null;
   const payload=c.action==='REVOKE'?{...current.payload,reason:c.payload.reason}:{evidenceId:document.id,evidenceHash:document.contentHash,fingerprint:normalized.payload.fingerprint,keyId:codec.keyId,reason:c.payload.reason,validUntil:c.payload.validUntil};
   const row=(await q('INSERT INTO company_identity_revision(organization_id,version,actor_id,actor_role,request_id,action,evidence_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
    [p.organizationId,c.expectedVersion+1,p.actorId,role,c.requestId,c.action,payload.evidenceId,commandHash,hash(payload),payload])).rows[0];
   await checked(q,p,row,readEvidence);
   const observed=await at(q);return {recorded:recorded(row,role),effectiveVersion:row.version,effectiveStatus:status(row,codec,observed),asOf:observed,replayed:false};
  },reviewers);
 }
 return {getIdentity,reviewIdentity};
}
