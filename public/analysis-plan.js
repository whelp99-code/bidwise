const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const integer=(v,max=32768)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v,keys)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).sort().join(',')===[...keys].sort().join(',');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const fail=()=>{throw Error('ANALYSIS_PLAN_INVALID');};
const reasons=Object.freeze({INTERNAL_REVIEW_REQUIRED:'내부 검토 기록을 완료하거나 최신 원천에 맞게 다시 확인하세요.',SOURCE_EXPIRED:'원천 검토 기한이 만료됐습니다. 최신 문서를 다시 조회하세요.',SOURCE_INCOMPLETE:'미해결 구간·수정 보류·추출 누락을 확인하세요.',EXTRACTION_REVIEW_REQUIRED:'파서 경고 또는 OCR 필요 항목을 확인하세요.',SOURCE_UNSAFE:'민감정보 또는 외부 지시문이 탐지됐습니다. 원문·비식별 검토가 필요합니다.',EMPTY_SOURCE:'분석할 구간이 없습니다. 원천과 제외 범위를 확인하세요.'});
const keys=['schemaVersion','policyVersion','status','planHash','batchCount','coverage','validUntil','blockers','analysisReady','publicationAllowed','externalAITransfer','executionAllowed','authorizationStatus','tenderId','documentIds','sourceRevision','reviewVersions','observedAt','accessCheck','snapshotCheck','summaryHash'];

// This digest checks DTO consistency, not authenticity or permission to execute.
export async function verifyAnalysisPlan(response,{tender,documentIds},now=Date.now()){
 let r=response;const transport=['dataMode','authMode','workflowBackend','requestId'];
 if(response&&transport.some(k=>Object.hasOwn(response,k))){if(!exact(response,[...keys,...transport])||response.dataMode!=='LIVE'||response.authMode!=='SESSION'||response.workflowBackend!=='POSTGRESQL'||typeof response.requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(response.requestId))fail();const {dataMode,authMode,workflowBackend,requestId,...summary}=response;r=summary;}
 if(!exact(r,keys)||r.schemaVersion!==1||r.policyVersion!=='generative-batch-plan-v1'||r.tenderId!==tender.id||r.sourceRevision!==tender.source.revisionId||r.accessCheck!=='CURRENT_REVIEWER_OR_ADMIN'||r.snapshotCheck!=='LOCKED_LOCAL_READ'||r.authorizationStatus!=='NOT_CHECKED'||['analysisReady','publicationAllowed','externalAITransfer','executionAllowed'].some(k=>r[k]!==false)||!instant(r.observedAt)||Date.parse(r.observedAt)>now+60000||Date.parse(r.observedAt)<now-300000||!hash(r.summaryHash))fail();
 if(!Array.isArray(documentIds)||!documentIds.length||documentIds.length>11||!documentIds.every(hash)||new Set(documentIds).size!==documentIds.length||!Array.isArray(r.documentIds)||JSON.stringify(r.documentIds)!==JSON.stringify([...documentIds].sort())||!Array.isArray(r.reviewVersions)||r.reviewVersions.length!==documentIds.length)fail();
 for(const [i,v] of r.reviewVersions.entries())if(!exact(v,['documentId','version','scopeHash'])||v.documentId!==r.documentIds[i]||!integer(v.version,2147483647)||!hash(v.scopeHash))fail();
 if(!Array.isArray(r.blockers)||r.blockers.length>56)fail();const seen=new Set();
 for(const b of r.blockers){const id=JSON.stringify(b);if(!exact(b,['documentId','reason'])||b.documentId!==null&&!documentIds.includes(b.documentId)||!Object.hasOwn(reasons,b.reason)||seen.has(id))fail();seen.add(id);}
 if(r.status==='PLANNED'){
  const c=r.coverage;if(!hash(r.planHash)||!integer(r.batchCount)||r.batchCount<1||r.blockers.length||!instant(r.validUntil)||Date.parse(r.validUntil)<=now||!exact(c,['documentCount','sourceCount','sourceUtf8Bytes','withheldSpans','redactedSpans','unplannedSources'])||c.documentCount!==documentIds.length||!integer(c.sourceCount)||c.sourceCount<1||r.batchCount>c.sourceCount||r.batchCount<Math.ceil(c.sourceCount/128)||!integer(c.sourceUtf8Bytes,16*1024*1024)||c.sourceUtf8Bytes<c.sourceCount||c.sourceUtf8Bytes>r.batchCount*65536||!integer(c.withheldSpans,360448)||!integer(c.redactedSpans,360448)||c.unplannedSources!==0)fail();
 }else if(r.status!=='BLOCKED'||r.planHash!==null||r.coverage!==null||r.validUntil!==null||r.batchCount!==0||!r.blockers.length)fail();
 const {summaryHash,...body}=r,digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(stable(body))))),x=>x.toString(16).padStart(2,'0')).join('');if(digest!==summaryHash)fail();return r;
}

// Procurement reviewer: identify the NEXT source task, never imply model approval.
// Paper/ink/navy/teal/amber come from the existing dossier-style workbench.
// Focus: one status heading; quiet border, existing 14px type, 4px grid/16px pad.
export function mountAnalysisPlan({host,tender,documents,request,selectedDocumentIds=null,canChange=()=>true,beforeRead=()=>true}){
 const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
 const root=node('section');root.className='analysis-plan';root.setAttribute('aria-label','AI 분석 준비 상태');
 const heading=node('h4','AI 분석 준비 상태'),note=node('p','선택 문서의 저장된 내부 검토 상태를 확인합니다. 문서 전체의 완전성이나 외부 전송 승인을 뜻하지 않습니다.'),selection=node('fieldset'),status=node('p','문서를 선택한 뒤 준비 상태를 확인하세요.'),result=node('div'),load=node('button','선택 문서 준비 상태 확인');
 status.setAttribute('role','status');load.type='button';load.className='button secondary';selection.append(node('legend','분석 대상 문서'));
 const selected=new Set(documents.map(d=>d.documentId).filter(id=>selectedDocumentIds===null||selectedDocumentIds.includes(id))),checks=[];let disposed=false,locked=false,busy=false,generation=0,expiry=null;
 const disable=()=>{load.disabled=busy||locked||!selected.size;for(const check of checks)check.disabled=busy||locked;};
 function invalidate(message='선택 또는 검토 내용이 변경됐습니다. 준비 상태를 다시 확인하세요.') {generation++;clearTimeout(expiry);busy=false;result.replaceChildren();status.textContent=message;disable();}
 for(const [i,d] of documents.entries()){
  const label=node('label'),check=node('input');check.type='checkbox';check.checked=selected.has(d.documentId);label.append(check,node('span',`문서 ${d.index??i+1} · ${d.documentId.slice(0,12)}`));checks.push(check);selection.append(label);
  check.addEventListener('change',()=>{if(disposed||locked||busy)return;if(!canChange()){check.checked=selected.has(d.documentId);return;}if(check.checked)selected.add(d.documentId);else selected.delete(d.documentId);invalidate();});
 }
 function lock(message){locked=true;invalidate(message);}
 async function refresh(){
  if(disposed||locked||busy||!selected.size||!canChange()||!beforeRead())return;invalidate();busy=true;disable();status.textContent='현재 권한과 문서별 저장본을 확인하는 중입니다.';const mine=generation,documentIds=[...selected].sort();
  try{const r=await request(`/api/v1/tenders/${encodeURIComponent(tender.id)}/analysis-plan?${documentIds.map(id=>'documentId='+id).join('&')}`);if(disposed||locked||mine!==generation)return;await verifyAnalysisPlan(r,{tender,documentIds});if(disposed||locked||mine!==generation)return;
   status.textContent=r.status==='PLANNED'?'입력 분할 준비됨 · AI 실행은 잠겨 있습니다.':'선행 검토 필요 · AI 분석을 시작할 수 없습니다.';
   if(r.status==='PLANNED'){const c=r.coverage,counts=node('p',`선택 ${c.documentCount}문서 · ${c.sourceCount}구간 · 예정 ${r.batchCount}회 호출`);counts.className='analysis-plan-counts';result.append(counts,node('p',`저장본 비식별 ${c.redactedSpans}구간 · 제외 ${c.withheldSpans}구간`),node('p','호출 수는 입력 분할 기준입니다. 실제 토큰·비용·모델 허용량은 아직 검증되지 않았습니다.'));}
   else{const list=node('ul');for(const b of r.blockers){const index=documents.findIndex(d=>d.documentId===b.documentId),label=b.documentId===null?'선택 문서 전체':`문서 ${documents[index].index??index+1}`;list.append(node('li',`${label}: ${reasons[b.reason]}`));}result.append(list);}
   const time=node('p',`조회 시각 ${new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'medium'}).format(new Date(r.observedAt))} (한국 시각) · 실행 전 다시 검증`);time.className='subtle';result.append(time,node('p','외부 AI 전송 없음 · 분석 결과 없음 · 전송 승인·예산 확인 별도'));
   expiry=setTimeout(()=>{if(!disposed&&mine===generation)invalidate('조회 결과의 표시 기한이 지났습니다. 최신 준비 상태를 다시 확인하세요.');},Math.max(1,Math.min(60000,r.validUntil?Date.parse(r.validUntil)-Date.now():60000)));expiry.unref?.();
  }catch(e){if(disposed||mine!==generation)return;result.replaceChildren();if([401,403,409].includes(e.status)||e.message==='ANALYSIS_PLAN_INVALID')lock(e.status===403?'Reviewer/Admin 권한이 필요합니다.':e.status===401?'로그인이 만료됐습니다. 다시 로그인하세요.':'원천 또는 준비 상태가 변경됐습니다. 공고 상세를 다시 여세요.');else status.textContent='준비 상태를 확인하지 못했습니다. 잠시 후 다시 조회하세요.';
  }finally{if(!disposed&&mine===generation){busy=false;disable();}}
 }
 load.addEventListener('click',refresh);root.append(heading,note,selection,load,status,result);host.append(root);disable();
 return {refresh,invalidate,selectedDocumentIds:()=>[...selected],dispose(){disposed=true;generation++;clearTimeout(expiry);selected.clear();result.replaceChildren();selection.replaceChildren();root.remove();}};
}
