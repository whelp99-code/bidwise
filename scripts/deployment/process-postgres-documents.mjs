import path from 'node:path';import {fileURLToPath} from 'node:url';
import {createPostgresDocumentSource,DocumentSourceError} from '../../src/server/db/postgres-document-source.mjs';
import {processQuarantinedRun,readPrivateDocument} from '../../src/server/ingestion/document-processing.mjs';
import {withPostgresDocumentOperator} from './postgres-document-operator.mjs';
export {assertPostgresDocumentEnvironment} from './postgres-document-operator.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HELP='Trusted internal operator only: --check|--run --quarantine run-ID --organization UUID --actor UUID [--document 64hex (run only)]. No API or AI request.';
export function parsePostgresDocumentArguments(args){
 if(!args.length||args.length===1&&args[0]==='--help')return {help:true};
 if(![7,9].includes(args.length)||!['--check','--run'].includes(args[0])||args[1]!=='--quarantine'||!/^run-[A-Za-z0-9_-]{1,32}$/.test(args[2])||args[3]!=='--organization'||!UUID.test(args[4])||args[5]!=='--actor'||!UUID.test(args[6])||args.length===9&&(args[0]!=='--run'||args[7]!=='--document'||!/^[a-f0-9]{64}$/.test(args[8])))throw new DocumentSourceError('INVALID_INPUT');
 return {check:args[0]==='--check',run:args[2],principal:{organizationId:args[4],actorId:args[6]},...(args.length===9?{documentId:args[8]}:{})};
}
async function main(){
 const args=parsePostgresDocumentArguments(process.argv.slice(2));if(args.help){console.log(HELP);return;}
 const result=await withPostgresDocumentOperator('processor',async({pool,cwd})=>{
  const source=createPostgresDocumentSource({pool,principal:args.principal});
  if(args.check){const {receipt}=JSON.parse(await readPrivateDocument(path.join(cwd,'.runtime/private-documents',args.run,'manifest.json'),128*1024));const snapshot=await source.read(receipt?.tenderId);if(receipt.revisionId!==snapshot.integrity.revisionId||receipt.payloadHash!==snapshot.record.payloadHash)throw new DocumentSourceError('SOURCE_CHANGED');return {status:'SOURCE_VERIFIED',source:'POSTGRESQL',processing:'NOT_RUN',externalAITransfer:false};}
  return processQuarantinedRun({cwd,run:args.run,documentId:args.documentId,documentSource:source});
 });
 if(args.check){console.log(JSON.stringify(result));return;}
 console.log(JSON.stringify({processingRun:result.processingRun,processed:result.processed,results:result.results.map(r=>({status:r.status,code:r.code,format:r.format,segments:r.segments,scan:r.scan.status})),source:'POSTGRESQL',analysisReady:false,externalAITransfer:false}));if(result.results.some(r=>r.status==='FAILED'))process.exitCode=2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(['INVALID_INPUT','DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','STATE_INVALID','SOURCE_CHANGED','SOURCE_CONFLICT','CLEANUP_FAILED','SYNC_BUSY'].includes(e.code)?e.code:'DOCUMENT_PROCESSING_FAILED');process.exitCode=1;});
