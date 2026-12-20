import {createProfileWriter} from './company-profile.js';
import {mountOutcomeRefresh} from './outcome-refresh.js';
const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const metadata=['dataMode','authMode','workflowBackend','requestId'];
const meta=v=>v.dataMode==='LIVE'&&v.authMode==='SESSION'&&v.workflowBackend==='POSTGRESQL'&&uuid(v.requestId);
const reasons={NOT_CONFIGURED:'결과 판정 기능이 설정되지 않았습니다.',KEY_UNAVAILABLE:'회사 대조용 서버 키가 준비되지 않았습니다.',NOT_SUBMITTED:'현재 제출 완료 상태가 아닙니다. 저장된 결과는 공고 업무에서 확인하세요.',EVIDENCE_UNAVAILABLE:'유효한 최신 근거가 없습니다. 회사·제출 범위 승인과 최종 낙찰 수집 상태를 확인하세요.',STALE_SOURCE:'공고 또는 회사·제출 근거가 변경됐습니다. 다시 대조하세요.',LINK_UNCERTAIN:'최종 낙찰 원문과 현재 제출 범위의 연결을 확인할 수 없습니다.',STATE_INVALID:'근거 무결성을 확인할 수 없습니다. 관리자 확인이 필요합니다.'};
export function validateOutcomeStatus(v,tenderId,organizationId=null){
 if(!exact(v,['organizationId','tenderId','asOf','observation','workflowVersion','status','reason','candidate',...metadata])||!meta(v)||!uuid(v.organizationId)||(organizationId&&v.organizationId!==organizationId)||v.tenderId!==tenderId||!iso(v.asOf)||v.observation!=='LOCKED_TRANSACTION'||!Number.isInteger(v.workflowVersion)||v.workflowVersion<1||v.workflowVersion>2147483647||!['READY','UNAVAILABLE'].includes(v.status))throw Error('OUTCOME_STATUS_INVALID');
 const c=v.candidate;
 if(v.status==='UNAVAILABLE'){if(c!==null||!Object.hasOwn(reasons,v.reason))throw Error('OUTCOME_STATUS_INVALID');}
 else if(v.reason!==null||!exact(c,['awardId','outcome','observedAt','expiresAt','noticeNo','noticeOrd','bidClsfcNo','rbidNo'])||!hex(c.awardId)||!['WON','LOST'].includes(c.outcome)||!iso(c.observedAt)||!iso(c.expiresAt)||Date.parse(c.observedAt)>Date.parse(v.asOf)||Date.parse(c.expiresAt)<=Date.parse(v.asOf)||Date.parse(c.expiresAt)-Date.parse(c.observedAt)>900000||['noticeNo','noticeOrd','bidClsfcNo','rbidNo'].some(k=>typeof c[k]!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(c[k])))throw Error('OUTCOME_STATUS_INVALID');
 return v;
}
export function validateOutcomeWrite(result,command,context,validateState){
 const w=result?.workflow,s=w?.state,kind=command.type==='CONFIRM_WIN'?'WON':'LOST';
 if(!exact(result,['workflow',...metadata])||!meta(result)||!exact(w,['organizationId','tenderId','state','auditEventId'])||w.organizationId!==context.organizationId||w.tenderId!==context.tenderId||!uuid(w.auditEventId)||!exact(s,['status','version','favorite','assigneeId','internalDeadline','reason','reasonCode','notes','checklist','submission','outcome','cancellation'])||s.version!==command.expectedVersion+1||s.status!==kind||!exact(s.outcome,['kind','awardId','reason'])||s.outcome.kind!==kind||s.outcome.awardId!==command.payload.awardId||s.outcome.reason!==command.payload.reason)throw Error('OUTCOME_WRITE_UNCONFIRMED');
 validateState({id:context.tenderId,internal:s,allowedActions:[]},context.tenderId);
}
// A separate draft/writer keeps outcome evidence and ambiguous retries intact
// across parent edits. Parent guards call canLeave and invalidate explicitly.
export function mountOutcomeReview({host,tenderId,request,csrf,validateState,beforeSave=()=>true,onSaved=async()=>{},clock=()=>performance.now()}){
 const root=node('section'),message=node('p'),summary=node('div'),form=node('form'),set=node('fieldset');root.className='drawer-section workflow-detail outcome-review';root.id='outcome-review';summary.className='outcome-summary';message.setAttribute('role','status');message.tabIndex=-1;
 let alive=true,busy=false,dirty=false,ready=false,refreshLoading=false,generation=0,view=null,organizationId=null,received=0,remaining=0,timer;
 const controller=new AbortController(),path=`/api/v1/tenders/${encodeURIComponent(tenderId)}`;
 const writer=createProfileWriter(request,csrf,(_path,r,c,context)=>validateOutcomeWrite(r,c,context,validateState));
 const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 const reload=button('낙찰 근거 최신 조회',()=>load()),retry=button('결과 동일 요청 재시도',()=>save());
 const label=node('label','결과 확인 근거·사유'),reason=node('textarea');reason.maxLength=2000;reason.autocomplete='off';label.append(reason);
 const ackLabel=node('label','공고 차수·분류·재입찰과 우리 회사 결과를 직접 대조했습니다'),ack=node('input');ack.type='checkbox';ackLabel.append(ack);
 const submit=node('button','확인한 결과 기록');submit.type='submit';submit.className='button';set.append(node('legend','원천 근거에 연결하여 결과 기록'),label,ackLabel,submit);form.append(set);
 root.append(node('h3','최종 낙찰 근거 대조'),message,reload,retry,summary,form,node('p','「낙찰 근거 최신 조회」는 저장된 근거만 읽습니다. 포털 수집은 별도의 「원천 재수집 요청」으로 예약하며 실제 투찰은 실행하지 않습니다.'));host.append(root);
 const refresh=mountOutcomeRefresh({host:root,tenderId,request,csrf,beforeRequest:()=>!busy&&!writer.hasPending()&&beforeSave(),getContext:async()=>validateOutcomeStatus(await request(path+'/outcome-status'),tenderId,organizationId),onChange:()=>{if(refreshLoading){clearCandidateView();controls();}else invalidate();}});
 const tell=s=>{if(alive)message.textContent=s;};
 const fresh=()=>ready&&view?.status==='READY'&&clock()-received<remaining&&!refresh.blocksOutcome();
 function clearCandidateView(){ready=false;view=null;clearTimeout(timer);ack.checked=false;summary.replaceChildren();delete summary.dataset.state;}
 function controls(){set.disabled=busy||writer.hasPending()||!fresh();reload.disabled=busy||writer.hasPending()||!refresh.canLeave();retry.hidden=!writer.hasPending();retry.disabled=busy;root.setAttribute('aria-busy',String(busy));}
 function invalidate(){generation++;clearCandidateView();tell('근거가 변경됐거나 확인이 필요합니다. 최신 조회 후 다시 대조하세요.');controls();}
 async function load(){
  if(!alive||busy||writer.hasPending()||!refresh.canLeave())return;busy=true;clearCandidateView();controls();const mine=++generation,started=clock();
  refreshLoading=true;const refreshReady=await refresh.load();refreshLoading=false;
  if(!refreshReady||!alive||mine!==generation){busy=false;if(alive){tell('재수집 상태가 미확인이거나 수집 진행 중입니다. 상태 확인 후 근거를 다시 조회하세요.');controls();}return;}
  tell('현재 결과 근거를 확인하는 중입니다.');
  try{const raw=await request(path+'/outcome-status');if(!alive||mine!==generation)return;const v=validateOutcomeStatus(raw,tenderId,organizationId);organizationId??=v.organizationId;view=v;received=clock();remaining=v.candidate?Date.parse(v.candidate.expiresAt)-Date.parse(v.asOf)-Math.max(0,received-started):0;summary.replaceChildren();
   if(v.candidate&&remaining<=0){clearCandidateView();tell('조회한 근거 사용 시간이 지났습니다. 최신 조회가 필요합니다.');return;}
   summary.dataset.state=v.status;summary.append(node('h4',v.status==='READY'?(v.candidate.outcome==='WON'?'우리 회사 낙찰 근거 확인됨':'다른 회사 낙찰 · 우리 회사 패찰 근거 확인됨'):'현재 확정할 수 없는 근거'),node('p',`조회 기준: ${v.asOf} · 업무 버전 ${v.workflowVersion}`));
   if(v.candidate){const c=v.candidate;summary.append(node('p',`공고 ${c.noticeNo}-${c.noticeOrd} · 분류 ${c.bidClsfcNo} · 재입찰 ${c.rbidNo}`),node('p',`수집 시각: ${c.observedAt}`),node('p',`근거 사용 만료: ${c.expiresAt}`),node('p','내부 승인한 회사 식별정보와 최종 낙찰 원천을 대조한 결과입니다. 법적 회사 인증이나 발주기관의 계약 확정을 대신하지 않습니다.'));submit.textContent=c.outcome==='WON'?'근거 연결 낙찰 기록':'근거 연결 패찰 기록';}
   ready=v.status==='READY';tell(ready?'원문 범위와 결과를 확인한 뒤 사유를 남기세요. 저장 시 서버가 다시 검증합니다.':reasons[v.reason]);
   if(ready){timer=setTimeout(()=>{if(alive&&mine===generation){clearCandidateView();tell('조회한 근거 사용 시간이 지났습니다. 최신 조회가 필요합니다.');controls();}},remaining);timer.unref?.();}
  }catch(e){if(alive&&mine===generation)tell(e.status===403?'검토자 또는 관리자만 결과 근거를 대조할 수 있습니다.':'최신 근거를 확인할 수 없습니다. 입력을 보존하고 확정을 잠갔습니다.');}
  finally{busy=false;if(alive)controls();}
 }
 async function save(command){
  if(!alive||busy||!refresh.canLeave())return;busy=true;controls();tell('결과 기록을 저장하는 중입니다.');
  try{if(command)await writer.send(path+'/commands',command,{organizationId,tenderId});else await writer.retry();if(!alive)return;dirty=false;reason.value='';ack.checked=false;ready=false;busy=false;await onSaved();if(alive)await load();}
  catch(e){if(!alive)return;if([401,403,409].includes(e.status))clearCandidateView();tell(writer.hasPending()?'저장 여부 미확인 · 동일 요청 재시도로 확인하세요.':e.status===409?'근거 또는 업무가 변경됐습니다. 사유를 보존했습니다. 최신 조회 후 다시 대조하세요.':e.status===403?'현재 저장 권한이 없습니다. 사유를 보존했습니다.':'결과를 기록하지 못했습니다. 입력과 근거를 확인하세요.');}
  finally{busy=false;if(alive)controls();}
 }
 form.addEventListener('input',()=>{dirty=true;});form.addEventListener('change',()=>{dirty=true;});
form.addEventListener('submit',e=>{e.preventDefault();if(busy||writer.hasPending())return;if(!fresh()){clearCandidateView();tell('유효한 최신 근거를 먼저 조회하세요.');controls();return;}if(!ack.checked||!reason.value.trim()||reason.value.trim().length>2000){tell('직접 대조 확인과 결과 사유가 필요합니다.');return;}if(!beforeSave())return;const c=view.candidate;if(!window.confirm(`${c.outcome==='WON'?'낙찰':'패찰'} 결과를 원천 근거에 연결해 내부 기록으로 저장할까요?`))return;save({type:c.outcome==='WON'?'CONFIRM_WIN':'CONFIRM_LOSS',expectedVersion:view.workflowVersion,payload:{awardId:c.awardId,reason:reason.value.trim()}});});
 window.addEventListener('beforeunload',e=>{if(dirty||writer.hasPending()||!refresh.canLeave()){e.preventDefault();e.returnValue='';}},{signal:controller.signal});load();
 return {element:root,canLeave:()=>!writer.hasPending()&&refresh.canLeave()&&(!dirty||window.confirm('작성 중인 결과 확인 사유를 버릴까요?')),invalidate,dispose(){if(!alive)return;alive=false;generation++;clearTimeout(timer);controller.abort();writer.clear();refresh.dispose();view=null;reason.value='';ack.checked=false;summary.replaceChildren();root.remove();}};
}
