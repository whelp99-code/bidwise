import {createHash} from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import {validateContractLinkCommand,validateContractLinkTarget,validateContractLinkApproval} from '../../domain/contract-link.mjs';
import {readContractLinkContext} from './postgres-contract-link-context.mjs';
import {entityTable} from '../ingestion/entity-tables.mjs';
import {readCanonicalContractInTransaction} from './postgres-contract-read.mjs';
import {readCompanyEvidenceReference} from './postgres-company-profile.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const reviewers=['Reviewer','Admin'],humans=['Viewer','Analyst',...reviewers];
const digest=(t,c)=>hash({organizationId:t.principal.organizationId,tenderId:t.tenderId,actorId:t.principal.actorId,command:c});
const iso=d=>{if(!(d instanceof Date)||!Number.isFinite(d.getTime()))fail('STATE_INVALID');return d.toISOString();};
function input(raw,allowed,required){
 if(!raw||Object.getPrototypeOf(raw)!==Object.prototype)fail('VALIDATION_ERROR');
 const ds=Object.getOwnPropertyDescriptors(raw),keys=Reflect.ownKeys(ds);
 if(keys.some(k=>typeof k!=='string'||!allowed.includes(k)||!ds[k].enumerable||!Object.hasOwn(ds[k],'value'))||required.some(k=>!Object.hasOwn(ds,k)))fail('VALIDATION_ERROR');
 return Object.fromEntries(keys.map(k=>[k,ds[k].value]));
}
function target(raw,read=false){
 raw=input(raw,read?['principal','tenderId','contractId','beforeVersion']:['principal','tenderId'],['principal','tenderId']);
 const {beforeVersion=null,...rest}=raw,t=validateContractLinkTarget(rest);
 if(!read&&(t.contractId!==null||t.lock)||beforeVersion!==null&&(!Number.isInteger(beforeVersion)||beforeVersion<1||beforeVersion>2147483647))fail('VALIDATION_ERROR');return {...t,beforeVersion};
}
export function createPostgresContractLinkRepository({pool}={}){
 if(typeof pool?.connect!=='function')throw TypeError('CONTRACT_LINK_CONFIG_INVALID');
 async function work(t,write,run){
  let client,timer,expired=false,poisoned=false,begun=false;const onError=()=>{poisoned=true;};
  const connecting=Promise.resolve().then(()=>pool.connect());void connecting.then(c=>{if(expired){try{c.release(Error('late contract link client'));}catch{}}},()=>{});
  try{
   client=await Promise.race([connecting,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(poisoned)fail('DB_UNAVAILABLE');return r;}catch(e){poisoned=true;throw e;}};
   await q(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
   if(write&&!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[t.principal.organizationId])).rowCount)fail('NOT_FOUND');
   const result=await run(q);const commit=await q('COMMIT');begun=false;if(commit.command!=='COMMIT')fail('DB_UNAVAILABLE');return result;
  }catch(e){if(client&&begun){try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{poisoned=true;e=new WorkflowError('DB_UNAVAILABLE');}}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(poisoned?Error('contract link discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 const rowAt=async(q,t)=> (await q('SELECT * FROM contract_link_revision WHERE organization_id=$1 AND tender_id=$2 ORDER BY version DESC LIMIT 1',[t.principal.organizationId,t.tenderId])).rows[0]??null;
 async function stored(q,row,t){
  if(!row)return null;let c,a;const b=row.payload;
  try{c=validateContractLinkCommand(b?.command);a=validateContractLinkCommand(b?.approval);}catch{fail('STATE_INVALID');}
  const p=a.payload;
  if(!exact(b,['command','approval','sourcePayloadHash','contractPayloadHash','evidenceHash','previousVersion','previousHash'])||a.type!=='APPROVE'||row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||!reviewers.includes(row.actor_role)||row.version!==c.expectedVersion+1||row.request_id!==c.requestId||row.command_hash!==digest({...t,principal:{...t.principal,actorId:row.actor_id}},c)||row.payload_hash!==hash(b)||b.previousVersion!==row.version-1||![b.sourcePayloadHash,b.contractPayloadHash,b.evidenceHash].every(hex)||c.type==='APPROVE'&&hash(c)!==hash(a)||row.source_revision!==p.sourceRevision||row.contract_id!==p.contractId||row.contract_revision!==p.contractRevision||row.win_event_id!==p.winEventId||row.evidence_id!==p.evidenceId)fail('STATE_INVALID');
  iso(row.created_at);
  if(b.previousVersion===0){if(b.previousHash!==null||c.type!=='APPROVE')fail('STATE_INVALID');}
  else{
   const previous=(await q('SELECT payload,payload_hash FROM contract_link_revision WHERE organization_id=$1 AND tender_id=$2 AND version=$3',[row.organization_id,row.tender_id,b.previousVersion])).rows[0];
   if(!previous||!hex(b.previousHash)||previous.payload_hash!==b.previousHash||hash(previous.payload)!==previous.payload_hash)fail('STATE_INVALID');
   if(c.type==='REVOKE'&&(previous.payload.command?.type!=='APPROVE'||hash(previous.payload.approval)!==hash(a)||['sourcePayloadHash','contractPayloadHash','evidenceHash'].some(k=>previous.payload[k]!==b[k])))fail('STATE_INVALID');
  }
  for(const [kind,id,revision,expected]of [['tender',t.tenderId,p.sourceRevision,b.sourcePayloadHash],['contract',p.contractId,p.contractRevision,b.contractPayloadHash]]){
   const table=entityTable(kind);
   const r=(await q(`SELECT payload_hash FROM ${table}_revision WHERE entity_id=$1 AND id=$2`,[id,revision])).rows[0];if(!r||r.payload_hash!==expected)fail('STATE_INVALID');
  }
  const event=(await q('SELECT organization_id,tender_id,event_type FROM workflow_event WHERE id=$1',[p.winEventId])).rows[0];if(event?.organization_id!==row.organization_id||event.tender_id!==row.tender_id||event.event_type!=='CONFIRM_WIN')fail('STATE_INVALID');
  if((await readCompanyEvidenceReference(q,row.organization_id,p.evidenceId)).contentHash!==b.evidenceHash)fail('STATE_INVALID');
  return {row,command:c,approval:a};
 }
 function project(r,role){if(!r)return null;const {row,command:c,approval:a}=r,p=a.payload;return {version:row.version,action:c.type,contractId:p.contractId,contractRevision:p.contractRevision,sourceRevision:p.sourceRevision,winEventId:p.winEventId,evidenceId:p.evidenceId,reviewerId:row.actor_id,reviewedAt:iso(row.created_at),reason:reviewers.includes(role)?c.payload.reason:null,previousVersion:row.payload.previousVersion};}
 async function effective(q,r,context){
  if(!r)return 'NOT_RECORDED';if(r.command.type==='REVOKE')return 'REVOKED';const p=r.approval.payload;
  if(context.workflowStatus!=='WON'||context.winEventId!==p.winEventId)return 'STALE_OUTCOME';
  // Always inspect the recorded contract, independently of a selected candidate.
  const saved=await readCanonicalContractInTransaction({query:q},{contractId:p.contractId});
  if(context.sourceRevision!==p.sourceRevision||context.winSourceRevision!==p.sourceRevision||context.sourcePayloadHash!==r.row.payload.sourcePayloadHash||context.tenderConflicted||saved.revisionId!==p.contractRevision||saved.record.payloadHash!==r.row.payload.contractPayloadHash||saved.conflicted)return 'STALE_SOURCE';return 'APPROVED';
 }
 async function get(raw){const t=target(raw,true);return work(t,false,async q=>{
  const context=await readContractLinkContext({query:q},{principal:t.principal,tenderId:t.tenderId,contractId:t.contractId}),r=await stored(q,await rowAt(q,t),t);
  const rows=(await q('SELECT * FROM contract_link_revision WHERE organization_id=$1 AND tender_id=$2 AND ($3::integer IS NULL OR version<$3) ORDER BY version DESC LIMIT 21',[t.principal.organizationId,t.tenderId,t.beforeVersion])).rows,history=[];
  for(const row of rows.slice(0,20))history.push(project(await stored(q,row,t),context.role));
  return {asOf:context.asOf,organizationId:t.principal.organizationId,tenderId:t.tenderId,linkage:'HUMAN_ATTESTED_CONTRACT_LINK',officialVerification:'UNKNOWN',recorded:project(r,context.role),effectiveStatus:await effective(q,r,context),context,capabilities:{review:reviewers.includes(context.role)},history,nextBeforeVersion:rows.length>20?history.at(-1).version:null};
 });}
 async function execute(raw){
  raw=input(raw,['principal','tenderId','command'],['principal','tenderId','command']);const t=target({principal:raw.principal,tenderId:raw.tenderId}),c=validateContractLinkCommand(raw.command);
  return work(t,true,async q=>{
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[t.principal.organizationId,t.principal.actorId])).rows[0]?.role;if(!humans.includes(role))fail('NOT_FOUND');if(!reviewers.includes(role))fail('FORBIDDEN');
   const old=(await q('SELECT * FROM contract_link_revision WHERE organization_id=$1 AND request_id=$2',[t.principal.organizationId,c.requestId])).rows[0];
   if(old){if(old.tender_id!==t.tenderId||old.actor_id!==t.principal.actorId||old.command_hash!==digest(t,c))fail('IDEMPOTENCY_CONFLICT');return {recorded:project(await stored(q,old,t),role),replayed:true};}
   const previous=await stored(q,await rowAt(q,t),t);if((previous?.row.version??0)!==c.expectedVersion)fail('STALE_VERSION');
   let b;
   if(c.type==='REVOKE'){if(previous?.command.type!=='APPROVE')fail('INVALID_TRANSITION');b={...previous.row.payload,command:c};}
   else{
    const context=await readContractLinkContext({query:q},{principal:t.principal,tenderId:t.tenderId,contractId:c.payload.contractId,lock:true});validateContractLinkApproval(c,context);
    const evidence=await readCompanyEvidenceReference(q,t.principal.organizationId,c.payload.evidenceId);
    b={command:c,approval:c,sourcePayloadHash:context.sourcePayloadHash,contractPayloadHash:context.contract.payloadHash,evidenceHash:evidence.contentHash};
   }
   b.previousVersion=previous?.row.version??0;b.previousHash=previous?.row.payload_hash??null;const p=b.approval.payload;
   const row=(await q('INSERT INTO contract_link_revision(organization_id,tender_id,version,actor_id,actor_role,request_id,command_hash,payload_hash,source_revision,contract_id,contract_revision,win_event_id,evidence_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',[t.principal.organizationId,t.tenderId,c.expectedVersion+1,t.principal.actorId,role,c.requestId,digest(t,c),hash(b),p.sourceRevision,p.contractId,p.contractRevision,p.winEventId,p.evidenceId,b])).rows[0];return {recorded:project(await stored(q,row,t),role),replayed:false};
  });
 }
 return {get,execute};
}
