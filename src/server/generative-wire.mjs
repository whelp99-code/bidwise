import {genFail,validateGenerativeInput,generativeRequestBody,sha,GENERATIVE_PROMPT_VERSION} from './generative-contract.mjs';

export const GENERATIVE_WIRE_MAX_BYTES=131072;
export const OPENAI_INPUT_TOKENS_ENDPOINT='https://api.openai.com/v1/responses/input_tokens';
export function prepareGenerativeWire(raw,{model,maxOutputTokens}={}){
 if(typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||!Number.isInteger(maxOutputTokens)||maxOutputTokens<256||maxOutputTokens>8192)genFail('CONFIG_INVALID');
 const {input,inputHash}=validateGenerativeInput(raw),request=generativeRequestBody(input,model,maxOutputTokens),body=JSON.stringify(request),inputBytes=Buffer.byteLength(body);
 if(inputBytes>GENERATIVE_WIRE_MAX_BYTES)genFail('INPUT_INVALID');
 // Count endpoint accepts these context-bearing fields. This payload contains
 // the SAME untrusted source text and requires external-transfer approval too.
 const {instructions,text,tools,tool_choice,truncation}=request,tokenCountBody=JSON.stringify({model,instructions,input:request.input,text,tools,tool_choice,truncation});
 return {input,inputHash,body,inputBytes,requestBodyHash:sha(body),tokenCountBody,tokenCountBodyHash:sha(tokenCountBody),promptVersion:GENERATIVE_PROMPT_VERSION};
}
