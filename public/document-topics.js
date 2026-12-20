// Shared deterministic navigation hints, not a legal/semantic interpretation.
// Call only after the enclosing document page and exact quotations are verified.
export const DOCUMENT_TOPIC_POLICY='document-topic-hints-v1';
export const DOCUMENT_TOPIC_LABELS=Object.freeze({TENDER_SUMMARY:'사업 개요 관련',ELIGIBILITY_CANDIDATES:'참여 조건 관련',SUBMISSION_DOCUMENTS:'제출 서류 관련',SCHEDULE_EXTRACTION:'일정 관련',RISK_EXTRACTION:'리스크 조항 관련'});
const rules=[
 ['TENDER_SUMMARY','overview',/(?:사업|과업)\s*(?:개요|목적|내용|범위)/u],
 ['ELIGIBILITY_CANDIDATES','qualification',/(?:입찰\s*)?(?:참가|참여)\s*자격|참가\s*제한/u],
 ['ELIGIBILITY_CANDIDATES','qualification-record',/면허|등록\s*업종|실적\s*요건|직접\s*생산\s*확인|중소\s*기업\s*확인|공동\s*수급/u],
 ['SUBMISSION_DOCUMENTS','document-list',/제출\s*서류|구비\s*서류|입찰\s*참가\s*신청서/u],
 ['SUBMISSION_DOCUMENTS','document-name',/제안서|확약서|증명서|서약서|보증서/u],
 ['SCHEDULE_EXTRACTION','schedule',/마감|제출\s*기한|개찰|설명회|제안\s*발표|계약\s*기간|납품\s*기한/u],
 ['RISK_EXTRACTION','risk-clause',/위약|지체\s*상금|손해\s*배상|계약\s*해지|무효|취소|하자\s*보수|벌칙|부정당|재입찰/u],
];
const invalid=()=>{throw Error('DOCUMENT_TOPIC_INVALID');};
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export function buildDocumentTopicHints({candidates,offset,total}){
 if(!Number.isInteger(total)||total<0||total>128||!Number.isInteger(offset)||offset<0||(total===0?offset!==0:offset>=total)||!Array.isArray(candidates)||candidates.length!==Math.min(20,total-offset))invalid();
 const groups=Object.entries(DOCUMENT_TOPIC_LABELS).map(([analysisType])=>({analysisType,matches:[]})),unclassified=[],seen=new Set();let bytes=0;
 for(const c of candidates){
  if(!c||!hash(c.id)||seen.has(c.id)||!hash(c.quoteHash)||typeof c.text!=='string'||!c.text||c.text.length>2000)invalid();
  seen.add(c.id);bytes+=new TextEncoder().encode(c.text).length;if(bytes>65536)invalid();
  let classified=false;
  for(const group of groups){const terms=[];
   for(const [type,ruleId,pattern] of rules){if(type!==group.analysisType)continue;const match=pattern.exec(c.text);if(match)terms.push({ruleId,start:match.index,end:match.index+match[0].length});}
   if(terms.length){classified=true;group.matches.push({candidateId:c.id,quoteHash:c.quoteHash,terms});}
  }
  if(!classified)unclassified.push({candidateId:c.id,quoteHash:c.quoteHash});
 }
 return {schemaVersion:1,policyVersion:DOCUMENT_TOPIC_POLICY,method:'LEXICAL_HINTS',scope:'CURRENT_SCREENED_PAGE',offsetUnit:'UTF16',offsetOrigin:'CANDIDATE_TEXT',semanticValidation:'NOT_RUN',mandatoryDetermination:'NOT_RUN',coverage:{offset,returned:candidates.length,totalCandidates:total,outsidePageCandidates:total-candidates.length,unclassified:unclassified.length},groups,unclassified};
}
export function verifyDocumentTopicHints(hints,page){
 // Exact recomputation binds every classification and match range to the already
 // verified page. It cannot silently omit unmatched lines or invent certainty.
 if(JSON.stringify(hints)!==JSON.stringify(buildDocumentTopicHints(page)))invalid();
 return hints;
}
