import {mkdtemp,mkdir,readFile,writeFile,realpath,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {sha} from '../../src/server/generative-contract.mjs';
import {syncLive} from '../../src/server/ingestion/live-sync.mjs';
import {buildDocumentManifest,quarantineTenderDocuments} from '../../src/server/ingestion/tender-documents.mjs';
import {validateExtraction} from '../../src/server/ingestion/document-processing.mjs';
import {createDocumentReviewReader} from '../../src/server/document-review.mjs';
import {createGenerativeSourceReader} from '../../src/server/generative-source.mjs';

// Synthetic PDF bytes and synthetic scan/parser receipts. Native private readers,
// worker, filesystem permissions, hashes and publisher lock are exercised; this
// does not pretend to run a real parser, scanner or human privacy review.
export async function documentSourceFixture(t,{state:provided,documents=[{texts:Array.from({length:21},(_,i)=>'합성 제출 조항 '+i)}]}={}){
 const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),'generative-source-')));t.after(()=>rm(cwd,{recursive:true,force:true}));const source=path.join(cwd,'.runtime/live/ingestion.json');await mkdir(path.dirname(source),{recursive:true,mode:0o700});
 const at=new Date().toISOString();if(provided)await writeFile(source,JSON.stringify(provided),{mode:0o600});else await syncLive({statePath:source,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:1,fetchImpl:async()=>Response.json({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[{bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'합성 원문 검증',rgstDt:'2026-09-09 09:00:00'}]}}}),now:()=>new Date(at)});
 const state=JSON.parse(await readFile(source,'utf8')),record=Object.values(state.current.tenders)[0],upstream={...record.raw};documents.forEach((_,i)=>upstream[i===0?'stdNtceDocUrl':'ntceSpecDocUrl'+i]=`https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=${record.noticeNo}&bidPbancOrd=${record.noticeOrd}&fileType=&fileSeq=${i+1}&prcmBsneSeCd=03`);
 const manifest=buildDocumentManifest({record,upstream,serviceKey:'synthetic-key',observedAt:at}),bytes=Buffer.from('%PDF-1.7 synthetic'),rawHash=sha(bytes),q=await quarantineTenderDocuments({root:path.join(cwd,'.runtime/private-documents'),record,manifest,limit:documents.length,download:async()=>({bytes,size:bytes.length,sha256:rawHash,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN',mime:'application/pdf'})});
 const processingRun='run-synthetic',pdir=path.join(cwd,'.runtime/private-document-analysis',processingRun);await mkdir(pdir,{recursive:true,mode:0o700});
 const receipt={schemaVersion:2,processingRun,tenderId:record.id,revisionId:manifest.revisionId,observedAt:at,quarantineRun:path.basename(q.directory),analysisReady:false,externalAITransfer:false,results:[]};
 for(const [i,doc] of manifest.documents.entries()){const data=documents[i],extraction=validateExtraction({schemaVersion:1,parser:'poppler-pdftotext@26.1.0',format:'pdf',pageMode:'page',pageCount:1,warningCount:data.parserWarnings??0,needsOcr:data.needsOcr??false,segments:data.texts.map((text,i)=>({text,blockPath:`blocks.${i}.text`,pageNumber:1}))},{documentId:doc.id,revisionId:manifest.revisionId,sourceSha256:rawHash}),serialized=JSON.stringify(extraction);
  receipt.results.push({documentId:doc.id,sha256:rawHash,extractionSha256:sha(serialized),status:extraction.status,segments:extraction.segments.length,format:extraction.format,pageMode:extraction.pageMode,pageCount:extraction.pageCount,warningCount:extraction.warningCount,needsOcr:extraction.needsOcr,scan:{status:'NO_THREATS_DETECTED',observedAt:at,daily:{builtAt:at}}});await writeFile(path.join(pdir,doc.id+'.json'),serialized,{mode:0o600});
 }
 await writeFile(path.join(pdir,'receipt.json'),JSON.stringify(receipt),{mode:0o600});let now=new Date(at);const clock=()=>new Date(now),target={tenderId:record.id,revisionId:manifest.revisionId,payloadHash:record.payloadHash},documentIds=manifest.documents.map(x=>x.id),reviewReader=createDocumentReviewReader({cwd,clock}),reader=createGenerativeSourceReader({documentReviewReader:reviewReader,documentIds,clock});
 return {cwd,pdir,source,state,target,documentIds,receipt,reader,reviewReader,clock,setNow:v=>now=new Date(v)};
}
