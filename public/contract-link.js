import {createProfileWriter} from './company-profile.js';
const labels={NOT_RECORDED:'계약 연결 미등록',APPROVED:'내부 계약 연결 승인',REVOKED:'계약 연결 철회',STALE_OUTCOME:'수주 기록 변경 · 재검토 필요',STALE_SOURCE:'공고·계약 변경 · 재검토 필요'};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const text=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
const version=v=>Number.isInteger(v)&&v>0&&v<=2147483647;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const record=r=>r&&version(r.version)&&['APPROVE','REVOKE'].includes(r.action)&&hex(r.contractId)&&text(r.contractRevision)&&text(r.sourceRevision)&&[r.winEventId,r.evidenceId,r.reviewerId].every(uuid)&&iso(r.reviewedAt)&&(r.reason===null||text(r.reason,1000))&&r.previousVersion===r.version-1;
const invalid=()=>{throw Error('CONTRACT_LINK_RESPONSE_INVALID');};
export function validateContractLinkView(v,{tenderId,contractId=null,beforeVersion=null}){
 const c=v?.context,r=v?.recorded;
 if(v?.tenderId!==tenderId||!uuid(v.organizationId)||!iso(v.asOf)||v.linkage!=='HUMAN_ATTESTED_CONTRACT_LINK'||v.officialVerification!=='UNKNOWN'||!Object.hasOwn(labels,v.effectiveStatus)||typeof v.capabilities?.review!=='boolean'||!c||c.tenderId!==tenderId||c.principal?.organizationId!==v.organizationId||!uuid(c.principal.actorId)||c.asOf!==v.asOf||!['Viewer','Analyst','Reviewer','Admin'].includes(c.role)||v.capabilities.review!==['Reviewer','Admin'].includes(c.role)||!version(c.workflowVersion)||!text(c.sourceRevision)||!hex(c.sourcePayloadHash)||!['service','goods','construction','foreign'].includes(c.businessType)||typeof c.tenderConflicted!=='boolean'||!['NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','EXCLUDED','SUBMITTED','WON','LOST','CANCELLED'].includes(c.workflowStatus)||(c.winEventId!==null&&!uuid(c.winEventId))||(c.winSourceRevision!==null&&!text(c.winSourceRevision))||(c.awardId!==null&&!text(c.awardId)))invalid();
 const k=c.contract;
 if(contractId===null?k!==null:(!k||k.id!==contractId||!hex(k.id)||!text(k.revisionId)||!hex(k.payloadHash)||!['service','goods','construction','foreign'].includes(k.businessType)||typeof k.conflicted!=='boolean'))invalid();
 if(r!==null&&!record(r)||(r===null)!==(v.effectiveStatus==='NOT_RECORDED')||r&&((r.action==='REVOKE')!==(v.effectiveStatus==='REVOKED'))||v.effectiveStatus==='APPROVED'&&(c.workflowStatus!=='WON'||c.winEventId!==r.winEventId||c.sourceRevision!==r.sourceRevision||c.winSourceRevision!==r.sourceRevision||c.tenderConflicted))invalid();
 if(!Array.isArray(v.history)||v.history.length>20||v.nextBeforeVersion!==null&&(!version(v.nextBeforeVersion)||v.history.length!==20||v.nextBeforeVersion!==v.history.at(-1)?.version))invalid();
 let prior=beforeVersion??2147483648;
 for(const h of v.history){if(!record(h)||h.version>=prior||!r||h.version>r.version||h.reviewedAt>v.asOf||!v.capabilities.review&&h.reason!==null)invalid();prior=h.version;}
 if(r&&(r.reviewedAt>v.asOf||!v.capabilities.review&&r.reason!==null)||beforeVersion===null&&r&&v.history[0]?.version!==r.version)invalid();
 return v;
}
const node=(tag,value)=>{const e=document.createElement(tag);if(value!==undefined)e.textContent=value;return e;};
const date=v=>new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));
export function mountContractLink({host,tender,request,csrf,beforeSave=()=>true}){
 const id=tender.id,path=`/api/v1/tenders/${encodeURIComponent(id)}/contract-link`,root=node('section'),summary=node('div'),history=node('div'),message=node('p'),fields=node('fieldset');
 root.id='contract-link';root.className='drawer-section contract-link';message.setAttribute('role','status');message.setAttribute('aria-live','polite');message.tabIndex=-1;
 let alive=true,busy=false,dirty=false,ready=false,locked=false,generation=0,view=null,cursor=null;
 const controller=new AbortController();
 const writer=createProfileWriter(request,csrf,(_path,result,c)=>{const r=result?.recorded;if(!record(r)||r.version!==c.expectedVersion+1||r.action!==c.type||typeof result.replayed!=='boolean'||c.type==='APPROVE'&&(r.contractId!==c.payload.contractId||r.contractRevision!==c.payload.contractRevision||r.evidenceId!==c.payload.evidenceId||r.winEventId!==c.payload.winEventId||r.sourceRevision!==c.payload.sourceRevision)||r.reason!==c.payload.reason)invalid();});
 const button=(label,fn,primary=false)=>{const b=node('button',label);b.type='button';b.className=primary?'button':'button secondary';b.addEventListener('click',fn);return b;};
 const field=(label,tag='input')=>{const wrap=node('label',label),input=node(tag);input.autocomplete='off';if(tag==='input')input.type='text';input.value='';wrap.append(input);fields.append(wrap);input.addEventListener('input',()=>{dirty=true;controls();});return input;};
 const tell=s=>{if(alive)message.textContent=s;};
 const tools=node('div');tools.className='control-row';
 const reload=button('계약 연결 최신 조회',()=>load()),retry=button('계약 연결 동일 요청 재시도',()=>save());tools.append(reload,retry);
 const warning=node('p','회사 계약 근거를 사람이 대조한 내부 기록입니다. 공식 계약 당사자 확인은 UNKNOWN이며, 외부 계약 체결·취소를 수행하지 않습니다.');warning.className='provenance';
 root.append(node('h3','계약 연결 · 내부 확인'),warning,summary,message,tools,fields,node('h4','계약 연결 수정 이력'),history);host.append(root);
 fields.append(node('legend','계약 후보와 회사 근거 대조'));
 const contract=field('계약 후보 ID');contract.maxLength=64;
 const lookup=button('계약 후보 확인',()=>load());fields.append(lookup);
 const evidence=field('등록된 회사 계약 근거 ID');evidence.maxLength=36;fields.append(node('p','회사 정보에서 등록한 증빙 ID를 입력하세요. 실제 계약의 당사자·대상·금액을 해당 근거와 직접 확인해야 합니다.'));
 const reason=field('계약 연결 검토·철회 사유','textarea');reason.maxLength=1000;
 const ack=field('실제 회사 계약 근거와 선택한 계약을 직접 대조했습니다');ack.type='checkbox';ack.checked=false;ack.parentElement?.classList.add('contract-link-ack');
 const actions=node('div');actions.className='control-row';
 const approve=button('계약 연결 승인',()=>submit('APPROVE'),true),revoke=button('계약 연결 철회',()=>submit('REVOKE'));actions.append(approve,revoke);fields.append(actions);
 const older=button('이전 계약 연결 이력',()=>load(cursor));root.append(older);
 const eligible=()=>{const c=view?.context,k=c?.contract;return ready&&view.capabilities.review&&c.workflowStatus==='WON'&&c.winEventId&&c.winSourceRevision===c.sourceRevision&&!c.tenderConflicted&&k&&!k.conflicted&&k.businessType===c.businessType&&k.id===contract.value.trim();};
 function controls(){const blocked=busy||locked||writer.hasPending();root.setAttribute('aria-busy',String(busy));fields.disabled=blocked||view?.capabilities.review===false;reload.disabled=blocked;retry.hidden=!writer.hasPending();retry.disabled=busy||locked;older.disabled=blocked;older.hidden=cursor===null;approve.disabled=blocked||!eligible();revoke.disabled=blocked||!ready||!view?.capabilities.review||view?.recorded?.action!=='APPROVE';}
 contract.addEventListener('input',()=>{ack.checked=false;ready=false;controls();});evidence.addEventListener('input',()=>{ack.checked=false;});
 function clearSensitive(){generation++;fields.querySelectorAll('input,textarea').forEach(e=>{e.value='';e.checked=false;});summary.replaceChildren();history.replaceChildren();view=null;cursor=null;dirty=false;ready=false;locked=true;writer.clear();}
 function draw(v){
  summary.replaceChildren(node('h4',labels[v.effectiveStatus]),node('p',`조회 ${date(v.asOf)} (한국) · 조회 시점의 상태입니다.`));
  if(v.recorded){const r=v.recorded;summary.append(node('p',`저장 버전 ${r.version} · ${r.action==='APPROVE'?'승인':'철회'} · ${date(r.reviewedAt)} (한국)`),node('p',`연결 계약 ID: ${r.contractId}`));}
  const c=v.context;if(c.contract)summary.append(node('p',`검토 후보 ID: ${c.contract.id}`),node('p',`검토 후보 revision: ${c.contract.revisionId}`));
  if(!v.capabilities.review)summary.append(node('p','읽기 전용 · 검토자 또는 관리자만 승인·철회할 수 있습니다.'));
  else if(c.workflowStatus!=='WON')summary.append(node('p','계약 연결 승인은 수주 사실을 기록한 공고에서 가능합니다. 기존 연결의 철회는 가능합니다.'));
  if(v.capabilities.review&&c.workflowStatus==='WON'){
   if(c.tenderConflicted)summary.append(node('p','공고 원천에 충돌이 있어 승인할 수 없습니다. 원천 충돌을 확인한 뒤 다시 조회하세요.'));
   if(!c.winEventId)summary.append(node('p','수주 근거 기록을 확인할 수 없습니다. 업무 기록을 확인한 뒤 다시 조회하세요.'));
   else if(c.winSourceRevision!==c.sourceRevision)summary.append(node('p','수주 기록의 공고 원천이 현재와 다릅니다. 현재 원천에 대한 수주 근거를 다시 검토하세요.'));
   if(c.contract?.conflicted)summary.append(node('p','선택한 계약 원천에 충돌이 있어 승인할 수 없습니다. 계약 원천을 확인한 뒤 다시 조회하세요.'));
   if(c.contract&&c.contract.businessType!==c.businessType)summary.append(node('p','공고와 계약의 업무 구분이 다릅니다. 같은 업무의 계약 후보를 선택하세요.'));
  }
  history.replaceChildren();for(const r of v.history){const a=node('article');a.append(node('strong',`버전 ${r.version} · ${r.action==='APPROVE'?'승인':'철회'}`),node('p',`${date(r.reviewedAt)} (한국) · 계약 ${r.contractId}`));if(r.reason!==null)a.append(node('p',r.reason));history.append(a);}if(!v.history.length)history.append(node('p','표시할 수정 이력이 없습니다.'));
 }
 async function load(beforeVersion=null){
  if(!alive||busy||locked||writer.hasPending())return;const selected=contract.value.trim()||null;if(selected!==null&&!hex(selected)){tell('계약 후보 ID는 64자리 소문자 식별자입니다. 참고자료의 연결 검토로 선택할 수도 있습니다.');return;}
  busy=true;ready=false;ack.checked=false;const mine=++generation;controls();tell('계약 연결 상태와 후보를 조회하는 중입니다.');
  try{const query=new URLSearchParams();if(selected)query.set('contractId',selected);if(beforeVersion!==null)query.set('beforeVersion',String(beforeVersion));const raw=await request(path+(query.size?'?'+query:''));if(!alive||mine!==generation)return;
   const v=validateContractLinkView(raw,{tenderId:id,contractId:selected,beforeVersion});view=v;cursor=v.nextBeforeVersion;draw(v);ready=true;tell('조회 완료 · 입력은 보존됩니다. 저장 시 권한·버전·원천을 다시 검사합니다.');
  }catch(e){if(!alive)return;if([401,403,404].includes(e.status)){clearSensitive();tell('계약 또는 접근 권한을 확인할 수 없어 입력과 이력을 지웠습니다. 공고 상세를 다시 열어 주세요.');}else if(mine===generation){summary.replaceChildren();history.replaceChildren();tell('계약 연결을 확인하지 못했습니다. 입력을 보존하고 승인을 잠갔습니다. 최신 조회를 다시 실행하세요.');}}
  finally{if(alive){busy=false;controls();}}
 }
 function submit(type){
  if(!alive||busy||locked||!ready||writer.hasPending()||!view?.capabilities.review)return;
  const why=reason.value.trim();if(!text(why,1000)){tell('검토·철회 사유를 입력하세요.');return;}
  if(type==='APPROVE'&&(!eligible()||!uuid(evidence.value.trim())||!ack.checked)){tell('후보 조회·회사 근거 ID·직접 대조 확인이 모두 필요합니다.');return;}
  if(type==='REVOKE'&&view.recorded?.action!=='APPROVE')return;
  if(!beforeSave()){tell('다른 업무의 미저장 입력 또는 진행 중인 요청을 먼저 확인하세요.');return;}
  if(!window.confirm(type==='APPROVE'?'이 계약 연결을 내부 승인으로 저장할까요? 공식 계약 확인은 아닙니다.':'내부 계약 연결을 철회할까요? 외부 계약은 취소되지 않습니다.'))return;
  const c=view.context,k=c.contract,payload=type==='REVOKE'?{reason:why}:{reason:why,expectedWorkflowVersion:c.workflowVersion,sourceRevision:c.sourceRevision,winEventId:c.winEventId,contractId:k.id,contractRevision:k.revisionId,evidenceId:evidence.value.trim(),acknowledged:true};
  void save({type,expectedVersion:view.recorded?.version??0,payload});
 }
 async function save(command){
  if(!alive||busy||locked||!command&&!writer.hasPending())return;busy=true;controls();
  try{if(command)await writer.send(path,command,{});else await writer.retry();if(!alive)return;reason.value='';evidence.value='';ack.checked=false;dirty=false;ready=false;busy=false;await load();if(alive)message.focus?.();}
  catch(e){if(!alive)return;if([401,403,404].includes(e.status)){clearSensitive();tell('계약 또는 승인 권한을 확인할 수 없어 입력과 이력을 지웠습니다. 공고 상세를 다시 열어 주세요.');}
   else{ready=false;tell(writer.hasPending()?'저장 여부 미확인 · 새 요청을 만들지 말고 동일 요청 재시도로 확인하세요.':'저장 요청이 거부되었습니다. 입력은 보존됩니다. 최신 조회 후 다시 대조하세요.');}}
  finally{if(alive){busy=false;controls();}}
 }
 const before=e=>{if(dirty||writer.hasPending()){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',before,{signal:controller.signal});void load();
 return {hasDraftOrPending:()=>dirty||busy||writer.hasPending(),canLeave:()=>!writer.hasPending()&&(!dirty||window.confirm('작성 중인 계약 연결 입력을 버릴까요?')),
  selectContract(value){if(!alive||busy||locked||writer.hasPending()||!hex(value))return false;contract.value=value;ack.checked=false;dirty=true;void load();root.scrollIntoView?.({block:'start'});return true;},
  updateTender(value){if(!alive)return;if(value.id!==id){clearSensitive();controls();return;}generation++;ready=false;ack.checked=false;tell('업무 기록이 변경되었습니다. 입력을 보존했습니다. 계약 연결 최신 조회 후 다시 대조하세요.');controls();},
  dispose(){alive=false;generation++;controller.abort();writer.clear();clearSensitive();root.remove();}};
}
