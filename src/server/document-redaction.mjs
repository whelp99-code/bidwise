import {createHash} from 'node:crypto';
import {buildDocumentChunks} from './document-chunks.mjs';
import {CandidateError,documentTextRisks,documentSequenceHasCredential} from './document-candidates.mjs';
import {assertGenerativeTextSequence} from './generative-contract.mjs';
import {REDACTION_POLICY,REDACTION_MARKER,validateRedactionEdits} from '../domain/document-redaction.mjs';
const sha=v=>createHash('sha256').update(v).digest('hex'),hash=v=>sha(JSON.stringify(v));
const fail=()=>{throw new CandidateError('INVALID_INPUT');};
const flags={analysisReady:false,publicationAllowed:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN'};
const splitsPair=(text,n)=>n>0&&n<text.length&&/^[\uD800-\uDBFF]$/.test(text[n-1])&&/^[\uDC00-\uDFFF]$/.test(text[n]);

// Trusted local native worker only. Edits select immutable source ranges and a
// fixed replacement marker, never arbitrary prose or executable expressions.
// This produces a review draft; a clean regex result is not privacy approval.
export function buildDocumentRedaction(options,rawEdits){
 const edits=validateRedactionEdits(rawEdits),base=buildDocumentChunks(options),bySpan=new Map(base.manifest.spans.map(s=>[s.id,s])),bySegment=new Map(options.extraction.segments.map(s=>[s.id,s])),bySource=new Map(base.sources.map(s=>[s.id,s]));
 for(const e of edits)if(!bySpan.has(e.spanId)||bySpan.get(e.spanId).disposition==='LAYOUT')fail();
 const byEdit=new Map(edits.map(e=>[e.spanId,e])),sources=[],provenance=[],changes=[];
 let pendingSpans=0,blockedEdits=0,withheldSpans=0,redactedSpans=0;
 for(const span of base.manifest.spans){
  const edit=byEdit.get(span.id);
  if(!edit){
   if(span.disposition==='SCREENED_CANDIDATE'){const s=bySource.get(span.sourceId);sources.push({id:s.id,text:s.text,quoteHash:s.quoteHash});provenance.push({sourceId:s.id,kind:'ORIGINAL',spanId:span.id,citation:s.citation});}
   else if(span.disposition==='REVIEW_REQUIRED')pendingSpans++;
   continue;
  }
  if(edit.action==='WITHHOLD'){withheldSpans++;changes.push({spanId:span.id,originalQuoteHash:span.quoteHash,action:'WITHHOLD',reasonCode:edit.reasonCode,status:'WITHHELD_DRAFT',mapping:[]});continue;}
  const segment=bySegment.get(span.segmentId),original=segment.text.slice(span.start,span.end),mapping=[];let cursor=0,text='';
  const appendOriginal=to=>{if(to>cursor){const part=original.slice(cursor,to);mapping.push({kind:'ORIGINAL',originalStart:span.start+cursor,originalEnd:span.start+to,outputStart:text.length,outputEnd:text.length+part.length});text+=part;cursor=to;}};
  for(const range of edit.ranges){if(range.end>original.length||splitsPair(original,range.start)||splitsPair(original,range.end))fail();appendOriginal(range.start);mapping.push({kind:'REDACTED',originalStart:span.start+range.start,originalEnd:span.start+range.end,outputStart:text.length,outputEnd:text.length+REDACTION_MARKER.length});text+=REDACTION_MARKER;cursor=range.end;}
  appendOriginal(original.length);
  const reasons=documentTextRisks(text);if(!text.isWellFormed())reasons.push('INVALID_UNICODE');if(segment.source.page===null&&segment.source.section===null)reasons.push('SOURCE_COORDINATE_MISSING');if(segment.source.blockPath.length>512)reasons.push('SOURCE_LOCATOR_LIMIT');
  const change={spanId:span.id,originalQuoteHash:span.quoteHash,action:'REDACT',reasonCode:edit.reasonCode,status:reasons.length?'BLOCKED':'REDACTED_DRAFT',transformedQuoteHash:sha(text),mapping,reasons:[...new Set(reasons)].sort()};
  changes.push(change);if(reasons.length){blockedEdits++;continue;}
  redactedSpans++;const id=hash([REDACTION_POLICY,base.manifestSha256,span.id,edit,change.transformedQuoteHash]);
  sources.push({id,text,quoteHash:change.transformedQuoteHash});provenance.push({sourceId:id,kind:'REDACTED',spanId:span.id,originalQuoteHash:span.quoteHash,transformedQuoteHash:change.transformedQuoteHash,segmentId:span.segmentId,segmentTextHash:segment.textHash,blockPath:segment.source.blockPath,page:segment.source.page,section:segment.source.section,mapping});
 }
 let sourceSafety='PASS';try{if(documentSequenceHasCredential(sources.map(s=>s.text)))throw Error('CREDENTIAL');for(let start=0;start<sources.length;start+=125)assertGenerativeTextSequence(sources.slice(Math.max(0,start-3),start+125).map(s=>s.text));}catch{sourceSafety='BLOCKED';}
 const manifest={schemaVersion:1,policyVersion:REDACTION_POLICY,documentId:base.documentId,revisionId:base.revisionId,sourceSha256:base.sourceSha256,extractionSha256:base.extractionSha256,baseManifestSha256:base.manifestSha256,editsHash:hash(edits),changes,provenance,
  status:'REVIEW_DRAFT',redactionReview:'NOT_RUN',...flags,sourceSafety,coverage:{...base.coverage,pendingSpans,blockedEdits,withheldSpans,redactedSpans},parserWarnings:base.parserWarnings,needsOcr:base.needsOcr};
 // Unsafe combined drafts expose only metadata, never a partly screened body.
 const result={schemaVersion:1,policyVersion:REDACTION_POLICY,documentId:base.documentId,revisionId:base.revisionId,sourceSha256:base.sourceSha256,extractionSha256:base.extractionSha256,baseManifestSha256:base.manifestSha256,manifestSha256:hash(manifest),manifest,coverage:manifest.coverage,parserWarnings:base.parserWarnings,needsOcr:base.needsOcr,status:'REVIEW_DRAFT',...flags,sources:sourceSafety==='PASS'?sources:[]};
 if(Buffer.byteLength(JSON.stringify(result))>16*1024*1024)throw new CandidateError('STATE_INVALID');return result;
}
