import {performance} from 'node:perf_hooks';
import {types} from 'node:util';
import {exactData,isHash,isUuid,sha} from '../generative-contract.mjs';
import {documentHash as hash} from '../../domain/document-decision.mjs';
import {prepareGenerativeWire} from '../generative-wire.mjs';
import {verifiedGenerativeResult} from '../providers/openai-responses.mjs';
import {detachGenerativeData,validateStoredGenerativeResult} from '../generative-result.mjs';
import {validateGenerativeJobSpecification as specification,validateGenerativeJobBinding as binding,validateGenerativeJobOutcome as outcome} from './postgres-generative-jobs.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';

const codes=new Set(['INPUT_INVALID','CONFIG_INVALID','DB_UNAVAILABLE','FORBIDDEN','NOT_FOUND','STALE_SOURCE','STATE_INVALID','IDEMPOTENCY_CONFLICT']);
export class GenerativeResultError extends Error{constructor(code){super(codes.has(code)?code:'DB_UNAVAILABLE');this.code=this.message;}}
const fail=code=>{throw new GenerativeResultError(code);};
const exact=(v,keys)=>{try{if(types.isProxy(v))fail('INPUT_INVALID');return exactData(v,keys);}catch{fail('INPUT_INVALID');}};
const principal=raw=>{const p=exact(raw,['organizationId','actorId']);if(!isUuid(p.organizationId)||!isUuid(p.actorId))fail('INPUT_INVALID');return p;};
const ledgerHash=v=>sha(JSON.stringify(v)); // 019 uses canonical property order, not sorted JSON.

// Trusted server capability, no route or browser-controlled reader. Save/get
// independently require current native evidence and Reviewer/Admin membership.
// saveInTransaction is only for the server-owned generation executor, with its
// live transaction and native guard; never deserialize a context from a client.
export function createPostgresGenerativeResultsRepository({pool,sourceReader}={}){
 if(typeof pool?.connect!=='function'||typeof sourceReader?.readEvidence!=='function'||typeof sourceReader.withStableProcessing!=='function')fail('CONFIG_INVALID');
 async function transaction(p,work){
  let client,late=false,closed=false,bad=false,committed=false,released=false,acquireTimer,timer,rejectFailure,sourceDeadline=Infinity,resolveEnded;
  const ended=new Promise(resolve=>resolveEnded=resolve),onEnd=()=>resolveEnded();
  const controller=new AbortController(),deadline=performance.now()+30000,failure=new Promise((_,reject)=>rejectFailure=reject);void failure.catch(()=>{});
  const abort=()=>{bad=true;controller.abort();rejectFailure(new GenerativeResultError('DB_UNAVAILABLE'));};
  const check=()=>{if(closed||bad||performance.now()>=deadline){abort();fail('DB_UNAVAILABLE');}if(performance.now()>=sourceDeadline)fail('STALE_SOURCE');};
  const constrainSource=(validUntil,at,queryStarted)=>{sourceDeadline=Math.min(sourceDeadline,queryStarted+Date.parse(validUntil)-Number(at));check();};
  const within=async fn=>{check();const value=await Promise.race([failure,Promise.resolve().then(()=>{check();return fn();})]);check();return value;};
  timer=setTimeout(abort,30000);const pending=Promise.resolve().then(()=>pool.connect());void pending.then(c=>{if(late)try{c.release(Error('late result acquire'));}catch{}},()=>{});
  try{
   const acquireDeadline=performance.now()+1000;client=await Promise.race([pending,new Promise((_,reject)=>acquireTimer=setTimeout(()=>{late=true;reject(new GenerativeResultError('DB_UNAVAILABLE'));},1000))]);clearTimeout(acquireTimer);client.on('error',abort);client.on('end',onEnd);if(performance.now()>=acquireDeadline)fail('DB_UNAVAILABLE');
   const q=(text,values=[])=>within(()=>client.query({text,values,query_timeout:Math.min(1500,Math.max(1,deadline-performance.now()))}));
   await q('BEGIN');await q("SET LOCAL statement_timeout='1s'");await q("SET LOCAL lock_timeout='700ms'");await q("SET LOCAL idle_in_transaction_session_timeout='31s'");
   const role=(await q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[p.organizationId,p.actorId])).rows[0]?.role;if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
   return await sourceReader.withStableProcessing(async()=>{try{check();const value=await work({q,role,signal:controller.signal,check,constrainSource});check();if((await q('COMMIT')).command!=='COMMIT')fail('DB_UNAVAILABLE');committed=true;return value;}finally{if(!committed){released=true;client.release(Error('discard result transaction under native guard'));await ended;}}},{signal:controller.signal});
  }catch(e){if(!client)late=true;if(e instanceof GenerativeResultError)throw e;fail('DB_UNAVAILABLE');}
  finally{closed=true;controller.abort();clearTimeout(timer);clearTimeout(acquireTimer);if(client){client.removeListener('error',abort);client.removeListener('end',onEnd);if(!released)try{client.release(!committed||bad?Error('discard result transaction'):undefined);}catch{fail('DB_UNAVAILABLE');}}}
 }
 async function ledger(q,p,requestId){
  const j=(await q('SELECT * FROM generative_job WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows[0];if(!j)fail('NOT_FOUND');
  const a=(await q('SELECT * FROM generative_approval WHERE organization_id=$1 AND id=$2',[p.organizationId,j.policy_id])).rows[0],settled=(await q('SELECT * FROM generative_settlement WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows[0];
  let s,b,o;try{s=specification(a?.spec);b=binding(j.binding);o=outcome(settled?.outcome);}catch{fail('STATE_INVALID');}
  if(a.budget_id!==s.budgetId||ledgerHash({principal:{organizationId:a.organization_id,actorId:a.actor_id},spec:s})!==j.policy_id||ledgerHash(b)!==j.binding_hash||ledgerHash(o)!==settled.outcome_hash||b.requestId!==requestId||o.requestId!==requestId||o.reservationId!==j.reservation_id||o.policyId!==j.policy_id||o.inputHash!==b.inputHash||o.status!=='SUCCEEDED'||Object.keys(b).filter(k=>!['requestId','endpoint'].includes(k)).some(k=>b[k]!==s[k])||BigInt(j.reserved_nano)!==BigInt(s.maxInputTokens)*BigInt(s.inputUnitNano)+BigInt(s.maxOutputTokens)*BigInt(s.outputUnitNano)||settled.charged_nano===null||BigInt(settled.charged_nano)!==BigInt(o.usage.inputTokens)*BigInt(s.inputUnitNano)+BigInt(o.usage.outputTokens)*BigInt(s.outputUnitNano))fail('STATE_INVALID');
  return {s,b,o};
 }
 async function current(ctx,p,s){const {q,role,signal,check}=ctx;
  const c=await readCanonicalTenderInTransaction({query:q},{organizationId:p.organizationId,tenderId:s.tenderId,role,lock:true});
  if(c.payloadHash!==s.payloadHash||c.tender.source.revisionId!==s.revisionId||(await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') hit",[s.tenderId])).rows[0]?.hit!==false)fail('STALE_SOURCE');
  let snap,w,evidence;try{
   check();snap=exact(await sourceReader.readEvidence({principal:{...p},target:{tenderId:s.tenderId,revisionId:s.revisionId,payloadHash:s.payloadHash},model:s.model,credentialFingerprint:s.credentialFingerprint,maxOutputTokens:s.maxOutputTokens,query:q,role,signal}),['input','sourceScopeHash','validUntil','evidence']);check();
   w=prepareGenerativeWire(snap.input,{model:s.model,maxOutputTokens:s.maxOutputTokens});evidence=detachGenerativeData(snap.evidence);
  }catch{check();fail('STALE_SOURCE');}
  const queryStarted=performance.now(),at=(await q('SELECT clock_timestamp() AS now')).rows[0]?.now;
  if(!(at instanceof Date)||!Number.isFinite(+at))fail('DB_UNAVAILABLE');
  if(typeof snap.validUntil!=='string'||!Number.isFinite(Date.parse(snap.validUntil))||Date.parse(snap.validUntil)<=+at||snap.sourceScopeHash!==s.sourceScopeHash||['tenderId','revisionId','payloadHash'].some(k=>w.input[k]!==s[k])||w.inputHash!==s.inputHash||w.requestBodyHash!==s.requestBodyHash||w.inputBytes!==s.inputBytes)fail('STALE_SOURCE');
  ctx.constrainSource(snap.validUntil,at,queryStarted);return {input:w.input,evidence};
 }
 function checkedResult(raw,snapshot,b,o){let result;try{result=validateStoredGenerativeResult(raw,snapshot.input,b);}catch{fail('STATE_INVALID');}if(hash(result.audit)!==hash(o))fail('STATE_INVALID');return result;}
 async function view(q,p,row,result,evidence,s){
  const execution=(await q('SELECT count_request_id,evidence,evidence_hash FROM generative_execution WHERE organization_id=$1 AND request_id=$2',[p.organizationId,row.request_id])).rows[0];let proof=null;
  if(execution){try{proof=detachGenerativeData(execution.evidence);}catch{fail('STATE_INVALID');}if(hash(proof)!==execution.evidence_hash||proof.version!==1||proof.sourceScopeHash!==s.sourceScopeHash||proof.countRequestId!==execution.count_request_id)fail('STATE_INVALID');}
  return {requestId:row.request_id,resultHash:row.result_hash,storedAt:row.created_at.toISOString(),sourceCurrentness:'CURRENT_AT_READ',result,evidence,execution:proof};
 }
 async function persist(ctx,p,issued){
  let sealed;try{sealed=verifiedGenerativeResult(issued);}catch{fail('INPUT_INVALID');}const {q}=ctx,{s,b,o}=await ledger(q,p,sealed.requestId);if(hash(b)!==hash(sealed))fail('STATE_INVALID');
  const snapshot=await current(ctx,p,s),result=checkedResult(issued,snapshot,b,o),resultHash=hash(result),evidenceHash=hash(snapshot.evidence);
  await q('INSERT INTO generative_result(organization_id,request_id,actor_id,tender_id,result,result_hash,evidence,evidence_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',[p.organizationId,b.requestId,p.actorId,s.tenderId,result,resultHash,snapshot.evidence,evidenceHash]);
  const row=(await q('SELECT * FROM generative_result WHERE organization_id=$1 AND request_id=$2',[p.organizationId,b.requestId])).rows[0];
  if(!row||row.tender_id!==s.tenderId||row.result_hash!==resultHash||row.evidence_hash!==evidenceHash)fail('IDEMPOTENCY_CONFLICT');
  if(hash(detachGenerativeData(row.result,262144))!==resultHash||hash(detachGenerativeData(row.evidence))!==evidenceHash)fail('STATE_INVALID');return view(q,p,row,result,snapshot.evidence,s);
 }
 return {
  async save({principal:raw,result:issued}={}){
   const p=principal(raw);let sealed;try{sealed=verifiedGenerativeResult(issued);}catch{fail('INPUT_INVALID');}
   return transaction(p,ctx=>persist(ctx,p,issued));
  },
  async saveInTransaction({principal:raw,result,context:ctx}={}){
   const p=principal(raw);if(typeof ctx?.q!=='function'||typeof ctx.check!=='function'||typeof ctx.constrainSource!=='function'||!(ctx.signal instanceof AbortSignal))fail('CONFIG_INVALID');ctx.check();if(ctx.signal.aborted)fail('DB_UNAVAILABLE');
   const role=(await ctx.q('SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true FOR SHARE',[p.organizationId,p.actorId])).rows[0]?.role;if(!role)fail('NOT_FOUND');if(!['Reviewer','Admin'].includes(role)||ctx.role!==role)fail('FORBIDDEN');return persist(ctx,p,result);
  },
  // Expiry/revocation of transfer permission does not erase internal audit
  // history. Retrieval is independently gated by current membership AND source.
  async get({principal:raw,requestId}={}){
   const p=principal(raw);if(!isUuid(requestId))fail('INPUT_INVALID');return transaction(p,async ctx=>{
    const row=(await ctx.q('SELECT * FROM generative_result WHERE organization_id=$1 AND request_id=$2',[p.organizationId,requestId])).rows[0];if(!row)fail('NOT_FOUND');
    const {s,b,o}=await ledger(ctx.q,p,requestId);let storedEvidence,storedResult;try{storedEvidence=detachGenerativeData(row.evidence);storedResult=detachGenerativeData(row.result,262144);}catch{fail('STATE_INVALID');}
    if(row.tender_id!==s.tenderId||!isHash(row.result_hash)||!isHash(row.evidence_hash)||hash(storedResult)!==row.result_hash||hash(storedEvidence)!==row.evidence_hash)fail('STATE_INVALID');
    const snapshot=await current(ctx,p,s);if(hash(snapshot.evidence)!==row.evidence_hash)fail('STALE_SOURCE');return view(ctx.q,p,row,checkedResult(storedResult,snapshot,b,o),storedEvidence,s);
   });
  }
 };
}
