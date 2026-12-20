import {hasCurrentScoreVersion,recommendationScoreLabel} from './score-contract.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPEN=new Set(['NEW','REVIEWING','INTERESTED','HOLD']);
export function assigneeLabel(item){
  const id=item?.internal?.assigneeId,a=item?.assignee;
  if(id===null)return '담당 미지정';
  if(typeof id!=='string'||!UUID.test(id))return '담당 정보 미확인';
  const fallback=`담당자 ID ${id} · 명단 미확인`;
  if(!a||Array.isArray(a)||Object.keys(a).length!==4||!['id','name','status','asOf'].every(k=>Object.hasOwn(a,k))||a.id!==id||typeof a.asOf!=='string'||!Number.isFinite(Date.parse(a.asOf))||new Date(a.asOf).toISOString()!==a.asOf)return fallback;
  if(a.status==='ACTIVE'){
    if(a.name!==null&&(typeof a.name!=='string'||!a.name.length||a.name!==a.name.trim()||a.name.length>200||/[\u0000-\u001f\u007f]/.test(a.name)))return fallback;
    return `담당 ${a.name??'이름 미등록'} · ${id.slice(0,8)}`;
  }
  if(a.name!==null)return fallback;
  if(a.status==='INACTIVE')return `담당자 비활성 · ${id.slice(0,8)}`;
  if(a.status==='UNAVAILABLE')return `담당자 확인 불가 · ${id.slice(0,8)}`;
  return fallback;
}
export function reviewCueLabels(item,evaluationAt){
  const d=item?.derived,s=item?.internal??{},deadline=Date.parse(item?.official?.deadline),at=Date.parse(evaluationAt);
  const eligibility=hasCurrentScoreVersion(d)&&['PASS','FAIL'].includes(d?.eligibility)?d.eligibility:'UNKNOWN';
  const score=recommendationScoreLabel(d),future=Number.isFinite(deadline)&&Number.isFinite(at)&&deadline>at;
  let priority=OPEN.has(s.status)?'추가 검토':'검토 우선순위 해당 없음';
  if(OPEN.has(s.status)&&future&&eligibility==='PASS'&&score!=='평가 대기')priority=d.score>=80?'반드시 검토':d.score>=65?'추천':'추가 검토';
  if(s.status==='SUBMITTED')priority='제출 후 결과 확인';
  const assignee=assigneeLabel(item);
  return {eligibility:`자격 ${({PASS:'통과',FAIL:'불충족',UNKNOWN:'미확인'})[eligibility]}`,priority,assignee,score,...(item?.official?.deadline===null?{deadline:'마감 미확인 · 원문 확인 필요'}:{})};
}
export function createReviewCues(item,evaluationAt,doc){
  const root=doc.createElement('div');root.className='workspace-review-cues';
  const cues=reviewCueLabels(item,evaluationAt);
  for(const [key,value]of Object.entries(cues)){const text=doc.createElement('span');text.className=`review-cue cue-${key}`;text.textContent=value;root.append(text);}
  return root;
}
