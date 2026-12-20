const labels={TENDER_SUMMARY:'공고 요약 근거',ELIGIBILITY_CANDIDATES:'참여 조건 후보',SUBMISSION_DOCUMENTS:'제출 서류',SCHEDULE_EXTRACTION:'일정',RISK_EXTRACTION:'리스크'};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\u0000-\u001f\u007f]/.test(v);
const instant=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const fail=()=>{throw Error('ANALYSIS_RESPONSE_INVALID');};
export function validateGroundedResponse(v,target){
 if(!object(v)||v.schemaVersion!==1||v.tenderId!==target.tenderId||!id(v.revisionId)||!hash(v.payloadHash)||!instant(v.asOf))fail();
 if(v.revisionId!==target.revisionId||v.payloadHash!==target.payloadHash)throw Error('ANALYSIS_SOURCE_CHANGED');
 if(!['DRAFT','CONFLICT','REVIEW_REQUIRED'].includes(v.status)||v.method!=='EXTRACTIVE_BASELINE'||v.providerState!=='NOT_CONFIGURED'||v.promptVersion!=='grounded-procurement-v1'||v.modelVersion!==null||v.externalTransfer!==false||v.toolUse!==false||v.coverage?.documents!=='NOT_INGESTED'||!['excluded','limited'].every(k=>Number.isSafeInteger(v.coverage[k])&&v.coverage[k]>=0)||!['regions','licenses'].every(k=>['NOT_COLLECTED','READY','EMPTY_UNVERIFIED','RUNNING','FAILED','INTERRUPTED'].includes(v.coverage.supplements?.[k]))||!Array.isArray(v.sources)||v.sources.length>64||!Array.isArray(v.analyses)||v.analyses.length!==5)fail();
 const sources=new Map();
 for(const s of v.sources){if(!object(s)||!hash(s.id)||sources.has(s.id)||!['OFFICIAL_FIELD','SUPPLEMENT_FIELD'].includes(s.kind)||!id(s.recordId)||!id(s.path)||typeof s.text!=='string'||!s.text||s.text.length>4000||!hash(s.quoteHash))fail();sources.set(s.id,s);}
 if(new TextEncoder().encode(v.sources.map(s=>s.text).join('')).length>65536||v.status==='DRAFT'&&(v.coverage.excluded>0||v.coverage.limited>0))fail();
 const seen=new Set();
 for(const a of v.analyses){
  if(!object(a)||!Object.hasOwn(labels,a.analysisType)||seen.has(a.analysisType)||!Array.isArray(a.items)||!a.items.length||a.items.length>64)fail();seen.add(a.analysisType);
  for(const item of a.items){
   if(item?.status==='UNKNOWN'){if(item.value!==null||item.reason!=='NO_VERIFIED_SOURCE'||!Array.isArray(item.citations)||item.citations.length)fail();continue;}
   if(item?.status!=='DRAFT'||typeof item.value!=='string'||!item.value||item.value.length>4000||!Array.isArray(item.citations)||!item.citations.length||item.citations.length>4)fail();
   for(const c of item.citations){const s=sources.get(c?.sourceId);if(!s||c.start!==0||c.end!==s.text.length||item.value!==s.text||c.quoteHash!==s.quoteHash)fail();}
  }
 }
 return v;
}
export async function verifyGroundedResponse(v,target){
 validateGroundedResponse(v,target);
 const digest=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),b=>b.toString(16).padStart(2,'0')).join('');
 for(const s of v.sources)if(await digest(s.text)!==s.quoteHash||await digest(JSON.stringify([v.revisionId,s.kind,s.recordId,s.path,s.text]))!==s.id)fail();
 return v;
}
const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
export function mountGroundedAnalysis({host,tender,request}){
 const target={tenderId:tender.id,revisionId:tender.source.revisionId,payloadHash:tender.official.revisionHash};
 let disposed=false,busy=false,generation=0,locked=false;
 const root=node('section');root.id='grounded-analysis';root.className='drawer-section';root.append(node('h3','분석 근거 · 원천 필드 정리'));
 root.append(node('p','생성형 AI는 아직 연결되지 않았습니다. 아래는 검증된 공개 필드의 발췌이며, PDF/HWP 원문·회사 참여 가능성·서류 완전성을 확인한 결과가 아닙니다. 첨부문서 근거는 Reviewer/Admin 전용 문서 검토 패널에서 별도로 조회합니다.'));
 const button=node('button','분석 근거 불러오기');button.type='button';button.className='button secondary';
 const state=node('p','원천 근거를 조회하면 다섯 분석 항목의 현재 확인 범위를 볼 수 있습니다.');state.setAttribute('role','status');state.setAttribute('aria-live','polite');
 const body=node('div');root.append(button,state,body);host.append(root);
 function invalidate(){generation++;locked=true;busy=false;body.replaceChildren();button.disabled=true;state.textContent='공고 원천이 변경되었습니다. 편집 내용을 확인하고 상세를 다시 열어 주세요.';}
 async function load(){
  if(disposed||busy||locked)return;busy=true;button.disabled=true;body.replaceChildren();state.textContent='검증된 원천 근거를 조회하는 중입니다.';const mine=++generation;
  try{
   const v=await request(`/api/v1/tenders/${encodeURIComponent(target.tenderId)}/analysis`);if(disposed||mine!==generation)return;await verifyGroundedResponse(v,target);if(disposed||mine!==generation)return;
   const sources=new Map(v.sources.map(s=>[s.id,s]));
   state.textContent=`${v.status==='CONFLICT'?'원천 충돌 · 판단에 사용 금지':v.status==='REVIEW_REQUIRED'?'제외된 입력 있음 · 추가 검토 필요':'미승인 발췌 초안'} · 외부 전송 없음 · 이 발췌에는 원본문서 미포함 · 제외 ${v.coverage.excluded}개 · 한도 초과 ${v.coverage.limited}개`;
   body.append(node('p',`원천 revision: ${v.revisionId}`));
   for(const a of v.analyses){const section=node('section');section.append(node('h4',labels[a.analysisType]));
    for(const item of a.items){if(item.status==='UNKNOWN'){section.append(node('p','미확인 · 검증된 원천 근거가 없습니다. 조건이나 서류가 없다는 뜻은 아닙니다.'));continue;}
     section.append(node('p',item.value));
     for(const c of item.citations){const s=sources.get(c.sourceId),details=node('details');details.append(node('summary',`근거: ${s.path}`),node('blockquote',s.text.slice(c.start,c.end)),node('small',`정규화된 공개 필드 · ${s.recordId} · 범위 ${c.start}–${c.end} (UTF-16) · SHA-256 ${c.quoteHash}`));section.append(details);}
    }body.append(section);
   }
   button.textContent='분석 근거 새로고침';
  }catch(error){if(disposed||mine!==generation)return;
   if(error.message==='ANALYSIS_SOURCE_CHANGED'){invalidate();return;}
   body.replaceChildren();locked=error.status===401||error.status===403||error.message==='ANALYSIS_RESPONSE_INVALID';state.textContent=locked?'분석 근거의 응답 또는 조회 권한을 확인할 수 없습니다. 상세를 다시 열어 주세요.':'분석 근거 조회에 실패했습니다. 원천 정보와 규칙 판단은 그대로 사용할 수 있습니다. 다시 시도해 주세요.';
   button.textContent='분석 근거 조회 재시도';
  }finally{if(!disposed&&mine===generation){busy=false;button.disabled=locked;}}
 }
 button.addEventListener('click',load);
 return {refresh:load,updateTender(v){if(!disposed&&(v.id!==target.tenderId||v.source?.revisionId!==target.revisionId||v.official?.revisionHash!==target.payloadHash))invalidate();},dispose(){disposed=true;generation++;root.remove();}};
}
