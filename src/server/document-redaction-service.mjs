import {WorkflowError} from '../domain/workflow.mjs';
import {validateDocumentDecisionTarget} from '../domain/document-decision.mjs';
import {createGenerativeSourceReader} from './generative-source.mjs';
import {createPostgresDocumentRedactionRepository} from './db/postgres-document-redactions.mjs';

export const REDACTION_HTTP_MAX_BYTES=2*1024*1024;
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const fail=code=>{throw new WorkflowError(code);};
const flags={analysisReady:false,publicationAllowed:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN'};
const fields=(value,keys)=>Object.fromEntries(keys.map(key=>[key,value[key]]));
const summary=r=>({...fields(r,['version','requestId','actorId','actorRole','recordedAt','policyVersion','scopeHash','resultHash','decision','reviewedAllEdits','acknowledgedSourceLimits','coverage','sourceSafety','parserWarnings','needsOcr']),...flags});
function pageOptions({sourceOffset=0,scopeHash=null,version=null}={}){
 if(!Number.isInteger(sourceOffset)||sourceOffset<0||sourceOffset>32767||(scopeHash!==null&&!hash(scopeHash))||(version!==null&&(!Number.isInteger(version)||version<0||version>2147483647))||(scopeHash===null)!==(version===null)||sourceOffset>0&&scopeHash===null)fail('VALIDATION_ERROR');
 return {sourceOffset,scopeHash,version};
}
function bounded(value){if(Buffer.byteLength(JSON.stringify(value))>REDACTION_HTTP_MAX_BYTES)fail('STATE_INVALID');return value;}

// A browser DTO, NOT the native manifest. Send only one screened-text page and
// its provenance; never serialize the complete dossier or historical edit sets.
export function documentRedactionView(state,rawOptions={}){
 const {sourceOffset,scopeHash,version}=pageOptions(rawOptions);
 if(scopeHash!==null&&scopeHash!==state.scopeHash)fail('STALE_SOURCE');
 if(version!==null&&version!==state.version)fail('STALE_VERSION');
 const p=state.preview,m=p.manifest;
 if(!['PASS','BLOCKED'].includes(m.sourceSafety)||m.sourceSafety==='BLOCKED'&&p.sources.length)fail('STATE_INVALID');
 if(sourceOffset>0&&sourceOffset>=p.sources.length)fail('VALIDATION_ERROR');
 const sources=p.sources.slice(sourceOffset,sourceOffset+20),byId=new Map(m.provenance.map(v=>[v.sourceId,v]));
 if(sources.some(s=>!byId.has(s.id)))fail('STATE_INVALID');
 return bounded({schemaVersion:1,tenderId:state.tenderId,documentId:state.documentId,scope:state.scope,scopeHash:state.scopeHash,version:state.version,validity:state.validity,
  current:state.current?{...summary(state.current),edits:state.current.edits}:null,
  history:state.history.slice(0,20).map(summary),historyHasMore:state.historyHasMore,
  preview:{status:p.status,resultHash:p.resultHash,coverage:m.coverage,sourceSafety:m.sourceSafety,parserWarnings:m.parserWarnings,needsOcr:m.needsOcr,
   sourceOffset,nextSourceOffset:sourceOffset+20<p.sources.length?sourceOffset+20:null,sourceCount:p.sources.length,
   sources:sources.map(s=>({id:s.id,text:s.text,quoteHash:s.quoteHash,provenance:byId.get(s.id)})),...flags},...flags});
}

// Selection is rebuilt from a validated target on every call. Organization and
// active Reviewer/Admin checks occur in the repository before native private IO.
export function createDocumentRedactionService({pool,documentReviewReader,clock=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof documentReviewReader!=='function'||typeof clock!=='function')throw TypeError('REDACTION_CONFIG_INVALID');
 const repository=t=>createPostgresDocumentRedactionRepository({pool,redactionReader:createGenerativeSourceReader({documentReviewReader:documentReviewReader.forPrincipal?.(t.principal)??documentReviewReader,documentIds:[t.documentId],clock})});
 return {
  async readOriginals({principal,tenderId,documentId,scopeHash,version,spanOffset=0}={}){const t=validateDocumentDecisionTarget({principal,tenderId,documentId}),r=await repository(t).readOriginals({...t,scopeHash,version,spanOffset});return bounded(r);},
  async get({principal,tenderId,documentId,...options}={}){const t=validateDocumentDecisionTarget({principal,tenderId,documentId}),page=pageOptions(options);return documentRedactionView(await repository(t).get(t),page);},
  async execute({principal,tenderId,documentId,command}={}){const t=validateDocumentDecisionTarget({principal,tenderId,documentId}),r=await repository(t).execute({...t,command});return bounded({recorded:{...summary(r.recorded),edits:r.recorded.edits},replayed:r.replayed,validity:r.validity,...flags});}
 };
}
