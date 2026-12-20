import {Worker} from 'node:worker_threads';
import {WorkflowError} from '../domain/workflow.mjs';
import {validateRedactionEdits} from '../domain/document-redaction.mjs';
import {isPostgresDocumentSource} from './db/postgres-document-source.mjs';
import {verifyWorkerInspection} from './document-inspection-source.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
let active=0;
const admission=new AsyncLocalStorage();
export async function withDocumentReviewAdmission(work){
 if(typeof work!=='function')throw new WorkflowError('VALIDATION_ERROR');const inherited=admission.getStore();
 if(inherited){if(!inherited.active)throw new WorkflowError('DB_UNAVAILABLE');const pending=Promise.resolve().then(work);inherited.pending.add(pending);try{const value=await pending;if(!inherited.active)throw new WorkflowError('DB_UNAVAILABLE');return value;}finally{inherited.pending.delete(pending);}}
 if(active>=1)throw new WorkflowError('DB_UNAVAILABLE');active++;const scope={active:true,pending:new Set()};
 try{return await admission.run(scope,work);}finally{scope.active=false;try{await Promise.allSettled([...scope.pending]);}finally{active--;}}
}
// Process-wide cap, including separate reader instances. Reject overload rather
// than queueing private documents or holding unbounded database connections.
export const inspectDocumentCandidatesInWorker=(options,config)=>withDocumentReviewAdmission(()=>inspectAdmitted(options,config));
async function inspectAdmitted(options,{timeoutMs=15000,representation='CANDIDATES'}={}){
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000||!['CANDIDATES','CHUNKS','REDACTION','ORIGINALS'].includes(representation))throw new WorkflowError('VALIDATION_ERROR');
 const spanOffset=representation==='ORIGINALS'?options.spanOffset:0;
 if(!Number.isInteger(spanOffset)||spanOffset<0||spanOffset>32767)throw new WorkflowError('VALIDATION_ERROR');
 const redactionEdits=representation==='REDACTION'?validateRedactionEdits(options.redactionEdits):[];
 const source=options.documentSource;
 if(source!==undefined&&(!isPostgresDocumentSource(source)||!(/^[a-f0-9]{64}$/).test(options.tenderId)||!(/^[a-f0-9]{64}$/).test(options.documentId)))throw new WorkflowError('VALIDATION_ERROR');
 if(options.verifyIndex!==undefined&&(typeof options.verifyIndex!=='function'||!source))throw new WorkflowError('VALIDATION_ERROR');
 let worker,timer;
 try{
  const snapshot=source?await source.read(options.tenderId):undefined;
  worker=new Worker(new URL('./document-review-worker.mjs',import.meta.url),{workerData:{cwd:options.cwd,processingRun:options.processingRun,documentId:options.documentId,now:options.now.toISOString(),representation,redactionEdits,spanOffset,...(snapshot?{sourceSnapshot:snapshot}:{})},env:{},execArgv:[],stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:16,stackSizeMb:4}});
  worker.stdout.resume();worker.stderr.resume();
  const result=await new Promise((resolve,reject)=>{
   timer=setTimeout(()=>reject(new WorkflowError('DB_UNAVAILABLE')),timeoutMs);
   worker.once('error',()=>reject(new WorkflowError('DB_UNAVAILABLE')));
   worker.once('exit',()=>reject(new WorkflowError('DB_UNAVAILABLE')));
   worker.once('message',message=>message?.ok===true?resolve(message.value):reject(new WorkflowError(['STALE_SOURCE','STATE_INVALID'].includes(message?.code)?message.code:'STATE_INVALID')));
  });
  clearTimeout(timer);await worker.terminate();worker=null;
  if(source){await source.publish(snapshot,async()=>{
   const verify=()=>verifyWorkerInspection({cwd:options.cwd,processingRun:options.processingRun,documentId:options.documentId,result,snapshot});
   await verify();if(options.verifyIndex){await options.verifyIndex();await verify();}
  });const {inspectionProof,...value}=result;return value;}
  return result;
 }catch(e){if(e instanceof WorkflowError)throw e;throw new WorkflowError(['NOT_FOUND','FORBIDDEN'].includes(e.code)?e.code:['SOURCE_CHANGED','SOURCE_CONFLICT'].includes(e.code)?'STALE_SOURCE':'DB_UNAVAILABLE');}
 finally{clearTimeout(timer);if(worker)await worker.terminate();}
}
