import path from 'node:path';import {fileURLToPath} from 'node:url';
import {createPostgresDocumentSource} from '../../src/server/db/postgres-document-source.mjs';
import {prepareDocumentCandidates,CandidateError} from '../../src/server/document-candidates.mjs';
import {withPostgresDocumentOperator} from './postgres-document-operator.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function parsePostgresCandidateArguments(args){
 if(!args.length||args.length===1&&args[0]==='--help')return {help:true};
 if(![7,9].includes(args.length)||args[0]!=='--run'||args[1]!=='--processing'||!/^run-[A-Za-z0-9_-]{1,32}$/.test(args[2])||args[3]!=='--organization'||!UUID.test(args[4])||args[5]!=='--actor'||!UUID.test(args[6])||args.length===9&&(args[7]!=='--document'||!/^[a-f0-9]{64}$/.test(args[8])))throw new CandidateError('INVALID_INPUT');
 return {processingRun:args[2],principal:{organizationId:args[4],actorId:args[6]},...(args.length===9?{documentId:args[8]}:{})};
}
async function main(){
 const args=parsePostgresCandidateArguments(process.argv.slice(2));if(args.help){console.log('Trusted internal operator only: --run --processing run-ID --organization UUID --actor UUID [--document 64hex]. No API or AI request.');return;}
 const result=await withPostgresDocumentOperator('candidates',({pool,cwd})=>prepareDocumentCandidates({processingRun:args.processingRun,documentId:args.documentId,cwd,documentSource:createPostgresDocumentSource({pool,principal:args.principal})}));
  console.log(JSON.stringify({candidateRun:result.candidateRun,status:result.status,documents:result.results.length,candidateLines:result.results.reduce((n,r)=>n+(r.coverage?.candidateLines??0),0),source:'POSTGRESQL',publicationAllowed:false,analysisReady:false,externalAITransfer:false}));
  if(result.results.some(r=>r.status==='SOURCE_PROCESSING_FAILED'))process.exitCode=2;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(new CandidateError(e.code).code);process.exitCode=1;});
