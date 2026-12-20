import {types} from 'node:util';import {setImmediate as yieldNow} from 'node:timers/promises';
import {summarizeGenerativeBatchPlan} from './generative-batch-plan.mjs';
import {prepareGenerativeWire,OPENAI_INPUT_TOKENS_ENDPOINT} from './generative-wire.mjs';
import {GENERATIVE_PROMPT_VERSION,isHash,sha} from './generative-contract.mjs';
import {documentHash} from '../domain/document-decision.mjs';

export const GENERATIVE_WIRE_PLAN_POLICY='generative-wire-plan-v1';
const flags={analysisReady:false,publicationAllowed:false,externalAITransfer:false,executionAllowed:false,authorizationStatus:'NOT_CHECKED',evidenceStatus:'STRUCTURALLY_MATCHED_NOT_AUTHENTICATED'};
const codes=new Set(['INPUT_INVALID','SOURCE_INVALID','EVIDENCE_INVALID','RESOURCE_LIMIT','CANCELLED']);
export class GenerativeWirePlanError extends Error{constructor(code){super(codes.has(code)?code:'INPUT_INVALID');this.code=this.message;}}
const fail=code=>{throw new GenerativeWirePlanError(code);};
const int=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys)=>{if(!v||Object.getPrototypeOf(v)!==Object.prototype||Object.keys(v).sort().join(',')!==[...keys].sort().join(','))fail('INPUT_INVALID');return v;};
function freeze(v){if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
// Configuration is trusted server data, but getters/proxies must not execute and
// evidence copies must stay bounded. No paths, provider keys or callback accepted.
function detach(raw){let nodes=0,bytes=0;const seen=new Set();function copy(v,depth=0){if(++nodes>40000||depth>8)fail('RESOURCE_LIMIT');if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return v;if(typeof v==='string'){bytes+=Buffer.byteLength(v);if(v.length>512||bytes>2097152)fail('RESOURCE_LIMIT');return v;}
 if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v))fail('INPUT_INVALID');const array=Array.isArray(v);if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))fail('INPUT_INVALID');const d=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(d);if(keys.some(k=>typeof k!=='string')||array&&(!int(v.length,2048)||keys.length!==v.length+1))fail('INPUT_INVALID');seen.add(v);const out=array?[]:{};
 for(const k of array?Array.from({length:v.length},(_,i)=>String(i)):keys){if(k==='__proto__'||k.length>100||!d[k]?.enumerable||!Object.hasOwn(d[k],'value'))fail('INPUT_INVALID');out[k]=copy(d[k].value,depth+1);}seen.delete(v);return out;}return copy(raw);}
const issued=new WeakSet();

// Exact wire bodies and conditional cost arithmetic only. Token receipts/rates
// must later be authenticated and approved by the orchestrator. This function
// never calls a provider, reserves a budget, creates an approval, or executes.
export async function buildGenerativeWirePlan(batchPlan,raw,{clock=()=>new Date(),signal}={}){
 if(typeof clock!=='function'||signal!==undefined&&!(signal instanceof AbortSignal))fail('INPUT_INVALID');let last=-Infinity;const deadline=performance.now()+15000;
 const tick=()=>{if(signal?.aborted)fail('CANCELLED');if(performance.now()>deadline)fail('RESOURCE_LIMIT');const now=clock();if(!(now instanceof Date)||!Number.isFinite(+now)||+now<last)fail('SOURCE_INVALID');last=+now;return now;};const start=tick();
 let parent;try{parent=summarizeGenerativeBatchPlan(batchPlan);}catch{fail('SOURCE_INVALID');}
 const detached=detach(raw);if(detached&&Object.getPrototypeOf(detached)===Object.prototype&&!Object.hasOwn(detached,'maxSourcesPerRequest'))detached.maxSourcesPerRequest=128;
 const config=exact(detached,['model','credentialFingerprint','maxOutputTokens','maxSourcesPerRequest','limits','rates','tokenReceipts']);
 const {model,credentialFingerprint,maxOutputTokens,limits,rates,tokenReceipts}=config;
 if(typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||!isHash(credentialFingerprint)||!int(maxOutputTokens,8192)||maxOutputTokens<256||!int(config.maxSourcesPerRequest,128)||!config.maxSourcesPerRequest||!Array.isArray(tokenReceipts))fail('INPUT_INVALID');
 for(const [value,keys] of [[limits,['model','contextTokens','maxOutputTokens','evidenceHash','validUntil']],[rates,['model','credentialFingerprint','currency','inputUnitNano','outputUnitNano','evidenceHash','validUntil']]])if(value!==null){exact(value,keys);if(value.model!==model||!isHash(value.evidenceHash)||!instant(value.validUntil))fail('EVIDENCE_INVALID');}
 if(limits&&(!int(limits.contextTokens,8388608)||limits.contextTokens<1||!int(limits.maxOutputTokens,8388608)||limits.maxOutputTokens<1))fail('EVIDENCE_INVALID');
 if(rates&&(rates.credentialFingerprint!==credentialFingerprint||rates.currency!=='USD_NANO'||!int(rates.inputUnitNano,1000000000)||!rates.inputUnitNano||!int(rates.outputUnitNano,1000000000)||!rates.outputUnitNano))fail('EVIDENCE_INVALID');
 const receipts=new Map();for(const r of tokenReceipts){exact(r,['method','model','credentialFingerprint','requestBodyHash','tokenCountBodyHash','inputTokens','measuredAt','validUntil','evidenceHash']);if(r.method!=='OPENAI_INPUT_TOKENS'||r.model!==model||r.credentialFingerprint!==credentialFingerprint||![r.requestBodyHash,r.tokenCountBodyHash,r.evidenceHash].every(isHash)||!int(r.inputTokens,8388608)||r.inputTokens<1||!instant(r.measuredAt)||!instant(r.validUntil)||Date.parse(r.measuredAt)>+start||Date.parse(r.validUntil)<=Date.parse(r.measuredAt)||receipts.has(r.requestBodyHash))fail('EVIDENCE_INVALID');receipts.set(r.requestBodyHash,r);}
 const blockers=[],batches=[];const hold=(index,reason)=>blockers.push({index,reason});let expires=parent.validUntil?Date.parse(parent.validUntil):+start;
 if(parent.status!=='PLANNED')return finish('BLOCKED',null);
 if(expires<=last){hold(null,'SOURCE_EXPIRED');return finish('BLOCKED',null);}
 if(limits===null)hold(null,'MODEL_LIMITS_UNKNOWN');else if(Date.parse(limits.validUntil)<=last)hold(null,'MODEL_LIMITS_EXPIRED');else expires=Math.min(expires,Date.parse(limits.validUntil));
 if(rates===null)hold(null,'RATES_UNKNOWN');else if(Date.parse(rates.validUntil)<=last)hold(null,'RATES_EXPIRED');else expires=Math.min(expires,Date.parse(rates.validUntil));
 if(limits&&maxOutputTokens>limits.maxOutputTokens)hold(null,'OUTPUT_LIMIT_EXCEEDED');
 let bytes=0;const usedReceipts=new Set();
 for(const original of batchPlan.batches){
  // Split only on complete source boundaries if nested JSON expansion exceeds
  // transport bytes. Never truncate quotes, drop sources, or change source IDs.
  // A smaller server-chosen limit supports recounting after context overflow.
  // Old measurements then fail exact body binding; none are silently reused.
  const queue=[];for(let i=0;i<original.input.sources.length;i+=config.maxSourcesPerRequest)queue.push(original.input.sources.slice(i,i+config.maxSourcesPerRequest));while(queue.length){tick();const sources=queue.shift();let wire;
   try{wire=prepareGenerativeWire({...original.input,sources},{model,maxOutputTokens});}catch(e){if(e.code!=='INPUT_INVALID'||sources.length===1)fail('SOURCE_INVALID');const n=Math.ceil(sources.length/2);queue.unshift(sources.slice(0,n),sources.slice(n));continue;}
   bytes+=wire.inputBytes+Buffer.byteLength(wire.tokenCountBody);if(bytes>67108864||batches.length>=2048)fail('RESOURCE_LIMIT');
   const index=batches.length,sourceScopeHash=documentHash({policyVersion:GENERATIVE_WIRE_PLAN_POLICY,parentPlanHash:parent.planHash,parentSourceScopeHash:original.sourceScopeHash,index,inputHash:wire.inputHash}),r=receipts.get(wire.requestBodyHash);
   let tokens=null,cost=null;if(!r)hold(index,'TOKEN_COUNT_UNKNOWN');else{usedReceipts.add(r.requestBodyHash);if(r.tokenCountBodyHash!==wire.tokenCountBodyHash)fail('EVIDENCE_INVALID');if(Date.parse(r.validUntil)<=last)hold(index,'TOKEN_COUNT_EXPIRED');else{expires=Math.min(expires,Date.parse(r.validUntil));tokens=r.inputTokens;}}
   if(tokens!==null){if(tokens>262144)hold(index,'LEDGER_INPUT_LIMIT_EXCEEDED');if(limits&&tokens+maxOutputTokens>limits.contextTokens)hold(index,'MODEL_CONTEXT_EXCEEDED');if(rates&&Date.parse(rates.validUntil)>last){cost=BigInt(tokens)*BigInt(rates.inputUnitNano)+BigInt(maxOutputTokens)*BigInt(rates.outputUnitNano);if(cost>BigInt(Number.MAX_SAFE_INTEGER))hold(index,'LEDGER_COST_LIMIT_EXCEEDED');}}
   batches.push({index,parentBatchIndex:original.index,sourceScopeHash,...wire,tokenCountEndpoint:OPENAI_INPUT_TOKENS_ENDPOINT,inputTokens:tokens,tokenEvidenceHash:r?.evidenceHash??null,maximumOutputTokens:maxOutputTokens,conditionalCostNano:cost===null?null:String(cost)});
   if(batches.length%8===0){await yieldNow();tick();}
  }
 }
 if(usedReceipts.size!==receipts.size)fail('EVIDENCE_INVALID');
 if(batches.flatMap(b=>b.input.sources).length!==parent.coverage.sourceCount)fail('SOURCE_INVALID');
 tick();if(last>=expires){hold(null,'EVIDENCE_OR_SOURCE_EXPIRED');return finish('BLOCKED',null);}
 const total=batches.every(b=>b.conditionalCostNano!==null)?batches.reduce((sum,b)=>sum+BigInt(b.conditionalCostNano),0n):null;if(total!==null&&total>BigInt(Number.MAX_SAFE_INTEGER))hold(null,'LEDGER_COST_LIMIT_EXCEEDED');
 return finish(blockers.length?'NEEDS_EVIDENCE':'COSTED',blockers.length?null:String(total));
 function finish(status,totalConditionalCostNano){
  // Source expiry never leaves private wire payloads in a returned result.
  if(status==='BLOCKED'){batches.length=0;if(!blockers.length)hold(null,'SOURCE_NOT_READY');}
  const manifest={schemaVersion:1,policyVersion:GENERATIVE_WIRE_PLAN_POLICY,parentPlanHash:parent.planHash,status,model,credentialFingerprint,promptVersion:GENERATIVE_PROMPT_VERSION,maxOutputTokens,createdAt:start.toISOString(),validUntil:new Date(expires).toISOString(),configHash:documentHash(config),limitsEvidenceHash:limits?.evidenceHash??null,rateEvidenceHash:rates?.evidenceHash??null,coverage:{sourceCount:status==='BLOCKED'?0:parent.coverage.sourceCount,batchCount:batches.length,requestBytes:batches.reduce((n,b)=>n+b.inputBytes,0)},batches:batches.map(b=>({index:b.index,parentBatchIndex:b.parentBatchIndex,sourceScopeHash:b.sourceScopeHash,inputHash:b.inputHash,requestBodyHash:b.requestBodyHash,inputBytes:b.inputBytes,tokenCountBodyHash:b.tokenCountBodyHash,inputTokens:b.inputTokens,tokenEvidenceHash:b.tokenEvidenceHash,maximumOutputTokens:b.maximumOutputTokens,conditionalCostNano:b.conditionalCostNano})),blockers,totalConditionalCostNano,costBasis:'SUPPLIED_RATES_MEASURED_INPUT_MAX_OUTPUT',...flags};
  const plan=freeze({manifest,wirePlanHash:documentHash(manifest),batches,...flags});issued.add(plan);return plan;
 }
}
export function summarizeGenerativeWirePlan(plan){if(!issued.has(plan))fail('INPUT_INVALID');const m=plan.manifest;return freeze({schemaVersion:1,policyVersion:GENERATIVE_WIRE_PLAN_POLICY,status:m.status,wirePlanHash:plan.wirePlanHash,parentPlanHash:m.parentPlanHash,coverage:m.coverage,validUntil:m.validUntil,totalConditionalCostNano:m.totalConditionalCostNano,blockers:m.blockers,costBasis:m.costBasis,...flags});}
