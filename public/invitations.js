import {createProfileWriter} from './company-profile.js';
const ROOT='/api/v1/invitations',ROLES=['Viewer','Analyst','Reviewer','Admin'];
const STATUS={ACCEPTED:"수락 완료",PENDING_DELIVERY:'발송 대기 · 아직 발송되지 않음',EXPIRED:'만료',DOMAIN_CHANGED:'허용 도메인 변경 · 사용 불가',ISSUER_CHANGED:'발급자 권한 변경 · 사용 불가',REVOKED:'취소됨'};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const email=v=>typeof v==='string'&&v.length<=254&&/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$/.test(v);
const invalid=()=>{throw Error('INVITATION_RESPONSE_INVALID');};
const envelope=v=>v.dataMode==='LIVE'&&v.authMode==='SESSION'&&v.workflowBackend==='POSTGRESQL'&&uuid(v.requestId);
export function validateInvitationPage(v,{organizationId=null,afterId=null}={}){
 if(v?.availability==='NOT_CONFIGURED'){
  if(!exact(v,['organizationId','asOf','availability','delivery','accountProvisioning','dataMode','authMode','workflowBackend','requestId'])||!envelope(v)||!uuid(v.organizationId)||organizationId!==null&&v.organizationId!==organizationId||!iso(v.asOf)||v.delivery!=='NOT_CONFIGURED'||v.accountProvisioning!=='NOT_IMPLEMENTED')invalid();
  return v;
 }
 if(!exact(v,['organizationId','asOf','items','nextAfterId','delivery','accountProvisioning','dataMode','authMode','workflowBackend','requestId'])||!envelope(v)||!uuid(v.organizationId)||organizationId!==null&&v.organizationId!==organizationId||!iso(v.asOf)||v.delivery!=='NOT_CONFIGURED'||!['NOT_IMPLEMENTED','INTERNAL_QA_ONLY'].includes(v.accountProvisioning)||!Array.isArray(v.items)||v.items.length>100)invalid();
 let prior=afterId;
 for(const r of v.items){if(!exact(r,['id','email','role','version','status','createdAt','expiresAt','createdBy'])||!uuid(r.id)||prior!==null&&r.id<=prior||!email(r.email)||r.email!==r.email.toLowerCase()||!ROLES.includes(r.role)||!Object.hasOwn(STATUS,r.status)||r.version!==(r.status==='REVOKED'?2:1)||!uuid(r.createdBy)||!iso(r.createdAt)||!iso(r.expiresAt)||r.createdAt>v.asOf||Date.parse(r.expiresAt)-Date.parse(r.createdAt)!==86400000||r.status==='EXPIRED'&&r.expiresAt>v.asOf||['PENDING_DELIVERY','DOMAIN_CHANGED','ISSUER_CHANGED'].includes(r.status)&&r.expiresAt<=v.asOf)invalid();prior=r.id;}
 if(v.nextAfterId!==null&&(!uuid(v.nextAfterId)||v.items.length!==100||v.nextAfterId!==prior))invalid();return v;
}
export function mountInvitations({host,request,csrf,confirm=message=>window.confirm(message)}){
 const doc=host.ownerDocument??document,node=(tag,text)=>{const e=doc.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
 let alive=true,busy=false,ready=false,locked=false,dirty=false,generation=0,loaded=null,cursor=null,organizationId=null;
 const root=node('details'),panel=node('div'),state=node('p'),recipient=node('input'),role=node('select'),list=node('select'),detail=node('p');
 root.id='invitation-management';root.className='user-management';panel.className='user-management-panel';state.setAttribute('role','status');state.setAttribute('aria-live','polite');recipient.type='email';recipient.autocomplete='off';recipient.maxLength=254;recipient.value='';
 const option=(parent,value,label)=>{const e=node('option',label);e.value=value;parent.append(e);};for(const r of ROLES)option(role,r,r);role.value='Viewer';
 const labeled=(name,input,id)=>{const wrap=node('div'),label=node('label',name);wrap.className='user-management-field';input.id=id;label.setAttribute('for',id);wrap.append(label,input);return wrap;};
 const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 const tell=message=>{if(alive)state.textContent=message;};
 const link=node('input');
 link.id='internal-accept-link';link.readOnly=true;link.hidden=true;
 link.setAttribute('aria-label','내부 수락 링크 · 본인에게만 전달');
 const forget=()=>{link.value='';link.hidden=true;};
 const writer=createProfileWriter(request,csrf,(_path,result,c)=>{
  const r=result?.item,keys=['item','replayed','dataMode','authMode','workflowBackend','requestId'];
  const show=loaded?.accountProvisioning==='INTERNAL_QA_ONLY'&&c.type==='ISSUE'&&result?.replayed===false;
  if(show)keys.push('internalQaToken');
  if(!exact(result,keys)||!envelope(result)||!exact(r,['id','version','status'])||r.id!==c.id||r.version!==c.expectedVersion+1||r.status!==(c.type==='ISSUE'?'PENDING_DELIVERY':'REVOKED')||typeof result.replayed!=='boolean')invalid();
  if(show&&(typeof result.internalQaToken!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(result.internalQaToken)))invalid();
 });
 const discard=()=>!dirty||confirm('저장하지 않은 초대 입력을 버릴까요?');
 const selected=()=>loaded?.items.find(r=>r.id===list.value);
 const reload=button('초대 준비 새로고침',()=>{if(discard()){resetDraft();void load(null);}});
 const next=button('다음 초대 100건',()=>{if(ready&&loaded.nextAfterId&&discard()){resetDraft();void load(loaded.nextAfterId);}});
 const retry=button('동일 초대 요청 재시도',()=>{void run(()=>writer.retry());});
 const issue=button('초대 준비 저장',()=>{if(!alive||busy||locked||!ready||writer.hasPending())return;const value=recipient.value.trim().toLowerCase();if(!email(value)||!ROLES.includes(role.value)){tell('초대 이메일과 역할을 확인하세요. 허용 회사 도메인은 서버에서 검사합니다.');return;}if(!confirm(`${value} · ${role.value} 초대를 준비할까요? 메일은 발송되지 않으며 계정도 생성되지 않습니다.`))return;void run(()=>writer.send(ROOT,{type:'ISSUE',id:crypto.randomUUID(),expectedVersion:0,payload:{email:value,role:role.value}},{}));});
 const revoke=button('선택한 초대 취소',()=>{const r=selected();if(!alive||busy||locked||!ready||writer.hasPending()||r?.status==='ACCEPTED'||r?.version!==1)return;if(dirty&&!discard())return;if(!confirm(`${r.email}의 초대 준비를 취소할까요?`))return;void run(()=>writer.send(ROOT,{type:'REVOKE',id:r.id,expectedVersion:1,payload:{}},{}));});
 const tools=node('div'),fields=node('div');tools.className='control-row';fields.className='user-management-fields';tools.append(reload,next,retry);fields.append(labeled('초대 이메일',recipient,'invitation-email'),labeled('초대 역할',role,'invitation-role'));
 panel.append(node('h2','초대 준비 · 관리자 전용'),node('p','일반 운영에서는 메일을 발송하지 않습니다. 내부 QA 모드에서만 관리자 화면에 일회성 수락 링크를 표시하며, 초대는 생성 후 24시간 동안 유효하고 허용 회사 도메인·발급자 권한을 다시 검사합니다.'),state,tools,fields,issue,link,labeled('저장된 초대 준비',list,'invitation-selection'),detail,revoke);
 const summary=node('summary','직원 초대 준비 · 발송 미지원');root.append(summary,panel);host.append(root);
 function resetDraft(){recipient.value='';role.value='Viewer';dirty=false;}
 function render(){list.replaceChildren();option(list,'','초대를 선택하세요');for(const r of loaded?.items??[])option(list,r.id,`${r.email} · ${r.role} · ${STATUS[r.status]}`);list.value='';detail.textContent='';}
 function controls(){const blocked=busy||locked||!ready||writer.hasPending();for(const e of [recipient,role,list,issue])e.disabled=blocked;revoke.disabled=blocked||selected()?.status==='ACCEPTED'||selected()?.version!==1;reload.disabled=busy||locked||writer.hasPending();next.disabled=blocked||!loaded?.nextAfterId;retry.hidden=!writer.hasPending();retry.disabled=busy||locked;root.setAttribute('aria-busy',String(busy));}
 function clear(){forget();generation++;ready=false;loaded=null;cursor=null;organizationId=null;resetDraft();writer.clear();render();summary.textContent='직원 초대 준비 · 발송 미지원';}
 function error(e){ready=false;if([401,403,404].includes(e.status)||e.message==='INVITATION_RESPONSE_INVALID'&&!writer.hasPending()){clear();locked=true;tell('초대 응답 또는 접근 권한을 확인할 수 없어 표시와 입력을 지웠습니다. 다시 로그인해 주세요.');return;}if(e.code==='INVITATIONS_NOT_CONFIGURED'){loaded=null;cursor=null;resetDraft();render();summary.textContent='직원 초대 준비 · 설정 필요';tell(writer.hasPending()?'초대 설정이 없어 요청을 처리할 수 없습니다. 이전 저장 결과는 미확인입니다. 설정 복구 후 동일 요청을 재시도하세요.':'초대 준비 설정이 필요합니다. 관리자에게 허용 이메일 도메인과 초대 전용 암호화키 설정을 요청하세요.');return;}tell(writer.hasPending()?'저장 결과 미확인 · 새 초대를 만들지 말고 동일 요청을 재시도하세요. 로그아웃은 서버 작업을 취소하지 않습니다.':e.status===409?'초대 중복·용량·버전 충돌로 저장하지 못했습니다. 입력은 유지됩니다. 새로고침 후 확인하세요.':e.status===400?'이메일·역할·허용 도메인을 확인하세요. 입력은 유지됩니다.': '초대 저장소를 확인할 수 없습니다. 발송된 것으로 간주하지 마세요. 다시 조회할 수 있습니다.');}
 async function load(afterId){if(!alive||busy||locked||writer.hasPending())return;busy=true;ready=false;const mine=++generation;forget();controls();tell('초대 준비 목록을 조회하는 중입니다.');try{const value=validateInvitationPage(await request(ROOT+(afterId?'?afterId='+encodeURIComponent(afterId):'')),{organizationId,afterId});if(!alive||mine!==generation)return;organizationId=value.organizationId;
  if(value.availability==='NOT_CONFIGURED'){loaded=null;cursor=null;resetDraft();render();summary.textContent='직원 초대 준비 · 설정 필요';tell('초대 준비 기능이 설정되지 않아 목록을 조회할 수 없습니다. 관리자 승인 후 허용 이메일 도메인과 초대 전용 암호화키를 설정해야 합니다. 메일 발송·계정 생성은 지원하지 않습니다.');return;}
  loaded=value;cursor=afterId;ready=true;render();summary.textContent='직원 초대 준비 · 발송 미지원';tell(`${value.items.length}건 표시 · 메일 발송 미지원 · ${value.accountProvisioning==='INTERNAL_QA_ONLY'?'내부 수락 가능':'계정 생성 미지원'}`);}catch(e){if(alive&&mine===generation)error(e);}finally{if(alive){busy=false;controls();}}}
 async function run(work){if(!alive||busy||locked)return;busy=true;const mine=++generation;controls();forget();let done=false,result;try{({result}=await work());if(!alive||mine!==generation)return;resetDraft();done=true;}catch(e){if(alive&&mine===generation)error(e);}finally{if(alive){busy=false;controls();}}if(done){
   await load(null);
   if(!alive||!ready||locked||busy||loaded?.accountProvisioning!=='INTERNAL_QA_ONLY')return;
   if(result.internalQaToken){
    link.value=location.origin+'/accept-invitation.html#'+result.item.id+'.'+result.internalQaToken;
    link.hidden=false;tell('수락 링크를 복사해 본인에게만 전달하세요. 새로고침하면 사라집니다.');
   }else if(result.replayed&&result.item.status==='PENDING_DELIVERY')tell('링크는 다시 표시되지 않습니다. 미수락 상태를 확인하고 필요하면 취소 후 재발급하세요.');
  }}
 recipient.addEventListener('input',()=>{dirty=true;});role.addEventListener('change',()=>{dirty=true;});list.addEventListener('change',()=>{const r=selected();detail.textContent=r?`${STATUS[r.status]} · 만료 ${new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'medium',timeStyle:'short'}).format(new Date(r.expiresAt))} (한국)`:'';controls();});
 const controller=new AbortController();window.addEventListener('beforeunload',e=>{if(dirty||busy||writer.hasPending()){e.preventDefault();e.returnValue='';}},{signal:controller.signal});render();controls();void load(null);
 return {canLeave:()=>!busy&&!writer.hasPending()&&discard(),canLogout:()=>busy||writer.hasPending()?confirm('진행 중이거나 결과 미확인인 초대 요청이 있습니다. 로그아웃해도 서버 작업은 취소되지 않습니다. 로그아웃할까요?'):discard(),dispose(){if(!alive)return;clear();alive=false;controller.abort();root.replaceChildren();root.remove();}};
}
