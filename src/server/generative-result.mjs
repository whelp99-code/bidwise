import {types} from 'node:util';
import {exactData,genFail,validateGenerativeInput,validateGenerativeOutput,GENERATIVE_PROMPT_VERSION} from './generative-contract.mjs';
import {validateGenerativeJobOutcome} from './db/postgres-generative-jobs.mjs';
import {documentHash} from '../domain/document-decision.mjs';

// Private review artifacts only. Never accept executable object properties or
// unbounded JSON before hashing/storing a server-supplied or database document.
export function detachGenerativeData(raw,maxBytes=1048576){
 let nodes=0,bytes=0;const seen=new Set();
 const walk=(v,depth=0)=>{
  if(++nodes>30000||depth>16)genFail('OUTPUT_INVALID');
  if(v===null||typeof v==='boolean')return v;
  if(typeof v==='number'){if(!Number.isFinite(v))genFail('OUTPUT_INVALID');return v;}
  if(typeof v==='string'){bytes+=Buffer.byteLength(v);if(bytes>maxBytes||!v.isWellFormed())genFail('OUTPUT_INVALID');return v;}
  if(!v||typeof v!=='object'||types.isProxy(v)||seen.has(v))genFail('OUTPUT_INVALID');
  seen.add(v);const array=Array.isArray(v);if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))genFail('OUTPUT_INVALID');
  const ds=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(ds);if(keys.length>30000||array&&keys.length!==v.length+1)genFail('OUTPUT_INVALID');
  const result=array?[]:{};
  for(const key of keys){if(array&&key==='length')continue;const d=ds[key];if(typeof key!=='string'||!d.enumerable||!Object.hasOwn(d,'value')||array&&(!/^(0|[1-9][0-9]*)$/.test(key)||!Number.isSafeInteger(Number(key))||Number(key)>=v.length))genFail('OUTPUT_INVALID');bytes+=Buffer.byteLength(key);if(bytes>maxBytes)genFail('OUTPUT_INVALID');Object.defineProperty(result,key,{value:walk(d.value,depth+1),enumerable:true,writable:true,configurable:true});}
  seen.delete(v);return result;
 };
 const value=walk(raw);if(Buffer.byteLength(JSON.stringify(value))>maxBytes)genFail('OUTPUT_INVALID');return value;
}
const exact=(v,keys)=>exactData(v,keys,'OUTPUT_INVALID');
const keys=['schemaVersion','tenderId','revisionId','payloadHash','inputHash','status','method','provider','modelVersion','promptVersion','generatedAt','semanticValidation','publicationAllowed','analysisReady','externalTransfer','toolUse','analyses','audit'];
export function validateStoredGenerativeResult(raw,input,binding){
 const r=exact(detachGenerativeData(raw,262144),keys),verified=validateGenerativeInput(input);
 if(r.schemaVersion!==1||['tenderId','revisionId','payloadHash'].some(k=>r[k]!==verified.input[k])||r.inputHash!==verified.inputHash||r.inputHash!==binding.inputHash||r.modelVersion!==binding.model||r.promptVersion!==GENERATIVE_PROMPT_VERSION||r.promptVersion!==binding.promptVersion||r.status!=='REVIEW_REQUIRED'||r.method!=='GENERATIVE'||r.provider!=='OPENAI_RESPONSES'||r.semanticValidation!=='NOT_RUN'||r.publicationAllowed!==false||r.analysisReady!==false||r.externalTransfer!==true||r.toolUse!==false||typeof r.generatedAt!=='string'||!Number.isFinite(Date.parse(r.generatedAt))||new Date(r.generatedAt).toISOString()!==r.generatedAt)genFail('OUTPUT_INVALID');
 if(!Array.isArray(r.analyses)||r.analyses.length!==5)genFail('OUTPUT_INVALID');
 const analyses=r.analyses.map(raw=>{const a=exact(raw,['analysisType','items']);if(!Array.isArray(a.items)||a.items.length>16)genFail('OUTPUT_INVALID');return {...a,items:a.items.map(raw=>{const i=exact(raw,['status','value','confidence','reason','citations']);if(!Array.isArray(i.citations)||i.citations.length>4)genFail('OUTPUT_INVALID');return {...i,citations:i.citations.map(raw=>{const c=exact(raw,['sourceId','start','end','quote','quoteHash','offsetUnit']);return {sourceId:c.sourceId,start:c.start,end:c.end,quote:c.quote};})};})};});
 const checked=validateGenerativeOutput({analyses},verified.input);if(documentHash(checked)!==documentHash(r.analyses))genFail('OUTPUT_INVALID');
 let audit;try{audit=validateGenerativeJobOutcome(r.audit);}catch{genFail('OUTPUT_INVALID');}
 if(audit.status!=='SUCCEEDED'||audit.requestId!==binding.requestId||audit.inputHash!==binding.inputHash||audit.usage.outputTokens>binding.maxOutputTokens)genFail('OUTPUT_INVALID');
 return {...r,analyses:checked,audit};
}
