import {parentPort,workerData} from 'node:worker_threads';
import {inspectDocumentCandidates,inspectDocumentChunks,inspectDocumentRedaction,inspectDocumentOriginals} from './document-candidates.mjs';
import {createWorkerInspectionSource} from './document-inspection-source.mjs';
// This worker performs deterministic local verification only. No inherited
// credentials, network calls, model calls, dynamic code, or document execution.
try{const inspect=workerData.representation==='ORIGINALS'?inspectDocumentOriginals:workerData.representation==='REDACTION'?inspectDocumentRedaction:workerData.representation==='CHUNKS'?inspectDocumentChunks:inspectDocumentCandidates;
 const documentSource=workerData.sourceSnapshot===undefined?undefined:createWorkerInspectionSource(workerData.sourceSnapshot);
 parentPort.postMessage({ok:true,value:await inspect({...workerData,documentSource,now:new Date(workerData.now)})});}
catch(e){parentPort.postMessage({ok:false,code:['SOURCE_CHANGED','SCAN_STALE','EXTRACTION_CHANGED'].includes(e.code)?'STALE_SOURCE':'STATE_INVALID'});}
