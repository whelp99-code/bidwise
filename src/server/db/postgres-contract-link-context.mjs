import {WorkflowError,validateWorkflowState} from '../../domain/workflow.mjs';
import {validateContractLinkTarget} from '../../domain/contract-link.mjs';
import {readCanonicalTenderInTransaction} from './postgres-workspace.mjs';
import {readCanonicalContractInTransaction} from './postgres-contract-read.mjs';
import {validateOutcomeProof} from './postgres-final-winner-read.mjs';
const fail=code=>{throw new WorkflowError(code);};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const text=v=>typeof v==='string'&&v.length>0&&v.length<=200&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
const time=v=>{if(!(v instanceof Date)||!Number.isFinite(v.getTime()))fail('STATE_INVALID');return v.toISOString();};
function winningEvent(row,t,state,asOf){
 const r=row?.result,d=row?.detail;
 if(!row||!uuid(row.id)||!uuid(row.actor_id)||row.organization_id!==t.principal.organizationId||row.tender_id!==t.tenderId||row.event_type!=='CONFIRM_WIN'||!exact(r,['organizationId','tenderId','state','auditEventId'])||r.organizationId!==row.organization_id||r.tenderId!==row.tender_id||r.auditEventId!==row.id)fail('STATE_INVALID');
 validateWorkflowState(structuredClone(r.state));
 if(r.state.cancellation!==null)fail('STATE_INVALID');
 if(r.state.status!=='WON'||r.state.version>state.version||!state.submission||!state.outcome||state.cancellation!==null||state.outcome.kind!=='WON'||!text(state.outcome.awardId)||!same(r.state.outcome,state.outcome)||!same(r.state.submission,state.submission)||time(row.occurred_at)>asOf||d?.fromStatus!=='SUBMITTED'||d.toStatus!=='WON'||!['Reviewer','Admin'].includes(d.authorization?.requiredRole)||!text(d.evidence?.revisionId)||d.evidence.award?.status!=='VERIFIED'||d.evidence.award.dbLinkVerified!==true||d.evidence.award.awardId!==state.outcome.awardId)fail('STATE_INVALID');
 if(d.evidence.outcomeProof!==undefined){const p=validateOutcomeProof(d.evidence.outcomeProof);if(p.outcome!=='WON'||p.checkedAt>row.occurred_at.toISOString())fail('STATE_INVALID');}
 return {winEventId:row.id,winSourceRevision:d.evidence.revisionId,awardId:state.outcome.awardId};
}
// Not a standalone authorization endpoint: caller owns transaction and bounded
// query timeouts. Writes must serialize the organization before calling this.
export async function readContractLinkContext(client,raw){
 const t=validateContractLinkTarget(raw),{principal:p,lock}=t;
 const first=(await client.query("SELECT current_setting('transaction_isolation') isolation,clock_timestamp() at")).rows[0];
 if(first?.isolation!==(lock?'read committed':'repeatable read'))fail('STATE_INVALID');let asOf=time(first.at);
 const role=(await client.query(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${lock?' FOR SHARE':''}`,[p.organizationId,p.actorId])).rows[0]?.role;
 if(!['Viewer','Analyst','Reviewer','Admin'].includes(role))fail('NOT_FOUND');if(lock&&!['Reviewer','Admin'].includes(role))fail('FORBIDDEN');
 if(lock&&!(await client.query('SELECT id FROM tender WHERE id=$1 FOR SHARE',[t.tenderId])).rows.length)fail('NOT_FOUND');
 const current=await readCanonicalTenderInTransaction(client,{organizationId:p.organizationId,tenderId:t.tenderId,role,lock});
 const w=(await client.query(`SELECT version,state FROM workflow_record WHERE organization_id=$1 AND tender_id=$2${lock?' FOR SHARE':''}`,[p.organizationId,t.tenderId])).rows[0];
 const state=w?.state??current.tender.internal;validateWorkflowState(structuredClone(state));if(w&&w.version!==state.version)fail('STATE_INVALID');
 const source=(await client.query("SELECT t.record,EXISTS(SELECT 1 FROM tender_revision r WHERE r.entity_id=t.id AND r.disposition='CONFLICT') conflicted FROM tender t WHERE t.id=$1",[t.tenderId])).rows[0];
 if(typeof source?.conflicted!=='boolean')fail('STATE_INVALID');
 const contract=t.contractId===null?null:await readCanonicalContractInTransaction(client,{contractId:t.contractId,lock});
 if(lock)asOf=time((await client.query('SELECT clock_timestamp() at')).rows[0]?.at);
 let win={winEventId:null,winSourceRevision:null,awardId:null};
 if(state.status==='WON'){
  const rows=(await client.query(`SELECT * FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 AND event_type='CONFIRM_WIN'
    ORDER BY CASE WHEN jsonb_typeof(result->'state'->'version')='number' AND result->'state'->>'version' ~ '^[1-9][0-9]{0,9}$'
      THEN (result->'state'->>'version')::bigint ELSE NULL END DESC NULLS FIRST LIMIT 2`,[p.organizationId,t.tenderId])).rows;
  if(rows.length===2&&rows[0].result?.state?.version===rows[1].result?.state?.version)fail('STATE_INVALID');win=winningEvent(rows[0],t,state,asOf);
  if(!(await client.query('SELECT id FROM tender_revision WHERE entity_id=$1 AND id=$2',[t.tenderId,win.winSourceRevision])).rows.length)fail('STATE_INVALID');
 }
 return {asOf,principal:p,role,tenderId:t.tenderId,workflowVersion:state.version,workflowStatus:state.status,sourceRevision:current.tender.source.revisionId,sourcePayloadHash:current.payloadHash,businessType:source.record.businessType,tenderConflicted:source.conflicted,...win,
  contract:contract===null?null:{id:contract.record.id,revisionId:contract.revisionId,payloadHash:contract.record.payloadHash,businessType:contract.record.businessType,conflicted:contract.conflicted}};
}
