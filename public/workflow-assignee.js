const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OFFSET=9*60*60*1000;
const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
export function koreanDeadlineToUtc(value){
  if(value==='')return null;
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{3})?)?$/.test(value)||Number(value.slice(0,4))<1900||Number(value.slice(0,4))>9998)throw Error('한국 시각 날짜와 시간을 확인하세요.');
  const normalized=value.length===16?`${value}:00.000`:value.length===19?`${value}.000`:value;
  const local=Date.parse(`${normalized}Z`);
  if(!Number.isFinite(local)||new Date(local).toISOString()!==`${normalized}Z`)throw Error('실제 달력의 날짜와 시간을 입력하세요.');
  return new Date(local-OFFSET).toISOString();
}
export function utcDeadlineToKorean(value){
  if(value===null)return '';
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value)throw Error('저장된 마감을 확인할 수 없습니다.');
  const local=new Date(Date.parse(value)+OFFSET).toISOString().slice(0,-1);
  if(Number(local.slice(0,4))<1900||Number(local.slice(0,4))>9998)throw Error('지원하는 마감 날짜 범위를 벗어났습니다.');
  return local;
}
export function validateAssigneePage(value,afterId=null,known=new Set()){
  if(!value||!Array.isArray(value.items)||value.items.length>100||(value.nextAfterId!==null&&!UUID.test(value.nextAfterId)))throw Error('담당자 명단을 확인할 수 없습니다.');
  let last=afterId;
  for(const item of value.items){if(!item||Object.keys(item).sort().join(',')!=='id,name'||!UUID.test(item.id)||typeof item.name!=='string'||!item.name.trim()||item.name.length>200||known.has(item.id)||(last!==null&&item.id<=last))throw Error('담당자 명단을 확인할 수 없습니다.');last=item.id;}
  if(value.nextAfterId!==null&&(value.items.length!==100||last!==value.nextAfterId))throw Error('담당자 명단을 확인할 수 없습니다.');
  return value;
}
export function mountAssigneePicker({host,tenderId,selectedId,request,readOnly=false}){
  const wrap=node('label','담당자'),select=node('select'),status=node('p'),more=node('button','담당자 명단 불러오기');
  select.name='assignee';more.type='button';more.className='button secondary';status.setAttribute('role','status');
  const blank=node('option','담당 미지정');blank.value='';select.append(blank);
  const known=new Set();let pending=false,loaded=false,alive=true,next=null;
  if(selectedId){const o=node('option','현재 담당자 · 명단 확인 필요');o.value=selectedId;o.dataset.placeholder='true';select.append(o);}
  select.value=selectedId??'';wrap.append(select);host.append(wrap,more,status);
  const controls=()=>{select.disabled=readOnly||!loaded;more.disabled=pending;more.hidden=loaded&&next===null;};
  async function load(){
    if(!alive||pending||(loaded&&next===null))return;pending=true;controls();status.textContent='현재 조직의 활성 담당자를 불러오는 중입니다.';
    const afterId=next;
    try{const q=new URLSearchParams({limit:'100'});if(afterId)q.set('afterId',afterId);const v=validateAssigneePage(await request(`/api/v1/tenders/${encodeURIComponent(tenderId)}/assignees?${q}`),afterId,known);if(!alive)return;
      const selected=select.value;
      for(const item of v.items){known.add(item.id);for(const o of select.querySelectorAll('option'))if(o.dataset.placeholder==='true'&&o.value===item.id)o.remove();const o=node('option',`${item.name} · ${item.id.slice(0,8)}`);o.value=item.id;select.append(o);}
      select.value=selected;next=v.nextAfterId;loaded=true;status.textContent=`활성 회원 ${known.size}명 확인${next?' · 더 불러올 회원이 있습니다.':' · 명단 끝'}. 저장 시 활성 상태를 다시 검사합니다.`;more.textContent='담당자 더 불러오기';
    }catch{if(alive){status.textContent='담당자 명단을 확인할 수 없습니다. 다시 불러오세요. 기존 선택은 변경하지 않았습니다.';more.textContent='담당자 명단 다시 불러오기';}}
    finally{pending=false;if(alive)controls();}
  }
  more.addEventListener('click',load);controls();load();
  return {read(){if(!loaded)throw Error('담당자 명단을 먼저 확인하세요.');const id=select.value||null;if(id!==null&&!known.has(id))throw Error('현재 담당자를 명단에서 확인하거나 다른 담당자를 선택하세요.');return id;},dispose(){alive=false;known.clear();}};
}
