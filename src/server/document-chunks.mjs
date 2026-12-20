import {createHash} from 'node:crypto';
import {screenDocumentLines,documentCandidate,DOCUMENT_SCREENING_POLICY,CandidateError} from './document-candidates.mjs';

export const DOCUMENT_CHUNK_POLICY='document-chunks-v1';
const sha=v=>createHash('sha256').update(v).digest('hex'),hash=v=>sha(JSON.stringify(v));
const fail=()=>{throw new CandidateError('STATE_INVALID');};
const MAX_SPANS=32768,MAX_OUTPUT_BYTES=16*1024*1024;

// A complete mapping of extracted segment text, not a claim that the parser
// extracted the entire original PDF/HWP. Withheld text is never returned.
// Nothing here certifies anonymization, gives human approval, or sends to AI.
export function buildDocumentChunks(options){
 const {extraction,documentId,revisionId,sourceSha256,extractionSha256}=options;
 const {lines,risks}=screenDocumentLines(options),bySegment=new Map();
 lines.forEach((line,i)=>{const list=bySegment.get(line.segment.id)??[];list.push({line,reasons:[...risks[i]].sort()});bySegment.set(line.segment.id,list);});
 const spans=[],segments=[],sources=[],chunks=[];
 let screenedLines=0,reviewLines=0,layoutUtf16=0,screenedUtf16=0,reviewUtf16=0;
 function append(segment,start,end,disposition,reasons=[]){
  for(let from=start;from<end;){
   let to=Math.min(end,from+2000);
   // Preserve a surrogate pair even in metadata-only withheld/layout spans.
   if(to<end&&/^[\uDC00-\uDFFF]$/.test(segment.text[to])&&/^[\uD800-\uDBFF]$/.test(segment.text[to-1]))to--;
   if(spans.length>=MAX_SPANS)fail();const text=segment.text.slice(from,to),quoteHash=sha(text);
   const span={segmentId:segment.id,start:from,end:to,offsetUnit:'UTF16',quoteHash,disposition,reasons};
   span.id=hash([DOCUMENT_CHUNK_POLICY,documentId,revisionId,extractionSha256,span]);
   if(disposition==='SCREENED_CANDIDATE'){
    const c=documentCandidate({text,start:from,end:to,segment},options);span.sourceId=c.id;sources.push(c);screenedUtf16+=to-from;
   }else if(disposition==='REVIEW_REQUIRED')reviewUtf16+=to-from;else layoutUtf16+=to-from;
   spans.push(span);from=to;
  }
 }
 for(const segment of extraction.segments){
  const startSpan=spans.length;let cursor=0;
  for(const {line,reasons:original} of bySegment.get(segment.id)??[]){
   if(line.start<cursor||line.end>segment.text.length)fail();
   if(line.start>cursor)append(segment,cursor,line.start,'LAYOUT');
   const reasons=[...original];if(!line.text.isWellFormed())reasons.push('INVALID_UNICODE');
   if(segment.source.page===null&&segment.source.section===null)reasons.push('SOURCE_COORDINATE_MISSING');
   if(segment.source.blockPath.length>512)reasons.push('SOURCE_LOCATOR_LIMIT');
   if(reasons.length){reviewLines++;append(segment,line.start,line.end,'REVIEW_REQUIRED',reasons.sort());}
   else{screenedLines++;append(segment,line.start,line.end,'SCREENED_CANDIDATE');}
   cursor=line.end;
  }
  if(cursor<segment.text.length)append(segment,cursor,segment.text.length,'LAYOUT');
  segments.push({segmentId:segment.id,segmentTextHash:segment.textHash,lengthUtf16:segment.text.length,blockPath:segment.source.blockPath,page:segment.source.page,section:segment.source.section,spanIds:spans.slice(startSpan).map(s=>s.id)});
 }
 let batch=[],bytes=0;
 const flush=()=>{if(!batch.length)return;const c={index:chunks.length,sourceIds:batch,utf8Bytes:bytes};chunks.push({...c,id:hash([DOCUMENT_CHUNK_POLICY,documentId,revisionId,extractionSha256,c])});batch=[];bytes=0;};
 for(const s of sources){const size=Buffer.byteLength(s.text);if(size>65536||s.text.length>2000)fail();if(batch.length>=128||bytes+size>65536)flush();batch.push(s.id);bytes+=size;}flush();
 const sourceUtf16=extraction.segments.reduce((n,s)=>n+s.text.length,0);
 if(sourceUtf16!==screenedUtf16+reviewUtf16+layoutUtf16||lines.length!==screenedLines+reviewLines)fail();
 const coverage={sourceSegments:segments.length,sourceLines:lines.length,screenedLines,reviewLines,limitedLines:0,sourceUtf16,screenedUtf16,reviewUtf16,layoutUtf16,unmappedUtf16:0};
 const manifest={schemaVersion:1,policyVersion:DOCUMENT_CHUNK_POLICY,screeningPolicyVersion:DOCUMENT_SCREENING_POLICY,documentId,revisionId,sourceSha256,extractionSha256,
  scope:'ALL_EXTRACTED_SEGMENT_TEXT',originalDocumentCoverage:'NOT_ESTABLISHED',status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',redactionReview:'NOT_RUN',
  parserWarnings:extraction.warningCount,needsOcr:extraction.needsOcr,coverage,segments,spans,chunks};
 const result={schemaVersion:1,policyVersion:DOCUMENT_CHUNK_POLICY,documentId,revisionId,sourceSha256,extractionSha256,status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',parserWarnings:extraction.warningCount,needsOcr:extraction.needsOcr,coverage,manifest,manifestSha256:hash(manifest),sources};
 if(Buffer.byteLength(JSON.stringify(result))>MAX_OUTPUT_BYTES)fail();return result;
}
