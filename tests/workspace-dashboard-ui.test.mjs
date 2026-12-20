import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { filterQuery, FILTERS, QUEUES, STATUS_LABELS } from '../public/workspace-filters.js';
import { validateDashboard, validateWorkspaceList, validInstant, validTrends, validHealth, validContractReferences,cardSourceStatus,checkpointProgress } from '../public/workspace-dashboard.js';
import {createReviewCues,reviewCueLabels} from '../public/workspace-review-cues.js';
import {SCORE_ADAPTER_VERSION,WORKSPACE_SCORE_VERSION} from '../public/score-contract.js';
import {readContractReferenceCoverage} from '../src/server/db/postgres-contract-read.mjs';
import { createWorkspaceTrends } from '../src/server/db/postgres-workspace-trends.mjs';
import { projectSourceHealth } from '../src/server/db/postgres-source-health.mjs';
import { normalizeWorkspaceFilters } from '../src/server/workspace-query.mjs';

test('all16 UI filter fields use canonical server names and preserve null/zero and Korean dates',()=>{
 assert.equal(FILTERS.length,16);
 const query=filterQuery({keyword:' CCTV ',workType:'foreign',region:'서울',amountMin:'0',amountMax:'100',deadlineFrom:'2026-09-08',deadlineTo:'2026-09-09',eligibility:'UNKNOWN',priority:'ADDITIONAL_REVIEW',status:'REVIEWING',assignee:'UNASSIGNED',freshness:'FRESH',favorite:'false',queue:'UNASSIGNED',sort:'AMOUNT_DESC',limit:'25'});
 const result=normalizeWorkspaceFilters(Object.fromEntries(query));assert.equal(result.amountMin,0);assert.equal(result.favorite,false);assert.equal(result.deadlineFrom,'2026-09-07T15:00:00.000Z');assert.equal(result.limit,25);
 assert.equal(filterQuery({amountMin:''}).has('amountMin'),false);
 for(const values of [{q:'x'},{workType:'용역'},{sort:'score'},{status:'REVIEW'},{amountMin:'1e3'},{amountMin:'2',amountMax:'1'},{deadlineFrom:'2026-02-30'},{assignee:'name'},{limit:'101'},{keyword:'x\u0000'}])assert.throws(()=>filterQuery(values));
});
const sample=()=>({total:2,evaluationPending:2,cards:Object.fromEntries(QUEUES.map(([k])=>[k,k==='ADDITIONAL_REVIEW'?2:0])),todayQueue:[],asOf:'2026-09-08T01:00:00.000Z',evaluationAt:'2026-09-08T00:59:00.000Z',sourceHealth:{status:'UNKNOWN'}});
const row=(id='A',deadline='2026-09-09T01:00:00.000Z')=>({id,official:{title:'공고',deadline},internal:{status:'NEW'}});
test('list rejects invalid totals, timestamps, cursors, missing rows and duplicate IDs',()=>{
 const page=()=>({items:[row()],total:1,nextCursor:null,asOf:sample().asOf,evaluationAt:sample().evaluationAt});
 assert.equal(validateWorkspaceList(page(),25).total,1);assert.equal(validInstant('2026-09-08T01:00:00Z'),true);assert.equal(validInstant('2026-02-30T01:00:00Z'),false);
 for(const mutate of [s=>s.total=-1,s=>delete s.evaluationAt,s=>s.evaluationAt='2026-09-09T00:00:00.000Z',s=>s.nextCursor='abc.'+'a'.repeat(43),s=>delete s.total,s=>s.total=0,s=>s.asOf='bad',s=>s.nextCursor={},s=>s.nextCursor='unsafe',s=>delete s.nextCursor,s=>s.items[0].id='',s=>s.items[0].internal.status='FAKE',s=>s.items[0].official.deadline='bad',s=>{s.items.push(row());s.total=2;},s=>s.items=[null]]){const s=page();mutate(s);assert.throws(()=>validateWorkspaceList(s));}
 assert.throws(()=>validateWorkspaceList(page(),0));
});
test('today queue enforces active states, unique IDs, future deadlines and ascending null-last order at evaluationAt',()=>{
 const s=sample();s.todayQueue=[row(),row('B',null)];assert.equal(validateDashboard(s),s);
 const evaluation=sample();evaluation.todayQueue=[row('A','2026-09-08T00:59:30.000Z')];assert.equal(validateDashboard(evaluation),evaluation); // Before asOf but after pinned evaluationAt is valid.
 for(const mutate of [s=>delete s.evaluationAt,s=>s.todayQueue[0].internal.status='WON',s=>s.todayQueue[0].official.deadline=s.evaluationAt,s=>s.todayQueue[0].official.deadline='bad',s=>s.todayQueue[1].id='A',s=>s.todayQueue.reverse(),s=>s.todayQueue[1].official.deadline='2026-09-08T02:00:00.000Z',s=>s.todayQueue[0]=null]){const s=sample();s.todayQueue=[row(),row('B',null)];mutate(s);assert.throws(()=>validateDashboard(s));}
});
test('dashboard validates true zeros but rejects missing, negative and over-total counts',()=>{
 assert.equal(validateDashboard(sample()).cards.RECOMMENDED,0);
 for(const mutate of [s=>delete s.cards.RECOMMENDED,s=>s.cards.RECOMMENDED=-1,s=>s.cards.RECOMMENDED=3,s=>s.evaluationPending=3,s=>s.asOf='bad',s=>s.total=null]){const s=sample();mutate(s);assert.throws(()=>validateDashboard(s));}
});
const source=await readFile(new URL('../public/workspace-dashboard.js',import.meta.url),'utf8');
class Node{constructor(tag){this.tag=tag;this.children=[];this.listeners={};this.dataset={};this.textContent='';}append(...children){this.children.push(...children);}replaceChildren(...children){this.children=children;}remove(){this.removed=true;}setAttribute(){}addEventListener(type,fn){this.listeners[type]=fn;}}
function harness(transform=value=>value){const nodes=[],host=new Node('main'),pending=[],health=[],chosen=[];const context={QUEUES,STATUS_LABELS,createReviewCues,Intl,Date,Set,Number,document:{createElement(tag){const n=new Node(tag);nodes.push(n);return n;}}};vm.runInNewContext(transform(source).replace(/^import .*;\n/gm,'').replaceAll('export ','' )+'\nglobalThis.mount=mountWorkspaceDashboard;',context);const dashboard=context.mount({host,request:()=>new Promise((resolve,reject)=>pending.push({resolve,reject})),onQueue:q=>chosen.push(q),onDetail(){},onHealth:x=>health.push(x)});return{nodes,host,pending,health,chosen,dashboard,text:()=>nodes.map(n=>n.textContent).join(' ')};}
const connectedNodes=h=>{const walk=n=>n.removed?[]:[n,...n.children.flatMap(walk)];return walk(h.host);};
const connectedText=h=>connectedNodes(h).map(n=>n.textContent).join(' ');
test('deadline-unknown card renders exact zero/count, navigates by queue, and rejects a missing count',async()=>{
 for(const count of [0,2]){
  const h=harness(),value=sample();value.cards.DEADLINE_UNKNOWN=count;const loading=h.dashboard.refresh();h.pending[0].resolve(value);await loading;
  const card=connectedNodes(h).find(n=>n.dataset.queue==='DEADLINE_UNKNOWN');assert.equal(card.type,'button');assert.equal(card.children.find(n=>n.tag==='strong').textContent,String(count));
  assert.equal(card.children[0].textContent,'마감 미확인');assert.ok(connectedText(h).includes('활성 업무 · 마감일 없음 · 원문 확인 필요'));
  card.listeners.click();assert.deepEqual(h.chosen,['DEADLINE_UNKNOWN']);h.dashboard.dispose();card.listeners.click();assert.equal(h.chosen.length,1);
 }
 const value=sample();delete value.cards.DEADLINE_UNKNOWN;assert.throws(()=>validateDashboard(value));
 assert.equal(filterQuery({queue:'DEADLINE_UNKNOWN'}).get('queue'),'DEADLINE_UNKNOWN');
});
test('deadline warning appears only for explicit missing dates, without assuming dates or changing priority',()=>{
 const value=row('missing',null),cues=reviewCueLabels(value,sample().evaluationAt);
 assert.equal(cues.deadline,'마감 미확인 · 원문 확인 필요');assert.equal(cues.priority,'추가 검토');
 for(const deadline of [undefined,'bad',sample().evaluationAt,'2026-09-13T00:00:00.000Z'])assert.equal(Object.hasOwn(reviewCueLabels({...value,official:{deadline}},sample().evaluationAt),'deadline'),false);
 const root=createReviewCues(value,sample().evaluationAt,{createElement:tag=>new Node(tag)});assert.equal(root.children.filter(n=>n.className==='review-cue cue-deadline').length,1);
});
test('dashboard discards late responses, zero-substitution on failures, and late post-dispose rendering',async()=>{
 const h=harness();const first=h.dashboard.refresh(),second=h.dashboard.refresh();h.pending[1].resolve(sample());await second;const successful=h.text();h.pending[0].resolve({...sample(),total:99});await first;assert.equal(h.text(),successful);
 const third=h.dashboard.refresh();h.pending[2].reject(new Error('private upstream failure'));await third;assert.ok(h.text().includes('0건을 뜻하지 않습니다'));assert.ok(!h.text().includes('private upstream failure'));assert.equal(h.health.at(-1),'미확인');
 const fourth=h.dashboard.refresh();h.dashboard.dispose();const text=h.text();h.pending[3].resolve(sample());await fourth;assert.equal(h.text(),text);assert.equal(h.host.children[0].removed,true);
});
test('malformed optional diagnostics retain valid core cards and report unknown sections',async()=>{
 const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),trends:{status:'AVAILABLE',timezone:'Asia/Seoul',days:Array(14).fill(null)},sourceHealth:{status:'FRESH',services:[null]}});await load;
 assert.ok(h.text().includes('저장된 공고 2건'));assert.ok(h.text().includes('14일 관측 추이를 확인할 수 없습니다'));assert.ok(h.text().includes('서비스별 수집 상태 미확인'));assert.equal(h.health.at(-1),'미확인');h.dashboard.dispose();
});
test('diagnostic validators accept actual backend projections and reject impossible windows, missing services, invalid operations and false freshness',()=>{
 const s=sample(),trends=createWorkspaceTrends(s.evaluationAt).finish(),health=projectSourceHealth({events:[],operations:[],usage:[],supplements:[],policy:null},s.asOf);
 assert.ok(validTrends(trends,s.evaluationAt));assert.ok(validHealth(health,s.asOf));
 assert.equal(health.services.find(s=>s.service==='award').operations.length,4);
 assert.equal(health.services.find(s=>s.service==='contract').operations.length,4);
 for(const operationId of ['contract-goods','contract-construction','contract-foreign']){const h=structuredClone(health);h.services.find(s=>s.service==='contract').operations=h.services.find(s=>s.service==='contract').operations.filter(o=>o.operationId!==operationId);assert.equal(validHealth(h,s.asOf),false);}
 for(const operationId of ['award-goods','award-construction','award-foreign']){const h=structuredClone(health);h.services.find(s=>s.service==='award').operations=h.services.find(s=>s.service==='award').operations.filter(o=>o.operationId!==operationId);assert.equal(validHealth(h,s.asOf),false);}
 for(const mutate of [t=>t.days.reverse(),t=>t.days[0].date='2026-02-30',t=>t.days[0].date=t.days[1].date]){const t=structuredClone(trends);mutate(t);assert.equal(validTrends(t,s.evaluationAt),false);}
 for(const mutate of [h=>h.services=[],h=>h.status='FRESH',h=>h.services[0].operations[0].operationId={},h=>h.services[0].operations[0].lastSuccessAt='bad',h=>h.services[0].serviceId='wrong',h=>h.services[1]=h.services[0],h=>h.services[0].operations[0].control='UNKNOWN_CONTROL']){const h=structuredClone(health);mutate(h);assert.equal(validHealth(h,s.asOf),false);}
 s.evaluationAt='2026-09-08T02:00:00.000Z';assert.throws(()=>validateDashboard(s));
});

test('contract diagnostic renders truthful empty/capped counts and malformed data as unknown',async()=>{
 const empty=await readContractReferenceCoverage(async()=>[]);assert.equal(validContractReferences(empty),true);
 const sampleCoverage={...empty,scanned:1000,hasMore:true,counts:{...empty.counts,SINGLE_NOTICE_MATCH:1000}};
 for(const coverage of [empty,sampleCoverage]){
  const s=sample();s.sourceHealth=projectSourceHealth({events:[],operations:[],usage:[],supplements:[],policy:null,contractReferences:coverage},s.asOf);
  const h=harness(),p=h.dashboard.refresh();h.pending[0].resolve(s);await p;
  assert.ok(h.text().includes(`계약 ${coverage.scanned}건 대조`));assert.ok(h.text().includes(coverage.hasMore?'전체 집계 아님':'현재 저장 계약 전체'));assert.ok(h.text().includes('연결 확정이 아닙니다'));h.dashboard.dispose();
 }
 for(const mutate of [v=>v.scanned=1,v=>v.hasMore=true,v=>v.counts.INVALID_SOURCE='0',v=>v.counts.EXTRA=0,v=>delete v.counts.MISSING_REFERENCE,v=>v.scope='NATIONAL']){
  const v=structuredClone(empty);mutate(v);assert.equal(validContractReferences(v),false);
  const s=sample();s.sourceHealth=projectSourceHealth({events:[],operations:[],usage:[],supplements:[],policy:null},s.asOf);s.sourceHealth.contractReferences=v;
  const h=harness(),p=h.dashboard.refresh();h.pending[0].resolve(s);await p;assert.ok(h.text().includes('계약 공고번호 대조 미확인'));assert.ok(h.text().includes('저장된 공고 2건'));h.dashboard.dispose();
 }
});

function freshHealth(){const h=projectSourceHealth({events:[],operations:[],usage:[],supplements:[],policy:null},sample().asOf);h.status='FRESH';h.affectedMetrics=[];for(const s of h.services){s.status='FRESH';for(const o of s.operations){o.status='FRESH';o.control='ACTIVE';o.lastSuccessAt=sample().asOf;}}for(const s of h.supplements){s.status='FRESH';s.control='ACTIVE';s.lastSuccessAt=sample().asOf;}return h;}
const checkpoint=(windowEnd='202609061000',completedAt=sample().asOf)=>({windowEnd,completedAt,coverage:'UNKNOWN'});
test('checkpoint progress uses KST query-window end, not recent receipt age or browser clock',()=>{
 assert.deepEqual(checkpointProgress(checkpoint(),sample().asOf),{status:'AVAILABLE',windowEndAt:'2026-09-06T01:00:00.000Z',lagMinutes:2880});
 assert.equal(checkpointProgress(checkpoint('202609080959'),'2026-09-08T01:00:59.000Z').lagMinutes,1);
 assert.equal(checkpointProgress(checkpoint('202609081000'),sample().asOf).lagMinutes,0);
 assert.equal(checkpointProgress(checkpoint('202402290000','2024-02-28T15:00:00Z'),'2024-02-29T15:00:00Z').lagMinutes,1440);
});
test('missing, malformed, impossible and future checkpoint metadata remains unknown, never zero lag',()=>{
 for(const value of [null,undefined,{},[],checkpoint(202609061000),checkpoint('202602300000'),checkpoint('202609062460'),checkpoint('<img src=x>'),checkpoint('202609091000'),checkpoint('202609061000','2026-09-09T01:00:00Z'),checkpoint('202609061000','2026-09-05T01:00:00Z'),checkpoint('202609061000','bad'),{...checkpoint(),coverage:'COMPLETE'}])assert.deepEqual(checkpointProgress(value,sample().asOf),{status:'UNKNOWN'});
 assert.deepEqual(checkpointProgress(checkpoint(),'bad'),{status:'UNKNOWN'});
});
test('visible service progress shows oldest of all four windows including contracts while freshness stays receipt-only',async()=>{
 for(const oldestIndex of [0,1,2,3]){
 const health=freshHealth();for(const service of health.services)for(const [i,op]of service.operations.entries())op.checkpoint=checkpoint(i===oldestIndex?'202609061000':'202609080900');
 const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),sourceHealth:health});await load;
 assert.equal(h.health.at(-1),'수집 기록 최근');assert.equal(cardSourceStatus(health,sample().asOf,'TODAY_DISCOVERED'),'FRESH');
 const nodes=connectedNodes(h),summaries=nodes.filter(n=>n.dataset.checkpointStatus==='AVAILABLE');assert.equal(summaries.length,3);
 const expectedTime=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'short'}).format(new Date('2026-09-06T01:00:00.000Z'));
 for(const summary of summaries){assert.ok(summary.textContent.includes(`${expectedTime} (한국)`));assert.ok(summary.textContent.includes('조회 시점과 2일 차이'));assert.ok(summary.textContent.includes('4/4개 업무 기록 확인'));}
 assert.ok(summaries.some(n=>n.textContent.startsWith('계약 ·')));assert.ok(connectedText(h).includes('이전 구간의 누락·전국 데이터 완전성을 보장하지 않습니다'));
 assert.equal(nodes.filter(n=>n.dataset.operationCoverage==='AVAILABLE').length,12);assert.equal(nodes.filter(n=>n.dataset.queue).length,QUEUES.length);h.dashboard.dispose();
 }
});
test('partial checkpoint coverage keeps service progress unknown without dropping valid dashboard cards',async()=>{
 const health=freshHealth();for(const service of health.services)for(const op of service.operations)op.checkpoint=checkpoint();
 health.services[0].operations[0].checkpoint=null;health.services[1].operations[1].checkpoint=checkpoint('<img src=x>');
 const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),sourceHealth:health});await load;
 const text=connectedText(h),nodes=connectedNodes(h);
 assert.ok(text.includes('입찰공고 · 완료 기록의 조회 구간 끝: 미확인 · 3/4개 업무 기록만 확인'));
 assert.ok(text.includes('낙찰 · 완료 기록의 조회 구간 끝: 미확인'));assert.ok(text.includes('저장된 공고 2건'));assert.ok(!text.includes('<img src=x>'));assert.ok(!text.includes('업무 집계를 확인할 수 없습니다'));
 assert.equal(nodes.filter(n=>n.dataset.checkpointStatus==='UNKNOWN').length,2);assert.equal(nodes.filter(n=>n.dataset.queue).length,QUEUES.length);h.dashboard.dispose();
});
test('connected coverage assertions do not accept discarded nodes after a rendering failure',async()=>{
 const h=harness(code=>code.replace('impact.append(coverage);',"impact.append(coverage);throw new Error('QA_RENDER_FAILURE');")),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),sourceHealth:freshHealth()});await load;
 assert.equal(h.nodes.filter(n=>n.dataset.queue).length,QUEUES.length);assert.equal(connectedNodes(h).filter(n=>n.dataset.queue).length,0);
 assert.equal(connectedNodes(h).filter(n=>n.dataset.checkpointStatus).length,0);assert.ok(connectedText(h).includes('업무 집계를 확인할 수 없습니다'));h.dashboard.dispose();
});
test('card source impact is visible and conservative, scoped to contributing services',async()=>{
 const at=sample().asOf,h=freshHealth();assert.equal(cardSourceStatus(h,at,'TODAY_DISCOVERED'),'FRESH');
 for(const status of ['STALE','ERROR','RUNNING','UNKNOWN']){const x=structuredClone(h);x.status=status;x.services[0].status=status;x.services[0].operations[0].status=status;assert.equal(cardSourceStatus(x,at,'TODAY_DISCOVERED'),status);}
 const award=structuredClone(h);award.status='ERROR';award.services[1].status='ERROR';award.services[1].operations[0].status='ERROR';award.affectedMetrics=['recommendations','outcomes'];assert.equal(cardSourceStatus(award,at,'TODAY_DISCOVERED'),'FRESH');assert.equal(cardSourceStatus(award,at,'RECOMMENDED'),'ERROR');
 const stopped=structuredClone(h);stopped.services[0].operations[0].control='PAUSED';assert.equal(cardSourceStatus(stopped,at,'TODAY_DISCOVERED'),'UNKNOWN');
 for(const mutate of [x=>delete x.affectedMetrics,x=>x.affectedMetrics=['FAKE'],x=>x.services=[],x=>x.supplements=[]]){const x=structuredClone(h);mutate(x);assert.equal(cardSourceStatus(x,at,'RECOMMENDED'),'UNKNOWN');}
 const harnessValue=harness(),load=harnessValue.dashboard.refresh();harnessValue.pending[0].resolve({...sample(),sourceHealth:award});await load;
 assert.equal(harnessValue.nodes.find(n=>n.dataset.queue==='RECOMMENDED').dataset.sourceStatus,'ERROR');assert.ok(harnessValue.text().includes('집계에 영향을 주는 수집 상태'));assert.ok(harnessValue.text().includes('수집 오류 · 집계 영향 확인'));harnessValue.dashboard.dispose();
});
test('review cues distinguish unknown, failed, expired, submitted and assigned without fabricating names',()=>{
 const at=sample().asOf,t={...row(),internal:{status:'NEW',assigneeId:null},derived:{eligibility:'PASS',score:86,scoreAdapterVersion:SCORE_ADAPTER_VERSION,rulesetVersion:WORKSPACE_SCORE_VERSION}};
 assert.equal(reviewCueLabels(t,at).priority,'반드시 검토');assert.equal(reviewCueLabels(t,at).eligibility,'자격 통과');assert.equal(reviewCueLabels(t,at).assignee,'담당 미지정');
 for(const score of [null,NaN,101,-1])assert.equal(reviewCueLabels({...t,derived:{...t.derived,score}},at).priority,'추가 검토');
 assert.equal(reviewCueLabels({...t,derived:{...t.derived,eligibility:'FAIL'}},at).eligibility,'자격 불충족');
 assert.equal(reviewCueLabels({...t,derived:{...t.derived,rulesetVersion:'old'}},at).eligibility,'자격 미확인');
 assert.equal(reviewCueLabels({...t,official:{deadline:at}},at).priority,'추가 검토');
 assert.equal(reviewCueLabels({...t,internal:{status:'SUBMITTED',assigneeId:'11111111-1111-4111-8111-111111111111'}},at).priority,'제출 후 결과 확인');
 assert.equal(reviewCueLabels({...t,internal:{status:'NEW',assigneeId:'<img src=x>'}},at).assignee,'담당 정보 미확인');
});
test('supplement-only failures name the affected region/license source without opening diagnostics',async()=>{
 const health=freshHealth();health.status='ERROR';health.supplements[0].status='ERROR';health.supplements[1].status='STALE';health.affectedMetrics=['eligibility','recommendations'];
 const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),sourceHealth:health});await load;
 assert.ok(h.text().includes('참가 지역 → 자격·추천 검토 카드 · 수집 오류'));assert.ok(h.text().includes('면허 제한 → 자격·추천 검토 카드 · 수집 지연'));
 assert.equal(cardSourceStatus(health,sample().asOf,'RECOMMENDED'),'ERROR');h.dashboard.dispose();
});
test('missing, malformed, or future supplement success timestamps never produce fresh cues',async()=>{
 for(const lastSuccessAt of [null,undefined,'bad','2026-09-09T00:00:00.000Z']){
  const health=freshHealth();health.supplements[0].lastSuccessAt=lastSuccessAt;
  assert.equal(cardSourceStatus(health,sample().asOf,'RECOMMENDED'),'UNKNOWN');
  const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve({...sample(),sourceHealth:health});await load;
  assert.ok(h.text().includes('참가 지역 → 자격·추천 검토 카드 · 미확인'));h.dashboard.dispose();
 }
});
test('empty queue is explicitly stored-only and control explanations do not imply a running worker',async()=>{
 for(const [control,label] of Object.entries({MISSING:'당일 수집 정책 없음',PAUSED:'수집 일시 중지',EXPIRED:'당일 수집 정책 만료',CONFIGURATION_MISSING:'수집 설정 누락',POLICY_CONFLICT:'수집 정책 충돌',UNKNOWN_QUOTA:'호출 가능량 미확인',QUOTA_EXHAUSTED:'호출 한도 소진',ACTIVE:'수집 정책 활성 · 실행 여부 별도 확인'})){
  const s=sample();s.sourceHealth=projectSourceHealth({events:[],operations:[],usage:[],supplements:[],policy:null},s.asOf);s.sourceHealth.services[0].operations[0].control=control;
  const h=harness(),load=h.dashboard.refresh();h.pending[0].resolve(s);await load;
  assert.ok(h.text().includes('저장된 데이터 기준으로 표시할 활성 업무가 없습니다'));
  assert.ok(h.text().includes('새 공고가 없다는 뜻은 아닙니다'));
  assert.ok(h.text().includes(`${label} (${control})`));h.dashboard.dispose();
 }
});
