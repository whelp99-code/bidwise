import { STATUS_LABELS } from './workspace-filters.js';
import { mountSubmissionScope } from './submission-scope.js';
import { mountOutcomeReview } from './outcome-review.js';
import { mountAssigneePicker, koreanDeadlineToUtc, utcDeadlineToKorean } from './workflow-assignee.js';

const node = (tag, text) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; return n; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIONS = { START_REVIEW:'검토 시작', MARK_INTERESTED:'관심 상태로 변경', HOLD:'보류', EXCLUDE:'제외', REOPEN:'재검토 시작', APPROVE_PARTICIPATION:'참여 승인 기록', MARK_SUBMITTED:'제출 완료 기록', ASSIGN:'담당·마감 저장', ADD_NOTE:'메모 저장', DELETE_NOTE:'메모 삭제', ADD_CHECKLIST:'체크리스트 추가', UPDATE_CHECKLIST:'항목 저장', DELETE_CHECKLIST:'항목 삭제', SET_FAVORITE:'관심공고 변경' };
Object.assign(ACTIONS,{CONFIRM_LOSS:'패찰 결과 기록',CONFIRM_WIN:'낙찰 결과 기록',SOURCE_CANCELLED:'원천 취소 반영'});
const ERRORS = { STALE_VERSION:'다른 사용자가 내용을 변경했습니다. 입력을 보존했습니다. 최신 정보를 확인한 뒤 다시 작성하세요.', FORBIDDEN:'현재 권한으로 처리할 수 없습니다. 입력은 보존됩니다.', INVALID_TRANSITION:'현재 상태에서 허용되지 않는 작업입니다.', VALIDATION_ERROR:'입력 형식과 길이를 확인하세요.', NOT_FOUND:'공고·메모·담당자의 현재 상태를 확인하세요.' };
Object.assign(ERRORS,{ELIGIBILITY_FAILED:'현재 서버 판정이 자격 불충족입니다. 미확인 동의로 승인할 수 없습니다.',UNKNOWN_ACK_REQUIRED:'현재 서버 판정은 미확인입니다. 최신 근거를 검토하고 미확인 위험을 명시적으로 확인하세요.',CHECKLIST_INCOMPLETE:'필수 서류가 미완료입니다. 완료 근거 또는 명시적인 예외 사유가 필요합니다.',STALE_SOURCE:'원문 또는 근거가 변경되었습니다. 최신 정보를 다시 확인하세요.'});
const iso = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
export function validateWorkspaceDetail(result, id) {
  const t=result?.tender, o=t?.official, s=t?.source, w=t?.internal;
  const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
  const nullableText=(v,max)=>v===null||typeof v==='string'&&v.length<=max;
  if(!object(t)||t.id!==id||!object(o)||!object(s)||!object(w)||!iso(result.asOf)||!nullableText(o.title,10000)||!nullableText(o.agency,2000)||!nullableText(o.sourceUrl,4000)||(o.deadline!==null&&!iso(o.deadline))||(o.amount!==null&&(!Number.isFinite(o.amount)||o.amount<0))||!text(s.revisionId,200)||(s.firstSeenAt!==null&&!iso(s.firstSeenAt))||!Object.hasOwn(STATUS_LABELS,w.status)||!Number.isInteger(w.version)||w.version<1||typeof w.favorite!=='boolean'||!Array.isArray(t.allowedActions)||!t.allowedActions.every(x=>typeof x==='string'))throw Error('DETAIL_RESPONSE_INVALID');
  if(t.derived!==undefined&&(!object(t.derived)||!['PASS','FAIL','UNKNOWN'].includes(t.derived.eligibility)))throw Error('DETAIL_RESPONSE_INVALID');
  if(t.ai!==undefined&&(!object(t.ai)||t.ai.status!=='NOT_AVAILABLE'))throw Error('DETAIL_RESPONSE_INVALID');
  return t;
}
export function validateWorkflowDetail(tender, id) {
  const s = tender?.internal;
  if (tender?.id !== id || !s || !Object.hasOwn(STATUS_LABELS,s.status) || !Number.isInteger(s.version) || s.version < 1 || s.version > 2147483647 || typeof s.favorite !== 'boolean' || (s.assigneeId !== null && !UUID.test(s.assigneeId)) || (s.internalDeadline !== null && !iso(s.internalDeadline)) || !Array.isArray(tender.allowedActions) || !tender.allowedActions.every(x=>typeof x==='string') || !Array.isArray(s.notes) || s.notes.length > 1000 || !Array.isArray(s.checklist) || s.checklist.length > 100) throw Error('업무 응답을 확인할 수 없습니다.');
  const notes=new Set(), items=new Set();
  for(const n of s.notes) { if(!UUID.test(n?.id)||notes.has(n.id)||!UUID.test(n.actorId)||!text(n.text,2000)||!iso(n.createdAt))throw Error('업무 응답을 확인할 수 없습니다.'); notes.add(n.id); }
  for(const i of s.checklist) { if(!UUID.test(i?.id)||items.has(i.id)||!text(i.title,200)||typeof i.required!=='boolean'||typeof i.completed!=='boolean'||(i.evidence!==null&&!text(i.evidence,2000))||(i.completed&&i.evidence===null))throw Error('업무 응답을 확인할 수 없습니다.');items.add(i.id); }
  if(s.submission!==null&&(!s.submission||Object.keys(s.submission).sort().join(',')!=='confirmerId,submittedAt,waiverReason'||!iso(s.submission.submittedAt)||!UUID.test(s.submission.confirmerId)||(s.submission.waiverReason!==null&&!text(s.submission.waiverReason,2000))))throw Error('제출 기록을 확인할 수 없습니다.');
  if(s.outcome!==null&&(!s.outcome||typeof s.outcome!=='object'||Array.isArray(s.outcome)||Object.keys(s.outcome).sort().join(',')!=='awardId,kind,reason'||!['WON','LOST'].includes(s.outcome.kind)||!text(s.outcome.reason,2000)||(s.outcome.awardId!==null&&!text(s.outcome.awardId,200))))throw Error('결과 기록을 확인할 수 없습니다.');
  if((s.outcome?.kind??null)!==(['WON','LOST'].includes(s.status)?s.status:null))throw Error('업무 상태와 결과 기록이 일치하지 않습니다.');
  return tender;
}

// A lost response must retry the identical command, not a new note/version/request ID.
export function createWorkflowWriter(request, csrf, tenderId) {
  let pending=null;
  return {
    hasPending:()=>pending!==null,
    async send(command) {
      if(command) { if(pending)throw Error('동일 요청 재시도로 저장 여부를 먼저 확인하세요.'); pending=JSON.stringify(command); }
      if(!pending)throw Error('재시도할 요청이 없습니다.');
      try { const result=await request(`/api/v1/tenders/${encodeURIComponent(tenderId)}/commands`,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf()},body:pending}); pending=null; return result; }
      catch(e) { if(e.status>=400&&e.status<500)pending=null; throw e; }
    },
    clear(){pending=null;},
  };
}

export function mountWorkflowDetail({host,tender,request,csrf,onChanged=()=>{}}) {
  const id=tender.id, root=node('section'), body=node('div'), message=node('p'), audit=node('div'),outcomeHost=node('div');
  root.className='drawer-section workflow-detail';root.id='workflow-detail';message.setAttribute('role','status');
  let alive=true,busy=false,dirty=false,ready=false,current=null,generation=0,scope=null,outcome=null;
  const pickers=[];
  const drafts=new Set();
  const writer=createWorkflowWriter(request,csrf,id), controller=new AbortController();
  const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
  const tell=v=>{if(alive)message.textContent=v;};
  const reload=button('업무 최신 정보 불러오기',()=>{if(!busy&&!writer.hasPending()&&(scope?.canLeave()??true)&&(outcome?.canLeave()??true)&&(!dirty||window.confirm('작성 중인 업무 입력을 버리고 최신 정보를 불러올까요?')))load();});
  const retry=button('업무 동일 요청 재시도',()=>run());
  root.append(node('h3','공고 업무'),message,reload,retry,outcomeHost,body,node('h4','최근 감사 이력 (최대 100건)'),audit);host.append(root);
  function controls(){
    for(const f of body.querySelectorAll('fieldset'))f.disabled=busy||!ready||writer.hasPending()||f.dataset.denied==='true';
    reload.disabled=busy||writer.hasPending();retry.hidden=!writer.hasPending();retry.disabled=busy;
  }
  function field(parent,label,value='',{area=false,max=2000,type='text'}={}) {
    const wrap=node('label',label),input=node(area?'textarea':'input');input.value=value??'';if(!area)input.type=type;input.maxLength=max;input.autocomplete='off';wrap.append(input);parent.append(wrap);return input;
  }
  function form(title,type,build){
    if(!current.allowedActions.includes(type))return;
    const f=node('form'),set=node('fieldset');set.append(node('legend',title));const payload=build(set);const save=node('button',ACTIONS[type]);save.type='submit';save.className='button secondary';set.append(save);f.append(set);
    f.addEventListener('input',()=>{dirty=true;drafts.add(f);});f.addEventListener('change',()=>{dirty=true;drafts.add(f);});
    f.addEventListener('submit',e=>{e.preventDefault();if(busy||!ready||writer.hasPending())return;try{if([...drafts].some(x=>x!==f))throw Error('다른 업무 입력 초안이 남아 있습니다. 먼저 해당 입력을 저장하거나 최신 정보로 되돌리세요.');const p=payload(); if(['HOLD','EXCLUDE','REOPEN','APPROVE_PARTICIPATION','MARK_SUBMITTED','CONFIRM_LOSS','DELETE_NOTE','DELETE_CHECKLIST'].includes(type)&&!window.confirm(`${ACTIONS[type]} 작업을 저장할까요?`))return;run({type,payload:p,expectedVersion:current.internal.version,requestId:crypto.randomUUID()});}catch(e){tell(e.message);}});
    body.append(f);
  }
  function draw(value){
    current=value;for(const p of pickers)p.dispose();pickers.length=0;body.replaceChildren();drafts.clear();const s=value.internal;
    body.append(node('p',`업무 상태: ${STATUS_LABELS[s.status]} · 버전 ${s.version}`),node('p','내부 업무 기록입니다. 실제 투찰·서류 제출을 수행하거나 법적 참여 자격을 보증하지 않습니다. 낙찰 근거는 별도 대조 패널에서 확인하세요.'));
    for(const type of ['START_REVIEW','MARK_INTERESTED','HOLD','EXCLUDE','REOPEN'])form(ACTIONS[type],type,set=>{
      if(type==='REOPEN')set.append(node('p','보류·제외는 검토 권한, 제출·결과 확정 후에는 관리자 권한이 필요합니다. 이전 제출·결과는 감사 이력에 보존되고 현재 업무는 검토 중으로 돌아갑니다. 원천 취소는 재개할 수 없습니다.'));
      const reason=['HOLD','EXCLUDE','REOPEN'].includes(type)?field(set,`${ACTIONS[type]} 사유`,'',{area:true}):null;
      const code=type==='EXCLUDE'?field(set,'제외 사유 코드','',{max:64}):null;
      return ()=>{if(reason&&!text(reason.value,2000)||code&&!text(code.value,64))throw Error('사유와 코드를 입력하세요.');return reason?{reason:reason.value.trim(),...(code?{reasonCode:code.value.trim()}:{})}:{};};
    });
    form('담당자·내부 마감','ASSIGN',set=>{
      const picker=mountAssigneePicker({host:set,tenderId:id,selectedId:s.assigneeId,request});pickers.push(picker);
      const deadline=field(set,'내부 마감 (한국 시각)',utcDeadlineToKorean(s.internalDeadline),{type:'datetime-local',max:23});deadline.step='0.001';deadline.min='1900-01-01T00:00';deadline.max='9998-12-31T23:59:59.999';
      set.append(node('p','한국 시각(UTC+09:00)으로 입력합니다. 마감을 비우면 해제됩니다. 해외 기기의 시간대와 무관하게 한국 시각으로 저장됩니다.'));
      return ()=>({assigneeId:picker.read(),internalDeadline:koreanDeadlineToUtc(deadline.value)});
    });
    if(!current.allowedActions.includes('ASSIGN')){
      const summary=node('section');summary.append(node('h4','담당자·내부 마감 (읽기 전용)'));
      const picker=mountAssigneePicker({host:summary,tenderId:id,selectedId:s.assigneeId,request,readOnly:true});pickers.push(picker);
      summary.append(node('p',`내부 마감 (한국 시각): ${s.internalDeadline?utcDeadlineToKorean(s.internalDeadline).replace('T',' '):'미지정'}`));body.append(summary);
    }
    if(current.allowedActions.includes('APPROVE_PARTICIPATION')){
      const eligibility=value.derived?.eligibility??'UNKNOWN';
      body.append(node('p',`참여 자격 판정: ${{PASS:'규칙 충족',FAIL:'불충족',UNKNOWN:'미확인'}[eligibility]??'미확인'} · 저장 시 서버에서 최신 근거로 다시 판정합니다.`));
      if(eligibility==='FAIL')body.append(node('p','자격 불충족 항목을 확인하세요. 미확인 동의로 참여 승인할 수 없습니다.'));
      else form('참여 승인 (내부 결정)','APPROVE_PARTICIPATION',set=>{
        const picker=mountAssigneePicker({host:set,tenderId:id,selectedId:s.assigneeId,request});pickers.push(picker);
        const reason=field(set,'참여 승인 사유','',{area:true});
        const ack=eligibility!=='PASS'?field(set,'미확인 참여 조건과 증거를 검토했으며 미확인 상태의 내부 승인을 확인합니다','',{type:'checkbox'}):null;
        set.append(node('p','담당자와 사유가 필요합니다. 이 기록은 회사 내부 결정이며 실제 투찰 또는 발주기관의 승인이 아닙니다.'));
        return ()=>{const assigneeId=picker.read();if(!assigneeId||!text(reason.value,2000))throw Error('참여 담당자와 승인 사유를 입력하세요.');if(ack&&!ack.checked)throw Error('미확인 참여 조건을 검토한 뒤 확인란을 선택하세요.');return {reason:reason.value.trim(),assigneeId,acknowledgeUnknown:ack?.checked??false};};
      });
    }
    form('제출 사실 기록','MARK_SUBMITTED',set=>{
      const submitted=field(set,'실제 제출 시각 (한국 시각)','',{type:'datetime-local',max:23});submitted.step='0.001';submitted.min='1900-01-01T00:00';submitted.max='9998-12-31T23:59:59.999';
      const confirmed=field(set,'나라장터 등 외부 시스템에서 실제 제출을 완료했음을 확인합니다','',{type:'checkbox'});
      const missing=s.checklist.filter(i=>i.required&&!i.completed);
      set.append(node('p',`필수 서류 미완료 ${missing.length}건. 한국 시각(UTC+09:00)으로 입력하며 미래 시각은 서버에서 거부됩니다.`));
      const waiver=missing.length?field(set,'필수 서류 미완료 예외를 명시적으로 승인합니다','',{type:'checkbox'}):null;
      const reason=missing.length?field(set,'제출 예외 사유','',{area:true}):null;
      return ()=>{const submittedAt=koreanDeadlineToUtc(submitted.value);if(!submittedAt||!confirmed.checked)throw Error('실제 제출 시각과 외부 제출 완료 확인이 필요합니다.');if(waiver&&(!waiver.checked||!text(reason.value,2000)))throw Error('필수 서류를 완료하거나 예외 승인과 사유를 입력하세요.');return {submittedAt,...(reason?{waiverReason:reason.value.trim()}:{})};};
    });
    if(s.submission){const info=node('section');info.append(node('h4','저장된 제출 사실'),node('p',`한국 시각: ${utcDeadlineToKorean(s.submission.submittedAt).replace('T',' ')}`),node('p',`확인자: ${s.submission.confirmerId}`),node('p',s.submission.waiverReason?`예외 사유: ${s.submission.waiverReason}`:'필수 서류 예외 없음'));body.append(info);}
    form('우리 회사 패찰 (수동 기록)','CONFIRM_LOSS',set=>{
      set.append(node('p','공고 전체의 공식 유찰·취소가 아니라 우리 회사의 패찰을 기록합니다. API 결과를 자동 검증한 기록이 아닙니다. 원문에서 회사 결과를 확인하고 확인 위치와 사유를 남기세요. 잘못 기록한 결과의 재검토는 관리자만 할 수 있습니다.'));
      const reason=field(set,'패찰 확인 근거·사유','',{area:true});
      const confirmed=field(set,'우리 회사의 패찰 결과를 직접 확인했으며 내부 기록으로 저장합니다','',{type:'checkbox'});
      return ()=>{if(!text(reason.value,2000)||!confirmed.checked)throw Error('패찰 확인 근거·사유와 직접 확인란이 필요합니다.');return {reason:reason.value.trim()};};
    });
    if(s.outcome){const info=node('section');info.append(node('h4','저장된 결과 (내부 기록)'),node('p',`결과: ${s.outcome.kind==='LOST'?'패찰':'낙찰'}`),node('p',`확인 근거·사유: ${s.outcome.reason}`),node('p',s.outcome.awardId?`연결된 낙찰자료 ID: ${s.outcome.awardId}`:'원천 낙찰자료 연결 없음 · 검토자 수동 기록'));body.append(info);}
    body.append(node('h4',`메모 ${s.notes.length}건`));
    for(const n of s.notes){const article=node('article');article.append(node('p',n.text),node('small',`${n.createdAt} · 작성자 ${n.actorId}`));body.append(article);form('메모 삭제','DELETE_NOTE',set=>{set.append(node('p',n.text),node('small','본인 메모 또는 검토 권한이 있을 때만 삭제됩니다.'));return ()=>({noteId:n.id});});}
    form('새 메모','ADD_NOTE',set=>{const input=field(set,'메모 내용','',{area:true});return ()=>{if(!text(input.value,2000))throw Error('메모는 1~2000자로 입력하세요.');return {text:input.value.trim()};};});
    body.append(node('h4',`제출 준비 체크리스트 ${s.checklist.length}건`));
    for(const i of s.checklist){body.append(node('p',`${i.title} · ${i.required?'필수':'선택'} · ${i.completed?'완료':'미완료'}`));if(i.evidence)body.append(node('p',`완료 근거: ${i.evidence}`));
      form(`항목: ${i.title}`,'UPDATE_CHECKLIST',set=>{const done=field(set,'완료 여부','',{type:'checkbox'});done.checked=i.completed;const evidence=field(set,'완료 근거',i.evidence,{area:true});return ()=>{const e=evidence.value.trim()||null;if(done.checked&&!e)throw Error('완료 근거를 입력하세요.');return {itemId:i.id,completed:done.checked,evidence:e};};});
      form(`삭제: ${i.title}`,'DELETE_CHECKLIST',()=>()=>({itemId:i.id}));
    }
    form('새 체크리스트 항목','ADD_CHECKLIST',set=>{const title=field(set,'항목 제목','',{max:200});const required=field(set,'필수 항목','',{type:'checkbox'});required.checked=true;return ()=>{if(!text(title.value,200))throw Error('항목 제목은 1~200자로 입력하세요.');return {title:title.value.trim(),required:required.checked};};});
  }
  async function events(mine){
    audit.textContent='감사 이력을 불러오는 중입니다.';
    try{const result=await request(`/api/v1/tenders/${encodeURIComponent(id)}/events?limit=100`);if(!alive||mine!==generation)return;
      if(!Array.isArray(result?.events)||result.events.length>100||result.events.some(e=>!UUID.test(e?.id)||!UUID.test(e.actorId)||!text(e.type,64)||!iso(e.occurredAt)))throw Error();
      audit.replaceChildren();for(const e of result.events)audit.append(node('p',`${e.occurredAt} · ${ACTIONS[e.type]??e.type} · 수행자 ${e.actorId}`));if(!result.events.length)audit.textContent='저장된 업무 이력이 없습니다.';
    }catch{if(alive&&mine===generation)audit.textContent='감사 이력을 확인할 수 없습니다. 최신 정보 불러오기로 다시 확인하세요.';}
  }
  async function load(){
    if(!alive||busy||writer.hasPending())return;outcome?.invalidate();busy=true;ready=false;audit.replaceChildren();audit.textContent='최신 업무 정보를 확인하기 전에는 감사 이력을 표시하지 않습니다.';controls();const mine=++generation;
    try{const result=await request(`/api/v1/tenders/${encodeURIComponent(id)}`);if(!alive||mine!==generation)return;validateWorkflowDetail(result?.tender,id);scope?.invalidate();draw(result.tender);dirty=false;ready=true;tell('현재 업무 정보를 불러왔습니다.');await events(mine);if(alive&&mine===generation&&ready)onChanged(current);}
    catch{tell('최신 업무 정보를 확인할 수 없습니다. 입력을 보존하고 변경을 잠갔습니다.');}
    finally{busy=false;if(alive)controls();}
  }
  async function run(command){
    if(!alive||busy||(!command&&!writer.hasPending())||(command&&(!(scope?.canLeave()??true)||!(outcome?.canLeave()??true))))return;scope?.invalidate();outcome?.invalidate();busy=true;controls();tell('업무 기록을 저장하는 중입니다.');
    try{await writer.send(command);if(!alive)return;scope?.invalidate();dirty=false;busy=false;await load();}
    catch(e){if(!alive)return;if(e.status===409||e.status===403)ready=false;tell((ERRORS[e.code]??(e.status===403?ERRORS.FORBIDDEN:e.status===409?ERRORS.STALE_VERSION:'저장 결과를 확인할 수 없습니다.'))+(writer.hasPending()?' 입력을 잠갔습니다. 동일 요청 재시도로 확인하세요.':''));}
    finally{busy=false;if(alive)controls();}
  }
  try{validateWorkflowDetail(tender,id);draw(tender);ready=true;controls();events(++generation);}catch{tell('업무 응답을 확인할 수 없습니다. 최신 정보를 불러오세요.');controls();}
  window.addEventListener('beforeunload',e=>{if(dirty||writer.hasPending()){e.preventDefault();e.returnValue='';}},{signal:controller.signal});
  scope=mountSubmissionScope({host:root,tenderId:id,request,csrf});
outcome=mountOutcomeReview({host:outcomeHost,tenderId:id,request,csrf,validateState:validateWorkflowDetail,beforeSave:()=>{if(busy||writer.hasPending()||dirty){tell('다른 업무 입력을 먼저 저장하거나 최신 정보로 되돌리세요.');return false;}return scope?.canLeave()??true;},onSaved:async()=>{const preserve=dirty||(scope?.hasDraftOrPending()??false);scope?.invalidate();if(preserve){ready=false;controls();tell('결과 저장 완료 · 새로 작성한 초안을 보존했습니다. 내용을 복사한 뒤 업무·제출 범위 최신 조회로 갱신하세요.');return;}await load();}});
  return {canLeave:()=>!writer.hasPending()&&(scope?.canLeave()??true)&&(outcome?.canLeave()??true)&&(!dirty||window.confirm('작성 중인 업무 입력을 버릴까요?')),dispose(){if(!alive)return;alive=false;generation++;controller.abort();scope?.dispose();scope=null;outcome?.dispose();outcome=null;for(const p of pickers)p.dispose();pickers.length=0;writer.clear();current=null;root.remove();}};
}
