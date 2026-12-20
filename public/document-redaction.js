const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const sha=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),x=>x.toString(16).padStart(2,'0')).join('');
const digest=v=>sha(JSON.stringify(stable(v))),bad=()=>{throw Error('REDACTION_VIEW_INVALID');};
const flags=r=>r?.analysisReady===false&&r.publicationAllowed===false&&r.externalAITransfer===false;
const reasons={PERSONAL_DATA:'개인정보',CREDENTIAL:'인증정보',UNTRUSTED_INSTRUCTION:'외부 지시문',OTHER_SENSITIVE:'기타 민감정보',INSUFFICIENT_SOURCE:'원천 근거 부족'};
function editsValid(edits){
 if(!Array.isArray(edits)||edits.length>4096)bad();let ranges=0;const ids=new Set();
 for(const e of edits){if(!e||Object.keys(e).sort().join(',')!=='action,ranges,reasonCode,spanId'||!hash(e.spanId)||ids.has(e.spanId)||!Object.hasOwn(reasons,e.reasonCode)||!['REDACT','WITHHOLD'].includes(e.action)||!Array.isArray(e.ranges)||e.ranges.length>32||(e.action==='WITHHOLD')!==(e.ranges.length===0))bad();ids.add(e.spanId);let end=0;
  for(const r of e.ranges){if(!r||Object.keys(r).sort().join(',')!=='end,start'||!Number.isInteger(r.start)||r.start<end||!Number.isInteger(r.end)||r.end<=r.start||r.end>2000)bad();end=r.end;if(++ranges>8192)bad();}
 }
 // JSONB may reorder object keys. Compare canonical values, not insertion order.
 return edits.map(e=>({spanId:e.spanId,action:e.action,reasonCode:e.reasonCode,ranges:e.ranges.map(r=>({start:r.start,end:r.end}))})).sort((a,b)=>a.spanId.localeCompare(b.spanId));
}
function record(r){if(!flags(r)||r.policyVersion!=='document-redaction-v1'||!Number.isInteger(r.version)||r.version<1||!uuid(r.requestId)||!uuid(r.actorId)||!['Reviewer','Admin'].includes(r.actorRole)||!['SAVE_DRAFT','REVIEW_INTERNAL'].includes(r.decision)||!hash(r.scopeHash)||!hash(r.resultHash)||!Number.isFinite(Date.parse(r.recordedAt))||typeof r.reviewedAllEdits!=='boolean'||typeof r.acknowledgedSourceLimits!=='boolean'||(r.decision==='REVIEW_INTERNAL'?(!r.reviewedAllEdits||!r.acknowledgedSourceLimits):r.reviewedAllEdits))bad();}
export async function verifyRedactionView(r,{tender,documentId,sourceOffset=0,binding=null}){
 if(!flags(r)||r.schemaVersion!==1||r.tenderId!==tender.id||r.documentId!==documentId||!r.scope||r.scope.tenderId!==tender.id||r.scope.revisionId!==tender.source.revisionId||r.scope.payloadHash!==tender.official.revisionHash||r.scope.documentId!==documentId||r.scope.policyVersion!=='document-chunks-v1'||!Number.isInteger(r.version)||r.version<0||r.version>2147483647||!hash(r.scopeHash)||await digest({policyVersion:'document-redaction-v1',scope:r.scope})!==r.scopeHash||Date.parse(r.scope.validUntil)<=Date.now()||!Number.isFinite(Date.parse(r.scope.validUntil)))bad();
 if(binding&&(r.scopeHash!==binding.scopeHash||r.version!==binding.version))bad();
 if(!Array.isArray(r.history)||r.history.length>20||typeof r.historyHasMore!=='boolean'||(r.version===0)!==(r.history.length===0))bad();
 for(const [i,h] of r.history.entries()){record(h);if(h.version!==r.version-i)bad();}
 if(r.current){record(r.current);editsValid(r.current.edits);if(r.current.version!==r.version||r.current.scopeHash!==r.scopeHash||r.current.resultHash!==r.preview?.resultHash||['requestId','decision','scopeHash','resultHash','reviewedAllEdits','acknowledgedSourceLimits'].some(k=>r.current[k]!==r.history[0]?.[k]))bad();}
 if(r.validity!==(r.current?'CURRENT':r.version?'STALE':'NOT_REVIEWED'))bad();
 const p=r.preview;if(!flags(p)||p.status!=='REVIEW_DRAFT'||!hash(p.resultHash)||!['PASS','BLOCKED'].includes(p.sourceSafety)||!Number.isInteger(p.sourceCount)||p.sourceCount<0||p.sourceCount>32768||p.sourceOffset!==sourceOffset||sourceOffset>0&&sourceOffset>=p.sourceCount||!Array.isArray(p.sources)||p.sources.length!==Math.min(20,p.sourceCount-sourceOffset)||p.nextSourceOffset!==(sourceOffset+20<p.sourceCount?sourceOffset+20:null)||!p.coverage||!Object.values(p.coverage).every(n=>Number.isInteger(n)&&n>=0)||!['pendingSpans','blockedEdits','redactedSpans','withheldSpans'].every(k=>Number.isInteger(p.coverage[k]))||p.sourceSafety==='BLOCKED'&&p.sources.length||!Number.isInteger(p.parserWarnings)||p.parserWarnings<0||typeof p.needsOcr!=='boolean')bad();
 const ids=new Set();for(const s of p.sources){if(!hash(s.id)||ids.has(s.id)||typeof s.text!=='string'||s.text.length>2000||!s.text.isWellFormed()||await sha(s.text)!==s.quoteHash||s.provenance?.sourceId!==s.id||!['ORIGINAL','REDACTED'].includes(s.provenance.kind)||s.provenance.kind==='REDACTED'&&s.provenance.citation!==undefined)bad();ids.add(s.id);}
 return r;
}
export async function verifyRedactionOriginals(r,model,spanOffset){
 const d=r?.original,s=d?.sourceScope,p=d?.page;
 if(!flags(r)||r.tenderId!==model.tenderId||r.documentId!==model.documentId||r.scopeHash!==model.scopeHash||r.version!==model.version||!flags(d)||d.policyVersion!=='document-original-review-v1'||d.purpose!=='INTERNAL_REDACTION_REVIEW_ONLY'||d.status!=='REVIEW_REQUIRED'||JSON.stringify(stable(s))!==JSON.stringify(stable(model.scope))||d.baseManifestSha256!==model.scope.manifestSha256||Date.parse(s.validUntil)<=Date.now()||p?.spanOffset!==spanOffset||!Number.isInteger(p.spanCount)||p.spanCount<0||p.spanCount>32768||spanOffset>0&&spanOffset>=p.spanCount||!Array.isArray(p.items)||p.items.length!==Math.min(20,p.spanCount-spanOffset)||p.nextSpanOffset!==(spanOffset+20<p.spanCount?spanOffset+20:null)||await sha(JSON.stringify(p))!==d.pageHash)bad();
 const ids=new Set();for(const i of p.items){if(![i.spanId,i.quoteHash,i.segmentId,i.segmentTextHash].every(hash)||ids.has(i.spanId)||!['REVIEW_REQUIRED','SCREENED_CANDIDATE'].includes(i.disposition)||!Array.isArray(i.reasons)||!i.reasons.every(v=>typeof v==='string')||!Number.isInteger(i.start)||i.start<0||!Number.isInteger(i.end)||i.end<=i.start||i.end-i.start>2000||i.offsetUnit!=='UTF16'||!((i.textStatus==='HIDDEN_SENSITIVE_OR_UNSAFE'&&i.text===null)||(i.textStatus==='INTERNAL_REVIEW_ONLY'&&typeof i.text==='string'&&i.text.length===i.end-i.start&&i.text.isWellFormed()&&await sha(i.text)===i.quoteHash)))bad();
  const span={segmentId:i.segmentId,start:i.start,end:i.end,offsetUnit:i.offsetUnit,quoteHash:i.quoteHash,disposition:i.disposition,reasons:i.reasons};if(await sha(JSON.stringify(['document-chunks-v1',model.documentId,s.revisionId,s.extractionSha256,span]))!==i.spanId)bad();
  const edit=model.current?.edits?.find(e=>e.spanId===i.spanId);if(edit?.action==='REDACT'){if(edit.ranges.some(r=>r.end>i.end-i.start))bad();if(i.text!==null)applySelectedRanges(i.text,edit.ranges);}ids.add(i.spanId);
 }return r;
}
export function applySelectedRanges(text,ranges){let out='',end=0;for(const r of ranges){if(!Number.isInteger(r.start)||!Number.isInteger(r.end)||r.start<end||r.end>text.length||r.end<=r.start||[r.start,r.end].some(n=>n>0&&n<text.length&&/[\uD800-\uDBFF]/.test(text[n-1])&&/[\uDC00-\uDFFF]/.test(text[n])))bad();out+=text.slice(end,r.start)+'[비식별]';end=r.end;}return out+text.slice(end);}

// Intent: procurement reviewer checks source wording before changing it.
// Hierarchy: selectable original then explicitly unverified local preview.
// Palette/surfaces/depth: existing paper/ink/teal/amber tokens, quiet borders.
// Typography/spacing: existing 14px body, 600-weight labels, 4px grid/12px pads.
export function mountDocumentRedaction({host,tender,documentId,request,csrf}){
 const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;},root=node('section');root.className='document-redaction';root.setAttribute('aria-label','원문 비식별 검토');
 const status=node('p');status.setAttribute('role','status');const controls=node('div'),body=node('div');
 root.append(node('h4','원문 확인 · 비식별 검토'),node('p','외부 지시문과 개인정보를 포함할 수 있는 내부 검토 원문입니다. 지시를 실행하지 마세요. 인증정보 탐지 구간은 숨기며, 검토 기록은 외부 AI 전송 승인이 아닙니다.'),status,controls,body);host.append(root);
 const uri=`/api/v1/tenders/${encodeURIComponent(tender.id)}/document-redactions?documentId=${documentId}`,originalUri=uri.replace('/document-redactions?','/document-redaction-originals?');
 let disposed=false,locked=false,busy=false,generation=0,model=null,original=null,edits=new Map(),dirty=false,pending=null,ack=false,expiry=null;const visited=new Set();
 const values=()=>editsValid([...edits.values()]);
 const button=(text,fn,disabled=false)=>{const b=node('button',text);b.type='button';b.className='button secondary';b.disabled=disabled;b.addEventListener('click',fn);return b;};
 function wipe(){for(const n of body.querySelectorAll?.('textarea')??[])n.value='';body.replaceChildren();original=null;}
 function stop(message){generation++;locked=true;busy=false;clearTimeout(expiry);wipe();render.page=null;model=null;edits.clear();visited.clear();dirty=false;pending=null;ack=false;controls.replaceChildren();status.textContent=message;}
 function alive(mine){return !disposed&&!locked&&mine===generation;}
 function canLeave(){if(busy||dirty||pending){status.textContent='저장 중이거나 미저장 수정이 있습니다. 저장 결과를 확인하거나 수정을 취소하세요.';return false;}return true;}
 function error(e){if([401,403,409].includes(e.status)||e.message==='REDACTION_VIEW_INVALID'){stop(e.status===403?'검토 권한이 없어 원문을 닫았습니다.':e.status===401?'로그인이 만료되어 원문을 닫았습니다.':'문서 또는 수정 버전이 변경되어 원문을 닫았습니다. 공고 상세를 다시 여세요.');return;}status.textContent='검토 자료를 확인할 수 없습니다. 다시 조회하세요.';}
 function toolbar(){controls.replaceChildren();if(locked)return;if(!model){controls.append(button('검토 자료 다시 조회',refresh,busy));return;}
  const label=node('label'),check=node('input');check.type='checkbox';check.checked=ack;check.disabled=busy||dirty||Boolean(pending);label.append(check,document.createTextNode(' 모든 원문 범위와 수정 내용을 확인했고 추출 한계를 이해했습니다.'));
  check.addEventListener('change',()=>{ack=check.checked;toolbar();});controls.append(node('p',`v${model.version} · 표시한 원문 ${visited.size}/${original?.page.spanCount??'?'}구간 · ${edits.size}개 수정 · ${dirty?'미저장':'저장 내용과 일치'}`));
  const ready=!dirty&&ack&&original&&visited.size===original.page.spanCount&&model.preview.coverage.pendingSpans===0&&model.preview.coverage.blockedEdits===0&&model.preview.sourceSafety==='PASS';
  controls.append(button('초안 저장',()=>save('SAVE_DRAFT'),busy||Boolean(pending)||!dirty),label,button('내부 검토 확인 기록',()=>save('REVIEW_INTERNAL'),busy||Boolean(pending)||!ready),button('미저장 수정 취소',async()=>{if(busy||pending)return;dirty=false;ack=false;await refresh();},busy||Boolean(pending)||!dirty),button('최신 검토 다시 조회',refresh,busy||dirty||Boolean(pending)));
  if(pending)controls.append(button('동일 요청 저장 재확인',()=>save(pending.decision),busy));
 }
 function mark(item,edit){if(busy||locked||disposed||pending)return;const next=new Map(edits);if(edit)next.set(item.spanId,edit);else next.delete(item.spanId);try{editsValid([...next.values()]);}catch{status.textContent='수정 범위 한도를 초과했습니다.';return;}edits=next;dirty=true;ack=false;render();}
 function render(){try{wipe();if(!model)return;original=render.page;toolbar();
  const c=model.preview.coverage;body.append(node('p',`서버 저장본 검사: 미해결 ${c.pendingSpans} · 수정 보류 ${c.blockedEdits} · 비식별 ${c.redactedSpans} · 제외 ${c.withheldSpans}`),node('p',`파서 경고 ${model.preview.parserWarnings} · OCR ${model.preview.needsOcr?'필요':'미요구'} · 원본 문서 전체 추출 정확도 미확정`));
  if(original){for(const [index,item] of original.page.items.entries()){
   const card=node('article'),id=original.page.spanOffset+index+1;card.append(node('h5',`원문 구간 ${id} · ${item.disposition==='REVIEW_REQUIRED'?'검토 필요':'자동 선별 후보'}`),node('small',`${item.page!==null?'페이지 '+item.page:item.section!==null?'구역 '+item.section:'원본 좌표 미확인'} · 구간 ${item.spanId.slice(0,12)}`));
   const edit=edits.get(item.spanId),reason=node('select');reason.setAttribute('aria-label',`구간 ${id} 수정 사유`);for(const [value,text] of Object.entries(reasons)){const o=node('option',text);o.value=value;reason.append(o);}reason.value=edit?.reasonCode??(item.text===null?'CREDENTIAL':'PERSONAL_DATA');reason.disabled=busy||Boolean(pending);reason.addEventListener('change',()=>{if(edit)mark(item,{...edit,reasonCode:reason.value});});
   if(item.text!==null){const area=node('textarea');area.value=item.text;area.readOnly=true;area.spellcheck=false;area.rows=3;area.setAttribute('aria-label',`구간 ${id} 원문 — 비식별할 텍스트 선택`);area.setAttribute('autocomplete','off');card.append(area);
    card.append(button('선택 구간 비식별',()=>{const start=area.selectionStart,end=area.selectionEnd;if(start===end){status.textContent='원문에서 비식별할 텍스트를 먼저 선택하세요.';return;}const old=edit?.action==='REDACT'?edit.ranges:[],ranges=[...old,{start,end}].sort((a,b)=>a.start-b.start);try{applySelectedRanges(item.text,ranges);}catch{status.textContent='겹치지 않는 전체 글자 범위를 선택하세요.';return;}mark(item,{spanId:item.spanId,action:'REDACT',reasonCode:reason.value,ranges});},busy||Boolean(pending)));
    const preview=node('pre',edit?.action==='WITHHOLD'?'[검토 입력에서 제외]':edit?.action==='REDACT'?applySelectedRanges(item.text,edit.ranges):item.text);preview.className='redaction-local-preview';card.append(node('small','선택 미리보기 · 아직 서버 안전 검사를 거치지 않은 내부 표시'),preview);
   }else card.append(node('p','인증정보 또는 안전하게 표시할 수 없는 구간입니다. 원문 내용은 전송하지 않았습니다. 구간 전체를 제외하거나 별도 원천 검토가 필요합니다.'));
   card.append(reason,button('구간 전체 제외',()=>mark(item,{spanId:item.spanId,action:'WITHHOLD',reasonCode:reason.value,ranges:[]}),busy||Boolean(pending)),button('이 구간 수정 취소',()=>mark(item,null),busy||Boolean(pending)||!edit));body.append(card);
  }
  const offset=original.page.spanOffset;body.append(button('이전 원문 구간',()=>loadOriginal(Math.max(0,offset-20)),busy||Boolean(pending)||offset===0),button('다음 원문 구간',()=>loadOriginal(original.page.nextSpanOffset),busy||Boolean(pending)||original.page.nextSpanOffset===null));}
  const details=node('details');details.append(node('summary','저장된 미리보기와 검토 이력'));
  for(const s of model.preview.sources)details.append(node('small',s.provenance.kind==='REDACTED'?'비식별 저장본 · 원문 직접 인용 아님':'자동 선별된 원문'),node('blockquote',s.text));
  details.append(node('p',`저장본 미리보기 ${model.preview.sourceOffset+1}–${model.preview.sourceOffset+model.preview.sources.length} / ${model.preview.sourceCount}`));
  details.append(button('이전 저장본 미리보기',()=>loadPreview(Math.max(0,model.preview.sourceOffset-20)),busy||dirty||Boolean(pending)||model.preview.sourceOffset===0),button('다음 저장본 미리보기',()=>loadPreview(model.preview.nextSourceOffset),busy||dirty||Boolean(pending)||model.preview.nextSourceOffset===null));
  for(const h of model.history)details.append(node('p',`v${h.version} · ${h.decision==='SAVE_DRAFT'?'초안 저장':'내부 검토 확인'} · ${h.actorRole} · ${h.recordedAt}`));if(model.historyHasMore)details.append(node('p','최근 20개 기록만 표시합니다.'));body.append(details);
  }catch{stop('문서 응답의 수정 범위를 확인할 수 없어 원문을 닫았습니다. 상세를 다시 여세요.');}
 }
 async function loadOriginal(offset=0){if(disposed||locked||busy||pending||!model||offset===null)return;busy=true;const mine=++generation;render.page=null;wipe();toolbar();status.textContent='현재 원문의 제한된 구간을 확인하는 중입니다.';
  try{const r=await request(`${originalUri}&scopeHash=${model.scopeHash}&version=${model.version}&spanOffset=${offset}`);await verifyRedactionOriginals(r,model,offset);if(!alive(mine))return;original=r.original;render.page=original;for(const i of original.page.items)visited.add(i.spanId);status.textContent='원문에서 텍스트를 선택해 비식별하거나 구간 전체를 제외하세요.';}catch(e){if(alive(mine))error(e);}finally{if(alive(mine)){busy=false;render();}}
 }
 async function refresh(){if(disposed||locked||busy||dirty||pending)return;busy=true;const mine=++generation;render.page=null;wipe();toolbar();
  try{const r=await request(uri);await verifyRedactionView(r,{tender,documentId});if(!alive(mine))return;if(model?.scopeHash!==r.scopeHash)visited.clear();model=r;edits=new Map(editsValid(r.current?.edits??[]).map(e=>[e.spanId,e]));ack=false;clearTimeout(expiry);expiry=setTimeout(()=>{if(!disposed)stop('원문 검토 기한이 만료되어 내용을 닫았습니다. 상세를 다시 여세요.');},Math.max(1,Date.parse(r.scope.validUntil)-Date.now()));}
  catch(e){if(alive(mine)){model=null;edits.clear();error(e);}}finally{if(alive(mine)){busy=false;toolbar();}}
  if(alive(mine)&&model)await loadOriginal();
 }
 async function loadPreview(offset){if(disposed||locked||busy||dirty||pending||offset===null)return;busy=true;const mine=++generation;toolbar();try{const r=await request(`${uri}&sourceOffset=${offset}&scopeHash=${model.scopeHash}&version=${model.version}`);await verifyRedactionView(r,{tender,documentId,sourceOffset:offset,binding:model});if(!alive(mine))return;model=r;}catch(e){if(alive(mine))error(e);}finally{if(alive(mine)){busy=false;render();}}}
 async function save(decision){if(disposed||locked||busy||!model||Date.parse(model.scope.validUntil)<=Date.now())return;
  if(!pending&&decision==='REVIEW_INTERNAL'&&(dirty||!ack||!original||visited.size!==original.page.spanCount||model.preview.coverage.pendingSpans||model.preview.coverage.blockedEdits||model.preview.sourceSafety!=='PASS'))return;
  pending??={requestId:crypto.randomUUID(),expectedVersion:model.version,scopeHash:model.scopeHash,edits:values(),decision,reviewedAllEdits:decision==='REVIEW_INTERNAL',acknowledgedSourceLimits:decision==='REVIEW_INTERNAL'};
  busy=true;const mine=++generation;toolbar();status.textContent='검토 초안을 저장하는 중입니다.';
  try{const r=await request(uri,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf()},body:JSON.stringify(pending)});if(!alive(mine))return;record(r.recorded);if(!flags(r)||r.recorded.requestId!==pending.requestId||r.recorded.scopeHash!==pending.scopeHash||r.recorded.version!==pending.expectedVersion+1||r.recorded.decision!==pending.decision||r.recorded.reviewedAllEdits!==pending.reviewedAllEdits||r.recorded.acknowledgedSourceLimits!==pending.acknowledgedSourceLimits||JSON.stringify(editsValid(r.recorded.edits))!==JSON.stringify(pending.edits)||typeof r.replayed!=='boolean'||r.validity!==(r.replayed?'HISTORICAL_NOT_REVALIDATED':'CURRENT'))bad();pending=null;dirty=false;ack=false;busy=false;await refresh();}
  catch(e){if(!alive(mine))return;busy=false;if([400,401,403,409,413,415].includes(e.status)){if([401,403,409].includes(e.status))error(e);else{pending=null;status.textContent='저장 요청이 거부되었습니다. 범위와 필수 조건을 확인하세요.';toolbar();}}else{status.textContent='저장 결과가 불명확합니다. 동일 요청으로 재확인하세요. 새 수정은 잠시 잠겼습니다.';toolbar();}}
 }
 return {refresh,canLeave,dispose(){disposed=true;generation++;clearTimeout(expiry);wipe();render.page=null;model=null;pending=null;edits.clear();visited.clear();controls.replaceChildren();root.remove();}};
}
