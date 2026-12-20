const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).sort().join(',')===[...keys].sort().join(',');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v))),x=>x.toString(16).padStart(2,'0')).join('');
const fail=()=>{throw Error('GENERATIVE_REVIEW_INVALID');};
const int=(v,min=0,max=2147483647)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const text=(v,max=2000)=>typeof v==='string'&&v.length>0&&v.length<=max&&v.isWellFormed();
const nano=v=>typeof v==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(v);
const labels=Object.freeze({DRAFT_STORED:'초안 저장됨',RESULT_MISSING:'사용량 정산됨 · 결과 저장 확인 필요',NOT_SENT:'전송되지 않음',FAILED_SETTLED:'생성 실패 · 사용량 정산됨',RECONCILIATION_REQUIRED:'전송·과금 대사 필요',RESERVED_OUTCOME_UNKNOWN:'비용 예약됨 · 실행 결과 미확인'});
const types=Object.freeze({TENDER_SUMMARY:'공고 요약',ELIGIBILITY_CANDIDATES:'참여 조건 후보',SUBMISSION_DOCUMENTS:'제출 서류 후보',SCHEDULE_EXTRACTION:'일정 후보',RISK_EXTRACTION:'리스크 후보'});
const reasons=Object.freeze({NO_VERIFIED_SOURCE:'검증된 근거 없음',INSUFFICIENT_CONTEXT:'문맥 부족',CONFLICTING_SOURCES:'근거 간 충돌'});
const common=['schemaVersion','kind','tenderId','sourceRevision','payloadHash','observedAt','executionUI','summaryHash'];
const listKeys=[...common,'items','nextCursor'];
const draftKeys=[...common,'displayExpiresAt','jobRequestId','resultHash','generatedAt','storedAt','modelVersion','promptVersion','status','sourceCurrentness','semanticValidation','publicationAllowed','analysisReady','analyses'];
// Digest verifies consistency, not authenticity. Authorization is server-side.
export async function verifyGenerativeReview(response,{tender,jobRequestId=null},now=Date.now()){
 const keys=jobRequestId===null?listKeys:draftKeys,transport=['dataMode','authMode','workflowBackend','requestId'];let r=response;
 if(response&&transport.some(k=>Object.hasOwn(response,k))){if(!exact(response,[...keys,...transport])||response.dataMode!=='LIVE'||response.authMode!=='SESSION'||response.workflowBackend!=='POSTGRESQL'||!uuid(response.requestId))fail();const {dataMode,authMode,workflowBackend,requestId,...body}=response;r=body;}
 if(!exact(r,keys)||r.schemaVersion!==1||r.executionUI!=='READ_ONLY'||r.tenderId!==tender.id||r.sourceRevision!==tender.source?.revisionId||!hash(r.payloadHash)||tender.official?.revisionHash&&r.payloadHash!==tender.official.revisionHash||!instant(r.observedAt)||Date.parse(r.observedAt)>now+60000||Date.parse(r.observedAt)<now-60000||!hash(r.summaryHash))fail();
 if(jobRequestId===null){
  if(r.kind!=='JOB_LIST'||!Array.isArray(r.items)||r.items.length>50||r.nextCursor!==null&&!uuid(r.nextCursor))fail();const ids=[];
  for(const j of r.items){if(!exact(j,['jobRequestId','createdAt','validUntil','status','chargeStatus','reservedNano','chargedNano','currency','sourceRevision','sourceMatchesTender','resultAvailable','sourceCurrentness','canRetry'])||!uuid(j.jobRequestId)||!instant(j.createdAt)||!instant(j.validUntil)||!Object.hasOwn(labels,j.status)||!['UNKNOWN','NOT_SENT','USAGE_REPORTED'].includes(j.chargeStatus)||!nano(j.reservedNano)||j.chargedNano!==null&&!nano(j.chargedNano)||j.currency!=='USD_NANO'||!hash(j.sourceRevision)||typeof j.sourceMatchesTender!=='boolean'||typeof j.resultAvailable!=='boolean'||j.sourceCurrentness!=='NOT_CHECKED'||j.canRetry!==false||j.resultAvailable!==(j.status==='DRAFT_STORED')||j.sourceMatchesTender&&j.sourceRevision!==r.sourceRevision)fail();ids.push(j.jobRequestId);}
  if(new Set(ids).size!==ids.length||JSON.stringify(ids)!==JSON.stringify([...ids].sort())||r.nextCursor!==null&&r.nextCursor!==ids.at(-1))fail();
 }else{
  if(r.kind!=='DRAFT'||r.jobRequestId!==jobRequestId||!uuid(jobRequestId)||!hash(r.resultHash)||!instant(r.generatedAt)||!instant(r.storedAt)||!instant(r.displayExpiresAt)||Date.parse(r.displayExpiresAt)<=now||Date.parse(r.displayExpiresAt)>Date.parse(r.observedAt)+60000||!text(r.modelVersion,120)||r.promptVersion!=='procurement-generative-v1'||r.status!=='REVIEW_REQUIRED'||r.sourceCurrentness!=='CURRENT_AT_READ'||r.semanticValidation!=='NOT_RUN'||r.publicationAllowed!==false||r.analysisReady!==false||!Array.isArray(r.analyses)||r.analyses.length!==5)fail();
  const seen=new Set();for(const a of r.analyses){if(!exact(a,['analysisType','items'])||!Object.hasOwn(types,a.analysisType)||seen.has(a.analysisType)||!Array.isArray(a.items)||!a.items.length||a.items.length>16)fail();seen.add(a.analysisType);
   for(const i of a.items){if(!exact(i,['status','value','confidence','reason','citations'])||!Array.isArray(i.citations)||i.citations.length>4)fail();
    if(i.status==='UNKNOWN'){if(i.value!==null||i.confidence!=='UNKNOWN'||!Object.hasOwn(reasons,i.reason)||i.citations.length)fail();}
    else if(i.status!=='DRAFT'||!text(i.value)||!['HIGH','MEDIUM','LOW'].includes(i.confidence)||i.reason!==null||!i.citations.length)fail();
    for(const c of i.citations){if(!exact(c,['sourceId','start','end','quote','quoteHash','offsetUnit','documentId','reviewVersion','kind','segmentId','originalStart','originalEnd'])||![c.sourceId,c.quoteHash,c.documentId,c.segmentId].every(hash)||!int(c.reviewVersion,1)||!int(c.start,0,2000)||!int(c.end,c.start+1,2000)||!text(c.quote)||c.quote.length!==c.end-c.start||c.offsetUnit!=='UTF16'||!['ORIGINAL','REDACTED'].includes(c.kind))fail();
     if(c.kind==='ORIGINAL'?(!int(c.originalStart)||!int(c.originalEnd,c.originalStart+1)||c.originalEnd-c.originalStart!==c.quote.length):(c.originalStart!==null||c.originalEnd!==null))fail();if(await digest(c.quote)!==c.quoteHash)fail();
    }
   }
  }
 }
 const {summaryHash,...body}=r;if(await digest(JSON.stringify(stable(body)))!==summaryHash)fail();return r;
}
const node=(tag,value)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=value;return n;};
const time=v=>new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'medium'}).format(new Date(v));
export function mountGenerativeReview({host,tender,request}){
 const root=node('section');root.id='generative-review';root.className='drawer-section';root.setAttribute('aria-labelledby','generative-review-title');
 const h=node('h3','검토가 필요한 생성 초안');h.id='generative-review-title';const note=node('p','조회 전용 · 생성 실행은 아직 이 화면에 연결되지 않았습니다.');note.className='generative-review-note';
 const status=node('p','작업 이력을 조회해 저장된 초안과 전송·정산 상태를 확인하세요.');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 const actions=node('div');actions.className='control-row';const refreshButton=node('button','작업 이력 조회'),next=node('button','다음 이력');for(const b of [refreshButton,next]){b.type='button';b.className='button secondary';}actions.append(refreshButton,next);
 const history=node('div'),detail=node('div');history.className='generative-job-list';detail.className='generative-draft';root.append(h,note,actions,status,history,detail);host.append(root);
 let disposed=false,busy=false,locked=false,generation=0,cursor=null,expiry=null;
 const disable=()=>{for(const b of root.querySelectorAll('button'))b.disabled=busy||locked;next.disabled=busy||locked||cursor===null;};
 const clear=()=>{generation++;clearTimeout(expiry);detail.replaceChildren();};
 const invalidate=message=>{clear();busy=false;cursor=null;history.replaceChildren();status.textContent=message;disable();};
 const expire=(at,mine)=>{clearTimeout(expiry);expiry=setTimeout(()=>{if(!disposed&&mine===generation)invalidate('표시 기한이 지났습니다. 작업 이력을 다시 조회하세요.');},Math.max(1,at-Date.now()));expiry.unref?.();};
 function error(e){detail.replaceChildren();history.replaceChildren();cursor=null;if([401,403,409].includes(e.status)||e.message==='GENERATIVE_REVIEW_INVALID')locked=true;
  status.textContent=e.status===401?'로그인이 만료됐습니다. 다시 로그인하세요.':e.status===403?'Reviewer/Admin 권한이 필요합니다.':e.status===409?'원천 또는 검토 기록이 변경되어 인용을 표시할 수 없습니다. 공고 상세를 다시 여세요.':e.status===404?'저장된 결과를 찾을 수 없습니다. 작업 이력과 정산 기록을 확인하세요.':e.message==='GENERATIVE_REVIEW_INVALID'?'조회 응답을 검증하지 못했습니다. 공고 상세를 다시 여세요.':'저장소를 확인하지 못했습니다. 잠시 후 다시 조회하세요.';
 }
 async function openJob(jobRequestId){if(disposed||busy||locked)return;clear();busy=true;disable();status.textContent='현재 권한·원천·비식별 검토와 인용을 확인하는 중입니다.';const mine=generation;
  try{const response=await request(`/api/v1/tenders/${encodeURIComponent(tender.id)}/generated-jobs/${jobRequestId}`);if(disposed||mine!==generation)return;const r=await verifyGenerativeReview(response,{tender,jobRequestId});if(disposed||mine!==generation)return;if(Date.parse(r.displayExpiresAt)<=Date.now())fail();
   status.textContent='초안 확인됨 · 사람의 의미 검토와 참여 판단이 필요합니다.';
   const warning=node('p','인용 일치 확인은 내용의 정답·참여 자격·제출 승인과 다릅니다. AI 확신도는 보정되지 않은 추정이며 승인에 사용하지 마세요.');warning.className='generative-review-note';detail.append(warning,node('p',`원천·권한 확인: ${time(r.observedAt)} (한국 시각) · 표시 기한 1분 이내`));
   for(const a of r.analyses){const section=node('section');section.append(node('h4',types[a.analysisType]));for(const i of a.items){if(i.status==='UNKNOWN'){const p=node('p',`미확인 — ${reasons[i.reason]}. 조건이 없다는 뜻은 아닙니다.`);p.className='subtle';section.append(p);continue;}
     section.append(node('p',i.value));for(const c of i.citations){const evidence=node('details'),label=node('summary',`인용 근거 · 문서 ${c.documentId.slice(0,12)} · 검토 v${c.reviewVersion}`);evidence.append(label,node('blockquote',c.quote),node('small',c.kind==='REDACTED'?'비식별된 입력의 인용입니다. 원문 위치로 직접 환산하지 않습니다.':`원문 구간 ${c.segmentId.slice(0,12)} · UTF-16 ${c.originalStart}–${c.originalEnd} (끝 제외)`),node('small',`입력 구간 ${c.sourceId} · UTF-16 ${c.start}–${c.end} (끝 제외)`),node('small',`인용 해시 ${c.quoteHash}`));section.append(evidence);}}
    detail.append(section);
   }
   const trace=node('details');trace.append(node('summary','요청·결과 추적 정보'),node('small',`작업 ${r.jobRequestId}`),node('small',`공고 버전 ${r.sourceRevision}`),node('small',`결과 해시 ${r.resultHash}`),node('small',`모델 ${r.modelVersion} · 프롬프트 ${r.promptVersion}`),node('small',`생성 ${time(r.generatedAt)} · 저장 ${time(r.storedAt)} (한국 시각)`));detail.append(trace);expire(Date.parse(r.displayExpiresAt),mine);
  }catch(e){if(!disposed&&mine===generation)error(e);}finally{if(!disposed&&mine===generation){busy=false;disable();}}
 }
 async function refresh(afterRequestId=null){if(disposed||busy||locked)return;invalidate('작업 이력을 확인하는 중입니다.');busy=true;disable();const mine=generation;
  try{const response=await request(`/api/v1/tenders/${encodeURIComponent(tender.id)}/generated-jobs${afterRequestId?'?afterRequestId='+encodeURIComponent(afterRequestId):''}`);if(disposed||mine!==generation)return;const r=await verifyGenerativeReview(response,{tender});if(disposed||mine!==generation)return;cursor=r.nextCursor;
   status.textContent=r.items.length?`이 페이지 ${r.items.length}건 · 예약은 실행 중이라는 뜻이 아닙니다. 결과를 열면 원천을 다시 검증합니다.`:'저장된 생성 작업이 없습니다. 공식 공고의 근거 분석과 문서 검토는 별도로 이용할 수 있습니다.';
   for(const j of r.items){const item=node('article');item.append(node('h4',labels[j.status]),node('p',`${time(j.createdAt)} (한국 시각)`),node('small',`예약 ${j.reservedNano} / 사용량 정산 ${j.chargedNano??'미확인'} USD_NANO · 청구서 확정 금액 아님`),node('small',`작업 ${j.jobRequestId}`));if(!j.sourceMatchesTender)item.append(node('p','현재 공고 버전과 다릅니다. 과거 결과의 인용은 열 수 없습니다.'));
    if(j.resultAvailable&&j.sourceMatchesTender){const b=node('button','초안·인용 확인');b.type='button';b.className='button secondary';b.addEventListener('click',()=>openJob(j.jobRequestId));item.append(b);}else item.append(node('p','자동 재전송하지 않습니다. 저장 결과와 전송·과금 기록을 먼저 확인하세요.'));history.append(item);
   }expire(Date.now()+60000,mine);
  }catch(e){if(!disposed&&mine===generation)error(e);}finally{if(!disposed&&mine===generation){busy=false;disable();}}
 }
 refreshButton.addEventListener('click',()=>refresh());next.addEventListener('click',()=>refresh(cursor));disable();
 return {refresh,openJob,updateTender(value){if(disposed)return;tender=value;invalidate('공고 내용이 갱신됐습니다. 작업 이력을 다시 조회하세요.');},dispose(){disposed=true;clear();history.replaceChildren();root.remove();}};
}
