import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setSchedulerPolicy} from '../../src/server/ingestion/scheduled-runner.mjs';

// Mutation fixture restricted to a database created by the enclosing native probe.
export async function probeQuotaReplenishment({pool,now}){
 const database=(await pool.query('SELECT current_database() name')).rows[0].name;
 assert.match(database,/^bidwise_quota_qa_[a-f0-9]{32}$/);
 const at=now().toISOString(),later=new Date(+now()+86400000).toISOString(),past=new Date(+now()-60000).toISOString();
 const day=new Date(+now()+32400000).toISOString().slice(0,10);
 const policy=(limits={},extra={})=>({version:1,day,enabled:true,services:Object.fromEntries(['tender','award','contract'].map(s=>[s,{basis:'LOCAL_CAP',limit:limits[s]??6,externalUsed:null}])),...extra});
 await setSchedulerPolicy({pool,now,policy:policy()});
 await pool.query('UPDATE ingestion_scheduler_operation SET paused_reason=NULL');
 await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id='tender-construction'");
 await pool.query("UPDATE ingestion_daily_usage SET used=CASE WHEN service='tender' THEN 5 ELSE 6 END WHERE day=$1",[day]);
 const definitions=[
  ['dual','tender-service','incremental','RETRY','QUOTA_EXHAUSTED',later],
  ['single','tender-foreign','incremental','RETRY','QUOTA_EXHAUSTED',later],
  ['backfillDual','tender-service','backfill','RETRY','QUOTA_EXHAUSTED',later],
  ['backfillSingle','tender-foreign','backfill','RETRY','QUOTA_EXHAUSTED',later],
  ['operationPaused','tender-construction','incremental','RETRY','QUOTA_EXHAUSTED',later],
  ['unchangedService','contract-service','incremental','RETRY','QUOTA_EXHAUSTED',later],
  ['transient','tender-goods','incremental','RETRY','RETRY_SCHEDULED',later],
  ['pending','tender-goods','incremental','PENDING','QUOTA_EXHAUSTED',later],
  ['jobPaused','tender-goods','incremental','PAUSED','QUOTA_EXHAUSTED',later],
  ['alreadyDue','tender-service','incremental','RETRY','QUOTA_EXHAUSTED',past]
 ];
 const jobs=Object.fromEntries(definitions.map(([name])=>[name,randomUUID()])),ids=Object.values(jobs);
 for(const [name,operation,mode,status,code,notBefore] of definitions)await pool.query(`INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,code,not_before)
   VALUES($1,$2,$3,'202609110000','202609110001',$7,$4,$5,$6)`,[jobs[name],operation,mode,status,code,notBefore,'quota-replenishment-'+name]);
 const rows=async()=>Object.fromEntries((await pool.query('SELECT id,status,code,not_before FROM ingestion_job WHERE id=ANY($1)',[ids])).rows.map(r=>[r.id,{...r,not_before:r.not_before.toISOString()}]));
 const original=await rows();
 await setSchedulerPolicy({pool,now,policy:policy({tender:9,award:9,contract:9},{enabled:false})});
 assert.deepEqual(await rows(),original);
 assert.ok((await pool.query('SELECT budget_limit FROM ingestion_daily_usage WHERE day=$1',[day])).rows.every(r=>r.budget_limit===6));
 await setSchedulerPolicy({pool,now,policy:policy()});assert.deepEqual(await rows(),original);
 await setSchedulerPolicy({pool,now,policy:policy({tender:7})});let actual=await rows();
 for(const name of ['dual','single']){assert.equal(actual[jobs[name]].not_before,at);assert.equal(actual[jobs[name]].code,null);}
 for(const [name] of definitions.filter(([name])=>!['dual','single'].includes(name)))assert.deepEqual(actual[jobs[name]],original[jobs[name]]);
 await setSchedulerPolicy({pool,now,policy:policy({tender:10})});actual=await rows();
 assert.equal(actual[jobs.backfillSingle].not_before,at);assert.deepEqual(actual[jobs.backfillDual],original[jobs.backfillDual]);
 await setSchedulerPolicy({pool,now,policy:policy({tender:12})});actual=await rows();
 assert.equal(actual[jobs.backfillDual].not_before,at);assert.deepEqual(actual[jobs.operationPaused],original[jobs.operationPaused]);
 assert.equal((await pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-construction'")).rows[0].paused_reason,'DENSE_WINDOW');
 assert.equal((await pool.query("SELECT used FROM ingestion_daily_usage WHERE day=$1 AND service='tender'",[day])).rows[0].used,5);
 const beforeConflict={jobs:await rows(),policy:(await pool.query('SELECT * FROM ingestion_scheduler_policy')).rows,usage:(await pool.query('SELECT * FROM ingestion_daily_usage ORDER BY day,service')).rows};
 await assert.rejects(setSchedulerPolicy({pool,now,policy:policy({tender:20,award:5})}),{code:'POLICY_CONFLICT'});
 assert.deepEqual({jobs:await rows(),policy:(await pool.query('SELECT * FROM ingestion_scheduler_policy')).rows,usage:(await pool.query('SELECT * FROM ingestion_daily_usage ORDER BY day,service')).rows},beforeConflict);
 await setSchedulerPolicy({pool,now,policy:policy({tender:12},{resumeOperations:['tender-construction']})});actual=await rows();
 assert.equal(actual[jobs.operationPaused].not_before,at);assert.equal(actual[jobs.operationPaused].code,null);
 for(const name of ['unchangedService','transient','pending','jobPaused','alreadyDue'])assert.deepEqual(actual[jobs[name]],original[jobs[name]]);
 return {sameDayQuotaOnlyWake:true,minimumRequestsAndBackfillHonored:true,unrelatedBackoffAndPausesPreserved:true,explicitResumeOnly:true,usagePreserved:true,conflictRollback:true};
}
