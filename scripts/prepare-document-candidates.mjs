import {mkdir,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {prepareDocumentCandidates,CandidateError} from '../src/server/document-candidates.mjs';
async function main(){
 const a=process.argv.slice(2);if(a.length===1&&a[0]==='--help'){console.log('node scripts/prepare-document-candidates.mjs --run --processing run-<id>');return;}
 if(a.length!==3||a[0]!=='--run'||a[1]!=='--processing')throw new CandidateError('INVALID_INPUT');
 const report=await prepareDocumentCandidates({processingRun:a[2]});await mkdir('artifacts',{recursive:true});
 const file=path.resolve('artifacts',`document-candidates-${randomUUID()}.json`);await writeFile(file,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
 console.log(JSON.stringify({report:file,status:report.status,documents:report.results.length,candidateLines:report.results.reduce((n,r)=>n+(r.coverage?.candidateLines??0),0),publicationAllowed:false,analysisReady:false}));
 if(report.results.some(r=>r.status==='SOURCE_PROCESSING_FAILED'))process.exitCode=2;
}
main().catch(e=>{console.error(e instanceof CandidateError?e.code:'DOCUMENT_CANDIDATES_FAILED');process.exitCode=1;});
