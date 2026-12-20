import {createHash} from 'node:crypto';
import {buildDocumentChunks} from './document-chunks.mjs';
import {CandidateError,documentTextRisks} from './document-candidates.mjs';
export const DOCUMENT_ORIGINAL_POLICY='document-original-review-v1';
const sha=x=>createHash('sha256').update(x).digest('hex');
const hidden=new Set(['CREDENTIAL','OVERSIZE_INPUT','OVERSIZE_NORMALIZED_INPUT','CONTROL_OR_ENCODING','INVALID_UNICODE']);

// Native worker ONLY. This deliberately differs from AI candidate screening:
// an authorized human may inspect PII/instructions as inert review text, but
// detected credentials and ambiguous oversized/invalid text are never exposed.
export function buildDocumentOriginalPage(options,spanOffset=0){
 if(!Number.isInteger(spanOffset)||spanOffset<0||spanOffset>32767)throw new CandidateError('INVALID_INPUT');
 const base=buildDocumentChunks(options),spans=base.manifest.spans.filter(s=>s.disposition!=='LAYOUT'),segments=new Map(options.extraction.segments.map(s=>[s.id,s]));
 if(spanOffset>0&&spanOffset>=spans.length)throw new CandidateError('INVALID_INPUT');
 const items=spans.slice(spanOffset,spanOffset+20).map(span=>{
  const segment=segments.get(span.segmentId),text=segment.text.slice(span.start,span.end);
  if(sha(text)!==span.quoteHash)throw new CandidateError('STATE_INVALID');
  const hide=span.reasons.some(r=>hidden.has(r))||documentTextRisks(text).some(r=>hidden.has(r));
  const locator=segment.source.blockPath;
  return {spanId:span.id,segmentId:span.segmentId,segmentTextHash:segment.textHash,start:span.start,end:span.end,offsetUnit:'UTF16',quoteHash:span.quoteHash,
   disposition:span.disposition,reasons:span.reasons,text:hide?null:text,textStatus:hide?'HIDDEN_SENSITIVE_OR_UNSAFE':'INTERNAL_REVIEW_ONLY',
   page:segment.source.page,section:segment.source.section,blockPath:locator.length<=512&&documentTextRisks(locator).length===0?locator:null};
 });
 const page={spanOffset,nextSpanOffset:spanOffset+20<spans.length?spanOffset+20:null,spanCount:spans.length,items};
 const result={schemaVersion:1,policyVersion:DOCUMENT_ORIGINAL_POLICY,documentId:base.documentId,revisionId:base.revisionId,sourceSha256:base.sourceSha256,extractionSha256:base.extractionSha256,baseManifestSha256:base.manifestSha256,
  status:'REVIEW_REQUIRED',purpose:'INTERNAL_REDACTION_REVIEW_ONLY',analysisReady:false,publicationAllowed:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',coverage:base.coverage,parserWarnings:base.parserWarnings,needsOcr:base.needsOcr,page,pageHash:sha(JSON.stringify(page))};
 if(Buffer.byteLength(JSON.stringify(result))>256*1024)throw new CandidateError('STATE_INVALID');return result;
}
