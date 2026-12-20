import {createProfileWriter} from './company-profile.js';
import {validateCompanyEvidence} from './company-profile-response.js';
const labels={NOT_RECORDED:'제출 범위 미연결',APPROVED:'제출 범위 승인됨',REVOKED:'제출 범위 승인 철회',STALE_SOURCE:'공고 변경 · 재검토 필요',STALE_SUBMISSION:'제출 이력 변경 · 재검토 필요',STALE_OPENING:'개찰 자료 변경 · 재검토 필요'};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const text=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const code=v=>typeof v==='string'&&/^[A-Za-z0-9-]{1,40}$/.test(v);
const node=(tag,value)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=value;return n;};
export function validateSubmissionScopeView(v,id){
 const c=v?.context,r=v?.recorded;
 if(v?.tenderId!==id||!uuid(v.organizationId)||v.observation!=='TRANSACTION_SNAPSHOT'||!iso(v.asOf)||v.linkage!=='HUMAN_ATTESTED_SUBMISSION_SCOPE'||v.companyIdentity!=='UNKNOWN'||v.awardVerification!=='UNKNOWN'||!Object.hasOwn(labels,v.effectiveStatus)||typeof v.capabilities?.review!=='boolean'||!c||!Number.isInteger(c.workflowVersion)||c.workflowVersion<1||!text(c.sourceRevision,200)||(c.submissionEventId!==null&&!uuid(c.submissionEventId))||(c.openingRunId!==null&&!uuid(c.openingRunId))||typeof c.conflicted!=='boolean'||!['READY','NOT_COLLECTED','EMPTY_UNVERIFIED','FAILED','INTERRUPTED','RUNNING','UNSUPPORTED_BUSINESS'].includes(c.openingStatus)||!Array.isArray(c.scopes)||c.scopes.length>2000||c.scopes.some(s=>![s.bidNtceNo,s.bidNtceOrd,s.bidClsfcNo,s.rbidNo].every(code)||!['개찰완료','유찰','재입찰','UNKNOWN'].includes(s.progrsDivCdNm)))throw Error('SCOPE_INVALID');
 if(c.openingStatus==='READY'?(!uuid(c.openingRunId)||!hex(c.openingSnapshotId)||c.scopes.length===0):(c.openingSnapshotId!==null||c.scopes.length!==0))throw Error('SCOPE_INVALID');
 if(r!==null&&(!r||!Number.isInteger(r.version)||r.version<1||!['APPROVED','REVOKED'].includes(r.status)||!text(r.sourceRevision,200)||![r.submissionEventId,r.openingRunId,r.evidenceId,r.reviewerId].every(uuid)||![r.bidClsfcNo,r.rbidNo].every(code)||!hex(r.snapshotId)||!iso(r.reviewedAt)||(r.reason!==null&&!text(r.reason,1000))))throw Error('SCOPE_INVALID');
 if((r===null)!==(v.effectiveStatus==='NOT_RECORDED')||v.effectiveStatus==='APPROVED'&&(r.status!=='APPROVED'||c.conflicted||c.openingStatus!=='READY'||c.sourceRevision!==r.sourceRevision||c.submissionEventId!==r.submissionEventId||c.openingSnapshotId!==r.snapshotId||!c.scopes.some(s=>s.bidClsfcNo===r.bidClsfcNo&&s.rbidNo===r.rbidNo))||v.effectiveStatus==='REVOKED'&&r.status!=='REVOKED')throw Error('SCOPE_INVALID');
 return v;
}
export function mountSubmissionScope({host,tenderId,request,csrf}){
 const root=node('section'),body=node('div'),message=node('p');root.className='drawer-section workflow-detail submission-scope';root.id='submission-scope';message.setAttribute('role','status');message.tabIndex=-1;
 let alive=true,busy=false,dirty=false,ready=false,view=null,documentRef=null,generation=0,refreshRequired=false;
 const writer=createProfileWriter(async(p,o)=>{const result=await request(p,o),c=JSON.parse(o.body),r=result?.recorded;if(!r||r.version!==c.expectedVersion+1||r.status!==(c.type==='APPROVE'?'APPROVED':'REVOKED')||!Object.hasOwn(labels,result.effectiveStatus)||typeof result.replayed!=='boolean')throw Error('SCOPE_WRITE_UNCONFIRMED');return result;},csrf),controller=new AbortController(),path=`/api/v1/tenders/${encodeURIComponent(tenderId)}/submission-scope`;
 const drafts=new Set();
 const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 const reload=button('제출 범위 최신 조회',()=>{if(!busy&&!writer.hasPending()&&(!dirty||window.confirm('작성 중인 제출 범위 입력을 버리고 다시 조회할까요?')))load();});
 const retry=button('제출 범위 동일 요청 재시도',()=>save());
 root.append(node('h3','제출 범위 대조'),message,reload,retry,body);host.append(root);
 const tell=s=>{if(alive)message.textContent=s;};
 function controls(){for(const set of body.querySelectorAll('fieldset'))set.disabled=busy||!ready||refreshRequired||writer.hasPending()||set.dataset.denied==='true';reload.disabled=busy||writer.hasPending();retry.hidden=!writer.hasPending();retry.disabled=busy;}
 function field(parent,label,tag='input'){const wrap=node('label',label),input=node(tag);if(tag==='input')input.type='text';input.autocomplete='off';wrap.append(input);parent.append(wrap);return input;}
 function form(title,denied,collapsed=false){const f=node('form'),set=node('fieldset');set.dataset.denied=String(denied);set.append(node('legend',title));f.append(set);if(collapsed){const d=node('details');d.append(node('summary','승인된 범위를 다시 대조하기'),f);body.append(d);}else body.append(f);f.addEventListener('input',()=>{dirty=true;drafts.add(f);});f.addEventListener('change',()=>{dirty=true;drafts.add(f);});return {f,set};}
 const otherDraft=f=>{if([...drafts].some(d=>d!==f)){tell('다른 제출 범위 입력이 남아 있습니다. 먼저 저장하거나 최신 조회로 되돌리세요.');return true;}return false;};
 function draw(v){
  body.replaceChildren();drafts.clear();documentRef=null;const c=v.context,r=v.recorded;
  body.append(node('h4',labels[v.effectiveStatus]),node('p',`조회 기준: ${v.asOf} · 이 시점의 스냅샷이며 현재 상태와 다를 수 있습니다.`),node('p','공개 개찰 범위와 실제 제출 근거를 대조한 내부 승인입니다. 회사 신원·낙찰 확정 또는 외부 투찰을 수행하지 않습니다.'));
  if(r){body.append(node('p',`저장 이력: ${r.status==='APPROVED'?'승인':'철회'} · 버전 ${r.version} · 분류 ${r.bidClsfcNo} / 재입찰 ${r.rbidNo}`),node('p',`검토 시각: ${r.reviewedAt}`));if(r.reason)body.append(node('p',`검토 사유: ${r.reason}`));}
  if(!v.capabilities.review){body.append(node('p','읽기 전용 · 검토자 또는 관리자만 승인·철회할 수 있습니다.'));return;}
  const approvable=!c.conflicted&&c.submissionEventId!==null&&c.openingStatus==='READY'&&c.scopes.length>0;
  if(!approvable)body.append(node('p',c.conflicted?'원천 충돌을 확인하세요.':!c.submissionEventId?'먼저 외부 제출을 완료하고 공고 업무에서 제출 사실을 기록하세요.':`현재 차수의 사용 가능한 개찰 범위가 없습니다 (${c.openingStatus}). 수집 후 최신 조회가 필요합니다.`));
  const {f,set}=form('1. 제출 범위와 근거 확인',!approvable,v.effectiveStatus==='APPROVED'),scope=field(set,'실제 제출한 개찰 범위','select');
  const blank=node('option','직접 대조한 범위를 선택하세요');blank.value='';scope.append(blank);
  c.scopes.forEach((s,i)=>{const o=node('option',`${s.bidNtceNo}-${s.bidNtceOrd} · 분류 ${s.bidClsfcNo} · 재입찰 ${s.rbidNo} · ${s.progrsDivCdNm}`);o.value=String(i);scope.append(o);});scope.value='';
  set.append(node('p','회사 정보에서 먼저 증빙을 등록하세요. 아래 목록은 문서명만 조회하며, 선택 후 내용을 직접 확인해야 합니다.'));
  const evidence=field(set,'등록된 제출 근거 문서','select'),empty=node('option','증빙 목록을 불러오세요');empty.value='';evidence.append(empty);evidence.value='';
  const preview=node('pre');preview.className='submission-evidence';preview.hidden=true;let afterId=null;
  const first=button('증빙 목록 불러오기',()=>list(null)),next=button('다음 증빙 25건',()=>list(afterId));next.hidden=true;
  async function list(cursor){if(!alive||busy||!ready||!approvable||writer.hasPending())return;busy=true;controls();documentRef=null;ack.checked=false;preview.textContent='';preview.hidden=true;const mine=generation;
   try{const data=await request('/api/v1/company-profile/evidence'+(cursor?'?afterId='+encodeURIComponent(cursor):''));if(!alive||mine!==generation)return;if(!Array.isArray(data?.items)||data.items.length>25||data.items.some(d=>!uuid(d.id)||!text(d.sourceLabel,160)||!iso(d.registeredAt))||(data.nextAfterId!==null&&!uuid(data.nextAfterId)))throw Error();
    evidence.replaceChildren();const o=node('option',data.items.length?'문서를 선택하세요':'등록된 증빙 없음');o.value='';evidence.append(o);for(const d of data.items){const o=node('option',`${d.sourceLabel} · ${d.registeredAt}`);o.value=d.id;evidence.append(o);}evidence.value='';afterId=data.nextAfterId;next.hidden=afterId===null;tell('증빙을 선택하고 내용을 확인하세요.');
   }catch{if(mine===generation)tell('증빙 목록을 확인할 수 없습니다. 다시 시도하세요.');}finally{busy=false;if(alive)controls();}}
  const show=button('선택한 증빙 내용 확인',async()=>{
   if(!alive||busy||!ready||!approvable||writer.hasPending()||!uuid(evidence.value))return;busy=true;controls();documentRef=null;ack.checked=false;preview.textContent='';preview.hidden=true;const selected=evidence.value,mine=generation;
   try{const raw=await request('/api/v1/company-profile/evidence/'+selected);if(!alive||mine!==generation)return;const d=await validateCompanyEvidence(raw,selected);if(!alive||mine!==generation)return;documentRef=selected;preview.textContent=`${d.sourceLabel}\n${d.contentText}`;preview.hidden=false;tell('직접 전사한 증빙입니다. 실제 제출 범위와 대조하세요.');}
   catch{if(mine===generation)tell('선택한 증빙을 확인할 수 없습니다.');}finally{busy=false;if(alive)controls();}
  });
  evidence.addEventListener('change',()=>{documentRef=null;ack.checked=false;preview.textContent='';preview.hidden=true;});set.append(first,next,show,preview);
  const reason=field(set,'제출 범위 대조 사유','textarea');reason.maxLength=1000;
  const ack=field(set,'이 문서의 실제 제출 범위를 직접 대조했습니다');ack.type='checkbox';
  scope.addEventListener('change',()=>{ack.checked=false;});
  const approve=node('button','제출 범위 승인');approve.type='submit';approve.className='button';set.append(approve);
  f.addEventListener('submit',e=>{e.preventDefault();if(!ready||busy||refreshRequired||writer.hasPending()||!approvable||otherDraft(f))return;const selected=c.scopes[Number(scope.value)];if(scope.value===''||!selected||!documentRef||documentRef!==evidence.value||!ack.checked||!text(reason.value.trim(),1000)){tell('범위 선택·증빙 내용 확인·대조 사유·확인란이 모두 필요합니다.');return;}if(!window.confirm('실제 제출 범위의 내부 승인을 저장할까요?'))return;
   save({type:'APPROVE',expectedVersion:r?.version??0,payload:{reason:reason.value.trim(),expectedWorkflowVersion:c.workflowVersion,sourceRevision:c.sourceRevision,submissionEventId:c.submissionEventId,openingRunId:c.openingRunId,evidenceId:documentRef,bidClsfcNo:selected.bidClsfcNo,rbidNo:selected.rbidNo}});
  });
  if(r?.status==='APPROVED'){
   const {f,set}=form('2. 기존 승인 철회',false),reason=field(set,'제출 범위 철회 사유','textarea');reason.maxLength=1000;const b=node('button','제출 범위 승인 철회');b.type='submit';b.className='button secondary';set.append(b);
   f.addEventListener('submit',e=>{e.preventDefault();if(!ready||busy||refreshRequired||writer.hasPending()||otherDraft(f))return;if(!text(reason.value.trim(),1000)){tell('철회 사유를 입력하세요.');return;}if(window.confirm('기존 내부 승인만 철회합니다. 외부 입찰 취소가 아닙니다. 계속할까요?'))save({type:'REVOKE',expectedVersion:r.version,payload:{reason:reason.value.trim()}});});
  }
 }
 async function load(){if(!alive||busy||writer.hasPending())return;busy=true;ready=false;controls();const mine=++generation;tell('제출 범위를 확인하는 중입니다.');try{const v=validateSubmissionScopeView(await request(path),tenderId);if(!alive||mine!==generation)return;view=v;draw(v);dirty=false;refreshRequired=false;ready=true;tell('조회 기준 시점의 연결 상태입니다. 저장 시 서버에서 다시 검사합니다.');}catch{tell('제출 범위를 확인할 수 없습니다. 입력을 보존하고 승인을 잠갔습니다.');}finally{busy=false;if(alive)controls();}}
 async function save(command){if(!alive||busy)return;busy=true;controls();try{if(command)await writer.send(path,command,{});else await writer.retry();if(!alive)return;refreshRequired=true;busy=false;await load();if(alive)message.focus?.();}catch(e){if(!alive)return;if(e.status===409||e.status===403)ready=false;tell(e.status===409?'제출·개찰·승인 정보가 변경되었습니다. 입력은 보존됩니다. 최신 조회 후 다시 대조하세요.':e.status===403?'현재 승인 권한이 없습니다. 최신 정보를 확인하세요.':writer.hasPending()?'저장 여부 미확인 · 동일 요청 재시도로 확인하세요.':'저장하지 못했습니다. 입력 내용을 확인하세요.');}finally{busy=false;if(alive)controls();}}
 const before=e=>{if(dirty||writer.hasPending()){e.preventDefault();e.returnValue='';}};window.addEventListener('beforeunload',before,{signal:controller.signal});load();
return {hasDraftOrPending:()=>dirty||busy||writer.hasPending(),canLeave:()=>!writer.hasPending()&&(!dirty||window.confirm('작성 중인 제출 범위 입력을 버릴까요?')),invalidate(){generation++;ready=false;documentRef=null;for(const p of body.querySelectorAll('pre')){p.textContent='';p.hidden=true;}tell('업무 기록이 변경되었습니다. 제출 범위 최신 조회 후 다시 대조하세요.');controls();},dispose(){alive=false;generation++;controller.abort();writer.clear();view=null;documentRef=null;root.remove();}};
}
