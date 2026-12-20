import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {types} from 'node:util';
import {exactData,isHash,isUuid,sha,GenerativeError,validateGenerativeInput,generativeRequestBody,GENERATIVE_PROMPT_VERSION} from '../generative-contract.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';
import {prepareGenerativeWire} from '../generative-wire.mjs';
import {createOpenAIResponsesTransport} from '../providers/openai-responses.mjs';
import {verifyGenerationEvidence} from './generative-execution-evidence.mjs';
import {documentHash} from '../../domain/document-decision.mjs';

const endpoint='https://api.openai.com/v1/responses';
const codes=new Set(['INPUT_INVALID','CONFIG_INVALID','DB_UNAVAILABLE','FORBIDDEN','NOT_FOUND','POLICY_DENIED','STALE_SOURCE','REQUEST_USED','BUDGET_EXCEEDED','IDEMPOTENCY_CONFLICT','STATE_INVALID']);
export class GenerativeJobError extends Error{constructor(code){super(codes.has(code)?code:'DB_UNAVAILABLE');this.code=this.message;}}
const fail=c=>{throw new GenerativeJobError(c);};
const exact=(v,keys)=>{try{if(types.isProxy(v))fail('INPUT_INVALID');return exactData(v,keys);}catch{fail('INPUT_INVALID');}};
const hash=v=>sha(JSON.stringify(v));
const int=(x,min=1,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const instant=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const principal=v=>{const p=exact(v,['organizationId','actorId']);if(!isUuid(p.organizationId)||!isUuid(p.actorId))fail('INPUT_INVALID');return p;};
const bindingKeys=['requestId','inputHash','model','promptVersion','endpoint','credentialFingerprint','requestBodyHash','inputBytes','maxOutputTokens'];
function binding(v){const b=exact(v,bindingKeys);if(!isUuid(b.requestId)||![b.inputHash,b.credentialFingerprint,b.requestBodyHash].every(isHash)||typeof b.model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(b.model)||b.promptVersion!==GENERATIVE_PROMPT_VERSION||b.endpoint!==endpoint||!int(b.inputBytes,1,131072)||!int(b.maxOutputTokens,256,8192))fail('INPUT_INVALID');return b;}
const specKeys=['budgetId','tenderId','revisionId','payloadHash','inputHash','sourceScopeHash','requestBodyHash','model','promptVersion','credentialFingerprint','inputBytes','maxInputTokens','maxOutputTokens','inputUnitNano','outputUnitNano','approvalEvidenceHash','dataControlsHash','rateEvidenceHash','validUntil'];
function specification(v){const s=exact(v,specKeys);binding({requestId:'11111111-1111-4111-8111-111111111111',...Object.fromEntries(bindingKeys.filter(k=>k!=='requestId').map(k=>[k,k==='endpoint'?endpoint:s[k]]))});
 if(!isUuid(s.budgetId)||![s.tenderId,s.revisionId,s.payloadHash,s.sourceScopeHash,s.approvalEvidenceHash,s.dataControlsHash,s.rateEvidenceHash].every(isHash)||!int(s.maxInputTokens,1,262144)||!int(s.inputUnitNano,1,1000000000)||!int(s.outputUnitNano,1,1000000000)||!instant(s.validUntil)||reserve(s)>BigInt(Number.MAX_SAFE_INTEGER))fail('INPUT_INVALID');return s;}
// Operator-supplied estimate, not a proven provider/tokenizer input ceiling or
// hard spend cap. Activation still requires validated token/cost bounds.
const reserve=s=>BigInt(s.maxInputTokens)*BigInt(s.inputUnitNano)+BigInt(s.maxOutputTokens)*BigInt(s.outputUnitNano);
function outcome(v){const o=exact(v,['reservationId','policyId','requestId','inputHash','status','code','attempted','providerResponseId','usage','chargeStatus']);
 if(!isUuid(o.reservationId)||!isUuid(o.requestId)||!isHash(o.policyId)||!isHash(o.inputHash)||typeof o.attempted!=='boolean'||!['SUCCEEDED','FAILED'].includes(o.status)||o.providerResponseId!==null&&(typeof o.providerResponseId!=='string'||!/^resp_[A-Za-z0-9_-]{1,190}$/.test(o.providerResponseId)))fail('INPUT_INVALID');
 if(o.status==='SUCCEEDED'?o.code!==null||!o.attempted||!o.providerResponseId:o.code===null||new GenerativeError(o.code).code!==o.code)fail('INPUT_INVALID');
 if(o.usage!==null){o.usage=exact(o.usage,['inputTokens','outputTokens','totalTokens']);const u=o.usage;if(![u.inputTokens,u.outputTokens,u.totalTokens].every(x=>int(x,0))||u.totalTokens!==u.inputTokens+u.outputTokens||!o.attempted||o.chargeStatus!=='USAGE_REPORTED')fail('INPUT_INVALID');}
 else if(o.chargeStatus!==(o.attempted?'UNKNOWN':'NOT_SENT')||o.status==='SUCCEEDED'||!o.attempted&&o.providerResponseId!==null)fail('INPUT_INVALID');return o;
}
export {specification as validateGenerativeJobSpecification,binding as validateGenerativeJobBinding,outcome as validateGenerativeJobOutcome};

// Trusted server-only repository. No HTTP endpoints or default approvals are supplied.
// sourceReader must independently re-read approved private evidence and return
// {input,sourceScopeHash}; withStableProcessing must serialize supported publishers.
export function createPostgresGenerativeJobsRepository({pool,sourceReader,resultWriter}={}){
 if(typeof pool?.connect!=='function'||typeof sourceReader!=='function'||typeof sourceReader.withStableProcessing!=='function')fail('CONFIG_INVALID');
 const native=typeof sourceReader.readEvidence==='function';
 async function transaction(fn,{p=null,guard=false,admin=false,timeoutMs=4000,signal:externalSignal}={}){
  let client,acquireTimer,timer,lifeTimer,late=false,closed=false,committed=false,released=false,terminalError=null,rejectFailure,sourceDeadline=Infinity,resolveEnded;
  const ended=new Promise(resolve=>resolveEnded=resolve),onEnd=()=>resolveEnded();
  const controller=new AbortController(),deadline=performance.now()+timeoutMs,failure=new Promise((_,reject)=>rejectFailure=reject);void failure.catch(()=>{});
  const stop=code=>{terminalError??=new GenerativeJobError(code);controller.abort();rejectFailure(terminalError);};
  const onError=()=>stop('DB_UNAVAILABLE');
  const check=()=>{if(closed||performance.now()>=deadline)stop('DB_UNAVAILABLE');if(performance.now()>=sourceDeadline)stop('STALE_SOURCE');if(terminalError)throw terminalError;};
  const constrainSource=(until,at,started)=>{sourceDeadline=Math.min(sourceDeadline,started+Date.parse(until)-Number(at));check();clearTimeout(lifeTimer);lifeTimer=setTimeout(()=>stop('STALE_SOURCE'),Math.max(1,sourceDeadline-performance.now()));};
  const within=async work=>{check();const value=await Promise.race([failure,Promise.resolve().then(()=>{check();return work();})]);check();return value;};
  externalSignal?.addEventListener('abort',onError,{once:true});if(externalSignal?.aborted)onError();timer=setTimeout(onError,timeoutMs);
  const pending=Promise.resolve().then(()=>pool.connect());void pending.then(c=>{if(late)try{c.release(Error('late acquire'));}catch{}},()=>{});
  try{
   const acquireDeadline=performance.now()+1000;client=await Promise.race([pending,new Promise((_,reject)=>acquireTimer=setTimeout(()=>{late=true;reject(new GenerativeJobError('DB_UNAVAILABLE'));},1000))]);clearTimeout(acquireTimer);client.on('error',onError);client.on('end',onEnd);if(performance.now()>=acquireDeadline)fail('DB_UNAVAILABLE');
   const q=(text,values=[])=>within(()=>client.query({text,values,query_timeout:Math.min(1500,Math.max(1,deadline-performance.now()))}));
   await q('BEGIN');await q("SET LOCAL statement_timeout='1s'");await q("SET LOCAL lock_timeout='700ms'");await q(`SET LOCAL idle_in_transaction_session_timeout='${Math.ceil(timeoutMs/1000)+1}s'`);
   const r=p?await role(q,p,admin):null,ctx={q,role:r,signal:controller.signal,check,constrainSource};
   const run=async()=>{try{check();const result=await fn(q,within,ctx);check();if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return result;}finally{if(!committed){released=true;client.release(Error('discard transaction under native guard'));await ended;}}};
   return guard?await sourceReader.withStableProcessing(run,{signal:controller.signal}):await run();
  }catch(e){if(!client)late=true;if(e instanceof GenerativeJobError||e instanceof GenerativeError)throw e;if(codes.has(e?.code))fail(e.code);fail('DB_UNAVAILABLE');}
  finally{closed=true;controller.abort();externalSignal?.removeEventListener('abort',onError);clearTimeout(acquireTimer);clearTimeout(timer);clearTimeout(lifeTimer);if(client){client.removeListener('error',onError);client.removeListener('end',onEnd);if(!released)try{client.release(!committed||terminalError?Error('discard transaction'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function role(q,p,admin=false){const r=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[p.organizationId,p.actorId])).rows[0]?.role;if(!r)fail('NOT_FOUND');if(!(admin?['Admin']:['Reviewer','Admin']).includes(r))fail('FORBIDDEN');return r;}
 async function budget(q,p,id){const b=(await q('SELECT * FROM generative_budget WHERE organization_id=$1 AND id=$2 FOR UPDATE',[p.organizationId,id])).rows[0];if(!b)fail('NOT_FOUND');return b;}
 function storedApproval(row,p){if(!row||row.organization_id!==p.organizationId)fail('NOT_FOUND');let s;try{s=specification(row.spec);}catch{fail('STATE_INVALID');}if(s.budgetId!==row.budget_id||hash({principal:{organizationId:row.organization_id,actorId:row.actor_id},spec:s})!==row.id)fail('STATE_INVALID');return s;}
 async function approval(q,p,id){const row=(await q('SELECT * FROM generative_approval WHERE organization_id=$1 AND id=$2',[p.organizationId,id])).rows[0];return {row,s:storedApproval(row,p)};}
 async function active(q,p,id,s){const r=(await q('SELECT clock_timestamp() AS now, EXISTS(SELECT 1 FROM generative_revocation WHERE organization_id=$1 AND policy_id=$2) revoked',[p.organizationId,id])).rows[0];if(!(r?.now instanceof Date)||!Number.isFinite(+r.now))fail('DB_UNAVAILABLE');if(r.revoked||Date.parse(s.validUntil)<=+r.now)fail('POLICY_DENIED');return r.now;}
 async function source(q,within,p,s,r,ctx){
  const c=await readCanonicalTenderInTransaction({query:q},{organizationId:p.organizationId,tenderId:s.tenderId,role:r,lock:true});
  if(c.payloadHash!==s.payloadHash||c.tender.source.revisionId!==s.revisionId||(await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') hit",[s.tenderId])).rows[0]?.hit!==false)fail('STALE_SOURCE');
  let snapshot,verified;const target={tenderId:s.tenderId,revisionId:s.revisionId,payloadHash:s.payloadHash};try{ctx.check();snapshot=exact(native?await sourceReader.readEvidence({principal:{...p},target,model:s.model,credentialFingerprint:s.credentialFingerprint,maxOutputTokens:s.maxOutputTokens,query:q,role:r,signal:ctx.signal}):await within(()=>sourceReader(target)),native?['input','sourceScopeHash','validUntil','evidence']:['input','sourceScopeHash']);ctx.check();verified=validateGenerativeInput(snapshot.input);}catch(e){ctx.check();if(e instanceof GenerativeJobError&&e.code==='DB_UNAVAILABLE')throw e;fail('STALE_SOURCE');}
  const i=verified.input,body=JSON.stringify(generativeRequestBody(i,s.model,s.maxOutputTokens));
  if(i.tenderId!==s.tenderId||i.revisionId!==s.revisionId||i.payloadHash!==s.payloadHash||verified.inputHash!==s.inputHash||snapshot.sourceScopeHash!==s.sourceScopeHash||sha(body)!==s.requestBodyHash||Buffer.byteLength(body)!==s.inputBytes)fail('STALE_SOURCE');
  const validUntil=native?snapshot.validUntil:s.validUntil,started=performance.now(),at=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;if(!instant(validUntil)||!(at instanceof Date)||!Number.isFinite(+at)||Date.parse(validUntil)<=+at)fail('STALE_SOURCE');ctx.constrainSource(validUntil,at,started);return {...snapshot,input:i,validUntil,wire:prepareGenerativeWire(i,{model:s.model,maxOutputTokens:s.maxOutputTokens})};
 }
 const usageSql=`SELECT COALESCE(SUM(COALESCE(s.charged_nano,j.reserved_nano)),0)::text used, COALESCE(bool_or(s.charged_nano>j.reserved_nano),false) envelope_overrun FROM generative_job j JOIN generative_approval a ON a.organization_id=j.organization_id AND a.id=j.policy_id LEFT JOIN generative_settlement s ON s.organization_id=j.organization_id AND s.request_id=j.request_id WHERE a.organization_id=$1 AND a.budget_id=$2`;
 async function admit(q,within,ctx,p,policyId,b,evidence,requireEvidence=false){
  const r=ctx.role,{s}=await approval(q,p,policyId),fund=await budget(q,p,s.budgetId);await active(q,p,policyId,s);
  if(fund.credential_fingerprint!==b.credentialFingerprint||bindingKeys.filter(k=>!['requestId','endpoint'].includes(k)).some(k=>b[k]!==s[k]))fail('POLICY_DENIED');
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`generative-job:${p.organizationId}:${b.requestId}`]);if((await q('SELECT 1 FROM generative_job WHERE organization_id=$1 AND request_id=$2',[p.organizationId,b.requestId])).rows.length)fail('REQUEST_USED');
  const totals=(await q(usageSql,[p.organizationId,s.budgetId])).rows[0],used=BigInt(totals.used),amount=reserve(s);if(totals.envelope_overrun||used+amount>BigInt(fund.limit_nano))fail('BUDGET_EXCEEDED');
  const snap=await source(q,within,p,s,r,ctx),proof=requireEvidence?await verifyGenerationEvidence({principal:p,spec:s,wire:snap.wire,evidence,selection:snap.evidence.selection,query:q}):null;
  const started=performance.now(),now=await active(q,p,policyId,s);if(proof){if(Date.parse(proof.receipt.measuredAt)>+now)fail('POLICY_DENIED');ctx.constrainSource(proof.validUntil,now,started);}
  const reservationId=randomUUID(),validUntil=new Date(Math.min(+now+30000,Date.parse(s.validUntil),Date.parse(snap.validUntil),proof?Date.parse(proof.validUntil):Infinity)).toISOString();
  await q('INSERT INTO generative_job(organization_id,request_id,reservation_id,policy_id,actor_id,binding,binding_hash,reserved_nano,valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[p.organizationId,b.requestId,reservationId,policyId,p.actorId,b,hash(b),String(amount),validUntil]);
  if(proof)await q('INSERT INTO generative_execution(organization_id,request_id,count_request_id,evidence,evidence_hash) VALUES($1,$2,$3,$4,$5)',[p.organizationId,b.requestId,proof.countRequestId,proof,documentHash(proof)]);
  return {reservationId,policyId,binding:b,validUntil,dataControlsAcknowledged:true};
 }
 async function settlement(q,organizationId,o){const p={organizationId},{s}=await approval(q,p,o.policyId);await budget(q,p,s.budgetId);const j=(await q('SELECT * FROM generative_job WHERE organization_id=$1 AND request_id=$2',[organizationId,o.requestId])).rows[0];
  if(!j||j.policy_id!==o.policyId||j.reservation_id!==o.reservationId)fail('NOT_FOUND');let b;try{b=binding(j.binding);}catch{fail('STATE_INVALID');}if(hash(b)!==j.binding_hash||b.inputHash!==o.inputHash)fail('STATE_INVALID');
  const prior=(await q('SELECT outcome_hash FROM generative_settlement WHERE organization_id=$1 AND request_id=$2',[organizationId,o.requestId])).rows[0];if(prior){if(prior.outcome_hash!==hash(o))fail('IDEMPOTENCY_CONFLICT');return true;}
  const charged=o.usage?BigInt(o.usage.inputTokens)*BigInt(s.inputUnitNano)+BigInt(o.usage.outputTokens)*BigInt(s.outputUnitNano):o.attempted?null:0n;await q('INSERT INTO generative_settlement(organization_id,request_id,outcome,outcome_hash,charged_nano) VALUES($1,$2,$3,$4,$5)',[organizationId,o.requestId,o,hash(o),charged===null?null:String(charged)]);return true;
 }
 const repo={
  async createBudget({principal:raw,command}={}){const p=principal(raw),c=exact(command,['budgetId','credentialFingerprint','limitNano']);if(!isUuid(c.budgetId)||!isHash(c.credentialFingerprint)||!int(c.limitNano))fail('INPUT_INVALID');return transaction(async q=>{await role(q,p,true);await q('INSERT INTO generative_budget(organization_id,id,actor_id,credential_fingerprint,limit_nano) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[p.organizationId,c.budgetId,p.actorId,c.credentialFingerprint,c.limitNano]);const b=await budget(q,p,c.budgetId);if(b.actor_id!==p.actorId||b.credential_fingerprint!==c.credentialFingerprint||BigInt(b.limit_nano)!==BigInt(c.limitNano))fail('IDEMPOTENCY_CONFLICT');return {budgetId:b.id,currency:b.currency,limitNano:String(b.limit_nano)};});},
  async approve({principal:raw,spec:input}={}){const p=principal(raw),s=specification(input),id=hash({principal:p,spec:s});return transaction(async(q,within,ctx)=>{const b=await budget(q,p,s.budgetId);if(b.credential_fingerprint!==s.credentialFingerprint||reserve(s)>BigInt(b.limit_nano))fail('POLICY_DENIED');await active(q,p,id,s);await source(q,within,p,s,ctx.role,ctx);await q('INSERT INTO generative_approval(organization_id,id,budget_id,actor_id,spec) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[p.organizationId,id,s.budgetId,p.actorId,s]);const saved=await approval(q,p,id);if(hash(saved.s)!==hash(s))fail('STATE_INVALID');return {policyId:id,validUntil:s.validUntil,scope:'EXACT_INPUT',publicationAllowed:false};},{p,admin:true,guard:true,timeoutMs:native?30000:4000});},
  async revoke({principal:raw,policyId}={}){const p=principal(raw);if(!isHash(policyId))fail('INPUT_INVALID');return transaction(async q=>{await role(q,p,true);const {s}=await approval(q,p,policyId);await budget(q,p,s.budgetId);await q('INSERT INTO generative_revocation(organization_id,policy_id,actor_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[p.organizationId,policyId,p.actorId]);return {revoked:true};});},
  async authorizeAndReserve({principal:raw,policyId,binding:input}={}){const p=principal(raw),b=binding(input);if(!isHash(policyId))fail('INPUT_INVALID');return transaction((q,within,ctx)=>admit(q,within,ctx,p,policyId,b),{p,guard:true,timeoutMs:native?30000:4000});},
  // This is an internal worker capability, not a session/user mutation. Settlement
  // must still be recorded after user membership or policy has been revoked.
  async settle({organizationId,outcome:input}={}){if(!isUuid(organizationId))fail('INPUT_INVALID');const o=outcome(input);return transaction(q=>settlement(q,organizationId,o));},
  async executeGeneration({principal:raw,policyId,requestId,apiKey,model,maxOutputTokens=4096,evidence,fetchImpl=fetch,timeoutMs=20000,signal}={}){
   const p=principal(raw);if(!native||typeof resultWriter!=='function')fail('CONFIG_INVALID');if(!isHash(policyId)||!isUuid(requestId)||signal!==undefined&&!(signal instanceof AbortSignal))fail('INPUT_INVALID');if(signal?.aborted)throw new GenerativeError('CANCELLED');
   createOpenAIResponsesTransport({apiKey,model,maxOutputTokens,fetchImpl,timeoutMs,authorizeAndReserve:async()=>{},settle:async()=>false});
   let admitted=null,grant;
   try{grant=await transaction(async(q,within,ctx)=>{const {s}=await approval(q,p,policyId);if(s.model!==model||s.maxOutputTokens!==maxOutputTokens||s.credentialFingerprint!==sha(apiKey))fail('POLICY_DENIED');const b=binding({requestId,endpoint,...Object.fromEntries(bindingKeys.filter(k=>!['requestId','endpoint'].includes(k)).map(k=>[k,s[k]]))});admitted=await admit(q,within,ctx,p,policyId,b,evidence,true);return admitted;},{p,guard:true,timeoutMs:30000,signal});}
   catch(e){if(admitted){try{await repo.settle({organizationId:p.organizationId,outcome:{reservationId:admitted.reservationId,policyId,requestId,inputHash:admitted.binding.inputHash,status:'FAILED',code:signal?.aborted?'CANCELLED':'AUDIT_UNAVAILABLE',attempted:false,providerResponseId:null,usage:null,chargeStatus:'NOT_SENT'}});}catch(recovery){if(recovery?.code!=='NOT_FOUND')throw new GenerativeError('AUDIT_UNAVAILABLE',false);}}if(signal?.aborted)throw new GenerativeError('CANCELLED');throw e;}
   let captured=null,sendAttempted=false;
   try{return await transaction(async(q,within,ctx)=>{const {s}=await approval(q,p,policyId);await budget(q,p,s.budgetId);const started=performance.now(),now=await active(q,p,policyId,s);ctx.constrainSource(grant.validUntil,now,started);
    const j=(await q('SELECT * FROM generative_job WHERE organization_id=$1 AND request_id=$2 FOR UPDATE',[p.organizationId,requestId])).rows[0];if(!j||j.policy_id!==policyId||j.reservation_id!==grant.reservationId||j.binding_hash!==hash(grant.binding)||hash(binding(j.binding))!==j.binding_hash||j.valid_until.toISOString()!==grant.validUntil||(await q('SELECT 1 FROM generative_settlement WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows.length)fail('STATE_INVALID');
    const snap=await source(q,within,p,s,ctx.role,ctx),proof=await verifyGenerationEvidence({principal:p,spec:s,wire:snap.wire,evidence,selection:snap.evidence.selection,query:q}),stored=(await q('SELECT evidence,evidence_hash,count_request_id FROM generative_execution WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows[0];if(!stored||stored.count_request_id!==proof.countRequestId||stored.evidence_hash!==documentHash(proof)||documentHash(stored.evidence)!==stored.evidence_hash)fail('STATE_INVALID');
    const execute=createOpenAIResponsesTransport({apiKey,model,maxOutputTokens,timeoutMs,fetchImpl:(...args)=>{ctx.check();sendAttempted=true;return fetchImpl(...args);},authorizeAndReserve:async b=>{ctx.check();if(hash(binding(b))!==hash(grant.binding))throw new GenerativeError('POLICY_DENIED');return grant;},settle:async raw=>{captured=outcome(raw);return settlement(q,p.organizationId,captured);}});
    const result=await execute({requestId,input:snap.input,signal:signal?AbortSignal.any([signal,ctx.signal]):ctx.signal});ctx.check();return resultWriter({principal:p,result,context:ctx});
   },{p,guard:true,timeoutMs:30000,signal});}catch(e){
    const attempted=sendAttempted||e?.attempted===true,recorded=captured??{reservationId:grant.reservationId,policyId,requestId,inputHash:grant.binding.inputHash,status:'FAILED',code:signal?.aborted?'CANCELLED':attempted?'AUDIT_UNAVAILABLE':'POLICY_DENIED',attempted,providerResponseId:null,usage:null,chargeStatus:attempted?'UNKNOWN':'NOT_SENT'};
    try{await repo.settle({organizationId:p.organizationId,outcome:recorded});}catch{throw new GenerativeError('AUDIT_UNAVAILABLE',recorded.attempted);}if(signal?.aborted)throw new GenerativeError('CANCELLED',recorded.attempted);throw e;
   }
  },
  async getBudget({principal:raw,budgetId}={}){const p=principal(raw);if(!isUuid(budgetId))fail('INPUT_INVALID');return transaction(async q=>{await role(q,p);const b=await budget(q,p,budgetId),totals=(await q(usageSql,[p.organizationId,budgetId])).rows[0],used=BigInt(totals.used);return {budgetId,currency:b.currency,limitNano:String(b.limit_nano),committedOrHeldNano:String(used),availableNano:String(!totals.envelope_overrun&&BigInt(b.limit_nano)>used?BigInt(b.limit_nano)-used:0n),overrun:used>BigInt(b.limit_nano),reservationOverrun:totals.envelope_overrun};});},
  async listJobs({principal:raw,budgetId,afterRequestId=null,limit=20}={}){const p=principal(raw);if(!isUuid(budgetId)||afterRequestId!==null&&!isUuid(afterRequestId)||!int(limit,1,50))fail('INPUT_INVALID');return transaction(async q=>{await role(q,p);await budget(q,p,budgetId);
   const rows=(await q(`SELECT j.*,s.outcome,s.outcome_hash,s.charged_nano,clock_timestamp() AS now FROM generative_job j JOIN generative_approval a ON a.organization_id=j.organization_id AND a.id=j.policy_id LEFT JOIN generative_settlement s ON s.organization_id=j.organization_id AND s.request_id=j.request_id WHERE j.organization_id=$1 AND a.budget_id=$2 AND ($3::uuid IS NULL OR j.request_id>$3::uuid) ORDER BY j.request_id LIMIT $4`,[p.organizationId,budgetId,afterRequestId,limit+1])).rows;
   const items=rows.slice(0,limit).map(j=>{let b,o=null;try{b=binding(j.binding);if(j.outcome!==null)o=outcome(j.outcome);}catch{fail('STATE_INVALID');}if(hash(b)!==j.binding_hash||b.requestId!==j.request_id||o&&(hash(o)!==j.outcome_hash||o.requestId!==j.request_id||o.reservationId!==j.reservation_id||o.policyId!==j.policy_id||o.inputHash!==b.inputHash))fail('STATE_INVALID');
    return {requestId:j.request_id,reservationId:j.reservation_id,policyId:j.policy_id,createdAt:j.created_at.toISOString(),validUntil:j.valid_until.toISOString(),reservedNano:String(j.reserved_nano),chargedNano:j.charged_nano===null?null:String(j.charged_nano),chargeStatus:o?.chargeStatus??'UNKNOWN',status:o?(o.chargeStatus==='UNKNOWN'?'RECONCILIATION_REQUIRED':'SETTLED'):(+j.valid_until<=+j.now?'RECONCILIATION_REQUIRED':'RESERVED_OR_SENT'),code:o?.code??null,canRetry:false};
   });return {items,nextCursor:rows.length>limit?items.at(-1).requestId:null};
  });},
 };return repo;
}
