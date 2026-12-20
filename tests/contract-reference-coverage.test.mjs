import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {readContractReferenceCoverage,validateContractReferenceCoverage} from '../src/server/db/postgres-contract-read.mjs';

function row(extra={},matching=1){
 const raw={untyCntrctNo:'CONTRACT-TEST',ntceNo:'NOTICE-TEST',cntrctNm:'Synthetic contract',totCntrctAmt:'1000',rgstDt:'2026-09-01 09:00:00',...extra};
 const r=normalizeLiveItem(raw,{operationId:'contract-service',fetchedAt:'2026-09-03T00:00:00.000Z'}),date=x=>x===null?null:new Date(x);
 return {id:r.id,source:r.source,business_type:r.businessType,natural_key:r.naturalKey,notice_no:r.noticeNo,notice_ord:r.noticeOrd,current_revision_id:'revision',revision_id:'revision',revision_entity_id:r.id,disposition:'CURRENT',redaction:'ALLOWLIST_V1',record:r,revision_record:structuredClone(r),source_raw:raw,source_operation_id:r.operationId,payload_hash:r.payloadHash,title:r.title,amount:r.amount,revision_time:date(r.revisionTime),deadline:date(r.deadline),source_as_of:date(r.sourceAsOf),collected_at:date(r.collectedAt),conflicted:false,matching_tenders:matching};
}
test('one bounded query separates all reference failures without claiming linkage or leaking rows',async()=>{
 const invalid=row();invalid.source_raw={...invalid.source_raw,cntrctNm:'PRIVATE-POISON'};
 const rows=[row(),row({},2),row({},0),row({ntceNo:null}),row({ntceNo:' bad '}),row({bidNtceNo:'OTHER'}),{...row(),conflicted:true},invalid];
 let calls=0;
 const result=await readContractReferenceCoverage(async(sql,args)=>{calls++;assert.deepEqual(args,[1001]);assert.match(sql,/least\(count\(\*\),2\)/);assert.match(sql,/m.business_type=c.business_type/);return rows;});
 assert.equal(calls,1);assert.equal(result.scanned,8);assert.equal(result.hasMore,false);assert.deepEqual(Object.values(result.counts),Array(8).fill(1));
 assert.ok(!JSON.stringify(result).includes('PRIVATE-POISON'));assert.ok(!JSON.stringify(result).includes('NOTICE-TEST'));assert.equal(result.linkage,undefined);
});
test('empty and capped samples are explicit; legacy immutable projections remain valid',async()=>{
 const empty=await readContractReferenceCoverage(async()=>[]);assert.equal(empty.scanned,0);assert.equal(empty.hasMore,false);
 const legacy=row();legacy.record.noticeNo=null;legacy.revision_record.noticeNo=null;legacy.notice_no=null;
 assert.equal((await readContractReferenceCoverage(async()=>[legacy])).counts.SINGLE_NOTICE_MATCH,1);
 const sample=await readContractReferenceCoverage(async()=>Array.from({length:1001},()=>row()));assert.equal(sample.scanned,1000);assert.equal(sample.hasMore,true);assert.equal(sample.counts.SINGLE_NOTICE_MATCH,1000);
});
test('coverage validates numeric totals and propagates database failure rather than zero',async()=>{
 const good=await readContractReferenceCoverage(async()=>[row()]);
 for(const mutate of [v=>v.scanned=-1,v=>v.scanned=1001,v=>v.hasMore=true,v=>v.counts.SINGLE_NOTICE_MATCH='1',v=>v.counts.INVALID_SOURCE=1,v=>delete v.counts.INVALID_SOURCE,v=>v.counts.EXTRA=0,v=>v.scope='NATIONAL',v=>v.limit=100]){const v=structuredClone(good);mutate(v);assert.throws(()=>validateContractReferenceCoverage(v),{code:'STATE_INVALID'});}
 await assert.rejects(readContractReferenceCoverage(async()=>{throw new Error('DB_UNAVAILABLE');}),/DB_UNAVAILABLE/);
 for(const mutate of [r=>r.revision_id='wrong',r=>r.redaction='NONE',r=>r.source_operation_id='contract-foreign',r=>r.matching_tenders='1',r=>r.matching_tenders=3,r=>r.record=null]){const r=row();mutate(r);assert.equal((await readContractReferenceCoverage(async()=>[r])).counts.INVALID_SOURCE,1);}
});
