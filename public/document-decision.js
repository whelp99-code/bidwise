const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const digest=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(stable(v))))),x=>x.toString(16).padStart(2,'0')).join('');
export async function verifyDocumentDecisionResponse(r,{tender,documentId,reviewScope}){
 const bad=()=>{throw Error('INVALID');},flags=x=>x?.publicationAllowed===false&&x.analysisReady===false&&x.externalAITransfer===false;
 if(!flags(r)||r.tenderId!==tender.id||r.documentId!==documentId||r.revisionId!==tender.source.revisionId||JSON.stringify(stable(r.scope))!==JSON.stringify(stable(reviewScope))||!hash(r.scopeHash)||await digest(r.scope)!==r.scopeHash||!Number.isInteger(r.version)||r.version<0||!['CURRENT','STALE','NOT_REVIEWED'].includes(r.validity)||!Array.isArray(r.history)||r.history.length>20||typeof r.historyHasMore!=='boolean')bad();
 for(let i=0;i<r.history.length;i++){const x=r.history[i];if(!flags(x)||x.version!==r.version-i||!['Reviewer','Admin'].includes(x.actorRole)||!Number.isFinite(Date.parse(x.recordedAt))||!hash(x.scopeHash)||await digest(x.scope)!==x.scopeHash||x.scope?.tenderId!==tender.id||x.scope?.documentId!==documentId||x.scopeOnly!==true||typeof x.reviewedAllCandidates!=='boolean'||(x.decision==='APPROVE_INTERNAL'?x.reasonCode!=='REVIEWED_SCOPE'||!x.reviewedAllCandidates:x.decision!=='REJECT'||!['PII_RISK','INACCURATE','INSUFFICIENT','MANUAL_REVIEW_REQUIRED'].includes(x.reasonCode)))bad();}
 if((r.version===0)!==(r.history.length===0))bad();const current=r.history[0]?.scopeHash===r.scopeHash?r.history[0]:null;
 if(JSON.stringify(stable(r.current))!==JSON.stringify(stable(current))||r.validity!==(current?'CURRENT':r.version?'STALE':'NOT_REVIEWED'))bad();return r;
}
export function mountDocumentDecision({host,tender,documentId,reviewScope,reviewedCount,request,csrf}){
 const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
 const root=node('section');root.className='document-decision';root.append(node('h4','표시 후보 묶음 검토 기록'),node('p','이 기록은 선별 후보에만 적용됩니다. 원문 전체·참여·공개·외부 AI 전송 승인이 아닙니다.'));
 const status=node('p');status.setAttribute('role','status');const detail=node('div'),controls=node('div');root.append(status,detail,controls);host.append(root);
 let disposed=false,busy=false,model=null,retry=null,generation=0;
 const uri=`/api/v1/tenders/${encodeURIComponent(tender.id)}/document-decisions?documentId=${documentId}`;
 const flags=r=>r?.publicationAllowed===false&&r.analysisReady===false&&r.externalAITransfer===false;
 const button=(label,fn)=>{const b=node('button',label);b.type='button';b.className='button secondary';b.addEventListener('click',fn);return b;};
 function render(){controls.replaceChildren();detail.replaceChildren();if(!model)return;
  detail.append(node('p',`저장 버전 ${model.version} · ${model.validity==='STALE'?'이전 문서/정책 판단은 만료':model.current?.decision==='APPROVE_INTERNAL'?'표시 후보 내부 검토 승인':model.current?.decision==='REJECT'?'표시 후보 검토 거부':'미검토'}`));
  detail.append(node('p',`현재 확인 ${reviewedCount}/${reviewScope.candidateCount}줄 · 제외 ${reviewScope.excludedLines}줄 · 한도 ${reviewScope.limitedLines}줄`));
  for(const r of model.history)detail.append(node('p',`v${r.version} · ${r.decision==='APPROVE_INTERNAL'?'후보 승인':'후보 거부'} · ${r.reasonCode} · ${r.actorRole} · ${r.recordedAt}`));
  if(model.historyHasMore)detail.append(node('p','최근 20개 기록만 표시합니다.'));
  const label=node('label'),check=node('input');check.type='checkbox';label.append(check,document.createTextNode(' 위 후보 범위만 판단하며 전체 문서/참여/외부 전송 승인이 아님을 확인합니다.'));controls.append(label);
  const approve=button('표시 후보 내부 검토 승인',()=>submit('APPROVE_INTERNAL','REVIEWED_SCOPE'));approve.disabled=true;
  const reasons=node('select');reasons.setAttribute('aria-label','후보 거부 사유');for(const [value,text] of [['PII_RISK','개인정보 위험'],['INACCURATE','내용 부정확'],['INSUFFICIENT','근거 부족'],['MANUAL_REVIEW_REQUIRED','추가 수동 검토 필요']]){const o=node('option',text);o.value=value;reasons.append(o);}
  const reject=button('표시 후보 검토 거부',()=>submit('REJECT',reasons.value));reject.disabled=true;
  check.addEventListener('change',()=>{approve.disabled=busy||!check.checked||reviewedCount!==reviewScope.candidateCount||reviewedCount===0;reject.disabled=busy||!check.checked;});controls.append(approve,reasons,reject);
 }
 async function refresh(){if(disposed||busy||retry)return;busy=true;const mine=++generation;controls.replaceChildren();status.textContent='검토 이력을 확인하는 중입니다.';
  try{const r=await request(uri);if(disposed||mine!==generation)return;
   await verifyDocumentDecisionResponse(r,{tender,documentId,reviewScope});if(disposed||mine!==generation)return;
   model=r;retry=null;status.textContent='최신 문서와 연결된 후보 검토 이력입니다.';render();
  }catch{if(!disposed&&mine===generation){model=null;detail.replaceChildren();controls.replaceChildren(button('검토 이력 다시 조회',refresh));status.textContent='이력을 확인할 수 없습니다. 문서 변경 여부를 확인하고 다시 조회하세요.';}}
  finally{busy=false;}
 }
 async function submit(decision,reasonCode){if(disposed||busy||!model)return;
  retry??={requestId:crypto.randomUUID(),expectedVersion:model.version,scopeHash:model.scopeHash,decision,reasonCode,scopeOnly:true,reviewedAllCandidates:reviewedCount===reviewScope.candidateCount};
  busy=true;controls.replaceChildren();status.textContent='검토 결과를 저장하는 중입니다.';
  try{const r=await request(uri,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf()},body:JSON.stringify(retry)});if(disposed)return;
   if(!flags(r)||!flags(r.recorded)||r.recorded.requestId!==retry.requestId)throw Error('INVALID');retry=null;busy=false;await refresh();
  }catch(e){if(disposed)return;busy=false;status.textContent=e.status===409?'문서 또는 검토 버전이 변경됐습니다. 이력을 다시 확인하세요.':'저장 결과를 확정할 수 없습니다. 같은 요청으로 다시 확인하세요.';
   if([400,401,403,409].includes(e.status)){retry=null;model=null;controls.append(button('검토 이력 다시 조회',refresh));}
   else controls.append(button('동일 요청 저장 재확인',()=>submit(decision,reasonCode)));
  }finally{busy=false;}
 }
 return {refresh,canLeave(){if(busy||retry){status.textContent='저장 또는 조회 중이거나 저장 결과가 미확정입니다. 동일 요청으로 결과를 확인하세요.';return false;}return true;},dispose(){disposed=true;generation++;retry=null;root.remove();}};
}
