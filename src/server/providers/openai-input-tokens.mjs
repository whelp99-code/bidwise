import {types} from 'node:util';
import {performance} from 'node:perf_hooks';
import {GenerativeError,genFail,exactData,isHash,isUuid,sha} from '../generative-contract.mjs';
import {prepareGenerativeWire,OPENAI_INPUT_TOKENS_ENDPOINT} from '../generative-wire.mjs';
import {documentHash} from '../../domain/document-decision.mjs';
const issued=new WeakSet(),instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys,code)=>{if(types.isProxy(v))genFail(code);return exactData(v,keys,code);};
async function bounded(work,ms,code,onTimeout=()=>{}){
 const deadline=performance.now()+ms;let timer,expired=false;
 const expire=()=>{if(!expired){expired=true;onTimeout();}return new GenerativeError(code);};
 const check=()=>{if(expired||performance.now()>=deadline)throw expire();};
 try{const value=await Promise.race([Promise.resolve().then(()=>{check();return work(check);}),new Promise((_,reject)=>timer=setTimeout(()=>reject(expire()),ms))]);check();return value;}
 catch(e){check();throw e;}finally{clearTimeout(timer);}
}

// Server-only capability. The two hooks MUST be durable trusted implementations:
// authorizeDisclosure checks current role/source, human disclosure consent, data
// controls and count-call billing policy, and atomically consumes requestId.
// auditCount records metadata even for unknown-charge failures. Neither hook may
// be supplied by HTTP clients. Local replay protection is not durable authority.
export function createOpenAIInputTokenCounter({apiKey,model,maxOutputTokens=4096,authorizeDisclosure,auditCount,fetchImpl=fetch,timeoutMs=20000}={}){
 if(typeof apiKey!=='string'||!/^[A-Za-z0-9_-]{16,512}$/.test(apiKey)||/^(YOUR|REPLACE|KEY_MISSING)/i.test(apiKey)||typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||!Number.isInteger(maxOutputTokens)||maxOutputTokens<256||maxOutputTokens>8192||typeof authorizeDisclosure!=='function'||typeof auditCount!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<25||timeoutMs>30000)genFail('CONFIG_INVALID');
 const consumed=new Set();
 return async function count({requestId,input,sourceScopeHash,signal}={}){
  if(!isUuid(requestId)||!isHash(sourceScopeHash)||signal!==undefined&&!(signal instanceof AbortSignal))genFail('INPUT_INVALID');if(signal?.aborted)genFail('CANCELLED');
  const wire=prepareGenerativeWire(input,{model,maxOutputTokens});if(wire.body.includes(apiKey)||wire.tokenCountBody.includes(apiKey))genFail('INPUT_UNSAFE');
  if(consumed.has(requestId)||consumed.size>=10000)genFail('POLICY_DENIED');consumed.add(requestId);
  const binding=Object.freeze({purpose:'INPUT_TOKEN_COUNT',requestId,sourceScopeHash,inputHash:wire.inputHash,model,promptVersion:wire.promptVersion,endpoint:OPENAI_INPUT_TOKENS_ENDPOINT,credentialFingerprint:sha(apiKey),requestBodyHash:wire.requestBodyHash,tokenCountBodyHash:wire.tokenCountBodyHash,inputBytes:Buffer.byteLength(wire.tokenCountBody),maxOutputTokens});
  let last=Date.now();const now=()=>{const at=Date.now();if(at<last)genFail('POLICY_DENIED');last=at;return at;};
  let grant;try{grant=await bounded(()=>authorizeDisclosure(structuredClone(binding)),5000,'AUTHORIZATION_UNAVAILABLE');}catch(e){throw e instanceof GenerativeError?e:new GenerativeError('POLICY_DENIED');}
  grant=exact(grant,['operationId','policyId','binding','validUntil','sourceValidUntil','dataControlsAcknowledged','countChargeAcknowledged'],'RESERVATION_INVALID');
  const bound=exact(grant.binding,Object.keys(binding),'RESERVATION_INVALID');if(!isUuid(grant.operationId)||!isHash(grant.policyId)||JSON.stringify(bound)!==JSON.stringify(binding)||!instant(grant.validUntil)||!instant(grant.sourceValidUntil)||grant.dataControlsAcknowledged!==true||grant.countChargeAcknowledged!==true)genFail('RESERVATION_INVALID');
  const until=Math.min(Date.parse(grant.validUntil),Date.parse(grant.sourceValidUntil));
  const controller=new AbortController(),abort=()=>controller.abort();let attempted=false,response,reader,tokens=null,responseHash=null,measuredAt=null,error=null;
  signal?.addEventListener('abort',abort,{once:true});
  try{
   if(signal?.aborted)genFail('CANCELLED');if(until<=now())genFail('POLICY_DENIED');
   const network=async checkDeadline=>{
    if(controller.signal.aborted)genFail(signal?.aborted?'CANCELLED':'TIMEOUT');if(until<=now())genFail('POLICY_DENIED');attempted=true;
    response=await fetchImpl(OPENAI_INPUT_TOKENS_ENDPOINT,{method:'POST',redirect:'error',signal:controller.signal,headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json',accept:'application/json'},body:wire.tokenCountBody});
    if(controller.signal.aborted){if(response?.body)void response.body.cancel().catch(()=>{});genFail(signal?.aborted?'CANCELLED':'TIMEOUT');}
    checkDeadline();
    if(!response?.ok)genFail('HTTP_ERROR');if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??''))genFail('OUTPUT_INVALID');if(Number(response.headers.get('content-length'))>4096)genFail('RESPONSE_TOO_LARGE');if(!response.body?.getReader)genFail('OUTPUT_INVALID');reader=response.body.getReader();const chunks=[];let size=0;
    while(true){const part=await reader.read();if(controller.signal.aborted)genFail(signal?.aborted?'CANCELLED':'TIMEOUT');checkDeadline();if(part.done)break;size+=part.value.byteLength;if(size>4096)genFail('RESPONSE_TOO_LARGE');chunks.push(part.value);}
    let text,data;try{text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));data=JSON.parse(text);}catch{genFail('OUTPUT_INVALID');}
    if(text.includes(apiKey))genFail('OUTPUT_UNSAFE');const value=exact(data,['object','input_tokens'],'OUTPUT_INVALID');
    if(value.object!=='response.input_tokens'||!Number.isSafeInteger(value.input_tokens)||value.input_tokens<1||value.input_tokens>8388608)genFail('OUTPUT_INVALID');if(until<=now())genFail('POLICY_DENIED');
    checkDeadline();tokens=value.input_tokens;responseHash=sha(text);measuredAt=new Date(last).toISOString();
   };
   await bounded(check=>{
    const interrupted=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(new GenerativeError(signal?.aborted?'CANCELLED':'TIMEOUT')),{once:true}));
    return Promise.race([network(check),interrupted]);
   },Math.min(timeoutMs,Math.max(1,until-now())),'TIMEOUT',abort);
  }catch(e){tokens=null;responseHash=null;measuredAt=null;error=signal?.aborted?new GenerativeError('CANCELLED'):e instanceof GenerativeError?e:new GenerativeError('NETWORK_ERROR');}
  finally{abort();signal?.removeEventListener('abort',abort);if(reader)void reader.cancel().catch(()=>{});else if(response?.body)void response.body.cancel().catch(()=>{});}
  // inputTokens is a measurement of a prospective GENERATION, not count-call
  // billed usage. A successful count response does not establish a zero charge.
  const outcome=Object.freeze({operationId:grant.operationId,policyId:grant.policyId,requestId,bindingHash:documentHash(binding),status:error?'FAILED':'SUCCEEDED',code:error?.code??null,attempted,inputTokens:tokens,responseHash,chargeStatus:attempted?'UNKNOWN':'NOT_SENT'});
  try{if(await bounded(()=>auditCount(structuredClone(outcome)),5000,'AUDIT_UNAVAILABLE')!==true)genFail('AUDIT_UNAVAILABLE');}catch{throw new GenerativeError('AUDIT_UNAVAILABLE',attempted);}
  if(error)throw new GenerativeError(error.code,attempted);if(signal?.aborted)throw new GenerativeError('CANCELLED',attempted);try{if(until<=now())genFail('POLICY_DENIED');}catch{throw new GenerativeError('POLICY_DENIED',attempted);}
  const validUntil=new Date(Math.min(until,Date.parse(measuredAt)+300000)).toISOString(),receipt=Object.freeze({method:'OPENAI_INPUT_TOKENS',model,credentialFingerprint:binding.credentialFingerprint,requestBodyHash:wire.requestBodyHash,tokenCountBodyHash:wire.tokenCountBodyHash,inputTokens:tokens,measuredAt,validUntil,evidenceHash:documentHash({binding,operationId:grant.operationId,policyId:grant.policyId,responseHash,measuredAt,validUntil})});
  const result=Object.freeze({status:'COUNTED',receipt,audit:outcome,scope:'EXACT_WIRE_INPUT_COUNT',modelBinding:'REQUEST_ONLY',generationPerformed:false,executionAllowed:false,externalTransfer:attempted});issued.add(result);return result;
 };
}
// Same-process provenance only; clones/JSON are not authenticated receipts.
export function verifiedTokenCountReceipt(result){if(!issued.has(result))genFail('INPUT_INVALID');return result.receipt;}
