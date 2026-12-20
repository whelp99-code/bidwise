import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DocumentError,selectDocumentRecord,discoverTenderDocuments,downloadTenderDocument,quarantineTenderDocuments,discardQuarantine} from '../src/server/ingestion/tender-documents.mjs';
import {assertArtifactRedacted} from './procurement-smoke.mjs';

// Explicit operator invocation only. Never modifies canonical state, schedules,
// approval policy, company data or the source allowlist. No document is served.
export async function collectTenderDocuments({tenderId,limit=1,serviceKey,sourcePath=path.resolve('.runtime/live/ingestion.json'),root=path.resolve('.runtime/private-documents'),fetchImpl=fetch,download=downloadTenderDocument}){
 if(typeof tenderId!=='string'||!/^[a-f0-9]{64}$/.test(tenderId)||!Number.isInteger(limit)||limit<1||limit>3||typeof sourcePath!=='string'||!path.isAbsolute(sourcePath)||typeof root!=='string'||!path.isAbsolute(root))throw new DocumentError('INVALID_INPUT');
 let before;try{before=await readFile(sourcePath);}catch{throw new DocumentError('STATE_INVALID');}const digest=createHash('sha256').update(before).digest('hex');
 let apiRequests=0,documentAttempts=0,saved;
 try{
  const record=selectDocumentRecord(JSON.parse(before),tenderId);
  const manifest=await discoverTenderDocuments({record,serviceKey,fetchImpl:async(...args)=>{apiRequests++;return fetchImpl(...args);}});
  if(!(await readFile(sourcePath)).equals(before))throw new DocumentError('SOURCE_CHANGED');
  saved=await quarantineTenderDocuments({root,record,manifest,limit,download:async args=>{documentAttempts++;return download(args);}});
  if(!(await readFile(sourcePath)).equals(before))throw new DocumentError('SOURCE_CHANGED');
  const report={...saved.receipt,apiRequests,documentAttempts,sourceIntegrity:{sha256:digest,unchanged:true},publicRedistribution:false,externalAITransfer:false,analysisReady:false};
  assertArtifactRedacted(report,[serviceKey]);return report;
 }catch(e){if(saved)await discardQuarantine(saved.directory);throw new DocumentError(e instanceof DocumentError?e.code:'STATE_INVALID');}
}
async function main(){
 const a=process.argv.slice(2);if(!a.length||a.length===1&&a[0]==='--help'){console.log('usage: node --env-file=.env.local scripts/collect-tender-documents.mjs --run --tender <64hex-id> [--limit <1-3>]');return;}
 if(![3,5].includes(a.length)||a[0]!=='--run'||a[1]!=='--tender'||!/^[a-f0-9]{64}$/.test(a[2])||a.length===5&&(a[3]!=='--limit'||!/^[1-3]$/.test(a[4])))throw new DocumentError('INVALID_INPUT');
 const report=await collectTenderDocuments({tenderId:a[2],limit:a.length===5?Number(a[4]):1,serviceKey:process.env.DATA_GO_KR_SERVICE_KEY});
 const output=path.resolve('artifacts',`tender-documents-${randomUUID()}.json`);await mkdir(path.dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(JSON.stringify({report:output,status:report.status,apiRequests:report.apiRequests,documentAttempts:report.documentAttempts,downloaded:report.results.filter(r=>r.status==='QUARANTINED').length,analysisReady:false}));
 if(['FAILED','PARTIAL','REVIEW_REQUIRED'].includes(report.status))process.exitCode=2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e instanceof DocumentError?e.code:'DOCUMENT_COLLECTION_FAILED');process.exitCode=1;});
