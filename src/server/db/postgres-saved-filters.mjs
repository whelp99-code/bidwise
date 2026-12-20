import {createHash} from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import {savedFilterObject,validateSavedFilterPrincipal,validateSavedFilterCommand} from '../saved-filters.mjs';
const fail=code=>{throw new WorkflowError(code);};
const writers=['Analyst','Reviewer','Admin'],humans=['Viewer',...writers];
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=(p,c)=>createHash('sha256').update(JSON.stringify(stable({principal:p,command:c}))).digest('hex');
function project(row,organizationId){
 let c;try{c=validateSavedFilterCommand(row.command);}catch{fail('STATE_INVALID');}
 if(row.organization_id!==organizationId||row.id!==c.id||row.request_id!==c.requestId||row.version!==c.expectedVersion+1||!writers.includes(row.actor_role)||row.command_hash!==digest({organizationId,actorId:row.actor_id},c)||!(row.created_at instanceof Date)||!Number.isFinite(+row.created_at))fail('STATE_INVALID');
 return {id:row.id,version:row.version,status:c.type==='SAVE'?'ACTIVE':'DELETED',name:c.payload.name??null,query:c.payload.query??null,updatedAt:row.created_at.toISOString(),updatedBy:row.actor_id};
}
export function createPostgresSavedFilterRepository({pool}={}){
 if(typeof pool?.connect!=='function')throw TypeError('SAVED_FILTER_CONFIG_INVALID');
 async function work(principal,write,run){
  let client,timer,expired=false,poisoned=false,begun=false;const onError=()=>{poisoned=true;};
  const connecting=Promise.resolve().then(()=>pool.connect());void connecting.then(c=>{if(expired)try{c.release(Error('late saved filter client'));}catch{}},()=>{});
  try{
   client=await Promise.race([connecting,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new WorkflowError('DB_UNAVAILABLE'));},5000);})]);clearTimeout(timer);client.on('error',onError);
   const q=async(text,values=[])=>{if(poisoned)fail('DB_UNAVAILABLE');try{const r=await client.query({text,values,query_timeout:6000});if(poisoned)fail('DB_UNAVAILABLE');return r;}catch(e){poisoned=true;throw e;}};
   await q(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;await q("SET LOCAL statement_timeout='5s'");await q("SET LOCAL lock_timeout='2s'");await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
   if(write&&!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE',[principal.organizationId])).rowCount)fail('NOT_FOUND');
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true'+(write?' FOR SHARE':''),[principal.organizationId,principal.actorId])).rows[0]?.role;if(!humans.includes(role))fail('NOT_FOUND');if(write&&!writers.includes(role))fail('FORBIDDEN');
   const result=await run(q,role);const commit=await q('COMMIT');begun=false;if(commit.command!=='COMMIT')fail('DB_UNAVAILABLE');return result;
  }catch(e){if(client&&begun)try{await client.query({text:'ROLLBACK',query_timeout:6000});}catch{poisoned=true;e=new WorkflowError('DB_UNAVAILABLE');}if(e instanceof WorkflowError)throw e;fail('DB_UNAVAILABLE');}
  finally{clearTimeout(timer);if(client){client.removeListener('error',onError);try{client.release(poisoned?Error('saved filter discarded'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function active(q,p){
  const items=[];let after=null,seen=0;
  for(;;){const rows=(await q('SELECT DISTINCT ON(id) * FROM saved_filter_revision WHERE organization_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id,version DESC LIMIT 101',[p.organizationId,after])).rows;
   for(const r of rows.slice(0,100)){if(++seen>10000)fail('STATE_INVALID');const item=project(r,p.organizationId);if(item.status==='ACTIVE')items.push(item);if(items.length>50)fail('STATE_INVALID');after=r.id;}
   if(rows.length<=100)break;
  }
  return {items:items.sort((a,b)=>a.updatedAt===b.updatedAt?a.id.localeCompare(b.id):a.updatedAt>b.updatedAt?-1:1),seen};
 }
 async function list(raw){const a=savedFilterObject(raw,['principal']),p=validateSavedFilterPrincipal(a.principal);return work(p,false,async(q,role)=>({organizationId:p.organizationId,asOf:(await q('SELECT transaction_timestamp() at')).rows[0].at.toISOString(),scope:'ORGANIZATION',capabilities:{write:writers.includes(role)},items:(await active(q,p)).items}));}
 async function execute(raw){
  const a=savedFilterObject(raw,['principal','command']),p=validateSavedFilterPrincipal(a.principal),c=validateSavedFilterCommand(a.command);
  return work(p,true,async(q,role)=>{
   const old=(await q('SELECT * FROM saved_filter_revision WHERE organization_id=$1 AND request_id=$2',[p.organizationId,c.requestId])).rows[0];
   if(old){if(old.actor_id!==p.actorId||old.command_hash!==digest(p,c))fail('IDEMPOTENCY_CONFLICT');return {item:project(old,p.organizationId),replayed:true};}
   const previous=(await q('SELECT * FROM saved_filter_revision WHERE organization_id=$1 AND id=$2 ORDER BY version DESC LIMIT 1',[p.organizationId,c.id])).rows[0],current=previous?project(previous,p.organizationId):null;
   if((current?.version??0)!==c.expectedVersion)fail('STALE_VERSION');if(current?.status==='DELETED'||!current&&c.type==='DELETE')fail('INVALID_TRANSITION');
   if(c.type==='SAVE'){const {items,seen}=await active(q,p);if(!current&&(items.length>=50||seen>=10000)||items.some(i=>i.id!==c.id&&i.name.toLowerCase()===c.payload.name.toLowerCase()))fail('VALIDATION_ERROR');}
   const row=(await q('INSERT INTO saved_filter_revision(organization_id,id,version,actor_id,actor_role,request_id,command_hash,command) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[p.organizationId,c.id,c.expectedVersion+1,p.actorId,role,c.requestId,digest(p,c),c])).rows[0];
   return {item:project(row,p.organizationId),replayed:false};
  });
 }
 return {list,execute};
}
