import path from 'node:path';import {fileURLToPath} from 'node:url';import {parseEnv} from 'node:util';import {writeFile} from 'node:fs/promises';
import {createPostgresDocumentSource} from '../../src/server/db/postgres-document-source.mjs';
import {normalizeDocumentServiceKey,discoverTenderDocuments,downloadTenderDocument,quarantineTenderDocuments,discardQuarantine} from '../../src/server/ingestion/tender-documents.mjs';
import {withDocumentGenerationLock} from '../../src/server/document-generation-lock.mjs';
import {readPrivateDocument} from '../../src/server/ingestion/document-processing.mjs';
import {withPostgresDocumentOperator} from './postgres-document-operator.mjs';
import {assertArtifactRedacted} from '../procurement-smoke.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,HASH=/^[a-f0-9]{64}$/;
const CODES=new Set(['INVALID_INPUT','KEY_MISSING','DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','STATE_INVALID','SOURCE_CHANGED','SOURCE_CONFLICT','POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','RESPONSE_INVALID','RESPONSE_TOO_LARGE','URL_NOT_ALLOWED','DNS_NOT_ALLOWED','MIME_NOT_ALLOWED','FORMAT_NOT_ALLOWED','STORE_UNSAFE','STORE_FAILED','CLEANUP_FAILED','SYNC_BUSY']);
class CollectionError extends Error{constructor(code){super(CODES.has(code)?code:'STATE_INVALID');this.code=this.message;}}
const fail=code=>{throw new CollectionError(code);};
const kstDay=()=>new Date(Date.now()+32400000).toISOString().slice(0,10);

// Trusted internal operator only. No caller-supplied root, SQL, host or key file.
// This creates quarantine data, never an approved document or an AI input.
export async function collectPostgresTenderDocuments({pool,principal,tenderId,cwd=process.cwd(),limit=1,serviceKey,fetchImpl=fetch,download=downloadTenderDocument}={}){
 if(typeof tenderId!=='string'||!HASH.test(tenderId)||typeof cwd!=='string'||!path.isAbsolute(cwd)||!Number.isInteger(limit)||limit<1||limit>3||typeof fetchImpl!=='function'||typeof download!=='function')fail('INVALID_INPUT');
 serviceKey=normalizeDocumentServiceKey(serviceKey);
 const source=createPostgresDocumentSource({pool,principal}),owned={directory:null,finished:false,failure:null};
 try{return await withDocumentGenerationLock(cwd,async()=>{
  let snapshot,reservation,apiRequests=0,documentAttempts=0,gateError;
  try{
   snapshot=await source.read(tenderId);
   const manifest=await discoverTenderDocuments({record:snapshot.record,serviceKey,
    beforeRequest:async({signal})=>{reservation=await source.reserveRequest(snapshot,{signal});},
    fetchImpl:async(url,options)=>{
     if(!reservation||reservation.day!==kstDay()||options.signal.aborted){gateError=new CollectionError(options.signal.aborted?'TIMEOUT':'POLICY_EXPIRED');throw gateError;}
     if(apiRequests!==0){gateError=new CollectionError('REQUEST_BUDGET_EXCEEDED');throw gateError;}
     apiRequests++;return fetchImpl(url,options);
    }
   });
   await source.check(snapshot);
   const saved=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record:snapshot.record,manifest,limit,
    download:async args=>{try{await source.check(snapshot);}catch(e){gateError=e;throw e;}documentAttempts++;return download(args);}
   });owned.directory=saved.directory;
   const report={...saved.receipt,quarantineRun:path.basename(saved.directory),apiRequests,documentAttempts,reservation,sourceIntegrity:{...snapshot.integrity,unchanged:true},publicRedistribution:false,externalAITransfer:false,analysisReady:false};
   assertArtifactRedacted(report,[serviceKey]);
   await source.publish(snapshot,()=>writeFile(path.join(saved.directory,'collection.json'),JSON.stringify(report,null,2),{flag:'wx',mode:0o600}));
   owned.finished=true;return report;
  }catch(error){
   let failure=error?.code==='CLEANUP_FAILED'?error:gateError??error;
   if(error?.serviceDenied===true&&snapshot)try{await source.pauseDenied(snapshot);}catch(e){failure=e;}
   if(owned.directory)try{await discardQuarantine(owned.directory);owned.directory=null;}catch{failure=new CollectionError('CLEANUP_FAILED');}
   owned.failure=new CollectionError(failure.code);throw owned.failure;
  }
 });}catch(error){
  if(owned.directory)try{await discardQuarantine(owned.directory);}catch{fail('CLEANUP_FAILED');}
  if(owned.finished||owned.failure&&error!==owned.failure)fail('CLEANUP_FAILED');throw new CollectionError(error.code);
 }
}

export function parsePostgresCollectionArguments(args){
 if(!args.length||args.length===1&&args[0]==='--help')return {help:true};
 if(![7,9].includes(args.length)||args[0]!=='--run'||args[1]!=='--tender'||!HASH.test(args[2])||args[3]!=='--organization'||!UUID.test(args[4])||args[5]!=='--actor'||!UUID.test(args[6])||args.length===9&&(args[7]!=='--limit'||!/[1-3]/.test(args[8])||args[8].length!==1))fail('INVALID_INPUT');
 return {tenderId:args[2],principal:{organizationId:args[4],actorId:args[6]},limit:args.length===9?Number(args[8]):1};
}
async function main(){
 const args=parsePostgresCollectionArguments(process.argv.slice(2));if(args.help){console.log('Trusted internal operator: --run --tender 64hex --organization UUID --actor UUID [--limit 1-3]. Fixed private server key; no environment overrides.');return;}
 const r=await withPostgresDocumentOperator('collector',async({pool,cwd,secretFile})=>{
  const serviceKey=parseEnv((await readPrivateDocument(secretFile,1024*1024)).toString()).DATA_GO_KR_SERVICE_KEY;
  return collectPostgresTenderDocuments({...args,pool,cwd,serviceKey});
 });
 console.log(JSON.stringify({quarantineRun:r.quarantineRun,status:r.status,apiRequests:r.apiRequests,documentAttempts:r.documentAttempts,downloaded:r.results.filter(x=>x.status==='QUARANTINED').length,analysisReady:false,externalAITransfer:false}));if(['FAILED','PARTIAL','REVIEW_REQUIRED'].includes(r.status))process.exitCode=2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(CODES.has(e.code)?e.code:'DOCUMENT_COLLECTION_FAILED');process.exitCode=1;});
