import {createProfileWriter} from './company-profile.js';

const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const metadata=['dataMode','authMode','workflowBackend','requestId'];
const meta=v=>v.dataMode==='LIVE'&&v.authMode==='SESSION'&&v.workflowBackend==='POSTGRESQL'&&uuid(v.requestId);
const codes=new Set(['INVALID_INPUT','KEY_MISSING','EVIDENCE_UNAVAILABLE','FORBIDDEN','NOT_FOUND','STATE_INVALID','DB_UNAVAILABLE','SYNC_BUSY','STALE_SOURCE','POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','PORTAL_ERROR','MALFORMED_RESPONSE','FINAL_DATE_MISSING','PAGINATION_INCONSISTENT','RUN_INTERRUPTED','REQUEST_EXPIRED']);
const active=j=>j&&['PENDING','RUNNING'].includes(j.status);
const labels={PENDING:'접수 완료 · 수집 대기',RUNNING:'원천 수집 중',SUCCEEDED:'원천 수집 완료 · 결과 대조 필요',FAILED:'원천 수집 실패',INTERRUPTED:'원천 수집 중단'};
export function validateRefreshJob(j){
 if(!exact(j,['id','requestId','workflowVersion','status','queuedAt','startedAt','completedAt','runId','requests','code'])||!uuid(j.id)||!uuid(j.requestId)||!Number.isInteger(j.workflowVersion)||j.workflowVersion<1||j.workflowVersion>2147483647||!Object.hasOwn(labels,j.status)||!iso(j.queuedAt)||!Number.isInteger(j.requests)||j.requests<0||j.requests>20||j.runId!==null&&!uuid(j.runId)||j.code!==null&&!codes.has(j.code))throw Error('REFRESH_JOB_INVALID');
 if(j.status==='PENDING'){
  if(j.startedAt!==null||j.completedAt!==null||j.runId!==null||j.requests!==0||j.code!==null)throw Error('REFRESH_JOB_INVALID');
 }else{
  if(!iso(j.startedAt)||Date.parse(j.startedAt)<Date.parse(j.queuedAt))throw Error('REFRESH_JOB_INVALID');
  if(j.status==='RUNNING'){
   if(j.completedAt!==null||j.code!==null||j.requests!==0)throw Error('REFRESH_JOB_INVALID');
  }else if(!iso(j.completedAt)||Date.parse(j.completedAt)<Date.parse(j.startedAt)||(j.status==='SUCCEEDED'?(j.runId===null||j.code!==null):j.code===null))throw Error('REFRESH_JOB_INVALID');
 }
 return j;
}
export function validateRefreshStatus(v,tenderId,organizationId=null){
 if(!exact(v,['organizationId','tenderId','asOf','enabled','job',...metadata])||!meta(v)||!uuid(v.organizationId)||(organizationId&&v.organizationId!==organizationId)||v.tenderId!==tenderId||!iso(v.asOf)||typeof v.enabled!=='boolean')throw Error('REFRESH_STATUS_INVALID');
 if(v.job!==null){validateRefreshJob(v.job);if([v.job.queuedAt,v.job.startedAt,v.job.completedAt].some(at=>at!==null&&Date.parse(at)>Date.parse(v.asOf)))throw Error('REFRESH_STATUS_INVALID');}
 return v;
}
export function validateRefreshWrite(v,command){
 if(!exact(v,['job','replayed',...metadata])||!meta(v)||typeof v.replayed!=='boolean')throw Error('REFRESH_WRITE_UNCONFIRMED');
 validateRefreshJob(v.job);
 if(v.job.requestId!==command.requestId||v.job.workflowVersion!==command.expectedVersion)throw Error('REFRESH_WRITE_UNCONFIRMED');
 return v;
}

// No timer, no automatic POST retry, and no inference from another reviewer's
// latest GET that this browser's ambiguous request was accepted.
export function mountOutcomeRefresh({host,tenderId,request,csrf,getContext,beforeRequest=()=>true,onChange=()=>{}}){
 const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
 const root=node('section'),message=node('p'),summary=node('div');root.className='outcome-refresh';message.setAttribute('role','status');
 let alive=true,busy=false,submitting=false,known=false,enabled=false,job=null,organizationId=null;
 const path=`/api/v1/tenders/${encodeURIComponent(tenderId)}/outcome-refresh`;
 const writer=createProfileWriter(request,csrf,(_path,v,c)=>validateRefreshWrite(v,c));
 const button=(label,action)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',action);return b;};
 const enqueue=button('원천 재수집 요청',()=>send(false)),reload=button('재수집 상태 조회',()=>load()),retry=button('재수집 동일 요청 재시도',()=>send(true));
 root.append(node('h4','최종 낙찰 원천 재수집'),message,enqueue,reload,retry,summary,node('p','같은 회사·공고의 최근 요청을 표시합니다. 설정 활성화는 워커 가동을 보장하지 않습니다. 상태는 자동 갱신되지 않습니다. 수집 완료도 낙찰·패찰 확정은 아닙니다.'));host.append(root);
 const tell=text=>{if(alive)message.textContent=text;};
 function controls(){enqueue.disabled=busy||writer.hasPending()||!known||!enabled||!!active(job);reload.disabled=busy||writer.hasPending();retry.hidden=!writer.hasPending();retry.disabled=busy;root.setAttribute('aria-busy',String(busy));}
 function changed(){if(alive){controls();onChange();}}
 function draw(){summary.replaceChildren();if(!job){summary.append(node('p','이 공고의 재수집 요청이 없습니다.'));return;}
  summary.append(node('strong',labels[job.status]),node('p',`접수: ${job.queuedAt}`),node('p',`요청 ID: ${job.requestId}`));
  if(job.startedAt)summary.append(node('p',`시작: ${job.startedAt}`));if(job.completedAt)summary.append(node('p',`종료: ${job.completedAt} · API 요청 ${job.requests}회`));
  if(job.code)summary.append(node('p',`중단·실패 코드: ${job.code} · 원인 확인 후 새 요청이 필요합니다.`));
  if(job.status==='SUCCEEDED')summary.append(node('p','「낙찰 근거 최신 조회」로 현재 회사·제출 범위를 다시 대조하세요. 원천 결과가 비어 있으면 확정할 수 없습니다.'));
 }
 async function load(){
  if(!alive||busy||writer.hasPending())return false;
  busy=true;known=false;summary.replaceChildren();changed();tell('재수집 요청 상태를 확인하는 중입니다.');
  try{const v=validateRefreshStatus(await request(path),tenderId,organizationId);if(!alive)return false;organizationId??=v.organizationId;known=true;enabled=v.enabled;job=v.job;draw();tell(v.enabled?'명시적으로 요청할 때만 포털 수집을 예약합니다.':'새 재수집 요청이 비활성화돼 있습니다. 운영자 설정이 필요합니다.');return !active(job);}
  catch(e){tell(e.status===403?'검토자 또는 관리자만 재수집 요청을 확인할 수 있습니다.':'재수집 상태 미확인 · 상태 조회 후 다시 진행하세요.');return false;}
  finally{busy=false;changed();}
 }
 async function send(isRetry){
  if(!alive||busy)return;
  if(!isRetry&&(writer.hasPending()||!known||!enabled||active(job)||!beforeRequest()))return;
  if(!isRetry&&!window.confirm('현재 승인한 회사·제출 범위로 최종 낙찰 원천을 재수집할까요? API 사용량이 차감되며 실제 투찰은 실행하지 않습니다.'))return;
  busy=true;submitting=true;changed();tell(isRetry?'기존 요청의 접수 여부를 확인하는 중입니다.':'현재 업무를 확인하고 재수집을 요청하는 중입니다.');
  try{
   let response;
   if(isRetry)response=await writer.retry();
   else{
    const context=await getContext();if(!alive)return;
    if(context.organizationId!==organizationId||context.reason==='NOT_SUBMITTED'||!beforeRequest())throw Error('REFRESH_CONTEXT_INVALID');
    response=await writer.send(path,{expectedVersion:context.workflowVersion});
   }
   if(!alive)return;job=response.result.job;known=true;draw();tell('재수집 요청 접수 확인 · 수집 완료 여부는 「재수집 상태 조회」로 확인하세요.');
  }catch(e){if(!alive)return;known=false;summary.replaceChildren();tell(writer.hasPending()?'접수 여부 미확인 · 새 요청을 만들지 말고 「재수집 동일 요청 재시도」로 확인하세요.':e.status===409?'업무 변경·진행 중 요청·60초 재요청 제한 중 하나로 접수되지 않았습니다. 상태를 다시 조회하세요.':e.status===403?'현재 재수집 요청 권한이 없습니다.':'재수집 요청을 확인하지 못했습니다. 회사·제출 승인과 운영 설정을 확인한 뒤 상태를 조회하세요.');}
  finally{busy=false;submitting=false;changed();}
 }
 controls();
 return {load,blocksOutcome:()=>busy||writer.hasPending()||!known||!!active(job),canLeave:()=>!submitting&&!writer.hasPending(),dispose(){alive=false;writer.clear();job=null;root.remove();}};
}
