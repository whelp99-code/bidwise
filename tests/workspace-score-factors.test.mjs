import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectWorkspaceRules } from '../src/server/workspace-rules.mjs';
import { SOURCE_METRIC_DEFAULTS,isSourceMetricValues } from '../public/source-metric-values.js';
import { validateTenderConditionsCommand } from '../src/domain/tender-conditions.mjs';
import { validateConditionGroups } from '../public/tender-conditions.js';
const at='2026-09-09T00:00:00.000Z',before='2026-09-08T00:00:00.000Z';
const evidence={sourceLabel:'synthetic',location:'1',quote:'reviewed public source',rightsConfirmed:true};
function fixture(){
 const context={...SOURCE_METRIC_DEFAULTS,categoryCodes:['001'],staffFrom:'2026-09-09',staffThrough:'2026-09-30',requiredStaff:2,performanceFrom:'2023-09-09',performanceThrough:'2026-09-09'};
 const contracts={coverage:{from:'2023-09-09',through:'2026-09-09',categoryCodes:['001'],complete:true},contracts:Array.from({length:3},(_,i)=>({contractId:`c${i}`,categoryCodes:['001'],agencyCode:'A001',agencyGroupCode:null,completedOn:'2026-01-10',amountWon:1000000}))};
 const facts=[['BUSINESS.keywords',['CCTV']],['BUSINESS.categoryCodes',['001']],['PERFORMANCE.contracts',contracts],['CAPACITY.staff',{from:'2026-09-09',through:'2026-09-30',availableStaff:2}],['PREPARATION.minimumLeadDays',1]].map(([kind,value])=>({id:randomUUID(),kind,value,evidenceRef:randomUUID(),validUntil:null}));
 const p={version:1,updatedAt:before,preferences:{keywords:[],regions:[],amountMin:100,amountMax:200,minimumLeadDays:null},facts};
 return {item:{id:'tender1',source:{revisionId:'r1',sourceRecordId:'s1'},official:{title:'CCTV 설치',amount:150,category:'용역',deadline:'2026-09-20T00:00:00.000Z',revisionHash:'b'.repeat(64)},derived:{eligibility:'UNKNOWN',score:null,priority:'ADDITIONAL_REVIEW'}},evaluationAt:at,agencyCode:'A001',company:{organizationId:'11111111-1111-4111-8111-111111111111',profile:p,snapshotHash:'c'.repeat(64),reviews:{profileVersion:1,scope:'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY',items:facts.map(f=>({factId:f.id,profileVersion:1,version:1,status:'APPROVED',evidenceId:f.evidenceRef,contentHash:'a'.repeat(64),reviewedAt:before}))}},conditions:{sourceStatus:'CURRENT',requirements:{version:2,sourceRevision:'r1',effectiveStatus:'APPROVED',recordedAt:before,payloadHash:'d'.repeat(64),groups:{...Object.fromEntries(['LICENSE','REGION','CERTIFICATION','GOODS','PERFORMANCE','JOINT_VENTURE'].map(g=>[g,{alternatives:[],evidence}])),SCORING:{values:context,evidence}}}}};
}
const factor=(out,k)=>out.factors.find(f=>f.code===k);
function jointFixture(){
 const v=fixture();
 const add=(kind,value)=>{const f={id:randomUUID(),kind,value,evidenceRef:randomUUID(),validUntil:null};v.company.profile.facts.push(f);v.company.reviews.items.push({factId:f.id,profileVersion:1,version:1,status:'APPROVED',evidenceId:f.evidenceRef,contentHash:'a'.repeat(64),reviewedAt:before});return f;};
 add('REGION.codes',['022']);add('JOINT_VENTURE.enabled',true);add('JOINT_VENTURE.partnerCodes',['0007']);
 add('JOINT_VENTURE.regionProofs',{proofs:[{tenderId:v.item.id,sourceRevision:'r1',partnerCode:'0007',codeSystem:'region-v1',regionCodes:['011']}]});
 v.conditions.requirements.groups.REGION={alternatives:[[{field:'codes',operator:'ANY_OF',value:['011']}]],evidence,jointAlternative:{codeSystem:'region-v1',operator:'ANY_OF',regionCodes:['011'],evidence}};
 v.conditions.requirements.groups.JOINT_VENTURE.alternatives=[[{field:'enabled',operator:'EQUALS',value:true}]];
 return v;
}
test('approved scoped joint region alternative earns7.5/15 and direct region remains15/15',()=>{
 const v=jointFixture(),r=projectWorkspaceRules(v);assert.equal(r.eligibility,'PASS');assert.equal(r.score,92.5);assert.equal(factor(r,'REGION_FIT').value,.5);assert.equal(factor(r,'REGION_FIT').reason,'REVIEWED_JOINT_REGION_ALTERNATIVE');
 assert.ok(!JSON.stringify(r).includes('0007'));assert.ok(!JSON.stringify(r).includes('region-v1'));
 v.company.profile.facts.find(f=>f.kind==='REGION.codes').value=['011'];assert.equal(projectWorkspaceRules(v).score,100);assert.equal(factor(projectWorkspaceRules(v),'REGION_FIT').value,1);
});
test('joint proof/source/member/review scope mismatch never grants alternative',()=>{
 const find=(v,k)=>v.company.profile.facts.find(f=>f.kind===k);
 for(const change of [v=>find(v,'JOINT_VENTURE.regionProofs').value.proofs[0].tenderId='other',v=>find(v,'JOINT_VENTURE.regionProofs').value.proofs[0].sourceRevision='old',v=>find(v,'JOINT_VENTURE.regionProofs').value.proofs[0].codeSystem='different',v=>find(v,'JOINT_VENTURE.partnerCodes').value=['other'],v=>find(v,'JOINT_VENTURE.regionProofs').validUntil=at,v=>v.conditions.requirements.effectiveStatus='REVOKED',v=>v.company.profile.updatedAt='2026-09-10T00:00:00.000Z']){const v=jointFixture();change(v);assert.equal(projectWorkspaceRules(v).eligibility,'UNKNOWN');assert.equal(projectWorkspaceRules(v).score,null);}
 for(const kind of ['JOINT_VENTURE.enabled','JOINT_VENTURE.partnerCodes','JOINT_VENTURE.regionProofs'])for(const change of [r=>r.status='REVOKED',r=>r.profileVersion=2,r=>r.reviewedAt='2026-09-10T00:00:00.000Z',r=>r.evidenceId=randomUUID()]){const v=jointFixture(),f=find(v,kind);change(v.company.reviews.items.find(r=>r.factId===f.id));assert.equal(projectWorkspaceRules(v).eligibility,'UNKNOWN');}
});
test('explicit source prohibition and other failed conditions are never bypassed by joint region',()=>{
 const v=jointFixture();v.conditions.requirements.groups.JOINT_VENTURE.alternatives=[[{field:'enabled',operator:'EQUALS',value:false}]];assert.equal(projectWorkspaceRules(v).eligibility,'FAIL');assert.equal(projectWorkspaceRules(v).score,null);
 const w=jointFixture();w.conditions.requirements.groups.REGION.jointAlternative=null;assert.equal(projectWorkspaceRules(w).eligibility,'FAIL');
 const x=jointFixture();x.conditions.requirements.groups.LICENSE.alternatives=[[{field:'codes',operator:'ANY_OF',value:['L']}]];assert.equal(projectWorkspaceRules(x).eligibility,'UNKNOWN');
});
test('ALL_OF uses one partner not cross-partner union; incomplete partner coverage stays UNKNOWN',()=>{
 const v=jointFixture(),j=v.conditions.requirements.groups.REGION.jointAlternative,proof=v.company.profile.facts.find(f=>f.kind==='JOINT_VENTURE.regionProofs').value;
 j.operator='ALL_OF';j.regionCodes=['011','033'];v.company.profile.facts.find(f=>f.kind==='JOINT_VENTURE.partnerCodes').value.push('0008');proof.proofs.push({...proof.proofs[0],partnerCode:'0008',regionCodes:['033']});
 assert.equal(projectWorkspaceRules(v).eligibility,'FAIL');proof.proofs.pop();assert.equal(projectWorkspaceRules(v).eligibility,'UNKNOWN');
 proof.proofs[0].regionCodes.push('033');assert.equal(projectWorkspaceRules(v).eligibility,'PASS');assert.equal(factor(projectWorkspaceRules(v),'REGION_FIT').value,.5);
});
test('source joint alternative roundtrips UI/server and rejects missing direct conditions or forged derived boolean',()=>{
 const v=jointFixture(),g=v.conditions.requirements.groups;
 const check=groups=>validateTenderConditionsCommand({requestId:randomUUID(),expectedVersion:0,sourceRevision:'r1',type:'SAVE_DRAFT',payload:{groups}});
 assert.deepEqual(check(g).payload.groups,g);assert.equal(validateConditionGroups(g),g);
 for(const change of [g=>g.REGION.alternatives=[],g=>g.REGION.alternatives=Array.from({length:16},()=>g.REGION.alternatives[0]),g=>g.REGION.jointAlternative.codeSystem='',g=>g.REGION.jointAlternative.evidence.rightsConfirmed=false,g=>g.REGION.alternatives=[[{field:'jointAlternativeSatisfied',operator:'EQUALS',value:true}]]]){const c=structuredClone(g);change(c);assert.throws(()=>check(c));assert.throws(()=>validateConditionGroups(c));}
});
test('reviewed source/company derive all six original factors, scoped hard performance and exact100',()=>{
 const v=fixture();v.conditions.requirements.groups.PERFORMANCE.alternatives=[[{field:'count',operator:'MINIMUM',value:3},{field:'amount',operator:'MINIMUM',value:3000000}]];
 const r=projectWorkspaceRules(v);assert.equal(r.eligibility,'PASS');assert.equal(r.score,100);assert.equal(r.factorCoverage,1);assert.equal(r.priority,'MUST_REVIEW');assert.deepEqual(r.factors.map(f=>f.weight),[30,25,15,10,10,10]);
 assert.ok(r.factors.every(f=>f.known&&f.value===1));assert.ok(!JSON.stringify(r).includes('A001'));
 for(const f of r.factors)assert.deepEqual(Object.keys(f).sort(),['code','contribution','known','reason','value','weight']);
 v.conditions.requirements.groups.SCORING.values.performanceFrom=null;assert.equal(projectWorkspaceRules(v).eligibility,'UNKNOWN');assert.equal(projectWorkspaceRules(v).score,null);
});
test('null category preserves staff but never implies zero contracts; missing factors are not renormalized',()=>{
 const v=fixture();v.conditions.requirements.groups.SCORING.values.categoryCodes=null;
 const r=projectWorkspaceRules(v);assert.equal(factor(r,'PERFORMANCE_MATCH').known,false);assert.equal(factor(r,'DOMAIN_SIMILARITY').known,false);assert.equal(factor(r,'DELIVERY_READINESS').value,1);assert.equal(r.score,35);assert.equal(r.factorCoverage,.5);
});
test('performance threshold0/1/2/3, source period and revoked facts stay distinct',()=>{
 for(const [count,expected]of [[0,0],[1,.5],[2,.5],[3,1]]){const v=fixture();v.company.profile.facts.find(f=>f.kind==='PERFORMANCE.contracts').value.contracts.length=count;assert.equal(factor(projectWorkspaceRules(v),'PERFORMANCE_MATCH').value,expected);}
 const v=fixture();v.company.reviews.items[2].status='REVOKED';assert.equal(factor(projectWorkspaceRules(v),'PERFORMANCE_MATCH').known,false);
 v.company.reviews.items[2].status='APPROVED';v.company.profile.facts[2].value.coverage.from='2023-09-10';assert.equal(factor(projectWorkspaceRules(v),'PERFORMANCE_MATCH').known,false);
});
test('amount uses exact inclusive integerwon25percent boundaries and requires both bounds',()=>{
 for(const [amount,value]of [[74,0],[75,.5],[99,.5],[100,1],[200,1],[201,.5],[250,.5],[251,0]]){const v=fixture();v.item.official.amount=amount;assert.equal(factor(projectWorkspaceRules(v),'AMOUNT_FIT').value,value);}
 for(const mutate of [v=>v.company.profile.preferences.amountMax=null,v=>v.item.official.amount=100.5,v=>v.item.official.category='외자']){const v=fixture();mutate(v);assert.equal(factor(projectWorkspaceRules(v),'AMOUNT_FIT').known,false);}
});
test('domain uses both reviewed axes; delivery one unknown=.5, explicit shortage0; expiry invalidates',()=>{
 const v=fixture();v.company.profile.facts[0].value=['다른 키워드'];assert.equal(factor(projectWorkspaceRules(v),'DOMAIN_SIMILARITY').value,.5);
 v.company.reviews.items[0].status='REVOKED';assert.equal(factor(projectWorkspaceRules(v),'DOMAIN_SIMILARITY').known,false);
 v.conditions.requirements.groups.SCORING.values.requiredStaff=null;assert.equal(factor(projectWorkspaceRules(v),'DELIVERY_READINESS').value,.5);
 v.conditions.requirements.groups.SCORING.values.requiredStaff=3;assert.equal(factor(projectWorkspaceRules(v),'DELIVERY_READINESS').value,0);
 v.company.profile.facts[3].validUntil=at;assert.equal(factor(projectWorkspaceRules(v),'DELIVERY_READINESS').value,.5);
});
test('agency one contract=.5, unknown similar group is not evidence of no experience; source/profile stale stays unknown',()=>{
 const v=fixture(),contracts=v.company.profile.facts[2].value.contracts;contracts[1].agencyCode=contracts[2].agencyCode='B';assert.equal(factor(projectWorkspaceRules(v),'AGENCY_EXPERIENCE').value,.5);
 contracts[0].agencyCode='B';assert.equal(factor(projectWorkspaceRules(v),'AGENCY_EXPERIENCE').known,false);
 v.conditions.requirements.groups.SCORING.values.agencyGroupCode='G';assert.equal(factor(projectWorkspaceRules(v),'AGENCY_EXPERIENCE').value,0);
 v.company.profile.updatedAt='2026-09-10T00:00:00.000Z';assert.equal(factor(projectWorkspaceRules(v),'PERFORMANCE_MATCH').known,false);
 const stale=fixture();stale.conditions.requirements.effectiveStatus='STALE_SOURCE';assert.equal(projectWorkspaceRules(stale).score,null);assert.equal(factor(projectWorkspaceRules(stale),'PERFORMANCE_MATCH').known,false);
});
test('optional source metric context preserves old6groups, validates UI/server dates null zero and rejects injected keys',()=>{
 const v=fixture(),g=v.conditions.requirements.groups;
 const command={requestId:randomUUID(),expectedVersion:0,sourceRevision:'r1',type:'SAVE_DRAFT',payload:{groups:g}};
 assert.deepEqual(validateTenderConditionsCommand(command).payload.groups,validateConditionGroups(g));
 for(const mutate of [x=>x.categoryCodes=[],x=>x.requiredStaff=false,x=>x.staffFrom='2026-02-30',x=>x.performanceFrom='2027-01-01',x=>x.score=100]){const values=structuredClone(g.SCORING.values);mutate(values);assert.equal(isSourceMetricValues(values),false);}
 const old=structuredClone(command);delete old.payload.groups.SCORING;assert.deepEqual(validateTenderConditionsCommand(old),old);
});
