import {randomUUID} from 'node:crypto';
import {types} from 'node:util';
import {performance} from 'node:perf_hooks';
import {exactData,isHash,isUuid,sha,GenerativeError,GENERATIVE_PROMPT_VERSION} from '../generative-contract.mjs';
import {prepareGenerativeWire,OPENAI_INPUT_TOKENS_ENDPOINT} from '../generative-wire.mjs';
import {createOpenAIInputTokenCounter} from '../providers/openai-input-tokens.mjs';
import {documentHash as hash} from '../../domain/document-decision.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';

const codes=new Set(['INPUT_INVALID','CONFIG_INVALID','DB_UNAVAILABLE','FORBIDDEN','NOT_FOUND','POLICY_DENIED','STALE_SOURCE','REQUEST_USED','CALL_LIMIT_EXCEEDED','IDEMPOTENCY_CONFLICT','STATE_INVALID']);
export class GenerativeCountError extends Error{constructor(code){super(codes.has(code)?code:'DB_UNAVAILABLE');this.code=this.message;}}
const fail=code=>{throw new GenerativeCountError(code);};
const exact=(v,keys)=>{try{if(types.isProxy(v))fail('INPUT_INVALID');return exactData(v,keys);}catch{fail('INPUT_INVALID');}};
const int=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const principal=v=>{const p=exact(v,['organizationId','actorId']);if(!isUuid(p.organizationId)||!isUuid(p.actorId))fail('INPUT_INVALID');return p;};
const boundKeys=['purpose','requestId','sourceScopeHash','inputHash','model','promptVersion','endpoint','credentialFingerprint','requestBodyHash','tokenCountBodyHash','inputBytes','maxOutputTokens'];
const matchedKeys=boundKeys.filter(k=>!['purpose','requestId','endpoint'].includes(k));
function binding(v){const b=exact(v,boundKeys);if(b.purpose!=='INPUT_TOKEN_COUNT'||!isUuid(b.requestId)||![b.sourceScopeHash,b.inputHash,b.credentialFingerprint,b.requestBodyHash,b.tokenCountBodyHash].every(isHash)||typeof b.model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(b.model)||b.promptVersion!==GENERATIVE_PROMPT_VERSION||b.endpoint!==OPENAI_INPUT_TOKENS_ENDPOINT||!int(b.inputBytes,1,131072)||!int(b.maxOutputTokens,256,8192))fail('INPUT_INVALID');return b;}
const specKeys=['tenderId','revisionId','payloadHash','sourceScopeHash','inputHash','requestBodyHash','tokenCountBodyHash','inputBytes','model','promptVersion','credentialFingerprint','maxOutputTokens','approvalEvidenceHash','dataControlsHash','countChargePolicyHash','unknownChargeAcknowledged','maxCalls','validUntil'];
function spec(v){const s=exact(v,specKeys);binding({purpose:'INPUT_TOKEN_COUNT',requestId:'11111111-1111-4111-8111-111111111111',endpoint:OPENAI_INPUT_TOKENS_ENDPOINT,...Object.fromEntries(matchedKeys.map(k=>[k,s[k]]))});if(![s.tenderId,s.revisionId,s.payloadHash,s.approvalEvidenceHash,s.dataControlsHash,s.countChargePolicyHash].every(isHash)||s.unknownChargeAcknowledged!==true||!int(s.maxCalls,1,2048)||!instant(s.validUntil))fail('INPUT_INVALID');return s;}
function outcome(v){const o=exact(v,['operationId','policyId','requestId','bindingHash','status','code','attempted','inputTokens','responseHash','chargeStatus']);
 if(!isUuid(o.operationId)||!isUuid(o.requestId)||!isHash(o.policyId)||!isHash(o.bindingHash)||typeof o.attempted!=='boolean'||!['SUCCEEDED','FAILED'].includes(o.status)||o.chargeStatus!==(o.attempted?'UNKNOWN':'NOT_SENT'))fail('INPUT_INVALID');
 if(o.status==='SUCCEEDED'){if(o.code!==null||!o.attempted||!int(o.inputTokens,1,8388608)||!isHash(o.responseHash))fail('INPUT_INVALID');}
 else if(typeof o.code!=='string'||new GenerativeError(o.code).code!==o.code||o.inputTokens!==null||o.responseHash!==null)fail('INPUT_INVALID');return o;
}
export {spec as validateGenerativeCountSpecification,binding as validateGenerativeCountBinding,outcome as validateGenerativeCountOutcome};

// Trusted server-only capability, not an HTTP API. Hash evidence is not a human
// signature. sourceReader must validate current private evidence, cooperate with
// AbortSignal, and drain in-progress reads under withStableProcessing. This gate
// authorizeDisclosure alone proves admission-time state. executeCount reacquires
// the transaction/native lease and retains it through response and audit COMMIT.
export function createPostgresGenerativeCountsRepository({pool,sourceReader}={}){
 if(typeof pool?.connect!=='function'||typeof sourceReader!=='function'||typeof sourceReader.withStableProcessing!=='function')fail('CONFIG_INVALID');
 async function transaction(p,{admin=false,guard=false,timeoutMs=4000,signal:externalSignal}={},work){
  let client,late=false,bad=false,closed=false,committed=false,released=false,acquireTimer,deadlineTimer,rejectFailure,resolveEnded;
  const ended=new Promise(resolve=>resolveEnded=resolve),onEnd=()=>resolveEnded();
  const controller=new AbortController(),deadline=performance.now()+timeoutMs,failure=new Promise((_,reject)=>rejectFailure=reject);void failure.catch(()=>{});
  const onError=()=>{bad=true;controller.abort();rejectFailure(new GenerativeCountError('DB_UNAVAILABLE'));};
  const check=()=>{if(closed||bad||performance.now()>=deadline){onError();fail('DB_UNAVAILABLE');}};
  const within=async fn=>{check();const value=await Promise.race([failure,Promise.resolve().then(()=>{check();return fn();})]);check();return value;};
  externalSignal?.addEventListener('abort',onError,{once:true});if(externalSignal?.aborted)onError();
  deadlineTimer=setTimeout(onError,timeoutMs);
  const pending=Promise.resolve().then(()=>pool.connect());void pending.then(c=>{if(late)try{c.release(Error('late count acquire'));}catch{}},()=>{});
  try{
   const acquireDeadline=performance.now()+1000;
   client=await Promise.race([pending,new Promise((_,reject)=>acquireTimer=setTimeout(()=>{late=true;reject(new GenerativeCountError('DB_UNAVAILABLE'));},1000))]);clearTimeout(acquireTimer);client.on('error',onError);client.on('end',onEnd);if(performance.now()>=acquireDeadline)fail('DB_UNAVAILABLE');
   const q=async(text,values=[])=>within(()=>client.query({text,values,query_timeout:Math.min(1500,Math.max(1,deadline-performance.now()))}));
   await q('BEGIN');await q("SET LOCAL statement_timeout='1s'");await q("SET LOCAL lock_timeout='700ms'");await q(`SET LOCAL idle_in_transaction_session_timeout='${Math.ceil(timeoutMs/1000)+1}s'`);
   let role=null;if(p){role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[p.organizationId,p.actorId])).rows[0]?.role;if(!role)fail('NOT_FOUND');if(!(admin?['Admin']:['Reviewer','Admin']).includes(role))fail('FORBIDDEN');}
   const run=async()=>{try{check();const value=await work({q,role,signal:controller.signal,check});check();if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return value;}finally{if(!committed){released=true;client.release(Error('discard count transaction under native guard'));await ended;}}};
   return guard?await sourceReader.withStableProcessing(run,{signal:controller.signal}):await run();
  }catch(e){if(!client)late=true;if(e instanceof GenerativeCountError||e instanceof GenerativeError)throw e;fail('DB_UNAVAILABLE');}
  finally{closed=true;controller.abort();externalSignal?.removeEventListener('abort',onError);clearTimeout(acquireTimer);clearTimeout(deadlineTimer);if(client){client.removeListener('error',onError);client.removeListener('end',onEnd);if(!released)try{client.release(!committed||bad?Error('discard count transaction'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function policy(q,organizationId,id){const row=(await q('SELECT * FROM generative_count_policy WHERE organization_id=$1 AND id=$2 FOR UPDATE',[organizationId,id])).rows[0];if(!row)fail('NOT_FOUND');let s;try{s=spec(row.spec);}catch{fail('STATE_INVALID');}if(hash({principal:{organizationId:row.organization_id,actorId:row.actor_id},spec:s})!==row.id)fail('STATE_INVALID');return s;}
 async function active(q,organizationId,id,s){const r=(await q('SELECT clock_timestamp() AS now, EXISTS(SELECT 1 FROM generative_count_revocation WHERE organization_id=$1 AND policy_id=$2) revoked',[organizationId,id])).rows[0];if(!(r.now instanceof Date)||!Number.isFinite(+r.now))fail('DB_UNAVAILABLE');if(r.revoked||+r.now>=Date.parse(s.validUntil))fail('POLICY_DENIED');return r.now;}
 async function current(ctx,p,s,inspect=false){const {q,role,signal,check}=ctx;
  const c=await readCanonicalTenderInTransaction({query:q},{organizationId:p.organizationId,tenderId:s.tenderId,role,lock:true});
  if(!inspect&&(c.payloadHash!==s.payloadHash||c.tender.source.revisionId!==s.revisionId)||(await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') hit",[s.tenderId])).rows[0]?.hit!==false)fail('STALE_SOURCE');
  const target={tenderId:s.tenderId,revisionId:c.tender.source.revisionId,payloadHash:c.payloadHash};
  let snapshot,w;try{check();snapshot=exact(await sourceReader({principal:{...p},target,sourceScopeHash:s.sourceScopeHash,model:s.model,credentialFingerprint:s.credentialFingerprint,maxOutputTokens:s.maxOutputTokens,query:q,role,signal}),['input','sourceScopeHash','validUntil']);check();w=prepareGenerativeWire(snapshot.input,{model:s.model,maxOutputTokens:s.maxOutputTokens});}catch(e){check();if(e instanceof GenerativeCountError&&e.code==='DB_UNAVAILABLE')throw e;fail('STALE_SOURCE');}
  if(!instant(snapshot.validUntil)||!isHash(snapshot.sourceScopeHash)||['tenderId','revisionId','payloadHash'].some(k=>w.input[k]!==target[k])||!inspect&&(snapshot.sourceScopeHash!==s.sourceScopeHash||w.inputHash!==s.inputHash||w.requestBodyHash!==s.requestBodyHash||w.tokenCountBodyHash!==s.tokenCountBodyHash||Buffer.byteLength(w.tokenCountBody)!==s.inputBytes))fail('STALE_SOURCE');
  const at=(await q('SELECT clock_timestamp() AS now')).rows[0].now;if(!(at instanceof Date)||!Number.isFinite(+at)||Date.parse(snapshot.validUntil)<=+at)fail('STALE_SOURCE');return {...snapshot,input:w.input,wire:w,target};
 }
 function operation(row,organizationId,s){if(!row||row.organization_id!==organizationId)fail('NOT_FOUND');let b;try{b=binding(row.binding);}catch{fail('STATE_INVALID');}if(b.requestId!==row.request_id||hash(b)!==row.binding_hash||!isUuid(row.operation_id)||matchedKeys.some(k=>b[k]!==s[k]))fail('STATE_INVALID');return b;}
 async function admit(ctx,p,s,b,policyId){const {q}=ctx;await active(q,p.organizationId,policyId,s);if(matchedKeys.some(k=>b[k]!==s[k]))fail('POLICY_DENIED');
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`generative-count:${p.organizationId}:${b.requestId}`]);if((await q('SELECT 1 FROM generative_count_operation WHERE organization_id=$1 AND request_id=$2',[p.organizationId,b.requestId])).rows.length)fail('REQUEST_USED');
  const used=Number((await q('SELECT count(*)::int n FROM generative_count_operation WHERE organization_id=$1 AND policy_id=$2',[p.organizationId,policyId])).rows[0].n);if(used>=s.maxCalls)fail('CALL_LIMIT_EXCEEDED');
  const snapshot=await current(ctx,p,s),sourceValidUntil=snapshot.validUntil,at=await active(q,p.organizationId,policyId,s);if(Date.parse(sourceValidUntil)<=+at)fail('STALE_SOURCE');const operationId=randomUUID(),validUntil=new Date(Math.min(+at+30000,Date.parse(s.validUntil),Date.parse(sourceValidUntil))).toISOString();
  await q('INSERT INTO generative_count_operation(organization_id,request_id,operation_id,policy_id,actor_id,binding,binding_hash,valid_until,source_valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[p.organizationId,b.requestId,operationId,policyId,p.actorId,b,hash(b),validUntil,sourceValidUntil]);
  return {operationId,policyId,binding:b,validUntil,sourceValidUntil,dataControlsAcknowledged:true,countChargeAcknowledged:true};
 }
 async function audit(q,organizationId,o){const s=await policy(q,organizationId,o.policyId),row=(await q('SELECT * FROM generative_count_operation WHERE organization_id=$1 AND request_id=$2',[organizationId,o.requestId])).rows[0];operation(row,organizationId,s);if(row.policy_id!==o.policyId||row.operation_id!==o.operationId||row.binding_hash!==o.bindingHash)fail('STATE_INVALID');
  const prior=(await q('SELECT outcome_hash FROM generative_count_audit WHERE organization_id=$1 AND request_id=$2',[organizationId,o.requestId])).rows[0];if(prior){if(prior.outcome_hash!==hash(o))fail('IDEMPOTENCY_CONFLICT');return true;}
  await q('INSERT INTO generative_count_audit(organization_id,request_id,outcome,outcome_hash) VALUES($1,$2,$3,$4)',[organizationId,o.requestId,o,hash(o)]);return true;
 }
 return {
  // Bodyless preparation only. The fixed server-owned reader selects documents
  // and batches; no client-supplied source text is accepted.
  async inspectSource({principal:raw,tenderId,model,credentialFingerprint,maxOutputTokens=4096}={}){const p=principal(raw);if(!isHash(tenderId)||!isHash(credentialFingerprint)||typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||!int(maxOutputTokens,256,8192))fail('INPUT_INVALID');return transaction(p,{guard:true,timeoutMs:30000},async ctx=>{const snap=await current(ctx,p,{tenderId,model,credentialFingerprint,maxOutputTokens},true),w=snap.wire;return {...snap.target,sourceScopeHash:snap.sourceScopeHash,inputHash:w.inputHash,requestBodyHash:w.requestBodyHash,tokenCountBodyHash:w.tokenCountBodyHash,inputBytes:Buffer.byteLength(w.tokenCountBody),model,promptVersion:w.promptVersion,credentialFingerprint,maxOutputTokens,validUntil:snap.validUntil};});},
  async approve({principal:raw,spec:input}={}){const p=principal(raw),s=spec(input),id=hash({principal:p,spec:s});return transaction(p,{admin:true,guard:true},async ctx=>{await active(ctx.q,p.organizationId,id,s);await current(ctx,p,s);await active(ctx.q,p.organizationId,id,s);await ctx.q('INSERT INTO generative_count_policy(organization_id,id,actor_id,spec) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[p.organizationId,id,p.actorId,s]);await policy(ctx.q,p.organizationId,id);return {policyId:id,validUntil:s.validUntil,maxCalls:s.maxCalls,scope:'EXACT_COUNT_INPUT',monetaryCapVerified:false,executionAllowed:false};});},
  async revoke({principal:raw,policyId}={}){const p=principal(raw);if(!isHash(policyId))fail('INPUT_INVALID');return transaction(p,{admin:true},async({q})=>{await policy(q,p.organizationId,policyId);await q('INSERT INTO generative_count_revocation(organization_id,policy_id,actor_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[p.organizationId,policyId,p.actorId]);return {revoked:true};});},
  async authorizeDisclosure({principal:raw,policyId,binding:input}={}){const p=principal(raw),b=binding(input);if(!isHash(policyId))fail('INPUT_INVALID');return transaction(p,{guard:true},async ctx=>admit(ctx,p,await policy(ctx.q,p.organizationId,policyId),b,policyId));},
  // Internal audit capability: may record attempted work after revocation or
  // membership loss. NOT_SENT does not restore allowance or permit request reuse.
  async auditCount({organizationId,outcome:input}={}){if(!isUuid(organizationId))fail('INPUT_INVALID');const o=outcome(input);return transaction(null,{},({q})=>audit(q,organizationId,o));},
  // Two transactions: persist one admission first, then reacquire all authority
  // and source locks through response/audit COMMIT. A failed second transaction
  // cannot erase the first admission. Nothing is sent in the unlocked gap.
  async executeCount({principal:raw,policyId,requestId,apiKey,model,maxOutputTokens=4096,fetchImpl=fetch,timeoutMs=20000,signal}={}){
   const p=principal(raw);if(!isHash(policyId)||!isUuid(requestId)||signal!==undefined&&!(signal instanceof AbortSignal))fail('INPUT_INVALID');if(signal?.aborted)throw new GenerativeError('CANCELLED');
   createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens,fetchImpl,timeoutMs,authorizeDisclosure:async()=>{},auditCount:async()=>false}); // Configuration validation only.
   const grant=await transaction(p,{guard:true,timeoutMs:30000,signal},async ctx=>{const s=await policy(ctx.q,p.organizationId,policyId);if(s.model!==model||s.maxOutputTokens!==maxOutputTokens||s.credentialFingerprint!==sha(apiKey))fail('POLICY_DENIED');const b=binding({purpose:'INPUT_TOKEN_COUNT',requestId,endpoint:OPENAI_INPUT_TOKENS_ENDPOINT,...Object.fromEntries(matchedKeys.map(k=>[k,s[k]]))});return admit(ctx,p,s,b,policyId);}).catch(e=>{if(signal?.aborted)throw new GenerativeError('CANCELLED');throw e;});
   let captured=null,sendAttempted=false;
   try{return await transaction(p,{guard:true,timeoutMs:30000,signal},async ctx=>{const {q}=ctx,s=await policy(q,p.organizationId,policyId);await active(q,p.organizationId,policyId,s);const row=(await q('SELECT * FROM generative_count_operation WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows[0];operation(row,p.organizationId,s);if(row.operation_id!==grant.operationId||row.policy_id!==policyId||row.binding_hash!==hash(grant.binding)||(await q('SELECT 1 FROM generative_count_audit WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows.length)fail('STATE_INVALID');
    const snapshot=await current(ctx,p,s),at=await active(q,p.organizationId,policyId,s);if(+at>=Date.parse(grant.validUntil))fail('POLICY_DENIED');
    const count=createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens,timeoutMs,fetchImpl:(...args)=>{ctx.check();sendAttempted=true;return fetchImpl(...args);},authorizeDisclosure:async b=>{ctx.check();if(hash(b)!==hash(grant.binding))throw new GenerativeError('POLICY_DENIED');return grant;},auditCount:async raw=>{captured=outcome(raw);return audit(q,p.organizationId,captured);}});
    return count({requestId,input:snapshot.input,sourceScopeHash:snapshot.sourceScopeHash,signal:signal?AbortSignal.any([signal,ctx.signal]):ctx.signal});
   });}catch(e){
    const attempted=sendAttempted||e?.attempted===true;
    const recorded=captured??{operationId:grant.operationId,policyId,requestId,bindingHash:hash(grant.binding),status:'FAILED',code:signal?.aborted?'CANCELLED':attempted?'AUDIT_UNAVAILABLE':'POLICY_DENIED',attempted,inputTokens:null,responseHash:null,chargeStatus:attempted?'UNKNOWN':'NOT_SENT'};
    // Recovery after releasing the lease: no private body, no re-send, and audit
    // still works if membership/policy was revoked or COMMIT was ambiguous.
    try{await transaction(null,{},({q})=>audit(q,p.organizationId,recorded));}catch{throw new GenerativeError('AUDIT_UNAVAILABLE',recorded.attempted);}
    if(signal?.aborted)throw new GenerativeError('CANCELLED',recorded.attempted);throw e;
   }
  },
  async listOperations({principal:raw,policyId,afterRequestId=null,limit=20}={}){const p=principal(raw);if(!isHash(policyId)||afterRequestId!==null&&!isUuid(afterRequestId)||!int(limit,1,50))fail('INPUT_INVALID');return transaction(p,{},async({q})=>{const s=await policy(q,p.organizationId,policyId),rows=(await q('SELECT o.*,a.outcome,a.outcome_hash FROM generative_count_operation o LEFT JOIN generative_count_audit a ON a.organization_id=o.organization_id AND a.request_id=o.request_id WHERE o.organization_id=$1 AND o.policy_id=$2 AND ($3::uuid IS NULL OR o.request_id>$3::uuid) ORDER BY o.request_id LIMIT $4',[p.organizationId,policyId,afterRequestId,limit+1])).rows;
   const items=rows.slice(0,limit).map(row=>{operation(row,p.organizationId,s);let o=null;if(row.outcome!==null){try{o=outcome(row.outcome);}catch{fail('STATE_INVALID');}if(hash(o)!==row.outcome_hash||o.operationId!==row.operation_id||o.policyId!==row.policy_id||o.requestId!==row.request_id||o.bindingHash!==row.binding_hash)fail('STATE_INVALID');}
    return {operationId:row.operation_id,requestId:row.request_id,policyId,createdAt:row.created_at.toISOString(),validUntil:row.valid_until.toISOString(),status:o?(o.status==='SUCCEEDED'?'COUNTED_CHARGE_UNKNOWN':o.attempted?'RECONCILIATION_REQUIRED':'NOT_SENT'):'ADMITTED_OUTCOME_UNKNOWN',chargeStatus:o?.chargeStatus??'UNKNOWN',inputTokens:o?.inputTokens??null,code:o?.code??null,canRetry:false};});return {items,nextCursor:rows.length>limit?items.at(-1).requestId:null,monetaryCapVerified:false};
  });},
 };
}
