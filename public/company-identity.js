import {koreanDeadlineToUtc,utcDeadlineToKorean} from './workflow-assignee.js';
import {validateCompanyEvidence} from './company-profile-response.js';
const PATH='/api/v1/company-profile/identity';
const labels={NOT_RECORDED:'회사 식별정보 미등록',APPROVED:'회사 식별정보 내부 승인',REVOKED:'회사 식별정보 승인 철회',EXPIRED:'확인 유효기간 만료',KEY_UNAVAILABLE:'서버 보호 키 확인 필요',STALE_KEY:'보호 키 변경 · 재대조 필요'};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const text=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n;
const iso=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const node=(tag,value)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=value;return n;};
const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const metadata=['dataMode','authMode','workflowBackend','requestId'];
const envelope=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&keys.every(k=>Object.hasOwn(v,k))&&Object.keys(v).every(k=>keys.includes(k)||metadata.includes(k));
function validRecord(r){return exact(r,['version','action','recordedStatus','evidenceId','validUntil','reason','reviewerId','reviewedAt'])&&Number.isInteger(r.version)&&r.version>=1&&r.version<=2147483647&&['APPROVE','REVOKE'].includes(r.action)&&r.recordedStatus===(r.action==='APPROVE'?'APPROVED':'REVOKED')&&[r.evidenceId,r.reviewerId].every(uuid)&&iso(r.validUntil)&&iso(r.reviewedAt)&&(r.reason===null||text(r.reason,1000));}
export function validateCompanyIdentityView(v,organizationId=null){
 const r=v?.recorded,s=v?.effectiveStatus,c=v?.capabilities;
 if(!envelope(v,['organizationId','asOf','observation','scope','registrationValidation','awardVerification','effectiveStatus','recorded','capabilities'])||!uuid(v.organizationId)||(organizationId!==null&&v.organizationId!==organizationId)||v.observation!=='TRANSACTION_SNAPSHOT'||!iso(v.asOf)||v.scope!=='HUMAN_ATTESTED_COMPANY_IDENTITY'||v.registrationValidation!=='UNKNOWN'||v.awardVerification!=='UNKNOWN'||!Object.hasOwn(labels,s)||!exact(c,['approve','revoke'])||typeof c.approve!=='boolean'||typeof c.revoke!=='boolean'||(r!==null&&!validRecord(r))||(r===null)!==(s==='NOT_RECORDED')||s==='REVOKED'&&r.action!=='REVOKE'||r?.action==='REVOKE'&&s!=='REVOKED'||r?.action==='APPROVE'&&((r.validUntil<=v.asOf)!==(s==='EXPIRED'))||c.revoke&&r?.action!=='APPROVE'||s==='KEY_UNAVAILABLE'&&c.approve)throw Error('IDENTITY_VIEW_INVALID');
 return v;
}
export function mountCompanyIdentity({host,request,csrf,createWriter}){
 let alive=true,busy=false,ready=false,generation=0,organizationId=null,view=null,documentRef=null,stateHeading=null;
 const drafts=new Set(),controller=new AbortController(),root=node('section'),body=node('div'),message=node('p');
 root.className='company-identity';root.id='company-identity';message.className='company-status';message.setAttribute('role','status');message.tabIndex=-1;
 const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 const writer=createWriter(async(p,o)=>{const result=await request(p,o),c=JSON.parse(o.body),r=result?.recorded;
  if(!envelope(result,['recorded','effectiveVersion','effectiveStatus','asOf','replayed'])||!validRecord(r)||r.version!==c.expectedVersion+1||r.action!==c.action||!Number.isInteger(result.effectiveVersion)||result.effectiveVersion<r.version||result.effectiveVersion>2147483647||!Object.hasOwn(labels,result.effectiveStatus)||result.effectiveStatus==='NOT_RECORDED'||!iso(result.asOf)||typeof result.replayed!=='boolean'||result.effectiveVersion===r.version&&((r.action==='REVOKE')!==(result.effectiveStatus==='REVOKED')||r.action==='APPROVE'&&((r.validUntil<=result.asOf)!==(result.effectiveStatus==='EXPIRED'))))throw Error('IDENTITY_WRITE_UNCONFIRMED');
  return result;
 },csrf);
 const reload=button('회사 식별정보 최신 조회',()=>{if(!busy&&!writer.hasPending()&&(!drafts.size||window.confirm('입력한 회사 식별정보와 대조 사유를 버리고 다시 조회할까요?')))load();});
 const retry=button('회사 식별정보 동일 요청 재시도',()=>save());
 root.append(node('h3','회사 식별정보 · 낙찰 대조 준비'),message,reload,retry,body);host.append(root);
 const tell=s=>{if(alive)message.textContent=s;};
 function controls(){for(const set of body.querySelectorAll('fieldset'))set.disabled=busy||!ready||writer.hasPending()||set.dataset.denied==='true';reload.disabled=busy||writer.hasPending();retry.disabled=busy;retry.hidden=!writer.hasPending();root.setAttribute('aria-busy',String(busy));}
 function clearPrivate(){for(const input of [...body.querySelectorAll('input'),...body.querySelectorAll('textarea')]){input.value='';input.checked=false;}for(const p of body.querySelectorAll('pre')){p.textContent='';p.hidden=true;}documentRef=null;}
 function field(parent,label,tag='input'){const wrap=node('label',label),el=node(tag);if(tag==='input')el.type='text';el.autocomplete='off';wrap.append(el);parent.append(wrap);return el;}
 function form(title,denied,collapsed=false){const f=node('form'),set=node('fieldset');f.autocomplete='off';set.dataset.denied=String(denied);set.append(node('legend',title));f.append(set);if(collapsed){const d=node('details');d.append(node('summary','회사 식별정보 다시 대조하기'),f);body.append(d);}else body.append(f);for(const event of ['input','change'])f.addEventListener(event,()=>drafts.add(f));return {f,set};}
 function canSubmit(f){if(!alive||!ready||busy||writer.hasPending())return false;if([...drafts].some(d=>d!==f)){tell('다른 회사 식별정보 입력이 남아 있습니다. 해당 작업을 마치거나 최신 조회로 되돌리세요.');return false;}return true;}
 function draw(v){
  clearPrivate();body.replaceChildren();drafts.clear();const r=v.recorded;
  const state=node('h4',labels[v.effectiveStatus]);stateHeading=state;state.className='identity-state';body.append(state,node('p',`조회 기준: ${v.asOf} · 이 시점의 기록이며 현재 상태와 다를 수 있습니다.`),node('p','회사의 번호와 증빙을 대조한 내부 승인입니다. 국세청 진위·휴폐업 조회, 법적 소유권 확인이나 낙찰 확정이 아닙니다.'));
  if(r){let until;try{until=utcDeadlineToKorean(r.validUntil).replace('T',' ')+' (한국 시각)';}catch{until=r.validUntil+' (UTC)';}body.append(node('p',`저장 이력: ${r.recordedStatus==='APPROVED'?'승인':'철회'} · 버전 ${r.version} · 검토 시각 ${r.reviewedAt}`),node('p',`확인 유효기간: ${until} · 증빙 ${r.evidenceId}`));if(r.reason)body.append(node('p',`검토 사유: ${r.reason}`));}
  if(!v.capabilities.approve&&!v.capabilities.revoke){body.append(node('p','승인할 수 없습니다. 검토자·관리자 권한 및 서버 보호 키 설정을 확인하세요.'));return;}
  if(v.capabilities.approve){
   const {f,set}=form('회사 번호와 증빙 대조',false,v.effectiveStatus==='APPROVED');
   set.append(node('p','번호는 이 화면에서만 입력하고 서버에는 비교용 값으로 저장합니다. 사유·문서명에 번호를 반복해서 적지 마세요. 아래 증빙은 기존 ‘증빙 텍스트 등록’에서 등록합니다. 보관·폐기 정책 검증 전에는 민감 자료를 등록하지 마세요.','safety-note'));
   const grid=node('div');grid.className='company-grid';set.append(grid);
   const number=field(grid,'사업자등록번호 (하이픈 없이 10자리)');number.name='identityBusinessNumber';number.inputMode='numeric';number.maxLength=10;number.pattern='[0-9]{10}';number.spellcheck=false;
   const until=field(grid,'확인 유효기간 끝 (한국 시각)');until.type='datetime-local';until.step='0.001';until.name='identityValidUntil';
   const evidence=field(set,'회사 식별 근거 문서','select');const blank=node('option','증빙 목록을 불러오세요');blank.value='';evidence.append(blank);evidence.value='';
   const preview=node('pre');preview.className='company-evidence';preview.hidden=true;let afterId=null;
   const clearDocument=()=>{documentRef=null;preview.textContent='';preview.hidden=true;ack.checked=false;};
   const first=button('회사 식별 증빙 목록',()=>list(null)),next=button('회사 식별 증빙 다음 25건',()=>list(afterId));next.hidden=true;
   async function list(cursor){if(!alive||busy||!ready||writer.hasPending())return;busy=true;controls();clearDocument();const mine=generation;
    try{const d=await request('/api/v1/company-profile/evidence'+(cursor?'?afterId='+encodeURIComponent(cursor):''));if(!alive||mine!==generation)return;let previous=cursor;const known=new Set();if(!Array.isArray(d?.items)||d.items.length>25||(d.nextAfterId!==null&&!uuid(d.nextAfterId)))throw Error();
     for(const item of d.items){if(!uuid(item.id)||!text(item.sourceLabel,160)||!iso(item.registeredAt)||known.has(item.id)||previous!==null&&item.id<=previous)throw Error();known.add(item.id);previous=item.id;}
     if(d.nextAfterId!==null&&(d.items.length!==25||d.nextAfterId!==previous))throw Error();
     evidence.replaceChildren();const blank=node('option',d.items.length?'문서를 선택하세요':'등록된 증빙 없음');blank.value='';evidence.append(blank);for(const item of d.items){const o=node('option',`${item.sourceLabel} · ${item.registeredAt}`);o.value=item.id;evidence.append(o);}evidence.value='';afterId=d.nextAfterId;next.hidden=afterId===null;tell('문서를 선택하고 내용을 열어 대조하세요.');
    }catch{if(mine===generation)tell('증빙 목록을 확인할 수 없습니다. 다시 시도하세요.');}finally{busy=false;if(alive)controls();}}
   const show=button('회사 식별 증빙 내용 확인',async()=>{if(!alive||busy||!ready||writer.hasPending()||!uuid(evidence.value))return;busy=true;controls();clearDocument();const selected=evidence.value,mine=generation;
    try{const raw=await request('/api/v1/company-profile/evidence/'+selected);if(!alive||mine!==generation)return;const d=await validateCompanyEvidence(raw,selected);if(!alive||mine!==generation)return;documentRef=selected;preview.textContent=`${d.sourceLabel}\n${d.contentText}`;preview.hidden=false;tell('직접 전사한 증빙입니다. 회사 번호와 대조한 뒤 확인란을 표시하세요.');}
    catch{if(mine===generation)tell('선택한 증빙을 확인할 수 없습니다.');}finally{busy=false;if(alive)controls();}});
   evidence.addEventListener('change',clearDocument);number.addEventListener('input',()=>{ack.checked=false;});set.append(first,next,show,preview);
   const ack=field(set,'증빙의 회사 번호를 직접 대조했습니다');ack.type='checkbox';ack.name='identityAcknowledged';
   const reason=field(set,'회사 식별 승인 사유','textarea');reason.maxLength=1000;const submit=node('button','회사 식별정보 승인');submit.type='submit';submit.className='button';set.append(submit);
   f.addEventListener('submit',e=>{e.preventDefault();if(!canSubmit(f))return;let validUntil;try{validUntil=koreanDeadlineToUtc(until.value);}catch{tell('한국 시각의 유효기간을 확인하세요.');return;}
    if(!/^[0-9]{10}$/.test(number.value)||!validUntil||validUntil<=v.asOf||!documentRef||documentRef!==evidence.value||!ack.checked||!text(reason.value.trim(),1000)){tell('10자리 번호·미래 유효기간·증빙 내용 확인·승인 사유·대조 확인란을 모두 확인하세요.');return;}
    if(window.confirm('회사의 번호를 증빙과 대조한 내부 승인을 저장할까요? 낙찰 확정은 아닙니다.'))save({expectedVersion:r?.version??0,action:'APPROVE',payload:{businessRegistrationNumber:number.value,evidenceId:documentRef,reason:reason.value.trim(),validUntil,acknowledged:true}});
   });
  }
  if(v.capabilities.revoke){const {f,set}=form('기존 회사 식별 승인 철회',false),reason=field(set,'회사 식별 철회 사유','textarea');reason.maxLength=1000;const submit=node('button','회사 식별정보 승인 철회');submit.type='submit';submit.className='button secondary';set.append(submit);
   f.addEventListener('submit',e=>{e.preventDefault();if(!canSubmit(f))return;if(!text(reason.value.trim(),1000)){tell('철회 사유를 입력하세요.');return;}if(window.confirm('회사 식별정보의 내부 승인만 철회합니다. 외부 입찰 취소가 아닙니다. 계속할까요?'))save({expectedVersion:r.version,action:'REVOKE',payload:{reason:reason.value.trim()}});});}
 }
 async function load(){if(!alive||busy||writer.hasPending())return;busy=true;ready=false;if(stateHeading&&view)stateHeading.textContent='이전 조회: '+labels[view.effectiveStatus];controls();const mine=++generation;tell('회사 식별정보를 확인하는 중입니다.');try{const v=validateCompanyIdentityView(await request(PATH),organizationId);if(!alive||mine!==generation)return;organizationId=v.organizationId;view=v;draw(v);ready=true;tell('현재 내부 승인 상태입니다. 저장 시 권한·버전·유효기간을 서버에서 다시 검사합니다.');}catch{tell('회사 식별정보를 확인할 수 없습니다. 입력을 보존하고 승인을 잠갔습니다. 최신 조회 버튼으로 다시 확인하세요.');}finally{busy=false;if(alive)controls();}}
 async function save(c){if(!alive||busy)return;busy=true;controls();try{if(c)await writer.send(PATH,c,{});else await writer.retry();if(!alive)return;clearPrivate();drafts.clear();ready=false;busy=false;await load();if(alive)message.focus?.();}catch(e){if(!alive)return;if(e.status===409||e.status===403)ready=false;tell(e.status===409?'승인 정보·유효기간이 변경되었습니다. 입력은 보존됩니다. 최신 조회 후 다시 대조하세요.':e.status===403?'현재 승인 권한이 없습니다. 최신 조회로 확인하세요.':writer.hasPending()?'저장 여부 미확인 · 번호는 메모리에만 보존됩니다. 동일 요청 재시도로 확인하세요.':'저장하지 못했습니다. 입력 내용을 확인하세요.');}finally{busy=false;if(alive)controls();}}
 window.addEventListener('beforeunload',e=>{if(drafts.size||busy||writer.hasPending()){e.preventDefault();e.returnValue='';}},{signal:controller.signal});controls();
 return {start(){if(!view&&!busy)load();},canLeave(){return !busy&&!writer.hasPending()&&(!drafts.size||window.confirm('입력한 회사 식별정보를 버리고 나갈까요?'));},dispose(){if(!alive)return;alive=false;generation++;controller.abort();writer.clear();clearPrivate();drafts.clear();view=null;body.replaceChildren();root.remove();}};
}
