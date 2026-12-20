import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {auditStoredData,storedDataQuery,summarizeStoredData} from '../scripts/deployment/stored-data-quality.mjs';
const at='2026-09-12T00:00:00.000Z';
function row(kind='tender',business='service',extra={}){
 const raw={bidNtceNo:'SYNTHETIC-1',bidNtceOrd:'001',bidNtceNm:'합성 공고',rgstDt:'2026-09-12 08:00:00',...(kind==='contract'?{untyCntrctNo:'SYNTHETIC-C1',cntrctNm:'합성 계약'}:{}),...extra};
 const r=normalizeLiveItem(raw,{operationId:`${kind}-${business}`,fetchedAt:at});
 return {kind,id:r.id,source:r.source,business_type:business,natural_key:r.naturalKey,notice_no:r.noticeNo,current_revision_id:'revision-1',title:r.title,amount:r.amount,deadline:r.deadline,source_as_of:r.sourceAsOf,collected_at:r.collectedAt,record:r,revision_id:'revision-1',revision_entity_id:r.id,source_record_id:'source-1',payload_hash:r.payloadHash,notice_ord:r.noticeOrd,revision_time:r.revisionTime,disposition:'CURRENT',revision_record_matches:true,revision_record:structuredClone(r),source_raw:structuredClone(raw),source_operation_id:r.operationId,redaction:'ALLOWLIST_V1'};
}
const segment=(result,id)=>result.segments.find(s=>s.operationId===id);
test('empty snapshot is zero stored rows, not a national quality PASS',()=>{
 const v=summarizeStoredData([],at);assert.equal(v.totalRows,0);assert.equal(v.segments.length,12);assert.equal(v.populationQuality,'UNKNOWN');assert(v.segments.every(s=>s.checks.missingTitle.rate===null));
});
test('complete chain and typed nulls are measured without classifying optional missing values as corruption',()=>{
 const v=summarizeStoredData([row()],at),s=segment(v,'tender-service');assert.equal(v.structuralIssueRows,0);assert.equal(s.rows,1);assert.deepEqual(s.checks.missingDeadline,{count:1,denominator:1,rate:1});assert.equal(s.checks.missingBothContractDates.rate,null);assert.equal(s.checks.missingAmount.count,1);assert(!JSON.stringify(v).includes('SYNTHETIC-1'));
});
test('chain, hash reconstruction and materialized column drift are independent diagnostics',()=>{
 const a=row(),b=row('tender','goods'),c=row('tender','construction');a.disposition='OLDER';b.record.payloadHash='wrong';b.revision_record=structuredClone(b.record);b.payload_hash='wrong';c.title='wrong';
 const v=summarizeStoredData([a,b,c],at);assert.equal(v.structuralIssueRows,3);assert.equal(segment(v,'tender-service').checks.chainMismatch.count,1);assert.equal(segment(v,'tender-goods').checks.canonicalMismatch.count,1);assert.equal(segment(v,'tender-construction').checks.columnMismatch.count,1);
});
test('future collection, duplicate excess rows and negative values cannot silently pass',()=>{
 const a=row();a.collected_at='2027-01-01T00:00:00.000Z';a.amount=-1;
 const v=summarizeStoredData([a,structuredClone(a)],at),s=segment(v,'tender-service');assert.equal(v.structuralIssueRows,2);assert.equal(s.checks.futureCollectedAt.count,2);assert.equal(s.checks.negativeAmount.count,2);assert.equal(s.checks.duplicateNaturalKey.count,1);
});
test('award references require same business and literal order; contract is number-reference only',()=>{
 const data=[row(),row('award'),row('award','goods'),row('contract')];
 let v=summarizeStoredData(data,at);assert.equal(segment(v,'award-service').references.EXACT_NOTICE_ORDER_REFERENCE,1);assert.equal(segment(v,'award-goods').references.NO_STORED_NOTICE,1);assert.equal(segment(v,'contract-service').references.SINGLE_NOTICE_REFERENCE,1);
 v=summarizeStoredData([row(),row('award','service',{bidNtceOrd:'1'})],at);assert.equal(segment(v,'award-service').references.ORDER_MISMATCH,1);
 assert.equal(v.companyWin,'UNKNOWN');
});
test('corrupt outcome or matching tender cannot produce a positive reference even when rows are reordered',()=>{
 const tender=row(),award=row('award');tender.title='drift';
 assert.equal(segment(summarizeStoredData([award,tender],at),'award-service').references.INVALID_TENDER_SOURCE,1);
 award.redaction='OTHER';assert.equal(segment(summarizeStoredData([award,row()],at),'award-service').references.INVALID_SOURCE,1);
});
test('legacy contract notice-only projection is separated from arbitrary corruption',()=>{
 const a=row('contract','service',{bidNtceNo:undefined,ntceNo:'SYNTHETIC-1'});a.record.noticeNo=null;a.revision_record.noticeNo=null;a.notice_no=null;
 let v=summarizeStoredData([row(),a],at);assert.equal(v.structuralIssueRows,0);assert.equal(segment(v,'contract-service').checks.legacyNoticeProjection.count,1);assert.equal(segment(v,'contract-service').references.SINGLE_NOTICE_REFERENCE,1);
 a.record.title='drift';v=summarizeStoredData([a],at);assert.equal(v.structuralIssueRows,1);
});
test('scope and SQL identifiers are allowlisted and payload size is bounded',()=>{
 assert.throws(()=>storedDataQuery('tender; DROP'),/KIND_INVALID/);assert.match(storedDataQuery('award'),/LEFT JOIN award_revision/);assert.throws(()=>summarizeStoredData(Array(50001).fill(row()),at),/INPUT_INVALID/);assert.throws(()=>summarizeStoredData([{kind:'other'}],at),/SCOPE_INVALID/);
});
function mockPool({identity={},queryFailure=false,tooMany=false,snapshot=[],replayPage=false,emptyPage=false}={}){
 const commands=[];let released=false;
 const client={query:async(sql,args)=>{commands.push({sql,args});if(sql.startsWith('SELECT current_database'))return{rows:[{database:'bidwise_internal',db_user:'exampleuser',port:'55439',read_only:'on',as_of:new Date(at),...identity}]};if(sql.startsWith("SELECT 'tender' kind,count")){if(queryFailure)throw Error('private SQL sentinel');return{rows:['tender','award','contract'].map(kind=>({kind,n:tooMany?50001:snapshot.filter(r=>r.kind===kind).length}))};}if(sql.startsWith("SELECT '")){const kind=sql.match(/^SELECT '([^']+)'/)[1];return{rows:emptyPage?[]:snapshot.filter(r=>r.kind===kind&&(replayPage||args[1]===null||r.id>args[1])).sort((a,b)=>a.id<b.id?-1:1).slice(0,args[0])};}return{rows:[]};},release:()=>released=true};
 return{pool:{connect:async()=>client},commands,get released(){return released;}};
}
test('audit owns one repeatable-read read-only transaction and no output contains arbitrary query text',async()=>{
 const m=mockPool(),v=await auditStoredData(m.pool);assert.equal(v.totalRows,0);assert.equal(m.commands[0].sql,'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');assert.equal(m.commands.at(-1).sql,'COMMIT');assert(m.released);assert.equal(m.commands.filter(c=>c.sql.startsWith("SELECT '")).length,1);
});
test('target rejection, query failure, and full-snapshot size limit rollback and release',async()=>{
 for(const options of [{identity:{database:'other'}},{identity:{read_only:'off'}},{queryFailure:true},{tooMany:true}]){const m=mockPool(options);await assert.rejects(auditStoredData(m.pool));assert.equal(m.commands.at(-1).sql,'ROLLBACK');assert(m.released);assert(!m.commands.some(c=>/^(DROP|CREATE|INSERT|UPDATE|DELETE)/.test(c.sql)));}
});
test('snapshot pagination consumes every row once and binds a strictly advancing cursor',async()=>{
 const snapshot=Array.from({length:1201},(_,i)=>row('tender','service',{bidNtceNo:`SYNTHETIC-${i}`}));const m=mockPool({snapshot}),v=await auditStoredData(m.pool);
 assert.equal(v.totalRows,1201);assert.equal(v.structuralIssueRows,0);const pages=m.commands.filter(c=>c.sql.includes('LEFT JOIN tender_revision'));assert.equal(pages.length,2);assert.equal(pages[0].args[0],1000);assert.equal(pages[0].args[1],null);assert.equal(pages[1].args[0],201);assert.equal(pages[1].args[1],snapshot.map(r=>r.id).sort()[999]);
});
test('empty and replayed pages fail without claiming a complete snapshot',async()=>{
 const snapshot=Array.from({length:1001},(_,i)=>row('tender','service',{bidNtceNo:`SYNTHETIC-${i}`}));
 for(const options of [{emptyPage:true},{replayPage:true}]){const m=mockPool({snapshot,...options});await assert.rejects(auditStoredData(m.pool),/SCAN_INCONSISTENT/);assert.equal(m.commands.at(-1).sql,'ROLLBACK');assert(m.released);}
});
test('SQL revision equality must be explicitly true, not absent or truthy text',()=>{
 for(const value of [false,null,undefined,'true']){const a=row();a.revision_record_matches=value;assert.equal(summarizeStoredData([a],at).structuralIssueRows,1);}
});
