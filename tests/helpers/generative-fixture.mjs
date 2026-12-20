import {randomUUID} from 'node:crypto';
import {sha,GENERATIVE_TYPES} from '../../src/server/generative-contract.mjs';
export const model='synthetic-model-v1',apiKey='synthetic-key-never-real-12345';
export function generativeInput(texts=['사업 개요는 영상 장비 유지보수입니다.','제안서 제출은 필요하지 않습니다.','계약 기간은 원문을 확인하세요.']){return {tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),payloadHash:'c'.repeat(64),sources:texts.map((text,i)=>({id:sha('synthetic-'+i+text),text,quoteHash:sha(text)}))};}
export const unknown=()=>({status:'UNKNOWN',value:null,confidence:'UNKNOWN',reason:'NO_VERIFIED_SOURCE',citations:[]});
export function generativeOutput(input=generativeInput()){
 const result={analyses:GENERATIVE_TYPES.map(analysisType=>({analysisType,items:[unknown()]}))},s=input.sources[0];result.analyses[0].items=[{status:'DRAFT',value:'영상 장비 유지보수 사업입니다.',confidence:'LOW',reason:null,citations:[{sourceId:s.id,start:0,end:s.text.length,quote:s.text}]}];return result;
}
export const envelope=(input=generativeInput())=>({id:'resp_synthetic',status:'completed',model,store:false,usage:{input_tokens:100,output_tokens:80,total_tokens:180},output:[{type:'reasoning',summary:[]},{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify(generativeOutput(input))}]}]});
export function transportFixture(extra={}){
 const calls=[],settled=[],reserved=[];return {calls,settled,reserved,request:{requestId:randomUUID(),input:generativeInput()},options:{apiKey,model,timeoutMs:1000,authorizeAndReserve:async binding=>{reserved.push(binding);return {reservationId:randomUUID(),policyId:'d'.repeat(64),binding,validUntil:new Date(Date.now()+60000).toISOString(),dataControlsAcknowledged:true};},settle:async outcome=>{settled.push(outcome);return true;},fetchImpl:async(url,options)=>{calls.push({url,options});return Response.json(envelope());},...extra}};
}
