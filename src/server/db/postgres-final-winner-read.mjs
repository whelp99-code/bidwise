import {timingSafeEqual} from 'node:crypto';
import {WorkflowError} from '../../domain/workflow.mjs';
import {normalizeLiveItem} from '../ingestion/live-normalize.mjs';
import {winnerHash} from '../ingestion/final-winner-client.mjs';
import {readApprovedScopeAwardLink} from './postgres-award-link.mjs';
import {AWARD_CONTRACTS,supportsFinalWinner} from '../ingestion/award-contract.mjs';

// Versioned initial product policy, not a guarantee supplied by the portal.
export const FINAL_WINNER_MAX_AGE_MS=15*60*1000;
const fail=code=>{throw new WorkflowError(code);};
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const positive=x=>Number.isInteger(x)&&x>0;
const equal=(a,b)=>winnerHash(a)===winnerHash(b);

// Historical audit validation: timestamps are checked relative to the original
// decision, not today's clock. No private fingerprint or key identifier in audit.
export function validateOutcomeProof(p){
 if(!exact(p,['version','runId','payloadHash','scopeVersion','identityVersion','submissionEventId','openingRunId','observedAt','checkedAt','maxAgeMs','outcome'])||p.version!==1||!uuid(p.runId)||!hex(p.payloadHash)||!positive(p.scopeVersion)||!positive(p.identityVersion)||!uuid(p.submissionEventId)||!uuid(p.openingRunId)||!iso(p.observedAt)||!iso(p.checkedAt)||p.maxAgeMs!==FINAL_WINNER_MAX_AGE_MS||!['WON','LOST'].includes(p.outcome)||Date.parse(p.checkedAt)<Date.parse(p.observedAt)||Date.parse(p.checkedAt)-Date.parse(p.observedAt)>=p.maxAgeMs)fail('STATE_INVALID');
 return p;
}

// Caller holds current organization/member/tender/workflow locks. Read current
// approved context on this same connection. No HTTP or nested transaction here.
export async function readFinalWinnerCandidate(client,{principal,tenderId,revisionId,codec,scopeRepository}){
 if(!codec?.configured)fail('EVIDENCE_UNAVAILABLE');
 if(!(await client.query('SELECT pg_try_advisory_xact_lock_shared($1) acquired',[73103400])).rows[0]?.acquired)fail('EVIDENCE_UNAVAILABLE');
 const context=await scopeRepository.readOutcomeContextInTransaction(client,{principal,tenderId},codec);
 if(!supportsFinalWinner(context.businessType))fail('EVIDENCE_UNAVAILABLE');
 const operationId=AWARD_CONTRACTS[context.businessType].operationId;
 if(context.revisionId!==revisionId)fail('STALE_SOURCE');
 const row=(await client.query('SELECT * FROM final_winner_run WHERE organization_id=$1 AND tender_id=$2 ORDER BY sequence DESC LIMIT 1 FOR SHARE',[principal.organizationId,tenderId])).rows[0];
 // Latest attempt only; an old success never masks a newer failed/empty run.
 if(!row||row.status!=='SUCCEEDED')fail('EVIDENCE_UNAVAILABLE');
 const p=row.payload;
 if(!uuid(row.id)||row.organization_id!==principal.organizationId||row.tender_id!==tenderId||row.revision_id!==revisionId||!positive(row.requests)||row.requests>20||row.code!==null||!(row.started_at instanceof Date)||!(row.completed_at instanceof Date)||!exact(p,['version','source','context','observedAt','completedAt','totalCount','items'])||p.version!==1||p.source!=='DATA_GO_KR_FINAL_WINNER_LIST'||!hex(row.payload_hash)||winnerHash(p)!==row.payload_hash||winnerHash(p.context)!==row.context_hash||!iso(p.observedAt)||!iso(p.completedAt)||row.started_at.toISOString()!==p.observedAt||row.completed_at.toISOString()!==p.completedAt||!Number.isInteger(p.totalCount)||p.totalCount<0||p.totalCount>2000||!Array.isArray(p.items)||p.items.length>1||p.items.length>p.totalCount)fail('STATE_INVALID');
 if(!equal(p.context,context))fail('STALE_SOURCE');
 if(p.items.length!==1)fail('EVIDENCE_UNAVAILABLE');
 const item=p.items[0],r=item?.record;
 if(!exact(item,['record','winnerFingerprint','keyId','finalAwardDate'])||!hex(item.winnerFingerprint)||item.keyId!==codec.keyId||item.keyId!==context.identity.keyId||!r||r.operationId!==operationId||r.businessType!==context.businessType||r.kind!=='award'||r.collectedAt!==p.observedAt)fail('STATE_INVALID');
 let rebuilt;try{rebuilt=normalizeLiveItem(r.raw,{operationId,fetchedAt:p.observedAt});}catch{fail('STATE_INVALID');}
 if(!equal(r,rebuilt)||!hex(r.payloadHash)||typeof item.finalAwardDate!=='string'||!/^\d{4}-\d\d-\d\d$/.test(item.finalAwardDate)||r.raw.fnlSucsfDate!==item.finalAwardDate)fail('STATE_INVALID');
 const finalDate=new Date(item.finalAwardDate+'T00:00:00.000Z');
 if(!Number.isFinite(finalDate.getTime())||finalDate.toISOString().slice(0,10)!==item.finalAwardDate||item.finalAwardDate>new Date(Date.parse(p.observedAt)+32400000).toISOString().slice(0,10))fail('STATE_INVALID');
 const linked=await readApprovedScopeAwardLink(client,{context,awardId:r.id,payloadHash:r.payloadHash});
 // Re-read DB time after potentially waiting on award locks; expiry during the
 // wait cannot be revived by an application-supplied clock or completion time.
 const at=(await client.query('SELECT clock_timestamp() at')).rows[0]?.at;
 if(!(at instanceof Date)||!Number.isFinite(at.getTime()))fail('STATE_INVALID');
 const checkedAt=at.toISOString();
 if(Date.parse(p.completedAt)<Date.parse(p.observedAt)||Date.parse(p.completedAt)>at.getTime())fail('STATE_INVALID');
 if(Date.parse(p.observedAt)>at.getTime()||at.getTime()-Date.parse(p.observedAt)>=FINAL_WINNER_MAX_AGE_MS||Date.parse(context.identity.validUntil)<=at.getTime())fail('EVIDENCE_UNAVAILABLE');
 const outcome=timingSafeEqual(Buffer.from(item.winnerFingerprint,'hex'),Buffer.from(context.identity.fingerprint,'hex'))?'WON':'LOST';
 const proof=validateOutcomeProof({version:1,runId:row.id,payloadHash:row.payload_hash,scopeVersion:context.scopeVersion,identityVersion:context.identity.version,submissionEventId:context.submissionEventId,openingRunId:context.openingRunId,observedAt:p.observedAt,checkedAt,maxAgeMs:FINAL_WINNER_MAX_AGE_MS,outcome});
 return {proof,checkedAt,candidate:{awardId:r.id,outcome,observedAt:p.observedAt,expiresAt:new Date(Math.min(Date.parse(p.observedAt)+FINAL_WINNER_MAX_AGE_MS,Date.parse(context.identity.validUntil))).toISOString(),noticeNo:context.noticeNo,noticeOrd:context.noticeOrd,bidClsfcNo:context.bidClsfcNo,rbidNo:context.rbidNo},evidence:{revisionId,eligibility:'UNKNOWN',award:{status:'VERIFIED',awardId:r.id,awardRevisionId:linked.awardRevisionId,dbLinkVerified:true},cancel:{status:'UNKNOWN',sourceRecordId:null,dbLinkVerified:false}}};
}

export async function readFinalWinnerEvidence(client,{command,...options}){
 const result=await readFinalWinnerCandidate(client,options);
 if(command.payload.awardId!==result.evidence.award.awardId||command.type!==(result.proof.outcome==='WON'?'CONFIRM_WIN':'CONFIRM_LOSS'))fail('LINK_UNCERTAIN');
 return result;
}
