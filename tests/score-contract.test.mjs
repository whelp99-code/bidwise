import test from 'node:test';
import assert from 'node:assert/strict';
import { SCORE_ADAPTER_VERSION, SCORE_WEIGHTS, WORKSPACE_SCORE_VERSION, recommendationScoreLabel } from '../public/score-contract.js';
import { mountRecommendationDetail } from '../public/recommendation-detail.js';
test('list score is finite range checked and PASS-only, never stale UNKNOWN/FAIL',()=>{
 const version={scoreAdapterVersion:SCORE_ADAPTER_VERSION,rulesetVersion:WORKSPACE_SCORE_VERSION};
 for(const eligibility of ['UNKNOWN','FAIL',null,undefined])assert.equal(recommendationScoreLabel({...version,eligibility,score:100}),'평가 대기');
 for(const score of [null,undefined,'100',NaN,Infinity,-1,101])assert.equal(recommendationScoreLabel({...version,eligibility:'PASS',score}),'평가 대기');
 assert.equal(recommendationScoreLabel({...version,eligibility:'PASS',score:0}),'0점');assert.equal(recommendationScoreLabel({...version,eligibility:'PASS',score:100}),'100점');
 for(const rulesetVersion of [undefined,'ai01-rules-v1','old'])assert.equal(recommendationScoreLabel({...version,rulesetVersion,eligibility:'PASS',score:100}),'평가 대기');
 assert.equal(recommendationScoreLabel({...version,scoreAdapterVersion:'future',eligibility:'PASS',score:100}),'평가 대기');
});
test('actual detail module uses shared version, weights and coherent seven-rule verdict',t=>{
 const before=globalThis.document;t.after(()=>{globalThis.document=before;});
 const node=()=>({children:[],textContent:'',append(...n){this.children.push(...n);},setAttribute(){}});
 globalThis.document={createElement:node};
 const sample=()=>({stage:'RULES_AND_FACTORS',eligibility:'PASS',score:100,scoreAdapterVersion:SCORE_ADAPTER_VERSION,rulesetVersion:WORKSPACE_SCORE_VERSION,factorCoverage:1,
 factors:Object.entries(SCORE_WEIGHTS).map(([code,weight])=>({code,weight,value:1,contribution:weight,known:true})),
 rules:['LICENSE','REGION','CERTIFICATION','GOODS','PERFORMANCE','JOINT_VENTURE','PREPARATION'].map(group=>({group,status:'PASS'}))});
 const content=n=>[n.textContent,...n.children.map(content)].join(' ');
 function render(change){const host=node(),d=sample();change?.(d);mountRecommendationDetail(host,d);return content(host);}
 assert.match(render(),/100.0점/);
 assert.match(render(d=>d.scoreAdapterVersion='future'),/버전이 변경/);
 for(const version of [undefined,'ai01-rules-v1','old'])assert.match(render(d=>d.rulesetVersion=version),/버전이 변경/);
 assert.match(render(d=>d.rules[0].status='UNKNOWN'),/응답을 확인할 수 없습니다/);
 for(const status of ['UNKNOWN','FAIL'])assert.doesNotMatch(render(d=>{d.eligibility=status;d.rules[0].status=status;}),/100.0점/);
 assert.match(render(d=>{d.score=null;d.eligibility='UNKNOWN';d.rules[0].status='UNKNOWN';}),/점수 산출 보류/);
});
