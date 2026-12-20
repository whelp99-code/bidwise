import {collectionQuota} from '../ingestion/collection-quota.mjs';
import { WorkflowError } from '../../domain/workflow.mjs';
import { queryInstant } from '../workspace-query.mjs';
import { isValidKstWindow } from '../ingestion/schedule-plan.mjs';
import {AWARD_CONTRACTS} from '../ingestion/award-contract.mjs';
import {CONTRACT_CONTRACTS} from '../ingestion/contract-contract.mjs';
import {readContractReferenceCoverage,validateContractReferenceCoverage} from './postgres-contract-read.mjs';

const SERVICES={tender:{id:'15129394',minutes:90,operations:['tender-service','tender-goods','tender-construction','tender-foreign'],metrics:['cards','todayQueue','trends','search','eligibility','recommendations']},award:{id:'15129397',minutes:180,operations:Object.values(AWARD_CONTRACTS).map(c=>c.operationId),metrics:['outcomes','recommendations']},contract:{id:'15129427',minutes:180,operations:Object.values(CONTRACT_CONTRACTS).map(c=>c.operationId),metrics:['outcomes','linkage']}};
const OPS=Object.values(SERVICES).flatMap(s=>s.operations);
const CODES=new Set(['INVALID_INPUT','KEY_MISSING','OPERATION_NOT_ALLOWED','REQUEST_BUDGET_EXCEEDED','DAILY_BUDGET_EXCEEDED','DB_UNAVAILABLE','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','PORTAL_ERROR','MALFORMED_RESPONSE','PAGINATION_INCONSISTENT','NORMALIZATION_FAILED','NORMALIZATION_CONFLICT','STATE_INVALID','SYNC_BUSY','RUN_INTERRUPTED','PERSIST_FAILED']);
const BUCKETS=['MISSING','RUNNING','SUCCEEDED','STALE','FAILED','INTERRUPTED','CLOCK_SKEW','INVALID_METADATA'];
CODES.add('PAUSED');
const fail=()=>{throw new WorkflowError('STATE_INVALID');};
const own=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const iso=v=>{try{if(v===null||v===undefined)fail();return queryInstant(v instanceof Date?v.toISOString():v);}catch{fail();}};
const nullable=v=>v===null||v===undefined?null:iso(v);
const count=v=>{if(typeof v!=='number'&&(typeof v!=='string'||!/^\d+$/.test(v)))fail();const n=Number(v);if(!Number.isSafeInteger(n)||n<0)fail();return n;};
const combine=states=>['ERROR','STALE','RUNNING','UNKNOWN','FRESH'].find(s=>states.includes(s))??'UNKNOWN';
const severity=status=>['FAILED','INTERRUPTED'].includes(status)?0:status==='RUNNING'?1:2;
function event(raw){
  if(!OPS.includes(raw.operation_id)||!['RUNNING','SUCCEEDED','FAILED','INTERRUPTED'].includes(raw.status)||!['PG_RUN','SOURCE_FETCH'].includes(raw.evidence))fail();
  const startedAt=iso(raw.started_at),completedAt=nullable(raw.completed_at),activityAt=iso(raw.activity_at),requests=count(raw.requests),received=count(raw.received);
  if(requests>20||activityAt<startedAt||(raw.status==='RUNNING'?completedAt!==null:completedAt===null)||completedAt!==null&&completedAt<startedAt)fail();
  if(raw.status==='SUCCEEDED'&&raw.code!==null)fail();
  if(raw.evidence==='SOURCE_FETCH'){
    const r=raw.record;
    if(!own(r)||r.operationId!==raw.operation_id||r.status!==raw.status||iso(r.startedAt)!==startedAt||iso(r.completedAt)!==completedAt||r.requests!==requests||r.received!==received||(r.code??null)!==raw.code)fail();
  }
  return {operationId:raw.operation_id,status:raw.status,startedAt,completedAt,activityAt,requests,received,code:raw.code===null?null:CODES.has(raw.code)?raw.code:'OTHER_ERROR',evidence:raw.evidence,latest:raw.latest_rank===1};
}
function validatePolicy(policy){
  if(policy===null)return;
  if(!own(policy)||typeof policy.day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(policy.day)||typeof policy.enabled!=='boolean'||!own(policy.services))fail();
  try{queryInstant(policy.day);}catch{fail();}
  if(Object.keys(policy.services).sort().join(',')!=='award,contract,tender')fail();
  for(const s of Object.keys(SERVICES)){try{collectionQuota(policy.services[s]);}catch{fail();}}
}

export function projectSourceHealth(input,asOf){
  const at=iso(asOf),day=new Date(Date.parse(at)+9*3600000).toISOString().slice(0,10);
  if(!own(input)||!['events','operations','usage','supplements'].every(k=>Array.isArray(input[k])))fail();
  const {policy}=input;validatePolicy(policy);const events=input.events.map(event);
  for(const r of input.operations)if(!OPS.includes(r.operation_id)||r.paused_reason!==null&&!['PERMANENT_UPSTREAM','DENSE_WINDOW'].includes(r.paused_reason))fail();
  for(const r of input.usage)if(!Object.hasOwn(SERVICES,r.service)||count(r.used)>count(r.budget_limit)||count(r.budget_limit)>1000||count(r.budget_limit)<1)fail();
  const services=Object.entries(SERVICES).map(([service,definition])=>{
    const settings=policy?.services[service]??null,ledger=input.usage.find(r=>r.service===service)??null;
    const currentPolicy=policy?.day===day;
    const allowance=settings===null?null:collectionQuota(settings).allowance;
    const remaining=currentPolicy&&ledger?Math.max(0,Math.min(allowance,Number(ledger.budget_limit))-Number(ledger.used)):null;
    const conflict=currentPolicy&&ledger&&Number(ledger.used)>allowance;
    const quota={basis:settings===null?'LOCAL_ESTIMATE':collectionQuota(settings).basis,day,policyDay:policy?.day??null,configuredLimit:settings?.limit??null,reportedExternalUsed:settings?.externalUsed??null,trackedLocalUsed:ledger===null?null:Number(ledger.used),ledgerLimit:ledger===null?null:Number(ledger.budget_limit),estimatedRemaining:remaining,portalRemaining:'UNKNOWN'};
    const operations=definition.operations.map(operationId=>{
      const selected=events.filter(e=>e.operationId===operationId).sort((a,b)=>b.activityAt.localeCompare(a.activityAt)||severity(a.status)-severity(b.status)||(a.latest===b.latest?0:a.latest?-1:1)||(a.evidence===b.evidence?0:a.evidence==='PG_RUN'?-1:1));
      const latest=selected[0]??null,success=selected.find(e=>e.status==='SUCCEEDED'&&e.completedAt<=at)??null;
      const ageMinutes=success===null?null:(Date.parse(at)-Date.parse(success.completedAt))/60000;
      const freshness=ageMinutes===null?'UNKNOWN':ageMinutes>definition.minutes?'STALE':'FRESH';
      const state=!latest||latest.activityAt>at?'UNKNOWN':['FAILED','INTERRUPTED'].includes(latest.status)?'ERROR':latest.status==='RUNNING'?'RUNNING':freshness;
      const stored=input.operations.find(r=>r.operation_id===operationId)??null;
      const control=!policy?'MISSING':!policy.enabled?'PAUSED':!currentPolicy?'EXPIRED':stored===null?'CONFIGURATION_MISSING':stored.paused_reason?'PAUSED':conflict?'POLICY_CONFLICT':remaining===null?'UNKNOWN_QUOTA':remaining===0?'QUOTA_EXHAUSTED':'ACTIVE';
      let checkpoint=null;
      if(stored?.window_end!==null&&stored?.window_end!==undefined){if(!isValidKstWindow(stored.window_end))fail();checkpoint={windowEnd:stored.window_end,completedAt:iso(stored.checkpoint_at),coverage:'UNKNOWN'};}
      return {operationId,status:state,lastAttempt:latest===null?null:{status:latest.status,startedAt:latest.startedAt,completedAt:latest.completedAt,requests:latest.requests,received:latest.received,code:latest.code,evidence:latest.evidence},lastSuccessAt:success?.completedAt??null,
        recordedAccess:success&&success.requests>0?'SUCCESS_RECORDED':'UNKNOWN',contract:!latest||latest.activityAt>at?'UNKNOWN':['MALFORMED_RESPONSE','PAGINATION_INCONSISTENT'].includes(latest.code)?'FAILURE_RECORDED':latest.status==='SUCCEEDED'&&latest.requests>0?'SUCCESS_RECORDED':'UNKNOWN',quality:'UNKNOWN',coverage:'UNKNOWN',freshness:{status:freshness,ageMinutes,thresholdMinutes:definition.minutes},diagnostics:latest&&latest.activityAt>at?['FUTURE_ACTIVITY']:[],control,checkpoint};
    });
    return {service,serviceId:definition.id,status:combine(operations.map(o=>o.status)),quota,operations};
  });
  const supplements=['regions','licenses'].map(kind=>{
    const counts=Object.fromEntries(BUCKETS.map(k=>[k,0]));let lastAttemptAt=null,lastSuccessAt=null;
    for(const r of input.supplements.filter(r=>r.kind===kind)){
      if(!BUCKETS.includes(r.bucket))fail();counts[r.bucket]+=count(r.n);
      const a=nullable(r.last_attempt_at),s=nullable(r.last_success_at);if(a!==null&&(lastAttemptAt===null||a>lastAttemptAt))lastAttemptAt=a;if(s!==null&&s<=at&&(lastSuccessAt===null||s>lastSuccessAt))lastSuccessAt=s;
    }
    const targets=Object.values(counts).reduce((a,b)=>a+b,0);
    const status=counts.FAILED+counts.INTERRUPTED+counts.INVALID_METADATA>0?'ERROR':counts.STALE>0?'STALE':counts.RUNNING>0?'RUNNING':targets===0||counts.MISSING+counts.CLOCK_SKEW>0?'UNKNOWN':'FRESH';
    const tender=services[0];return {kind,status,targets,counts,lastAttemptAt,lastSuccessAt,thresholdMinutes:360,snapshotValidation:'NOT_EVALUATED_IN_HEALTH_SUMMARY',control:tender.operations.every(o=>o.control==='ACTIVE')?'ACTIVE':'BLOCKED_BY_TENDER_CONTROL'};
  });
  const affected=new Set();for(const s of services)if(s.status!=='FRESH'||s.operations.some(o=>o.control!=='ACTIVE'))for(const metric of SERVICES[s.service].metrics)affected.add(metric);
  if(supplements.some(s=>s.status!=='FRESH'||s.control!=='ACTIVE'))for(const m of ['eligibility','recommendations'])affected.add(m);
  const contractReferences=input.contractReferences==null?null:validateContractReferenceCoverage(input.contractReferences);
  return {status:combine([...services.map(s=>s.status),...supplements.map(s=>s.status)]),asOf:at,scope:'STORED_DATASET',quality:'UNKNOWN',linkage:'UNKNOWN',currentApproval:'UNKNOWN',services,supplements,contractReferences,affectedMetrics:[...affected]};
}

export async function readWorkspaceSourceHealth(client,{asOf,deadline}){
  const check=()=>{if(!Number.isFinite(deadline)||performance.now()>deadline)throw new WorkflowError('DB_UNAVAILABLE');};
  const query=async(sql,args)=>{check();const result=await client.query(sql,args);check();return result.rows;};
  const events=await query(`WITH events AS (
    SELECT id::text,operation_id,status,started_at,completed_at,coalesce(completed_at,heartbeat_at) activity_at,requests::text,received::text,code,'PG_RUN'::text evidence,NULL::jsonb record FROM ingestion_run WHERE operation_id=ANY($1)
    UNION ALL SELECT id,operation_id,status,started_at,completed_at,completed_at,record->>'requests',record->>'received',record->>'code','SOURCE_FETCH',record FROM source_fetch WHERE operation_id=ANY($1)
  ), ranked AS (
    SELECT *,row_number() OVER(PARTITION BY operation_id ORDER BY activity_at DESC,CASE WHEN status IN ('FAILED','INTERRUPTED') THEN 0 WHEN status='RUNNING' THEN 1 ELSE 2 END,evidence ASC,id DESC)::int latest_rank,
      row_number() OVER(PARTITION BY operation_id,(status='SUCCEEDED' AND completed_at<=$2::timestamptz) ORDER BY activity_at DESC,evidence ASC,id DESC)::int success_rank
    FROM events
  ) SELECT * FROM ranked WHERE latest_rank=1 OR(status='SUCCEEDED' AND completed_at<=$2::timestamptz AND success_rank=1)`,[OPS,asOf]);
  const policyRows=await query('SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy WHERE singleton=true');
  const usage=await query("SELECT service,used,budget_limit FROM ingestion_daily_usage WHERE day=($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date",[asOf]);
  const operations=await query('SELECT o.operation_id,o.paused_reason,c.window_end,c.completed_at checkpoint_at FROM ingestion_scheduler_operation o LEFT JOIN ingestion_checkpoint c USING(operation_id)');
  const supplements=await query(`WITH current_runs AS (
    SELECT r.* FROM tender_supplement_run r JOIN tender t ON t.id=r.tender_id AND t.current_revision_id=r.revision_id
  ), latest AS (
    SELECT DISTINCT ON(tender_id,kind) * FROM current_runs ORDER BY tender_id,kind,sequence DESC
  ), targets AS (
    SELECT k.kind,r.started_at,r.completed_at,
      CASE WHEN r.id IS NULL THEN 'MISSING'
        WHEN r.completed_at<r.started_at THEN 'INVALID_METADATA'
        WHEN r.started_at>$1::timestamptz OR r.completed_at>$1::timestamptz THEN 'CLOCK_SKEW'
        WHEN r.status='SUCCEEDED' AND r.completed_at<$1::timestamptz-interval '6 hours' THEN 'STALE' ELSE r.status END bucket
    FROM tender t CROSS JOIN (VALUES('regions'),('licenses')) k(kind) LEFT JOIN latest r ON r.tender_id=t.id AND r.kind=k.kind
  ) SELECT kind,bucket,count(*)::text n,max(coalesce(completed_at,started_at)) last_attempt_at,
    (SELECT max(r.completed_at) FROM current_runs r WHERE r.kind=targets.kind AND r.status='SUCCEEDED') last_success_at
    FROM targets GROUP BY kind,bucket ORDER BY kind,bucket`,[asOf]);
  const contractReferences=await readContractReferenceCoverage(query);check();
  return projectSourceHealth({events,policy:policyRows[0]??null,usage,operations,supplements,contractReferences},asOf);
}
