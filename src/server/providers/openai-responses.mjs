import {GenerativeError,genFail,exactData,isHash,isUuid,sha,validateGenerativeOutput,GENERATIVE_PROMPT_VERSION} from '../generative-contract.mjs';
import {prepareGenerativeWire} from '../generative-wire.mjs';
import {performance} from 'node:perf_hooks';
export const OPENAI_RESPONSES_ENDPOINT='https://api.openai.com/v1/responses';
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const clean=e=>e instanceof GenerativeError?e:new GenerativeError('NETWORK_ERROR');
const issued=new WeakMap();
const freeze=v=>{if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const value of Object.values(v))freeze(value);Object.freeze(v);}return v;};
export function verifiedGenerativeResult(result){const binding=issued.get(result);if(!binding)genFail('INPUT_INVALID');return binding;}
async function bounded(work,ms,code,onTimeout=()=>{}){const deadline=performance.now()+ms;let timer,expired=false;const expire=()=>{if(!expired){expired=true;onTimeout();}return new GenerativeError(code);};const check=()=>{if(expired||performance.now()>=deadline)throw expire();};try{const value=await Promise.race([Promise.resolve().then(()=>{check();return work(check);}),new Promise((_,reject)=>timer=setTimeout(()=>reject(expire()),ms))]);check();return value;}catch(e){check();throw e;}finally{clearTimeout(timer);}}

// Low-level transport, intentionally not wired to SESSION. Hooks are trusted
// orchestration contracts, NOT caller-supplied browser callbacks or proof by shape.
// authorizeAndReserve must atomically check human/provider/source policy and an
// unused requestId and durably reserve worst-case cost. settle must persist both
// successes and unknown-charge failures. Missing durable hooks = do not enable.
export function createOpenAIResponsesTransport({apiKey,model,authorizeAndReserve,settle,fetchImpl=fetch,timeoutMs=20000,maxOutputTokens=4096}={}){
 if(typeof apiKey!=='string'||!/^[A-Za-z0-9_-]{16,512}$/.test(apiKey)||/^(?:YOUR|REPLACE|KEY_MISSING)/i.test(apiKey)||typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||typeof authorizeAndReserve!=='function'||typeof settle!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<25||timeoutMs>30000||!Number.isInteger(maxOutputTokens)||maxOutputTokens<256||maxOutputTokens>8192)genFail('CONFIG_INVALID');
 return async function execute({requestId,input:raw,signal}={}){
  if(!isUuid(requestId)||signal!==undefined&&!(signal instanceof AbortSignal))genFail('INPUT_INVALID');if(signal?.aborted)genFail('CANCELLED');
  const {input,inputHash,body,inputBytes,requestBodyHash}=prepareGenerativeWire(raw,{model,maxOutputTokens});
  if(body.includes(apiKey))genFail('INPUT_UNSAFE');
  const binding={requestId,inputHash,model,promptVersion:GENERATIVE_PROMPT_VERSION,endpoint:OPENAI_RESPONSES_ENDPOINT,credentialFingerprint:sha(apiKey),requestBodyHash,inputBytes,maxOutputTokens};
  let grant;try{grant=await bounded(()=>authorizeAndReserve({...binding}),5000,'AUTHORIZATION_UNAVAILABLE');}catch(e){throw e instanceof GenerativeError?e:new GenerativeError('POLICY_DENIED');}
  grant=exactData(grant,['reservationId','policyId','binding','validUntil','dataControlsAcknowledged'],'RESERVATION_INVALID');
  const bound=exactData(grant.binding,Object.keys(binding),'RESERVATION_INVALID');if(!isUuid(grant.reservationId)||!isHash(grant.policyId)||!instant(grant.validUntil)||Date.parse(grant.validUntil)<=Date.now()||grant.dataControlsAcknowledged!==true||JSON.stringify(bound)!==JSON.stringify(binding))genFail('RESERVATION_INVALID');
  const controller=new AbortController();let response,reader,attempted=false,result,error=null,usage=null,responseId=null;
  const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
  try{
   if(signal?.aborted)genFail('CANCELLED');
   const network=async checkDeadline=>{
    if(controller.signal.aborted)genFail(signal?.aborted?'CANCELLED':'TIMEOUT');
    if(Date.parse(grant.validUntil)<=Date.now())genFail('POLICY_DENIED');checkDeadline();
    attempted=true;response=await fetchImpl(OPENAI_RESPONSES_ENDPOINT,{method:'POST',redirect:'error',signal:controller.signal,headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json',accept:'application/json'},body});
    if(controller.signal.aborted){if(response?.body)void response.body.cancel().catch(()=>{});genFail(signal?.aborted?'CANCELLED':'TIMEOUT');}
    checkDeadline();
    if(!response?.ok)genFail('HTTP_ERROR');
    if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??''))genFail('OUTPUT_INVALID');
    if(Number(response.headers.get('content-length'))>262144)genFail('RESPONSE_TOO_LARGE');
    if(!response.body?.getReader)genFail('OUTPUT_INVALID');reader=response.body.getReader();const chunks=[];let size=0;
    while(true){const part=await reader.read();if(controller.signal.aborted)genFail(signal?.aborted?'CANCELLED':'TIMEOUT');checkDeadline();if(part.done)break;size+=part.value.byteLength;if(size>262144)genFail('RESPONSE_TOO_LARGE');chunks.push(part.value);}
    let data;try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{genFail('OUTPUT_INVALID');}
    const u=data?.usage;if(u&&Number.isSafeInteger(u.input_tokens)&&u.input_tokens>=0&&Number.isSafeInteger(u.output_tokens)&&u.output_tokens>=0&&Number.isSafeInteger(u.total_tokens)&&u.total_tokens===u.input_tokens+u.output_tokens)usage={inputTokens:u.input_tokens,outputTokens:u.output_tokens,totalTokens:u.total_tokens};
    // Numeric usage is safe to retain even when text/metadata is contaminated.
    // Do not retain any provider identifier until the whole response passes the key-echo check.
    if(JSON.stringify(data).includes(apiKey))genFail('OUTPUT_UNSAFE');
    if(typeof data?.id==='string'&&/^resp_[A-Za-z0-9_-]{1,190}$/.test(data.id))responseId=data.id;
    if(data?.status!=='completed')genFail('INCOMPLETE');if(data.model!==model)genFail('MODEL_MISMATCH');if(data.store!==false||!responseId||!usage||usage.outputTokens>maxOutputTokens)genFail('OUTPUT_INVALID');
    if(!Array.isArray(data.output)||data.output.length>16)genFail('OUTPUT_INVALID');let text;
    for(const o of data.output){if(o?.type==='reasoning')continue;if(o?.type!=='message')genFail('TOOL_OUTPUT_REJECTED');if(o.role!=='assistant'||o.status!=='completed'||!Array.isArray(o.content))genFail('OUTPUT_INVALID');
     for(const c of o.content){if(c?.type==='refusal')genFail('REFUSED');if(c?.type!=='output_text'||text!==undefined||typeof c.text!=='string')genFail('OUTPUT_INVALID');text=c.text;}
    }
    let parsed;try{parsed=JSON.parse(text);}catch{genFail('OUTPUT_INVALID');}
    return {schemaVersion:1,tenderId:input.tenderId,revisionId:input.revisionId,payloadHash:input.payloadHash,inputHash,status:'REVIEW_REQUIRED',method:'GENERATIVE',provider:'OPENAI_RESPONSES',modelVersion:data.model,promptVersion:GENERATIVE_PROMPT_VERSION,generatedAt:new Date().toISOString(),semanticValidation:'NOT_RUN',publicationAllowed:false,analysisReady:false,externalTransfer:true,toolUse:false,analyses:validateGenerativeOutput(parsed,input)};
   };result=await bounded(check=>{const interrupted=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(new GenerativeError(signal?.aborted?'CANCELLED':'TIMEOUT')),{once:true}));return Promise.race([network(check),interrupted]);},Math.min(timeoutMs,Math.max(1,Date.parse(grant.validUntil)-Date.now())),'TIMEOUT',abort);
  }catch(e){error=signal?.aborted?new GenerativeError('CANCELLED'):clean(e);}
  finally{abort();signal?.removeEventListener('abort',abort);if(reader)void reader.cancel().catch(()=>{});else if(response?.body)void response.body.cancel().catch(()=>{});}
  const outcome={reservationId:grant.reservationId,policyId:grant.policyId,requestId,inputHash,status:error?'FAILED':'SUCCEEDED',code:error?.code??null,attempted,providerResponseId:responseId,usage,chargeStatus:usage?'USAGE_REPORTED':attempted?'UNKNOWN':'NOT_SENT'};
  try{const ack=await bounded(()=>settle(structuredClone(outcome)),5000,'AUDIT_UNAVAILABLE');if(ack!==true)genFail('AUDIT_UNAVAILABLE');}catch{throw new GenerativeError('AUDIT_UNAVAILABLE',attempted);}
  if(error)throw new GenerativeError(error.code,attempted);if(signal?.aborted)throw new GenerativeError('CANCELLED',attempted);if(Date.parse(grant.validUntil)<=Date.now())throw new GenerativeError('POLICY_DENIED',attempted);
  const output=freeze({...result,audit:outcome});issued.set(output,freeze({...binding}));return output;
 };
}
