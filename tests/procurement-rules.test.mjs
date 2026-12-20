import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProcurementRules, RULESET_VERSION } from '../src/domain/procurement-rules.mjs';

const at='2026-09-09T00:00:00.000Z',evidenceRefs=[{id:'source-row-1',hash:'a'.repeat(64)}];
const fact=(field,value)=>({field,value,profileVersion:1,reviewVersion:1,status:'APPROVED',validUntil:null,evidenceRefs:structuredClone(evidenceRefs)});
const requirement=(alternatives=[])=>({sourceRevision:'revision-1',status:'REVIEWED',evidenceRefs:structuredClone(evidenceRefs),alternatives});
function sample(){return {binding:{organizationId:'11111111-1111-4111-8111-111111111111',tenderId:'tender-1',sourceRevision:'revision-1',profileVersion:1,reviewSnapshotHash:'b'.repeat(64),currentReviewVersions:Object.fromEntries(['LICENSE.codes','REGION.codes','CERTIFICATION.companyTypes','CERTIFICATION.certificates','GOODS.itemCodes','GOODS.directProductionCodes','PERFORMANCE.amount','PERFORMANCE.count','JOINT_VENTURE.enabled','JOINT_VENTURE.partnerCodes','PREPARATION.minimumLeadDays'].map(k=>[k,1]))},evaluationAt:at,groups:Object.fromEntries(['LICENSE','REGION','CERTIFICATION','GOODS','PERFORMANCE','JOINT_VENTURE'].map(k=>[k,{requirement:requirement(),facts:[]}])),preparation:{deadline:'2026-09-12T00:00:00.000Z',deadlineEvidence:structuredClone(evidenceRefs),minimumLeadDays:fact('minimumLeadDays',2)},factors:Object.fromEntries(['DOMAIN_SIMILARITY','PERFORMANCE_MATCH','REGION_FIT','AMOUNT_FIT','AGENCY_EXPERIENCE','DELIVERY_READINESS'].map(k=>[k,{value:1,evidenceRefs:structuredClone(evidenceRefs)}]))};}
const evaluate=mutate=>{const s=sample();mutate?.(s);return evaluateProcurementRules(s);};

test('adapter policy changes bind identity even with identical factors and score',()=>{
 const a=evaluate(s=>s.binding.scoreAdapterVersion='ai01-factors-v1'),b=evaluate(s=>s.binding.scoreAdapterVersion='ai01-factors-v2');
 assert.equal(a.score,b.score);assert.deepEqual(a.factors,b.factors);assert.notEqual(a.evaluationId,b.evaluationId);assert.notEqual(a.rulesetVersion,b.rulesetVersion);
 assert.equal(a.binding.scoreAdapterVersion,'ai01-factors-v1');assert.throws(()=>evaluate(s=>s.binding.scoreAdapterVersion=''));
});

test('AI01 exact seven groups, six weights and only evidenced PASS ranks',()=>{
 const r=evaluate();assert.equal(r.rulesetVersion,RULESET_VERSION);assert.equal(r.eligibility,'PASS');assert.equal(r.score,100);assert.equal(r.rankable,true);assert.equal(r.priority,'MUST_REVIEW');assert.equal(r.rules.length,7);assert.equal(r.factorCoverage,1);assert.deepEqual(r.factors.map(f=>f.weight),[30,25,15,10,10,10]);assert.equal(r.scope,'MODELLED_RULES_NOT_LEGAL_DETERMINATION');
 const unknown=evaluate(s=>s.groups.LICENSE.requirement=null);assert.equal(unknown.eligibility,'UNKNOWN');assert.equal(unknown.score,null);assert.equal(unknown.rankable,false);assert.equal(unknown.priority,'ADDITIONAL_REVIEW');
});
test('exact codes, three-valued AND/OR and all six hard groups evaluate actual typed facts',()=>{
 const rows=[['LICENSE','codes','ALL_OF',['L-12'],['L-12']],['REGION','codes','ANY_OF',['SEOUL'],['SEOUL']],['CERTIFICATION','certificates','ALL_OF',['ISO'],['ISO']],['GOODS','directProductionCodes','ALL_OF',['CCTV'],['CCTV']],['PERFORMANCE','amount','MINIMUM',100,100],['JOINT_VENTURE','enabled','EQUALS',true,true]];
 for(const [group,field,operator,value,actual]of rows){const r=evaluate(s=>s.groups[group]={requirement:requirement([[{field,operator,value}]]),facts:[fact(field,actual)]});assert.equal(r.eligibility,'PASS',group);}
 const mismatch=evaluate(s=>s.groups.LICENSE={requirement:requirement([[{field:'codes',operator:'ANY_OF',value:['L-12']}]]),facts:[fact('codes',['L-123'])]});assert.equal(mismatch.eligibility,'FAIL');assert.equal(mismatch.priority,'EXCLUSION_CANDIDATE');assert.equal(mismatch.score,null);
 for(const [facts,expected]of [[[fact('companyTypes',['SME'])],'PASS'],[[fact('companyTypes',[])],'UNKNOWN'],[[fact('companyTypes',[]),fact('certificates',[])],'FAIL']]){
  const r=evaluate(s=>s.groups.CERTIFICATION={requirement:requirement([[{field:'companyTypes',operator:'ANY_OF',value:['SME']}],[{field:'certificates',operator:'ALL_OF',value:['ISO']}]]),facts});assert.equal(r.eligibility,expected);
 }
 const and=evaluate(s=>s.groups.CERTIFICATION={requirement:requirement([[{field:'companyTypes',operator:'ANY_OF',value:['SME']},{field:'certificates',operator:'ALL_OF',value:['ISO']}]]),facts:[fact('companyTypes',[])]});assert.equal(and.eligibility,'FAIL');
});
test('missing, revoked, conflicted, stale profile/revision and exact expiry remain UNKNOWN',()=>{
 for(const mutate of [g=>g.facts=[],g=>g.facts[0].status='REVOKED',g=>g.facts[0].status='PENDING',g=>g.facts[0].status='CONFLICT',g=>g.facts[0].profileVersion=2,g=>g.facts[0].reviewVersion=0,g=>g.facts[0].validUntil=at,g=>g.facts[0].evidenceRefs=[],g=>g.requirement.status='CONFLICT',g=>g.requirement.sourceRevision='old',g=>g.requirement.evidenceRefs=[]]){
  const r=evaluate(s=>{s.groups.LICENSE={requirement:requirement([[{field:'codes',operator:'ALL_OF',value:['L']}]]),facts:[fact('codes',['L'])]};mutate(s.groups.LICENSE);});assert.equal(r.eligibility,'UNKNOWN');assert.equal(r.score,null);
 }
});
test('preparation never FAILs, null is not zero, exact future boundary is deterministic',()=>{
 for(const mutate of [s=>s.preparation.deadline=null,s=>s.preparation.minimumLeadDays=null,s=>s.preparation.deadlineEvidence=[],s=>s.preparation.deadline=at,s=>s.preparation.minimumLeadDays.value=4]){const r=evaluate(mutate);assert.equal(r.rules.at(-1).status,'UNKNOWN');assert.equal(r.eligibility,'UNKNOWN');}
 assert.equal(evaluate(s=>s.preparation.minimumLeadDays.value=3).eligibility,'PASS');
});
test('missing factors contribute zero without renormalization; score thresholds and coverage remain distinct',()=>{
 const r=evaluate(s=>s.factors.PERFORMANCE_MATCH=null);assert.equal(r.score,75);assert.equal(r.priority,'RECOMMENDED');assert.equal(r.factorCoverage,5/6);assert.equal(r.factors[1].contribution,0);assert.equal(r.factors[1].known,false);
 assert.equal(evaluate(s=>s.factors.PERFORMANCE_MATCH.evidenceRefs=[]).score,75);
 assert.equal(evaluate(s=>{s.factors.DOMAIN_SIMILARITY.value=0;s.factors.AGENCY_EXPERIENCE.value=.5;}).priority,'RECOMMENDED');
 assert.equal(evaluate(s=>{s.factors.DOMAIN_SIMILARITY.value=0;s.factors.AGENCY_EXPERIENCE.value=0;}).priority,'ADDITIONAL_REVIEW');
 const zero=evaluate(s=>{for(const key of Object.keys(s.factors))s.factors[key]=null;});assert.equal(zero.score,0);assert.equal(zero.factorCoverage,0);assert.equal(zero.eligibility,'PASS');
 const boundary=evaluate(s=>{for(const key of Object.keys(s.factors))s.factors[key].value=.79999;});assert.ok(boundary.score<80);assert.equal(boundary.priority,'RECOMMENDED');assert.equal(boundary.score,boundary.factors.reduce((n,f)=>n+f.contribution,0));
});
test('input/version-bound canonical snapshot is deterministic, detached and independent of object-key order',()=>{
 const s=sample(),before=structuredClone(s),r=evaluateProcurementRules(s);assert.deepEqual(s,before);assert.deepEqual(evaluateProcurementRules(s),r);assert.equal(evaluateProcurementRules(Object.fromEntries(Object.entries(s).reverse())).evaluationId,r.evaluationId);
 const reordered=sample();reordered.groups=Object.fromEntries(Object.entries(reordered.groups).reverse());assert.deepEqual(evaluateProcurementRules(reordered),r);
 for(const mutate of [s=>s.binding.profileVersion++,s=>s.binding.reviewSnapshotHash='c'.repeat(64),s=>s.binding.sourceRevision='revision-2',s=>s.evaluationAt='2026-09-09T00:00:00.001Z']){const s=sample();mutate(s);assert.notEqual(evaluateProcurementRules(s).evaluationId,r.evaluationId);}
 r.binding.profileVersion=99;r.factors[0].evidenceRefs[0].id='changed';assert.deepEqual(s,before);
});
test('strict input boundary rejects excess keys, prototype pollution, sparse/accessor/nonfinite and wrong operators',()=>{
 for(const mutate of [s=>s.score=100,s=>s.binding.ruleVersion='evil',s=>delete s.groups.LICENSE,s=>s.factors.DOMAIN_SIMILARITY.value=NaN,s=>s.factors.DOMAIN_SIMILARITY.value=1.1,s=>s.preparation.minimumLeadDays.value=-1,s=>s.evaluationAt='2026-02-30T00:00:00.000Z',s=>s.groups.LICENSE.requirement.alternatives=[[]],s=>s.groups.LICENSE.facts=[fact('codes',['L','L'])],s=>s.groups.LICENSE.requirement.alternatives=[[{field:'codes',operator:'MINIMUM',value:1}]],s=>s.groups.LICENSE.facts=[fact('codes',[]) ,fact('codes',[])]]){const s=sample();mutate(s);assert.throws(()=>evaluateProcurementRules(s),e=>e.code==='VALIDATION_ERROR');}
 let read=0;const s=sample();Object.defineProperty(s,'groups',{get(){read++;return {};},enumerable:true});assert.throws(()=>evaluateProcurementRules(s));assert.equal(read,0);
 const polluted=sample();Object.setPrototypeOf(polluted.groups.LICENSE,{APPROVED:true});assert.throws(()=>evaluateProcurementRules(polluted));
 const sparse=sample();sparse.groups.LICENSE.facts=Array(1);assert.throws(()=>evaluateProcurementRules(sparse));
 for(const where of ['fact','clause']){const s=sample(),field={toString:null};if(where==='fact')s.groups.LICENSE.facts=[fact(field,[])];else s.groups.LICENSE.requirement.alternatives=[[{field,operator:'ALL_OF',value:['L']}]];assert.throws(()=>evaluateProcurementRules(s),{code:'VALIDATION_ERROR'});}
});
test('exhaustive two-clause AND/OR truth tables and FAIL precedence agree with AI01',()=>{
 const statuses=['PASS','FAIL','UNKNOWN'];
 for(const a of statuses)for(const b of statuses)for(const operator of ['AND','OR']){
  const clauses=[{field:'companyTypes',operator:'ANY_OF',value:['SME']},{field:'certificates',operator:'ANY_OF',value:['ISO']}];
  const facts=[a==='UNKNOWN'?null:fact('companyTypes',a==='PASS'?['SME']:[]),b==='UNKNOWN'?null:fact('certificates',b==='PASS'?['ISO']:[])].filter(Boolean);
  const expected=operator==='AND'?[a,b].includes('FAIL')?'FAIL':[a,b].includes('UNKNOWN')?'UNKNOWN':'PASS':[a,b].includes('PASS')?'PASS':[a,b].every(s=>s==='FAIL')?'FAIL':'UNKNOWN';
  const r=evaluate(s=>s.groups.CERTIFICATION={requirement:requirement(operator==='AND'?[clauses]:clauses.map(c=>[c])),facts});assert.equal(r.eligibility,expected,`${operator} ${a} ${b}`);
 }
 const r=evaluate(s=>{s.groups.LICENSE.requirement=null;s.groups.PERFORMANCE={requirement:requirement([[{field:'count',operator:'MINIMUM',value:1}]]),facts:[fact('count',0)]};});assert.equal(r.eligibility,'FAIL');
});
test('bounds and conflicting evidence IDs fail without executing nested accessors or toJSON',()=>{
 for(const mutate of [s=>s.groups.LICENSE.requirement.evidenceRefs.push({id:'source-row-1',hash:'c'.repeat(64)}),s=>s.groups.LICENSE.requirement.evidenceRefs[0].hash='c'.repeat(64),s=>s.preparation.minimumLeadDays.value=366,s=>s.binding.profileVersion=Number.MAX_SAFE_INTEGER+1,s=>s.groups.LICENSE.requirement.alternatives=Array(17).fill([{field:'codes',operator:'ALL_OF',value:['L']}]),s=>s.groups.LICENSE.requirement.evidenceRefs=Array.from({length:21},(_,i)=>({id:`id-${i}`,hash:'a'.repeat(64)})),s=>s.factors.DOMAIN_SIMILARITY.evidenceRefs[0].id='x'.repeat(131073)]){const s=sample();mutate(s);assert.throws(()=>evaluateProcurementRules(s),{code:'VALIDATION_ERROR'});}
 let called=0;const s=sample();s.groups.LICENSE.toJSON=()=>{called++;return {};};assert.throws(()=>evaluateProcurementRules(s));assert.equal(called,0);
 const nested=sample();Object.defineProperty(nested.preparation.minimumLeadDays,'value',{get(){called++;return 0;},enumerable:true});assert.throws(()=>evaluateProcurementRules(nested));assert.equal(called,0);
});
test('positive stale review versions cannot qualify, including preparation; current version changes snapshot identity',()=>{
 const s=sample();s.groups.LICENSE={requirement:requirement([[{field:'codes',operator:'ALL_OF',value:['L']}]]),facts:[fact('codes',['L'])]};const previous=evaluateProcurementRules(s);
 s.binding.currentReviewVersions['LICENSE.codes']=2;const stale=evaluateProcurementRules(s);assert.equal(stale.eligibility,'UNKNOWN');assert.notEqual(stale.evaluationId,previous.evaluationId);
 s.groups.LICENSE.facts[0].reviewVersion=2;assert.equal(evaluateProcurementRules(s).eligibility,'PASS');
 s.binding.currentReviewVersions['PREPARATION.minimumLeadDays']=2;assert.equal(evaluateProcurementRules(s).eligibility,'UNKNOWN');
 const malformed=sample();delete malformed.binding.currentReviewVersions['LICENSE.codes'];assert.throws(()=>evaluateProcurementRules(malformed),{code:'VALIDATION_ERROR'});
 for(const mutate of [s=>s.binding.currentReviewVersions['LICENSE.codes']=-1,s=>s.binding.currentReviewVersions.unknown=1,s=>s.binding.currentReviewVersions['LICENSE.codes']='1']){const s=sample();mutate(s);assert.throws(()=>evaluateProcurementRules(s),{code:'VALIDATION_ERROR'});}
});
test('exact decimal priority thresholds 79.999, 80 and 65 do not receive rounding upgrades',()=>{
 for(const [target,amount,agency,priority]of [[79.999,.9999,0,'RECOMMENDED'],[80,1,0,'MUST_REVIEW'],[65,0,0,'RECOMMENDED']]){
  const r=evaluate(s=>{s.factors.AMOUNT_FIT.value=amount;s.factors.AGENCY_EXPERIENCE.value=agency;s.factors.DELIVERY_READINESS.value=0;if(target===65)s.factors.REGION_FIT.value=2/3;});assert.equal(r.score,target);assert.equal(r.priority,priority);
 }
});
test('snapshot IDs preserve array order while equivalent OR input still has the same decision',()=>{
 const s=sample();s.groups.LICENSE={requirement:requirement([[{field:'codes',operator:'ANY_OF',value:['L1']}],[{field:'codes',operator:'ANY_OF',value:['L2']}]]),facts:[fact('codes',['L1','L2'])]};const original=evaluateProcurementRules(s);
 s.groups.LICENSE.requirement.alternatives.reverse();const reordered=evaluateProcurementRules(s);assert.equal(reordered.eligibility,original.eligibility);assert.equal(reordered.score,original.score);assert.notEqual(reordered.evaluationId,original.evaluationId);
});
