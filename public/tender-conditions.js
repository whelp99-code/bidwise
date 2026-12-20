import { createProfileWriter } from './company-profile.js';
import { isSourceMetricValues, SOURCE_METRIC_DEFAULTS } from './source-metric-values.js';
import { parseUniqueJSON } from './company-fact-types.js';
import { isJointRegionAlternative } from './joint-region-values.js';

export const CONDITION_FIELDS = Object.freeze({ LICENSE: { label: '면허·업종', fields: { codes: 'codes' } }, REGION: { label: '지역', fields: { codes: 'codes' } }, CERTIFICATION: { label: '기업구분·인증', fields: { companyTypes: 'codes', certificates: 'codes' } }, GOODS: { label: '물품·직접생산', fields: { itemCodes: 'codes', directProductionCodes: 'codes' } }, PERFORMANCE: { label: '실적', fields: { amount: 'integer', count: 'integer' } }, JOINT_VENTURE: { label: '공동수급', fields: { enabled: 'boolean', partnerCodes: 'codes' } } });
const labels = { codes: '공식 코드', companyTypes: '기업구분 코드', certificates: '인증 코드', itemCodes: '물품 코드', directProductionCodes: '직접생산 코드', amount: '실적 금액 (원)', count: '실적 건수', enabled: '공동수급 여부', partnerCodes: '구성원 코드' };
const statuses = { DRAFT: '검토 전 초안', APPROVED: '전사 조건 검토 승인', REVOKED: '검토 철회', STALE_SOURCE: '원천 변경 · 재검토 필요', CONFLICT_SOURCE: '원천 충돌 · 승인 불가' };
const error = () => { throw new Error('조건 형식·원문 근거와 입력 범위를 확인하세요.'); };
const text = (s, max = 200) => typeof s === 'string' && s.length > 0 && s.length <= max && s === s.trim() && !/[\u0000-\u001f\u007f]/.test(s);
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => obj(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
export function parseConditionValue(type, value) {
  if (type === 'integer') { if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) error(); return Number(value); }
  if (type === 'boolean') { if (!['true','false'].includes(value)) error(); return value === 'true'; }
  const codes = value.split(/\r?\n/); if (type !== 'codes' || codes.length > 100 || !codes.every(x => text(x)) || new Set(codes).size !== codes.length) error(); return codes;
}
export function validateConditionGroups(groups) {
  if (!(exact(groups,Object.keys(CONDITION_FIELDS))||exact(groups,[...Object.keys(CONDITION_FIELDS),'SCORING']))) error();
  for (const [key, spec] of Object.entries({...CONDITION_FIELDS,...(Object.hasOwn(groups,'SCORING')?{SCORING:{}}:{})})) {
    const g = groups[key]; if (g === null) continue;
    if(key==='SCORING'){if(!exact(g,['values','evidence'])||!isSourceMetricValues(g.values))error();}
    else if (!(exact(g,['alternatives','evidence'])||key==='REGION'&&exact(g,['alternatives','evidence','jointAlternative'])) || !Array.isArray(g.alternatives) || g.alternatives.length > 16) error();
    if(key==='REGION'&&g.jointAlternative!=null&&(!isJointRegionAlternative(g.jointAlternative)||!g.alternatives.length||g.alternatives.length>15))error();
    const e = g.evidence;
    if (!exact(e,['sourceLabel','location','quote','rightsConfirmed']) || !text(e.sourceLabel,160) || !text(e.location) || e.rightsConfirmed !== true || typeof e.quote !== 'string' || !e.quote || e.quote.length > 2000 || e.quote !== e.quote.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(e.quote)) error();
    for (const branch of g.alternatives??[]) {
      if (!Array.isArray(branch) || !branch.length || branch.length > 16) error();
      for (const p of branch) {
        if (!exact(p,['field','operator','value']) || !Object.hasOwn(spec.fields,p.field)) error();
        const type = spec.fields[p.field];
        if (type === 'integer') { if (p.operator !== 'MINIMUM' || !Number.isSafeInteger(p.value) || p.value < 0) error(); }
        else if (type === 'boolean') { if (p.operator !== 'EQUALS' || typeof p.value !== 'boolean') error(); }
        else if (!['ANY_OF','ALL_OF'].includes(p.operator) || !Array.isArray(p.value) || !p.value.length || p.value.length > 100 || !p.value.every(x=>text(x)) || new Set(p.value).size !== p.value.length) error();
      }
    }
  }
  return groups;
}
export function validateConditionsResponse(v, tenderId) {
  if (!obj(v) || v.tenderId !== tenderId || !text(v.sourceRevision) || !['CURRENT','CONFLICT'].includes(v.sourceStatus) || !exact(v.capabilities,['edit','review']) || !Object.values(v.capabilities).every(x=>typeof x === 'boolean') || v.capabilities.review && !v.capabilities.edit || !Object.hasOwn(v,'requirements')) error();
  const r = v.requirements;
  if (r !== null) {
    if (!obj(r) || !Number.isInteger(r.version) || r.version < 1 || r.version > 2147483647 || !text(r.sourceRevision) || !['DRAFT','APPROVED','REVOKED'].includes(r.status) || r.scope !== 'HUMAN_TRANSCRIPTION_NOT_LEGAL_ELIGIBILITY' || !/^[a-f0-9]{64}$/.test(r.sourcePayloadHash) || !/^[a-f0-9]{64}$/.test(r.payloadHash) || !Number.isFinite(Date.parse(r.recordedAt))) error();
    const effective = r.sourceRevision !== v.sourceRevision ? 'STALE_SOURCE' : v.sourceStatus === 'CONFLICT' ? 'CONFLICT_SOURCE' : r.status;
    if (r.effectiveStatus !== effective || (r.status === 'DRAFT' ? r.reason !== null : !text(r.reason,1000))) error(); validateConditionGroups(r.groups);
  }
  return v;
}
const el = (tag, content, cls) => { const n=document.createElement(tag); if(content!==undefined)n.textContent=content;if(cls)n.className=cls;return n; };
const button = (label, action) => { const n=el('button',label,'button secondary');n.type='button';n.addEventListener('click',action);return n; };
function input(parent,label,value='',area=false) { const wrap=el('label',label), n=el(area?'textarea':'input');n.value=value;n.autocomplete='off';if(!area)n.type='text';wrap.append(n);parent.append(wrap);return n; }
function select(parent,label,options,value) { const wrap=el('label',label), n=el('select');for(const [v,t] of options){const o=el('option',t);o.value=v;n.append(o);}n.value=value;wrap.append(n);parent.append(wrap);return n; }

export function mountTenderConditions({ host, tenderId, sourceRevision, request, csrf }) {
  const root=el('section',undefined,'tender-conditions drawer-section'), status=el('p','','condition-status'), body=el('div'), tools=el('div',undefined,'control-row');
  root.append(el('h3','참여 조건 · 원문 대조'),el('p','직접 전사한 조건입니다. 검토 승인은 원본 진위나 법적 참여 자격을 보증하지 않습니다. 공개 공고 내용만 입력하세요. 인증키·개인정보·비공개 회사 자료는 입력하지 마세요.','safety-note'),status,tools,body);host.append(root);
  status.setAttribute('role','status');status.setAttribute('aria-live','polite');
  let alive=true,busy=false,dirty=false,reviewDirty=false,loaded=null,refreshRequired=false;
  const controller=new AbortController(), writer=createProfileWriter(request,csrf);
  const tell=(s)=>{if(alive)status.textContent=s;};
  const hasDraft=()=>dirty||reviewDirty;
  const reload=button('조건 최신 정보 불러오기',()=>{if(!hasDraft()||window.confirm('저장하지 않은 조건·검토 사유를 버리고 최신 상태를 불러올까요?'))load();});
  const retry=button('조건 동일 요청 재시도',()=>run(()=>writer.retry()));tools.append(reload,retry);
  function controls(){const lock=busy||writer.hasPending()||refreshRequired;reload.disabled=busy||writer.hasPending();retry.hidden=!writer.hasPending();retry.disabled=busy;root.setAttribute('aria-busy',String(busy));for(const f of body.querySelectorAll('fieldset'))f.disabled=lock||f.dataset.denied==='true';}
  async function load(){if(!alive||busy||writer.hasPending())return;busy=true;controls();tell('조건과 현재 원천 버전을 조회하고 있습니다.');try{const v=validateConditionsResponse(await request(`/api/v1/tenders/${encodeURIComponent(tenderId)}/conditions`),tenderId);if(!alive)return;loaded=v;dirty=false;reviewDirty=false;refreshRequired=false;draw(v);tell(`조건 버전 ${v.requirements?.version??0} · ${statuses[v.requirements?.effectiveStatus]??'아직 입력하지 않음'}${v.sourceRevision!==sourceRevision?' · 상세 원천과 다릅니다. 공고 상세를 닫고 다시 여세요.':''}`);}catch(e){tell(e.status===403?'조건을 조회할 권한이 없습니다.':'조건을 불러오지 못했습니다. 입력은 유지됩니다. 다시 조회하세요.');}finally{busy=false;if(alive)controls();}}
  async function run(work){if(!alive||busy)return;busy=true;controls();tell('조건 기록을 저장하고 있습니다.');try{await work();if(!alive)return;refreshRequired=true;busy=false;await load();}catch(e){tell(e.status===409?'원천 또는 조건 버전이 바뀌었습니다. 초안은 유지됩니다. 최신 정보를 확인하세요.':e.status===403?'현재 권한으로 저장할 수 없습니다. 초안은 유지됩니다.':e.status===400?'조건 형식·입력 길이를 확인하세요.':`저장 결과를 확인하지 못했습니다. 입력은 보존됩니다.${writer.hasPending()?' 동일 요청 재시도로 확인하세요.':''}`);}finally{busy=false;if(alive)controls();}}
  function draw(v){
    body.replaceChildren();const r=v.requirements, coherent=v.sourceRevision===sourceRevision;
    body.append(el('p',`조회 원천: ${v.sourceRevision}`,'subtle'),el('p',`기록 원천: ${r?.sourceRevision??'없음'} · 현재 원천 ${v.sourceStatus==='CURRENT'?'일치':'충돌'}`,'subtle'));
    if(r)body.append(el('p',`기록 시각: ${r.recordedAt} · ${statuses[r.effectiveStatus]}`),el('p',`검토 사유: ${r.reason??'없음'}`));
    const form=el('form');form.autocomplete='off';const edit=el('fieldset');edit.dataset.denied=String(!v.capabilities.edit||!coherent);edit.append(el('legend','1. 조건 초안'));form.append(edit);body.append(form);
    const readers={};
    for(const [key,spec] of Object.entries(CONDITION_FIELDS)){
      const old=r?.groups[key]??null, section=el('details',undefined,'condition-group');section.dataset.group=key;section.append(el('summary',spec.label));edit.append(section);
      const mode=select(section,`${spec.label} 확인 상태`,[['UNKNOWN','미확인'],['UNRESTRICTED','원문상 제한 없음'],['CONDITIONS','조건 있음']],old===null?'UNKNOWN':old.alternatives.length?'CONDITIONS':'UNRESTRICTED');
      const detail=el('div',undefined,'condition-fields'), branchesHost=el('div');section.append(detail);detail.append(el('p','대안(OR) 중 하나를 충족해야 합니다. 각 대안 안의 조건(AND)은 모두 충족해야 합니다. 코드는 한 줄에 하나씩, 앞자리 0을 유지해 입력하세요.','subtle'),branchesHost);
      let branches=[];
      function addBranch(values=[{field:Object.keys(spec.fields)[0],operator:Object.values(spec.fields)[0]==='integer'?'MINIMUM':Object.values(spec.fields)[0]==='boolean'?'EQUALS':'ANY_OF',value:''}]){
        if(branches.length>=16)return;const box=el('div',undefined,'condition-branch'), entry={box,clauses:[]};box.append(el('h4','대안 (OR) · 아래 조건 모두 (AND)'));branchesHost.append(box);branches.push(entry);
        function addClause(p={field:Object.keys(spec.fields)[0],value:''}){if(entry.clauses.length>=16)return;const row=el('div',undefined,'condition-clause'),field=select(row,'비교 항목',Object.keys(spec.fields).map(k=>[k,labels[k]]),p.field), slot=el('div');row.append(slot);const item={row,field};entry.clauses.push(item);box.append(row);
          function renderValue(initial){slot.replaceChildren();const type=spec.fields[field.value],ops=type==='integer'?[['MINIMUM','이상']]:type==='boolean'?[['EQUALS','같음']]:[['ANY_OF','코드 중 하나'],['ALL_OF','코드 모두']];item.operator=select(slot,'비교 방식',ops,initial?.operator??ops[0][0]);item.value=type==='boolean'?select(slot,'조건 값',[['','선택하세요'],['true','예 (true)'],['false','아니오 (false)']],typeof initial?.value==='boolean'?String(initial.value):''):input(slot,'조건 값',Array.isArray(initial?.value)?initial.value.join('\n'):initial?.value??'',type==='codes');}
          renderValue(p);field.addEventListener('change',()=>{renderValue();dirty=true;});row.append(button('AND 조건 삭제',()=>{entry.clauses=entry.clauses.filter(c=>c!==item);row.remove();dirty=true;}));}
        values.forEach(addClause);box.append(button('AND 조건 추가',()=>{addClause();dirty=true;}),button('OR 대안 삭제',()=>{branches=branches.filter(b=>b!==entry);box.remove();dirty=true;}));
      }
      for(const branch of old?.alternatives??[])addBranch(branch);
      const addOr=button('OR 대안 추가',()=>{addBranch();dirty=true;});detail.append(addOr);
      const source=input(detail,'근거 문서명',old?.evidence.sourceLabel??''), location=input(detail,'근거 위치',old?.evidence.location??''), quote=input(detail,'원문 인용',old?.evidence.quote??'',true);source.maxLength=160;location.maxLength=200;quote.maxLength=2000;
      const rights=input(detail,'공개 내용의 등록 권한을 확인했습니다.');rights.type='checkbox';rights.checked=old?.evidence.rightsConfirmed??false;
      function modeView(){detail.hidden=mode.value==='UNKNOWN';branchesHost.hidden=addOr.hidden=mode.value!=='CONDITIONS';}modeView();mode.addEventListener('change',()=>{modeView();dirty=true;});
      readers[key]=()=>mode.value==='UNKNOWN'?null:{alternatives:mode.value==='UNRESTRICTED'?[]:branches.map(b=>b.clauses.map(c=>({field:c.field.value,operator:c.operator.value,value:parseConditionValue(spec.fields[c.field.value],c.value.value)}))),evidence:{sourceLabel:source.value,location:location.value,quote:quote.value,rightsConfirmed:rights.checked}};
      // A selected condition with zero branches is never converted to unrestricted.
      readers[key].hasEmpty=()=>mode.value==='CONDITIONS'&&!branches.length;
      if(key==='REGION'){
        const extra=el('details');extra.append(el('summary','공동수급 지역 대안'));section.append(extra);
        extra.append(el('p','원문이 위 직접 지역 조건 전체에 대한 공동수급 대안을 명시적으로 허용할 때만 등록하세요. 지분율·대표사 요건 등 미모델링 조건을 충족했다고 해석하지 않습니다. 직접 조건은 최대 15개 대안입니다.','safety-note'));
        const j=old?.jointAlternative,enabled=input(extra,'원문이 별도 공동수급 지역 대안을 허용합니다.');enabled.type='checkbox';enabled.checked=!!j;
        const system=input(extra,'지역 대안 코드 체계·버전',j?.codeSystem??''),operator=select(extra,'파트너 지역 비교',[['ANY_OF','지역 중 하나'],['ALL_OF','한 파트너가 모든 지역 충족']],j?.operator??'ANY_OF'),codes=input(extra,'파트너 요구 지역 코드',j?.regionCodes.join('\n')??'',true);
        const source=input(extra,'지역 대안 근거 문서명',j?.evidence.sourceLabel??''),location=input(extra,'지역 대안 근거 위치',j?.evidence.location??''),quote=input(extra,'지역 대안 원문 인용',j?.evidence.quote??'',true),rights=input(extra,'지역 대안 공개 내용 등록 권한을 확인했습니다.');rights.type='checkbox';rights.checked=j?.evidence.rightsConfirmed??false;
        const base=readers[key];readers[key]=()=>{const group=base();if(!enabled.checked)return group;if(!group||mode.value!=='CONDITIONS')throw Error('공동수급 대안과 비교할 직접 지역 조건을 입력하세요.');return {...group,jointAlternative:{codeSystem:system.value,operator:operator.value,regionCodes:parseConditionValue('codes',codes.value),evidence:{sourceLabel:source.value,location:location.value,quote:quote.value,rightsConfirmed:rights.checked}}};};readers[key].hasEmpty=base.hasEmpty;
      }
    }
    const scoring=el('details',undefined,'condition-group');scoring.append(el('summary','추천 계산 범위 · 원문 근거'));edit.append(scoring);
    const oldScoring=r?.groups.SCORING??null,enabled=input(scoring,'추천 계산 범위를 원문에서 확인했습니다.');enabled.type='checkbox';enabled.checked=!!oldScoring;
    scoring.append(el('p','분류 코드는 회사 실적과 같은 코드 체계여야 합니다. 공고에 없는 분류·유사기관·인력·기간은 null로 남기세요. performanceFrom/Through는 참여 실적 조건의 기간, 추천 실적은 별도로 최근 3년입니다. 날짜는 한국 YYYY-MM-DD, requiredStaff는 정수입니다.','safety-note'));
    const values=input(scoring,'추천 범위 JSON',JSON.stringify(oldScoring?.values??SOURCE_METRIC_DEFAULTS,null,2),true),source=input(scoring,'추천 범위 근거 문서명',oldScoring?.evidence.sourceLabel??''),location=input(scoring,'추천 범위 근거 위치',oldScoring?.evidence.location??''),quote=input(scoring,'추천 범위 원문 인용',oldScoring?.evidence.quote??'',true),rights=input(scoring,'추천 범위 공개 내용 등록 권한을 확인했습니다.');rights.type='checkbox';rights.checked=oldScoring?.evidence.rightsConfirmed??false;
    readers.SCORING=()=>{if(!enabled.checked)return null;let parsed;try{parsed=parseUniqueJSON(values.value);}catch{throw new Error('중복 키 없이 예시에 맞는 추천 범위 JSON을 입력하세요.');}return {values:parsed,evidence:{sourceLabel:source.value,location:location.value,quote:quote.value,rightsConfirmed:rights.checked}};};readers.SCORING.hasEmpty=()=>false;
    const save=el('button','조건 초안 저장','button');save.type='submit';edit.append(save);form.addEventListener('input',()=>{dirty=true;});form.addEventListener('change',()=>{dirty=true;});
    form.addEventListener('submit',e=>{e.preventDefault();if(!v.capabilities.edit||!coherent||busy||refreshRequired||writer.hasPending())return;try{if(reviewDirty)throw Error('검토 사유 입력을 먼저 정리하세요.');if(Object.values(readers).some(f=>f.hasEmpty()))error();const groups=validateConditionGroups(Object.fromEntries(Object.entries(readers).map(([k,f])=>[k,f()]))),payload={type:'SAVE_DRAFT',expectedVersion:r?.version??0,sourceRevision:v.sourceRevision,payload:{groups}};if(new TextEncoder().encode(JSON.stringify({...payload,requestId:'00000000-0000-4000-8000-000000000000'})).length>12288)error();run(()=>writer.send(`/api/v1/tenders/${encodeURIComponent(tenderId)}/conditions`,payload,{}));}catch(err){tell(err.message);}});
    const review=el('fieldset');review.dataset.denied=String(!v.capabilities.review||!coherent||!r||r.sourceRevision!==v.sourceRevision);review.append(el('legend','2. 저장된 조건 검토'),el('p','승인은 저장된 초안에만 적용됩니다. 입력을 수정했다면 먼저 조건 초안을 저장하세요.','safety-note'));body.append(review);
    const inspected=input(review,'저장된 원문 인용과 조건을 대조했습니다.');inspected.type='checkbox';const reason=input(review,'조건 검토·철회 사유');reason.maxLength=1000;review.addEventListener('input',()=>{reviewDirty=!!reason.value||inspected.checked;});
    for(const [type,label] of [['APPROVE','조건 검토 승인'],['REVOKE','조건 검토 철회']]){const b=button(label,()=>{if(!v.capabilities.review||!coherent||!r||r.sourceRevision!==v.sourceRevision||busy||refreshRequired||writer.hasPending())return;if(dirty){tell('수정한 조건 초안을 먼저 저장하세요.');return;}if(!inspected.checked||!text(reason.value,1000)){tell('원문 대조 확인과 검토 사유를 입력하세요.');return;}run(()=>writer.send(`/api/v1/tenders/${encodeURIComponent(tenderId)}/conditions`,{type,expectedVersion:r.version,sourceRevision:v.sourceRevision,payload:{reason:reason.value}},{}));});b.disabled=type==='APPROVE'?r?.effectiveStatus!=='DRAFT':r?.status!=='APPROVED';review.append(b);}
  }
  window.addEventListener('beforeunload',e=>{if(hasDraft()||writer.hasPending()){e.preventDefault();e.returnValue='';}},{signal:controller.signal});
  load();
  return { canLeave(){return !(hasDraft()||writer.hasPending())||window.confirm('조건 입력 또는 저장 결과 확인이 남아 있습니다. 서버에는 저장됐을 수 있습니다. 이 화면을 떠나 입력과 재시도 정보를 지울까요?');}, dispose(){if(!alive)return;alive=false;controller.abort();writer.clear();loaded=null;body.replaceChildren();root.remove();} };
}
