import { QUEUES, STATUS_LABELS } from './workspace-filters.js';
import {createReviewCues} from './workspace-review-cues.js';
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const count=v=>Number.isSafeInteger(v)&&v>=0;
export const validInstant=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===(v.length===20?v.slice(0,-1)+'.000Z':v);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const validRow=t=>object(t)&&typeof t.id==='string'&&t.id===t.id.trim()&&t.id.length>0&&t.id.length<=200&&!/[\u0000-\u001f\u007f]/.test(t.id)&&object(t.official)&&object(t.internal)&&Object.hasOwn(STATUS_LABELS,t.internal.status)&&(t.official.deadline===null||validInstant(t.official.deadline));
export function validateWorkspaceList(value,limit=100){
 if(!object(value)||!count(value.total)||!validInstant(value.asOf)||!validInstant(value.evaluationAt)||Date.parse(value.evaluationAt)>Date.parse(value.asOf)||!Array.isArray(value.items)||value.items.length>limit||value.items.length>value.total||value.items.some(t=>!validRow(t))||new Set(value.items.map(t=>t.id)).size!==value.items.length||!(value.nextCursor===null||(typeof value.nextCursor==='string'&&value.nextCursor.length<=8192&&/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value.nextCursor)&&value.items.length===limit&&value.total>value.items.length)))throw new Error('목록 응답을 확인할 수 없습니다.');
 return value;
}
const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'short'}).format(new Date(v)):'미확인';
const healthLabel={FRESH:'수집 기록 최근',STALE:'수집 지연',ERROR:'수집 오류',RUNNING:'수집 중',UNKNOWN:'미확인'};
const serviceLabels={tender:'입찰공고',award:'낙찰',contract:'계약'};
export function checkpointProgress(checkpoint,asOf){
 const unknown={status:'UNKNOWN'};
 if(!validInstant(asOf)||!object(checkpoint)||checkpoint.coverage!=='UNKNOWN'||!validInstant(checkpoint.completedAt)||typeof checkpoint.windowEnd!=='string'||!/^\d{12}$/.test(checkpoint.windowEnd))return unknown;
 const v=checkpoint.windowEnd,local=`${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T${v.slice(8,10)}:${v.slice(10,12)}:00`;
 const end=Date.parse(local+'+09:00'),at=Date.parse(asOf),completed=Date.parse(checkpoint.completedAt);
 // Round-trip calendar validation rejects JS date normalization and impossible KST windows.
 if(!Number.isFinite(end)||new Date(end+9*3600000).toISOString().slice(0,19)!==local||end>completed||completed>at)return unknown;
 return {status:'AVAILABLE',windowEndAt:new Date(end).toISOString(),lagMinutes:Math.floor((at-end)/60000)};
}
const lagLabel=minutes=>minutes===0?'1분 미만':[[Math.floor(minutes/1440),'일'],[Math.floor(minutes%1440/60),'시간'],[minutes%60,'분']].filter(([n])=>n>0).map(([n,u])=>`${n}${u}`).join(' ');
const progressLabel=p=>p.status==='AVAILABLE'?`${time(p.windowEndAt)} (한국) · 조회 시점과 ${lagLabel(p.lagMinutes)} 차이`:'미확인';
const controlLabels={MISSING:'당일 수집 정책 없음',PAUSED:'수집 일시 중지',EXPIRED:'당일 수집 정책 만료',CONFIGURATION_MISSING:'수집 설정 누락',POLICY_CONFLICT:'수집 정책 충돌',UNKNOWN_QUOTA:'호출 가능량 미확인',QUOTA_EXHAUSTED:'호출 한도 소진',ACTIVE:'수집 정책 활성 · 실행 여부 별도 확인'};
const referenceLabels={SINGLE_NOTICE_MATCH:'동일 업무·공고번호 1건 일치',MULTIPLE_NOTICE_MATCHES:'동일 번호 여러 공고 · 차수 확인 필요',NO_STORED_NOTICE:'일치하는 저장 공고 없음',MISSING_REFERENCE:'공고번호 누락',INVALID_REFERENCE:'공고번호 형식 미확인',CONFLICTING_REFERENCE:'공고번호 필드 간 충돌',SOURCE_CONFLICT:'계약 원천 버전 충돌',INVALID_SOURCE:'계약 원천 무결성 확인 실패'};
export function validContractReferences(v){
 return object(v)&&v.status==='AVAILABLE'&&v.scope==='STORED_CONTRACT_REFERENCE_SAMPLE'&&v.limit===1000&&count(v.scanned)&&v.scanned<=v.limit&&typeof v.hasMore==='boolean'&&(!v.hasMore||v.scanned===v.limit)&&object(v.counts)&&Object.keys(v.counts).sort().join(',')===Object.keys(referenceLabels).sort().join(',')&&Object.values(v.counts).every(n=>count(n)&&n<=v.scanned)&&Object.values(v.counts).reduce((a,b)=>a+b,0)===v.scanned;
}
export function validTrends(t,evaluationAt){
 if(t?.status!=='AVAILABLE'||t.timezone!=='Asia/Seoul'||!Array.isArray(t.days)||t.days.length!==14||!validInstant(evaluationAt))return false;
 const last=new Date(Date.parse(evaluationAt)+9*3600000).toISOString().slice(0,10),end=Date.parse(last+'T00:00:00Z');
 return t.days.every((d,i)=>object(d)&&d.date===new Date(end-(13-i)*86400000).toISOString().slice(0,10)&&['discovered','amended','deadline'].every(k=>count(d[k])));
}
export function validHealth(h,asOf){
 const definitions={tender:['15129394',['tender-service','tender-goods','tender-construction','tender-foreign']],award:['15129397',['award-service','award-goods','award-construction','award-foreign']],contract:['15129427',['contract-service','contract-goods','contract-construction','contract-foreign']]};
 const controls=['MISSING','PAUSED','EXPIRED','CONFIGURATION_MISSING','POLICY_CONFLICT','UNKNOWN_QUOTA','QUOTA_EXHAUSTED','ACTIVE'];
 const status=s=>typeof s==='string'&&Object.hasOwn(healthLabel,s);
 if(!object(h)||!status(h.status)||h.asOf!==asOf||!Array.isArray(h.services)||h.services.length!==3||new Set(h.services.map(s=>s?.service)).size!==3)return false;
 return h.services.every(s=>{const d=object(s)&&typeof s.service==='string'&&Object.hasOwn(definitions,s.service)?definitions[s.service]:null;
  return d&&s.serviceId===d[0]&&status(s.status)&&Array.isArray(s.operations)&&s.operations.length===d[1].length&&new Set(s.operations.map(o=>o?.operationId)).size===d[1].length&&s.operations.every(o=>object(o)&&d[1].includes(o.operationId)&&status(o.status)&&controls.includes(o.control)&&(o.lastSuccessAt===null||validInstant(o.lastSuccessAt)&&Date.parse(o.lastSuccessAt)<=Date.parse(asOf))&&(o.status!=='FRESH'||o.lastSuccessAt!==null))&&(s.status!=='FRESH'||s.operations.every(o=>o.status==='FRESH'));
 })&&(h.status!=='FRESH'||h.services.every(s=>s.status==='FRESH'));
}
const hints={TODAY_DISCOVERED:'오늘 최초 관측 · 한국 날짜',MUST_REVIEW:'자격 PASS · 80점 이상 · 마감 전 미결',RECOMMENDED:'자격 PASS · 65~79점 · 마감 전 미결',ADDITIONAL_REVIEW:'평가 미확인 또는 추가 판단이 필요한 미결',EXCLUDED:'내부에서 제외한 공고',DEADLINE_SOON:'72시간 이내 · 제외/취소 제외',DEADLINE_UNKNOWN:'활성 업무 · 마감일 없음 · 원문 확인 필요',UNASSIGNED:'활성 업무 중 담당자 없음'};
const recommendationCards=new Set(['MUST_REVIEW','RECOMMENDED','ADDITIONAL_REVIEW']);
function validSupplement(s,asOf){return object(s)&&['regions','licenses'].includes(s.kind)&&Object.hasOwn(healthLabel,s.status)&&['ACTIVE','BLOCKED_BY_TENDER_CONTROL'].includes(s.control)&&(s.lastSuccessAt===null||validInstant(s.lastSuccessAt)&&Date.parse(s.lastSuccessAt)<=Date.parse(asOf))&&(s.status!=='FRESH'||s.lastSuccessAt!==null);}
export function cardSourceStatus(h,asOf,key){
 if(!QUEUES.some(([k])=>k===key)||!validHealth(h,asOf)||!Array.isArray(h.affectedMetrics)||h.affectedMetrics.some(m=>!['cards','todayQueue','trends','search','eligibility','recommendations','outcomes','linkage'].includes(m)))return 'UNKNOWN';
 const recommended=recommendationCards.has(key),services=h.services.filter(s=>s.service==='tender'||recommended&&s.service==='award');
 const states=services.flatMap(s=>s.operations.map(o=>o.status==='FRESH'&&o.control!=='ACTIVE'?'UNKNOWN':o.status));
 if(recommended){
  if(!Array.isArray(h.supplements)||h.supplements.length!==2||new Set(h.supplements.map(s=>s?.kind)).size!==2)return 'UNKNOWN';
  for(const s of h.supplements){if(!validSupplement(s,asOf))return 'UNKNOWN';states.push(s.status==='FRESH'&&s.control!=='ACTIVE'?'UNKNOWN':s.status);}
 }
 const result=['ERROR','STALE','RUNNING','UNKNOWN','FRESH'].find(s=>states.includes(s))??'UNKNOWN';
 return result==='FRESH'&&h.affectedMetrics.some(m=>m==='cards'||recommended&&['recommendations','eligibility'].includes(m))?'UNKNOWN':result;
}
export function validateDashboard(value){
 if(!value||!count(value.total)||!count(value.evaluationPending)||value.evaluationPending>value.total||!QUEUES.every(([k])=>count(value.cards?.[k])&&value.cards[k]<=value.total)||!Array.isArray(value.todayQueue)||value.todayQueue.length>10||value.todayQueue.length>value.total||!validInstant(value.asOf)||!validInstant(value.evaluationAt)||Date.parse(value.evaluationAt)>Date.parse(value.asOf))throw new Error('대시보드 응답을 확인할 수 없습니다.');
 const active=new Set(['NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','SUBMITTED']);
 if(new Set(value.todayQueue.map(t=>t?.id)).size!==value.todayQueue.length||value.todayQueue.some((t,i,a)=>!validRow(t)||!active.has(t.internal.status)||(t.official.deadline!==null&&Date.parse(t.official.deadline)<=Date.parse(value.evaluationAt))||(i>0&&((a[i-1].official.deadline===null&&t.official.deadline!==null)||(a[i-1].official.deadline!==null&&t.official.deadline!==null&&Date.parse(a[i-1].official.deadline)>Date.parse(t.official.deadline))))))throw new Error('오늘 할 일 응답을 확인할 수 없습니다.');
 return value;
}
export function mountWorkspaceDashboard({host,request,onQueue,onDetail,onHealth}){
 let disposed=false,generation=0;
 const root=node('section',undefined,'workspace-dashboard');root.id='workspace-dashboard';root.setAttribute('aria-label','오늘 할 일 대시보드');
 const status=node('p','','workspace-dashboard-status');status.setAttribute('role','status');
 const title=node('h2','오늘 먼저 확인할 업무');
 const refresh=node('button','업무 집계 새로고침','button secondary');refresh.type='button';refresh.addEventListener('click',load);
 const head=node('div',undefined,'section-heading');head.append(title,refresh);const body=node('div');root.append(head,status,body);host.append(root);
 const health=state=>onHealth(healthLabel[state]??healthLabel.UNKNOWN);
 function render(value){
   body.replaceChildren();const cards=node('div',undefined,'workspace-cards');
   for(const [key,label] of QUEUES){const b=node('button',undefined,`workspace-card ${key==='DEADLINE_SOON'?'urgent':''}`);b.type='button';b.dataset.queue=key;const sourceStatus=cardSourceStatus(value.sourceHealth,value.asOf,key);b.dataset.sourceStatus=sourceStatus;b.setAttribute('aria-describedby','workspace-source-impact');b.append(node('span',label),node('strong',String(value.cards[key])),node('small',hints[key]),node('small',sourceStatus==='FRESH'?'수집 기록 최근 · 전체 품질 별도 확인':`${healthLabel[sourceStatus]} · 집계 영향 확인`,'workspace-card-health'));b.addEventListener('click',()=>{if(!disposed)onQueue(key);});cards.append(b);}
   body.append(cards,node('p',`저장된 공고 ${value.total}건 · 추천 평가 대기 ${value.evaluationPending}건. 각 업무 구분은 중복될 수 있으며 합계가 전체 건수는 아닙니다.`, 'safety-note'));
   const impact=node('section',undefined,'workspace-source-impact');impact.id='workspace-source-impact';impact.append(node('h3','집계에 영향을 주는 수집 상태'),node('p','숫자는 저장 데이터 기준입니다. 수집 지연·중단·미확인 시 최신 전체 건수로 사용하지 마세요.'));
   if(validHealth(value.sourceHealth,value.asOf)){
    for(const service of value.sourceHealth.services.filter(s=>['tender','award'].includes(s.service))){
     const complete=service.operations.every(o=>o.lastSuccessAt!==null),last=complete?service.operations.map(o=>o.lastSuccessAt).sort()[0]:null;
     const inactive=service.operations.filter(o=>o.control!=='ACTIVE').length;
     impact.append(node('p',`${service.service==='tender'?'입찰공고 → 모든 카드':'낙찰 → 추천 검토 카드'} · ${healthLabel[service.status]} · ${complete?'전체 업무 중 가장 오래된 성공 '+time(last):'전체 업무 성공 시각 미확인'} · 수집 제어 미활성 ${inactive}개`));
    }
    const supplements=value.sourceHealth.supplements;
    for(const kind of ['regions','licenses']){const matches=Array.isArray(supplements)?supplements.filter(s=>s?.kind===kind):[],s=matches.length===1?matches[0]:null;const valid=validSupplement(s,value.asOf);impact.append(node('p',`${kind==='regions'?'참가 지역':'면허 제한'} → 자격·추천 검토 카드 · ${valid?healthLabel[s.status]:'미확인'} · 최근 성공 ${valid?time(s.lastSuccessAt):'미확인'} · 수집 제어 ${valid?(s.control==='ACTIVE'?'활성':'입찰 수집 제어 확인 필요'):'미확인'}`));}
   }else impact.append(node('p','원천별 수집 상태와 최근 성공 시각 미확인 · 정상 수집을 뜻하지 않습니다.'));
   const coverage=node('section');coverage.id='workspace-coverage';coverage.setAttribute('aria-label','수집 진행 범위');coverage.append(node('h3','수집 진행 범위 · 완료 기록 기준'));
   if(validHealth(value.sourceHealth,value.asOf))for(const service of value.sourceHealth.services){
    const windows=service.operations.map(o=>checkpointProgress(o.checkpoint,value.asOf)),known=windows.filter(p=>p.status==='AVAILABLE');
    const complete=known.length===windows.length,oldest=complete?known.reduce((a,b)=>a.lagMinutes>=b.lagMinutes?a:b):{status:'UNKNOWN'};
    const line=node('p',`${serviceLabels[service.service]} · 완료 기록의 조회 구간 끝: ${progressLabel(oldest)} · ${known.length}/${windows.length}개 업무 기록${complete?' 확인':'만 확인'}`);
    line.dataset.checkpointStatus=complete?'AVAILABLE':'UNKNOWN';coverage.append(line);
   }else coverage.append(node('p','완료 기록의 조회 구간 끝: 미확인 · 원천별 기록을 확인할 수 없습니다.'));
   coverage.append(node('p','조회 구간 끝은 최근 성공 시각과 다릅니다. 이전 구간의 누락·전국 데이터 완전성을 보장하지 않습니다. 일부 업무 기록이 미확인이면 서비스 전체 진행 범위도 미확인입니다.'));
   impact.append(coverage);
   body.append(impact);
   const queue=node('section',undefined,'workspace-today');queue.append(node('h3','오늘 할 일 · 마감 빠른순 최대 10건'),node('p','마감 전 또는 마감 미기재인 활성 업무입니다. 마감 미확인 전체는 별도 카드에서 확인하세요. 자동 참여·제출하지 않습니다.','subtle'));
   const list=node('ol');for(const tender of value.todayQueue){const li=node('li'),b=node('button',tender.official.title??'제목 미기재','row-action');b.type='button';b.addEventListener('click',()=>{if(!disposed)onDetail(tender.id,b);});li.append(b,node('span',`${STATUS_LABELS[tender.internal.status]??'상태 미확인'} · 마감 ${time(tender.official.deadline)}`,'subtle'),createReviewCues(tender,value.evaluationAt,document));list.append(li);}if(!value.todayQueue.length)queue.append(node('p','저장된 데이터 기준으로 표시할 활성 업무가 없습니다. 수집 상태가 미확인·지연·중단이면 새 공고가 없다는 뜻은 아닙니다.'));queue.append(list);body.append(queue);
   const facts=node('details',undefined,'workspace-diagnostics');facts.append(node('summary','업무 분포·14일 관측 추이·수집 상태'));
   const distribution=value.workTypeDistribution;
   if(distribution&&['goods','service','construction','foreign'].every(k=>count(distribution[k]))){const dl=node('dl',undefined,'workspace-distribution');for(const [key,label]of [['goods','물품'],['service','용역'],['construction','공사'],['foreign','외자']])dl.append(node('dt',label),node('dd',`${distribution[key]}건`));facts.append(node('h3','전체 저장 공고의 업무 분포'),dl);}
   else facts.append(node('p','업무 분포 미확인'));
   const t=value.trends;
   if(validTrends(t,value.evaluationAt)){
     const table=node('table');table.append(node('caption','최근 14일 · 한국 날짜 · 저장된 관측 이력만 포함'));const tr=node('tr');for(const label of ['일자','최초 발견','버전 상승 관측','현재 공고 마감']){const th=node('th',label);th.scope='col';tr.append(th);}const thead=node('thead');thead.append(tr);table.append(thead);const tbody=node('tbody');for(const day of t.days){const row=node('tr');for(const v of [day.date,day.discovered,day.amended,day.deadline])row.append(node('td',String(v)));tbody.append(row);}table.append(tbody);const wrap=node('div',undefined,'workspace-trends');wrap.append(table);facts.append(node('h3','신규·변경·마감 관측'),node('p','버전 상승 관측은 공식 정정 횟수가 아닙니다. 과거 이력의 완전성과 전국 수집 범위는 미확인입니다.','subtle'),wrap);
   }else facts.append(node('p','14일 관측 추이를 확인할 수 없습니다.'));
   const sh=value.sourceHealth;facts.append(node('h3','수집 기록과 접근 상태'),node('p',`현재 계정 승인·전체 데이터 품질·낙찰/계약 연결성: 미확인. 표시 상태는 저장된 수집 기록 기준입니다.`,'safety-note'));
   if(validHealth(sh,value.asOf))for(const service of sh.services){const section=node('section',undefined,'workspace-service');section.append(node('h4',`${({tender:'입찰공고',award:'낙찰',contract:'계약'})[service.service]??'서비스'} · ${healthLabel[service.status]??'미확인'}`));
     for(const op of service.operations??[]){const progress=checkpointProgress(op.checkpoint,value.asOf),line=node('p',`${op.operationId} · ${healthLabel[op.status]??'미확인'} · 최근 성공 ${time(op.lastSuccessAt)} · 완료 기록의 조회 구간 끝: ${progressLabel(progress)} · 수집 제어 ${controlLabels[op.control]??'미확인'} (${op.control??'UNKNOWN'})`);line.dataset.operationCoverage=progress.status;section.append(line);}facts.append(section);}
   else facts.append(node('p','서비스별 수집 상태 미확인'));
   const references=node('section');references.id='contract-reference-coverage';references.append(node('h3','계약과 저장 공고번호 대조'));
   const cr=sh?.contractReferences;
   if(validHealth(sh,value.asOf)&&validContractReferences(cr)){
     references.append(node('p',`계약 ${cr.scanned}건 대조 · ${cr.hasMore?'ID순 첫 1,000건 표본 · 추가 계약 있음 · 전체 집계 아님':'현재 저장 계약 전체'}`));
     const dl=node('dl',undefined,'workspace-distribution');for(const [key,label]of Object.entries(referenceLabels))dl.append(node('dt',label),node('dd',`${cr.counts[key]}건`));references.append(dl);
     references.append(node('p','공고번호 대조는 연결 확정이 아닙니다. 공고 원천 무결성·차수·재입찰·우리 회사 낙찰 여부·전국 데이터 품질은 별도 확인이 필요합니다.','safety-note'));
   }else references.append(node('p','계약 공고번호 대조 미확인 · 0건을 뜻하지 않습니다.'));
   facts.append(references);
   body.append(facts);health(validHealth(sh,value.asOf)?sh.status:'UNKNOWN');
 }
 async function load(){const mine=++generation;if(disposed)return;refresh.disabled=true;body.replaceChildren();health('UNKNOWN');status.textContent='업무 집계를 불러오는 중입니다.';
   try{const result=validateDashboard(await request('/api/v1/dashboard'));if(disposed||mine!==generation)return;render(result);status.textContent=`전체 저장 데이터 · 조회 ${time(result.asOf)} (한국) · 목록 검색과 별도`;}
   catch(e){if(!disposed&&mine===generation){body.replaceChildren();status.textContent='업무 집계를 확인할 수 없습니다. 0건을 뜻하지 않습니다. 다시 조회하세요.';health('UNKNOWN');}}
   finally{if(!disposed&&mine===generation)refresh.disabled=false;}}
 return {ownsHealth:true,refresh:load,dispose(){disposed=true;generation++;body.replaceChildren();root.remove();}};
}
