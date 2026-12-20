import {createHash} from 'node:crypto';
import {WorkflowError} from '../domain/workflow.mjs';
import {detectPromptInjection} from './ai-analysis.mjs';

export const ANALYSIS_TYPES=Object.freeze(['TENDER_SUMMARY','ELIGIBILITY_CANDIDATES','SUBMISSION_DOCUMENTS','SCHEDULE_EXTRACTION','RISK_EXTRACTION']);
const sha=v=>createHash('sha256').update(v).digest('hex');
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\u0000-\u001f\u007f]/.test(v);
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const fail=()=>{throw new WorkflowError('STATE_INVALID');};
const privateText=/(?:[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\b\d{3}-\d{2}-\d{5}\b|\b\d{6}-[1-4]\d{6}\b|\b0(?:10|2|[3-6]\d|70)[- .]?\d{3,4}[- .]?\d{4}\b|(?:service.?key|password|secret|token|인증키|비밀번호)\s*[:=])/i;
const unsafe=v=>{
 const normalized=v.normalize('NFKC').replace(/[\u200b-\u200d\u2060\ufeff]/g,'');
 const email=normalized.includes('@')&&normalized.split(/\s+/u).some(token=>{const at=token.indexOf('@');return at>0&&token.slice(at+1).includes('.');});
 return privateText.test(normalized)||email||/(?:\+82[- .]?(?:10|2|[3-6]\d|70)[- .]?\d{3,4}[- .]?\d{4}|\b(?:\d{10}|\d{13})\b)/.test(normalized)||detectPromptInjection(v).detected||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
};

// This is an input dossier and extractive baseline, not a generative model.
// Caller supplies only the verified current tender and same-revision supplements.
// No company profile, workflow state, raw arbitrary fields or credentials enter it.
export function buildGroundedAnalysis({tender,supplements,asOf,conflicted}){
 if(!object(tender)||!hash(tender.id)||!id(tender.source?.revisionId)||!id(tender.source?.sourceRecordId)||!hash(tender.official?.revisionHash)||!instant(asOf)||typeof conflicted!=='boolean')fail();
 const sources=[],groups=Object.fromEntries(ANALYSIS_TYPES.map(k=>[k,[]]));let bytes=0,excluded=0,limited=0;
 function add(type,path,text,kind='OFFICIAL_FIELD',recordId=tender.source.sourceRecordId){
  if(text===null||text===undefined||text==='')return;
  if(typeof text!=='string')fail();
  if(unsafe(text)){excluded++;return;}
  const size=Buffer.byteLength(text);
  if(text.length>4000||sources.length>=64||bytes+size>65536){limited++;return;}
  const sourceId=sha(JSON.stringify([tender.source.revisionId,kind,recordId,path,text]));
  const source={id:sourceId,kind,recordId,path,text,quoteHash:sha(text)};sources.push(source);bytes+=size;
  groups[type].push({status:'DRAFT',value:text,citations:[{sourceId,start:0,end:text.length,quoteHash:source.quoteHash}]});
 }
 add('TENDER_SUMMARY','official.title',tender.official.title);
 add('TENDER_SUMMARY','official.agency',tender.official.agency);
 add('SCHEDULE_EXTRACTION','official.deadline',tender.official.deadline);
 const supplementStates={};
 for(const kind of ['regions','licenses']){
  const s=supplements?.[kind];
  if(!s||!['NOT_COLLECTED','READY','EMPTY_UNVERIFIED','RUNNING','FAILED','INTERRUPTED'].includes(s.status))fail();
  supplementStates[kind]=s.status;
  if(s.status!=='READY')continue; // A retained old success never hides latest failure.
  if(!object(s.snapshot)||s.snapshot.tenderId!==tender.id||s.snapshot.revisionId!==tender.source.revisionId||!Array.isArray(s.snapshot.items)||s.snapshot.items.length>2000||!instant(s.observedAt)||s.observedAt>asOf||!id(s.lastAttempt?.id))fail();
  for(const [index,row] of s.snapshot.items.entries()){
   if(!object(row))fail();
   for(const field of kind==='regions'?['prtcptPsblRgnNm']:['lcnsLmtNm','permsnIndstrytyList','indstrytyMfrcFldList'])add('ELIGIBILITY_CANDIDATES',`${kind}.items[${index}].${field}`,row[field],'SUPPLEMENT_FIELD',s.lastAttempt.id);
  }
 }
 const analyses=ANALYSIS_TYPES.map(analysisType=>({analysisType,items:groups[analysisType].length?groups[analysisType]:[{status:'UNKNOWN',value:null,reason:'NO_VERIFIED_SOURCE',citations:[]}]}));
 const dossier={schemaVersion:1,tenderId:tender.id,revisionId:tender.source.revisionId,payloadHash:tender.official.revisionHash,asOf,status:conflicted?'CONFLICT':excluded||limited?'REVIEW_REQUIRED':'DRAFT',method:'EXTRACTIVE_BASELINE',providerState:'NOT_CONFIGURED',promptVersion:'grounded-procurement-v1',modelVersion:null,externalTransfer:false,toolUse:false,coverage:{documents:'NOT_INGESTED',supplements:supplementStates,excluded,limited},sources,analyses};
 validateGroundedOutput(dossier.analyses,dossier.sources);
 return dossier;
}

// Applied to the baseline now and to provider outputs before future publication.
// Passing proves shape and exact quotation support, not semantic correctness.
export function validateGroundedOutput(analyses,sources){
 if(!Array.isArray(sources)||sources.length>64||!Array.isArray(analyses)||analyses.length!==5)fail();
 const map=new Map();let bytes=0;
 for(const s of sources){if(!exact(s,['id','kind','recordId','path','text','quoteHash'])||!hash(s.id)||map.has(s.id)||!['OFFICIAL_FIELD','SUPPLEMENT_FIELD'].includes(s.kind)||!id(s.recordId)||typeof s.path!=='string'||!s.path||s.path.length>200||typeof s.text!=='string'||!s.text||s.text.length>4000||unsafe(s.text)||s.quoteHash!==sha(s.text))fail();map.set(s.id,s);bytes+=Buffer.byteLength(s.text);}
 if(bytes>65536)fail();
 const types=new Set();
 for(const analysis of analyses){
  if(!exact(analysis,['analysisType','items'])||!ANALYSIS_TYPES.includes(analysis.analysisType)||types.has(analysis.analysisType)||!Array.isArray(analysis.items)||!analysis.items.length||analysis.items.length>64)fail();types.add(analysis.analysisType);
  for(const item of analysis.items){
   if(item?.status==='UNKNOWN'){if(!exact(item,['status','value','reason','citations'])||item.value!==null||item.reason!=='NO_VERIFIED_SOURCE'||!Array.isArray(item.citations)||item.citations.length)fail();continue;}
   if(!exact(item,['status','value','citations'])||item.status!=='DRAFT'||typeof item.value!=='string'||!item.value||item.value.length>4000||unsafe(item.value)||!Array.isArray(item.citations)||item.citations.length<1||item.citations.length>4)fail();
   for(const c of item.citations){const source=map.get(c?.sourceId);if(!exact(c,['sourceId','start','end','quoteHash'])||!source||!Number.isInteger(c.start)||!Number.isInteger(c.end)||c.start<0||c.end<=c.start||c.end>source.text.length||c.quoteHash!==sha(source.text.slice(c.start,c.end)))fail();}
  }
 }
 return true;
}
