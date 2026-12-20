import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { METRIC_EXAMPLES,isContractCoverage,isStaffAvailability } from '../public/company-metric-values.js';
import { COMPANY_FACT_TYPES,parseCompanyFactValue,formatCompanyFactValue } from '../public/company-fact-types.js';
import { validateCompanyProfile } from '../src/domain/company-profile.mjs';
import { deriveScopedCompanyMetrics } from '../src/domain/company-metrics.mjs';
function fixture(){const facts=[['PERFORMANCE.contracts',structuredClone(METRIC_EXAMPLES.contracts)],['CAPACITY.staff',structuredClone(METRIC_EXAMPLES.staff)],['BUSINESS.keywords',['CCTV']],['BUSINESS.categoryCodes',['001']]].map(([kind,value])=>({id:randomUUID(),kind,value,evidenceRef:randomUUID(),validUntil:null}));return{evaluationAt:'2026-09-09T00:00:00.000Z',profileVersion:1,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts},reviews:{profileVersion:1,scope:'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY',items:facts.map(f=>({factId:f.id,version:1,profileVersion:1,status:'APPROVED',evidenceId:f.evidenceRef,contentHash:'a'.repeat(64),reviewedAt:'2026-09-08T00:00:00.000Z'}))},scope:{periodFrom:'2023-09-09',periodThrough:'2026-09-09',categoryCodes:['001'],agencyCode:'기관 코드',agencyGroupCode:'G1',staffFrom:'2026-09-09',staffThrough:'2026-09-30',requiredStaff:2}};}
test('four new metric values round-trip existing profile contracts without coercion',()=>{
 const v=fixture();assert.equal(Object.keys(COMPANY_FACT_TYPES).length,19);
 for(const f of v.profile.facts)assert.deepEqual(parseCompanyFactValue(f.kind,formatCompanyFactValue(f.kind,f.value)),f.value);
 assert.deepEqual(validateCompanyProfile(v.profile),v.profile);assert.equal(isStaffAvailability({from:'2026-09-09',through:'2026-09-30',availableStaff:0}),true);
 for(const mutate of [v=>v.coverage.complete=false,v=>v.contracts.push({...v.contracts[0]}),v=>v.contracts[0].amountWon='1000',v=>v.contracts[0].categoryCodes=['other'],v=>v.contracts[0].completedOn='2026-02-30',v=>v.contracts[0].completedOn='2020-01-01',v=>v.contracts[0].extra=true]){const c=structuredClone(METRIC_EXAMPLES.contracts);mutate(c);assert.equal(isContractCoverage(c),false);assert.throws(()=>parseCompanyFactValue('PERFORMANCE.contracts',JSON.stringify(c)));}
 assert.equal(isStaffAvailability({...METRIC_EXAMPLES.staff,availableStaff:false}),false);assert.equal(isStaffAvailability({...METRIC_EXAMPLES.staff,through:'2026-09-01'}),false);
 for(const raw of ['{"from":"2026-09-09","through":"2026-09-30","availableStaff":0,"availableStaff":2}', '{"from":"2026-09-09","through":"2026-09-30","availableStaff":0,"available\\u0053taff":2}'])assert.throws(()=>parseCompanyFactValue('CAPACITY.staff',raw),/중복 키/);
 const duplicateNested=JSON.stringify(METRIC_EXAMPLES.contracts).replace('"complete":true','"complete":false,"complete":true');assert.throws(()=>parseCompanyFactValue('PERFORMANCE.contracts',duplicateNested),/중복 키/);
 const literals=structuredClone(METRIC_EXAMPLES.contracts);literals.contracts[0].contractId='문자 { "complete":true, : [] }';assert.deepEqual(parseCompanyFactValue('PERFORMANCE.contracts',JSON.stringify(literals)),literals);
});
test('scoped metrics count unique contracts once and preserve approved evidence',()=>{
 const v=fixture(),records=v.profile.facts[0].value;records.coverage.categoryCodes.push('002');const r=records.contracts[0];r.categoryCodes=['001','002'];r.agencyGroupCode='G1';records.contracts.push({...r,contractId:'other',categoryCodes:['002'],agencyCode:'기관2',amountWon:500});
 let out=deriveScopedCompanyMetrics(v);assert.equal(out.performance.count,1);assert.equal(out.performance.amountWon,1000000);assert.equal(out.agency.sameAgencyCount,1);assert.equal(out.agency.similarAgencyCount,0);assert.equal(out.staff.meets,true);assert.deepEqual(out.domain['BUSINESS.keywords'].value,['CCTV']);
 v.scope.categoryCodes=['001','002'];out=deriveScopedCompanyMetrics(v);assert.equal(out.performance.count,2);assert.equal(out.performance.amountWon,1000500);assert.equal(out.agency.similarAgencyCount,1);
 out.performance.evidenceRefs[0].hash='changed';assert.equal(v.reviews.items[0].contentHash,'a'.repeat(64));
 assert.deepEqual(out.metricScope,v.scope);out.metricScope.categoryCodes.push('detached');assert.equal(v.scope.categoryCodes.length,2);
 for(const metric of [out.performance,out.agency,out.staff,...Object.values(out.domain)]){assert.equal(metric.attestation,'HUMAN_REVIEWED_DECLARATION');assert.equal(metric.legalEligibility,'NOT_DETERMINED');}
});
test('unreviewed expired stale missing coverage never becomes zero or qualifying totals',()=>{
 for(const mutate of [v=>v.reviews.profileVersion=2,v=>v.reviews.items[0].status='REVOKED',v=>v.reviews.items[0].version=0,v=>v.reviews.items[0].profileVersion=2,v=>v.reviews.items[0].evidenceId=randomUUID(),v=>v.reviews.items[0].reviewedAt='2030-01-01T00:00:00.000Z',v=>v.profile.facts[0].validUntil=v.evaluationAt,v=>v.scope.categoryCodes=['uncovered'],v=>v.scope.periodFrom='2020-01-01',v=>v.scope.periodThrough='2026-09-10']){const v=fixture();mutate(v);const out=deriveScopedCompanyMetrics(v);assert.equal(out.performance.status,'UNKNOWN');assert.equal(out.performance.count,undefined);}
 const missing=fixture();missing.profile.facts=missing.profile.facts.filter(f=>f.kind!=='PERFORMANCE.contracts');assert.equal(deriveScopedCompanyMetrics(missing).performance.status,'UNKNOWN');
 assert.equal(deriveScopedCompanyMetrics(missing).performance.attestation,'NOT_ESTABLISHED');
 const zero=fixture();zero.profile.facts[0].value.contracts=[];assert.equal(deriveScopedCompanyMetrics(zero).performance.count,0);
});
test('staff requires entire requested window and explicit requirement; zero is a known shortage',()=>{
 for(const mutate of [v=>v.scope.staffFrom=null,v=>v.scope.requiredStaff=null,v=>v.scope.staffFrom='2026-09-08',v=>v.scope.staffThrough='2026-10-01',v=>v.reviews.items[1].status='EXPIRED']){const v=fixture();mutate(v);assert.equal(deriveScopedCompanyMetrics(v).staff.status,'UNKNOWN');}
 const v=fixture();v.profile.facts[1].value.availableStaff=0;const s=deriveScopedCompanyMetrics(v).staff;assert.equal(s.status,'KNOWN');assert.equal(s.meets,false);assert.equal(s.availableStaff,0);
});
test('overflow remains unknown and adversarial structures are rejected without invoking accessors',()=>{
 const v=fixture(),r=v.profile.facts[0].value.contracts;r[0].amountWon=Number.MAX_SAFE_INTEGER;r.push({...r[0],contractId:'2',amountWon:1});assert.equal(deriveScopedCompanyMetrics(v).performance.reason,'SUM_EXCEEDS_SAFE_INTEGER');
 const getter=fixture();Object.defineProperty(getter,'reviews',{get(){assert.fail('getter invoked');},enumerable:true});assert.throws(()=>deriveScopedCompanyMetrics(getter),{code:'VALIDATION_ERROR'});
 for(const mutate of [v=>v.scope.periodFrom='2026-02-30',v=>v.scope.categoryCodes=[],v=>v.reviews.items.push(v.reviews.items[0]),v=>v.profile.facts[0].value.contracts=new Array(1),v=>v.score=100]){const v=fixture();mutate(v);assert.throws(()=>deriveScopedCompanyMetrics(v),{code:'VALIDATION_ERROR'});}
});
