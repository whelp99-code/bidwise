import {mkdir,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {processQuarantinedRun,ProcessingError} from '../src/server/ingestion/document-processing.mjs';
async function main(){
  const a=process.argv.slice(2);
  if(a.length===1&&a[0]==='--help'){console.log('node scripts/process-tender-documents.mjs --run --quarantine run-<id> [--document <64hex>]');return;}
  if(![3,5].includes(a.length)||a[0]!=='--run'||a[1]!=='--quarantine'||a.length===5&&a[3]!=='--document')throw new ProcessingError('INVALID_INPUT');
  const report=await processQuarantinedRun({run:a[2],documentId:a[4]});
  await mkdir('artifacts',{recursive:true}); const file=path.resolve('artifacts',`document-processing-${randomUUID()}.json`);
  await writeFile(file,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({report:file,processed:report.processed,results:report.results.map(r=>({status:r.status,code:r.code,format:r.format,segments:r.segments,scan:r.scan.status})),analysisReady:false}));
  if(report.results.some(r=>r.status==='FAILED'))process.exitCode=2;
}
main().catch(e=>{console.error(e instanceof ProcessingError?e.code:'DOCUMENT_PROCESSING_FAILED');process.exitCode=1;});
