import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {prepareCodexReviewInput} from '../../src/server/providers/codex-review-input.mjs';
import {sha} from '../../src/server/generative-contract.mjs';
import {validateCodexReviewResult} from '../../src/server/providers/codex-review-result.mjs';
import {createCodexJsonExecutor} from './codex-json-exec.mjs';

const productMode=process.argv[2]==='--product-contract';
if(process.argv.length>2&&(!productMode||process.argv.length!==3))throw Error('INVALID_ARGUMENTS');
const requestId=randomUUID(),controller=new AbortController(),cancel=()=>controller.abort();
process.once('SIGINT',cancel);process.once('SIGTERM',cancel);
try{
 let prompt,outputSchema,productInput;
 if(productMode){
  const text='가상 공고입니다. CCTV 유지보수 용역입니다. 사업자등록증을 제출해야 합니다. 참여 자격과 마감일은 명시되지 않았습니다.';
  productInput={tenderId:sha('synthetic-tender'),revisionId:sha('synthetic-revision'),payloadHash:sha(text),sources:[{id:sha('synthetic-source'),text,quoteHash:sha(text)}]};
  ({prompt,outputSchema}=prepareCodexReviewInput(productInput));
 }else{
  outputSchema=JSON.parse(await readFile(new URL('./codex-synthetic-schema.json',import.meta.url),'utf8'));
  prompt='Extract only the three facts from this synthetic fixture. Do not use any tools, files, network searches or external context. Return the required JSON only. title: Synthetic CCTV maintenance; amount: 50000000; requiredDocument: Business registration certificate.';
 }
 const validateOutput=value=>{
  if(productMode){prepareCodexReviewInput(productInput).validateResult(value);return true;}
  return Object.keys(value).sort().join(',')==='amount,requiredDocument,title'&&value.title==='Synthetic CCTV maintenance'&&value.amount===50000000&&value.requiredDocument==='Business registration certificate';
 };
 const execution=await createCodexJsonExecutor()({requestId,prompt,outputSchema,validateOutput,signal:controller.signal});
 let valid=false,analysisCount=0,citationCount=0,envelopeValidated=false;
 if(execution.status==='SUCCEEDED')try{
  if(productMode){
   const envelope=validateCodexReviewResult({requestId,input:productInput,output:execution.output,observedAt:execution.finishedAt});
   analysisCount=envelope.analyses.length;
   citationCount=envelope.analyses.reduce((n,a)=>n+a.items.reduce((m,i)=>m+i.citations.length,0),0);
   envelopeValidated=envelope.publicationAllowed===false&&envelope.executionEvidence==='NOT_ATTACHED';
   valid=analysisCount===5&&citationCount>0&&envelopeValidated;
  }else{
   const v=execution.output;valid=Object.keys(v).sort().join(',')==='amount,requiredDocument,title'&&v.title==='Synthetic CCTV maintenance'&&v.amount===50000000&&v.requiredDocument==='Business registration certificate';
  }
 }catch{valid=false;}
 const ok=execution.status==='SUCCEEDED'&&valid;
 console.log(JSON.stringify({status:ok?'SYNTHETIC_INFERENCE_VERIFIED':'FAILED',requestId,mode:productMode?'PRODUCT_CONTRACT':'THREE_FIELDS',analysisCount,citationCount,envelopeValidated,
  exitCode:execution.exitCode,failureCode:execution.code,attempted:execution.attempted,turnCompleted:execution.completed,cleanup:execution.cleanup,
  usage:execution.usage,diagnosticCategories:execution.diagnosticCategories,outputValidated:valid,
  semanticAccuracy:'NOT_EVALUATED',realDocumentsSent:false,automaticRetry:false,durableEvidence:false}));
 process.exitCode=ok?0:1;
}catch{console.error(JSON.stringify({status:'FAILED',code:'SYNTHETIC_PROBE_SETUP_FAILED',realDocumentsSent:false,automaticRetry:false}));process.exitCode=1;}
finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
