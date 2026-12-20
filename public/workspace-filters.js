export const QUEUES = [['TODAY_DISCOVERED','오늘 발견'],['MUST_REVIEW','반드시 검토'],['RECOMMENDED','추천'],['ADDITIONAL_REVIEW','추가 검토'],['EXCLUDED','사용자 제외'],['DEADLINE_SOON','마감 임박'],['DEADLINE_UNKNOWN','마감 미확인'],['UNASSIGNED','담당 미지정']];
export const STATUS_LABELS = { NEW:'신규',REVIEWING:'검토 중',INTERESTED:'관심',HOLD:'보류',PARTICIPATING:'참여 준비',EXCLUDED:'사용자 제외',SUBMITTED:'제출 완료',WON:'낙찰',LOST:'미낙찰',CANCELLED:'취소' };
export const FILTERS = [
 ['keyword','공고명·기관·공고번호','search'],['workType','업무 구분',[['goods','물품'],['service','용역'],['construction','공사'],['foreign','외자']]],
 ['region','참가 가능 지역','text'],['amountMin','최소 금액 (원)','number'],['amountMax','최대 금액 (원)','number'],
 ['deadlineFrom','마감 시작일 (한국)','date'],['deadlineTo','마감 종료일 (한국)','date'],
 ['eligibility','참여 자격',[['UNKNOWN','미확인'],['PASS','통과'],['FAIL','불충족']]],
 ['priority','검토 우선순위',QUEUES.slice(1,4)],['status','내부 상태',Object.entries(STATUS_LABELS)],
 ['assignee','담당자 UUID 또는 UNASSIGNED','text'],['freshness','수집 최신성',[['FRESH','최근 6시간 이내'],['STALE','6시간 초과'],['UNKNOWN','미확인']]],
 ['favorite','관심 여부',[['true','관심만'],['false','미등록만']]],['queue','업무 구분 필터',QUEUES],
 ['sort','정렬',[['DEADLINE_ASC','마감 빠른순'],['DEADLINE_DESC','마감 늦은순'],['AMOUNT_ASC','금액 낮은순'],['AMOUNT_DESC','금액 높은순'],['FIRST_SEEN_DESC','최초 발견 최신순']]],
 ['limit','한 페이지 표시 건수',[['50','50건'],['25','25건'],['100','100건']]],
];
export function filterQuery(values) {
 const allowed = new Set(FILTERS.map(([k])=>k)), query = new URLSearchParams();
 for(const [key, raw] of Object.entries(values)) {
   if(!allowed.has(key)) throw new Error('지원하지 않는 검색 조건입니다.');
   const value=String(raw??'').trim();if(!value)continue;
   const spec=FILTERS.find(([k])=>k===key)[2];
   if(Array.isArray(spec)&&!spec.some(([id])=>id===value))throw new Error('검색 조건의 선택값을 확인하세요.');
   if(key==='assignee'&&value!=='UNASSIGNED'&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))throw new Error('담당자는 UUID 또는 UNASSIGNED로 입력하세요.');
   if(spec==='date'&&(!/^\d{4}-\d\d-\d\d$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value))throw new Error('한국 기준 마감 날짜를 확인하세요.');
   if(spec==='number'&&(!/^\d+(?:\.\d+)?$/.test(value)||!Number.isFinite(Number(value))||Number(value)>Number.MAX_SAFE_INTEGER))throw new Error('금액은 0 이상의 유효한 숫자로 입력하세요.');
   if((key==='keyword'&&value.length>200)||(key==='region'&&value.length>100)||/[\u0000-\u001f\u007f]/.test(value))throw new Error('검색 문자열 길이와 형식을 확인하세요.');
   query.set(key,value);
 }
 if(query.has('amountMin')&&query.has('amountMax')&&Number(query.get('amountMin'))>Number(query.get('amountMax')))throw new Error('최소 금액이 최대 금액보다 큽니다.');
 if(query.has('deadlineFrom')&&query.has('deadlineTo')&&query.get('deadlineFrom')>query.get('deadlineTo'))throw new Error('마감 시작일이 종료일보다 늦습니다.');
 if(!query.has('limit'))query.set('limit','50');if(!query.has('sort'))query.set('sort','DEADLINE_ASC');return query;
}
export function mountWorkspaceFilters(form) {
 const original=[...form.childNodes];form.replaceChildren();
 const note=document.createElement('p');note.className='workspace-filter-note';note.textContent='검색은 아래 공고 목록에만 적용됩니다. 위 업무 집계는 전체 저장 데이터 기준입니다. 지역은 기관 주소가 아닌 참가 가능 지역입니다. 적용된 검색어·담당 ID·페이지는 주소와 브라우저 기록에 남습니다. 민감한 내용은 입력하거나 링크로 공유하지 마세요. 페이지 링크는 같은 회사의 권한과 조회 기한을 다시 검사합니다.';form.append(note);
 for(const [name,label,spec] of FILTERS){
   const wrapper=document.createElement('label');wrapper.textContent=label;const input=document.createElement(Array.isArray(spec)?'select':'input');input.name=name;
   if(Array.isArray(spec)){for(const [value,text] of [...(['sort','limit'].includes(name)?[]:[['','전체']]),...spec]){const o=document.createElement('option');o.value=value;o.textContent=text;input.append(o);}}
   else{input.type=spec;if(spec==='number'){input.min='0';input.step='any';}if(name==='keyword')input.maxLength=200;if(name==='region')input.maxLength=100;}
   wrapper.append(input);form.append(wrapper);
 }
 for(const [type,label,id]of [['submit','검색 적용',''],['reset','초기화','resetFilters']]){const b=document.createElement('button');b.type=type;b.textContent=label;b.className='button secondary';if(id)b.id=id;form.append(b);}
 const summary=document.createElement('p'),dirty=document.createElement('p');summary.className=dirty.className='workspace-filter-note';summary.id='workspace-applied-filters';dirty.id='workspace-filter-draft';dirty.setAttribute('role','status');form.append(summary,dirty);
 const read=()=>filterQuery(Object.fromEntries(FILTERS.map(([name])=>[name,form.elements[name].value])));
 let applied=read().toString();
 const updateDraft=()=>{try{dirty.textContent=read().toString()===applied?'검색 조건 적용됨':'편집 중 — 아직 적용되지 않음';}catch{dirty.textContent='편집 중 — 조건을 확인한 뒤 검색 적용하세요.';}};
 const markApplied=query=>{applied=query.toString();summary.textContent='적용된 조건: '+[...query].map(([key,value])=>{const [,label,spec]=FILTERS.find(([k])=>k===key);return `${label}: ${Array.isArray(spec)?spec.find(([id])=>id===value)?.[1]??value:value}`;}).join(' · ');updateDraft();};
 form.addEventListener('input',updateDraft);form.addEventListener('change',updateDraft);markApplied(read());
 return {
   read,markApplied,
   choose(values){for(const [name,,spec]of FILTERS)form.elements[name].value=['sort','limit'].includes(name)?spec[0][0]:'';for(const [name,value]of Object.entries(values))form.elements[name].value=value;},
   dispose(){form.removeEventListener('input',updateDraft);form.removeEventListener('change',updateDraft);form.replaceChildren(...original);},
 };
}
