import {filterQuery,FILTERS} from './workspace-filters.js';
import {createProfileWriter} from './company-profile.js';
const ROOT='/api/v1/saved-filters',uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const invalid=()=>{throw Error('저장 필터 응답을 확인할 수 없습니다. 다시 조회하세요.');};
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const stable=v=>JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))));
export function savedQuery(values){
 if(!values||Object.getPrototypeOf(values)!==Object.prototype||Object.values(values).some(v=>typeof v!=='string'))invalid();
 return Object.fromEntries(filterQuery(values));
}
function item(value){
 if(!value||!uuid(value.id)||!uuid(value.updatedBy)||!Number.isInteger(value.version)||value.version<1||value.version>2147483647||!iso(value.updatedAt)||!['ACTIVE','DELETED'].includes(value.status))invalid();
 if(value.status==='DELETED'){if(value.name!==null||value.query!==null)invalid();return {...value};}
 if(typeof value.name!=='string'||!value.name.trim()||value.name.length>80||/[\u0000-\u001f\u007f]/.test(value.name))invalid();
 return {...value,query:savedQuery(value.query)};
}
export function validateSavedFilters(value){
 if(!value||!uuid(value.organizationId)||!iso(value.asOf)||value.scope!=='ORGANIZATION'||typeof value.capabilities?.write!=='boolean'||!Array.isArray(value.items)||value.items.length>50)invalid();
 const items=value.items.map(item);if(items.some(i=>i.status!=='ACTIVE')||new Set(items.map(i=>i.id)).size!==items.length)invalid();return {...value,items};
}
export function mountSavedFilters({host,request,csrf,getApplied,onApply,confirm=message=>window.confirm(message)}){
 const doc=host.ownerDocument??document,node=(tag,text)=>{const n=doc.createElement(tag);if(text!==undefined)n.textContent=text;return n;},button=(text,fn)=>{const b=node('button',text);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 let identityLocked=false,organizationId=null;
 let alive=true,busy=false,ready=false,write=false,items=[],selected='',generation=0,dirty=false;
 const section=node('details'),summary=node('summary','회사 공유 저장 필터'),panel=node('div'),status=node('p'),details=node('p'),list=node('select'),name=node('input');section.id='saved-filters';section.className='saved-filters';panel.className='saved-filters-panel';status.setAttribute('role','status');status.setAttribute('aria-live','polite');name.type='text';name.maxLength=80;name.value='';name.addEventListener('input',()=>{dirty=true;});
 const listLabel=node('label','저장한 검색 조건'),nameLabel=node('label','필터 이름');listLabel.append(list);nameLabel.append(name);
 const tell=text=>{if(alive)status.textContent=text;},chosen=()=>items.find(i=>i.id===selected);
 const describe=()=>{const current=chosen();details.textContent=current?`버전 ${current.version} · `+Object.entries(current.query).map(([k,v])=>{const [,label,spec]=FILTERS.find(([key])=>key===k);return `${label}: ${Array.isArray(spec)?spec.find(([id])=>id===v)?.[1]??v:v}`;}).join(' · '):'저장할 조건은 아래 검색의 ‘현재 적용된 조건’입니다. 편집 중인 검색 입력은 먼저 검색 적용하세요.';};
 const writer=createProfileWriter(request,csrf,(_path,result,command)=>{const row=item(result?.item);if(typeof result.replayed!=='boolean'||row.id!==command.id||row.version!==command.expectedVersion+1||row.status!==(command.type==='DELETE'?'DELETED':'ACTIVE'))invalid();if(command.type==='SAVE'&&(row.name!==command.payload.name||stable(row.query)!==stable(savedQuery(command.payload.query))))invalid();});
 const refresh=button('저장 필터 새로고침',()=>{if(!dirty||confirm('입력한 필터 이름을 버리고 다시 조회할까요?')){dirty=false;load();}});
 const apply=button('선택한 필터 적용',()=>{if(!ready||busy||writer.hasPending()||!chosen())return;const result=onApply({...chosen().query});tell(result==='APPLIED'?'검색 조건을 적용했습니다. 조회 결과는 공고 목록에서 확인하세요.':result==='VETO'?'저장하지 않은 상세 입력을 먼저 확인하세요. 검색 조건은 유지됩니다.':'검색 조건을 적용하지 못했습니다. 기존 조건을 유지합니다.');});
 const retry=button('동일 요청 재시도',()=>run(()=>writer.retry()));
 function save(replace=false,useApplied=true){if(!ready||!write||busy||writer.hasPending())return;const current=chosen();if(replace&&!current)return;const title=name.value.normalize('NFC').trim();if(!title||title.length>80||/[\u0000-\u001f\u007f]/.test(name.value)){tell('필터 이름을 1~80자로 입력하세요.');return;}let query;try{query=savedQuery(useApplied?getApplied():current.query);}catch{tell('현재 적용된 검색 조건을 확인하세요.');return;}
  if(replace&&!confirm('회사 공유 필터를 수정할까요? 다른 구성원도 변경된 조건을 보게 됩니다.'))return;
  run(()=>writer.send(ROOT,{type:'SAVE',id:replace?current.id:crypto.randomUUID(),expectedVersion:replace?current.version:0,payload:{name:title,query}},{}));
 }
 const create=button('현재 적용 조건으로 새 저장',()=>save()),rename=button('선택 필터 이름 수정',()=>save(true,false)),replace=button('현재 적용 조건으로 덮어쓰기',()=>save(true)),remove=button('선택 필터 삭제',()=>{if(!ready||!write||busy||writer.hasPending()||!chosen()||!confirm('회사 공유 필터를 삭제할까요? 변경 이력은 보존됩니다.'))return;run(()=>writer.send(ROOT,{type:'DELETE',id:chosen().id,expectedVersion:chosen().version,payload:{}},{}));});
 const tools=node('div');tools.className='control-row';tools.append(apply,refresh,retry);const edits=node('div');edits.className='control-row';edits.append(create,rename,replace,remove);
 panel.append(node('h3','반복 검색을 회사와 공유하세요'),node('p','같은 회사의 활성 구성원에게 공개됩니다. 개인정보·인증키·민감정보는 이름이나 검색어에 넣지 마세요. 검색 결과가 아닌 조건만 저장하며 적용할 때 다시 조회합니다.'),status,listLabel,details,tools,nameLabel,edits);section.append(summary,panel);host.append(section);
 function render(){list.replaceChildren();const first=node('option','필터를 선택하세요');first.value='';list.append(first);for(const row of items){const o=node('option',row.name);o.value=row.id;list.append(o);}list.value=selected;describe();}
 function controls(){const locked=identityLocked||busy||!ready||writer.hasPending();list.disabled=locked;apply.disabled=locked||!chosen();name.disabled=locked||!write;create.disabled=locked||!write;for(const b of [rename,replace,remove])b.disabled=locked||!write||!chosen();refresh.disabled=identityLocked||busy||writer.hasPending();retry.hidden=!writer.hasPending();retry.disabled=identityLocked||busy;section.setAttribute('aria-busy',String(busy));}
 function clear(){generation++;ready=false;write=false;items=[];selected='';name.value='';dirty=false;writer.clear();render();}
 function error(e){if(!alive)return;if([401,403,404].includes(e.status)){clear();tell('저장 필터 접근 권한을 다시 확인하세요. 표시된 내용은 지웠습니다.');return;}tell(e.status===409?'다른 변경이 있습니다. 입력한 이름은 보존했습니다. 새로고침 후 다시 확인하세요.':e.status===400?'이름 중복·최대 50개·검색 조건을 확인하세요.':'처리 결과를 확인하지 못했습니다. 재시도 또는 새로고침으로 확인하세요.');}
 async function load(){if(!alive||identityLocked||busy||writer.hasPending())return;busy=true;ready=false;controls();const mine=++generation;tell('저장 필터를 불러오는 중입니다.');try{const value=validateSavedFilters(await request(ROOT));if(!alive||mine!==generation)return;if(organizationId!==null&&value.organizationId!==organizationId){identityLocked=true;clear();tell('인증 문맥이 변경되어 저장 필터를 지웠습니다. 다시 로그인하세요.');return;}organizationId=value.organizationId;items=value.items;write=value.capabilities.write;selected=items.some(i=>i.id===selected)?selected:'';if(!dirty)name.value=chosen()?.name??'';ready=true;render();tell(`${items.length}개 · ${write?'편집 가능':'읽기 전용'} · 조회 ${value.asOf}`);}catch(e){if(alive&&([401,403,404].includes(e.status)||mine===generation))error(e);}finally{busy=false;if(alive)controls();}}
 async function run(work){if(!alive||busy)return;busy=true;controls();const mine=++generation;let refreshAfter=false;try{const {result}=await work();if(!alive||mine!==generation)return;selected=result.item.status==='ACTIVE'?result.item.id:'';dirty=false;name.value='';refreshAfter=true;tell('변경을 저장했습니다. 최신 목록을 확인합니다.');}catch(e){if(alive&&([401,403,404].includes(e.status)||mine===generation))error(e);}finally{busy=false;if(alive)controls();}if(refreshAfter)await load();}
 list.addEventListener('change',()=>{if(dirty&&!confirm('입력한 필터 이름을 버리고 다른 필터를 선택할까요?')){list.value=selected;return;}selected=list.value;name.value=chosen()?.name??'';dirty=false;describe();controls();});render();controls();void load();
 return {refresh:load,canLeave:()=>!busy&&!writer.hasPending()&&(!dirty||confirm('저장하지 않은 필터 이름을 버릴까요?')),dispose(){if(!alive)return;clear();alive=false;section.replaceChildren();section.remove();}};
}
