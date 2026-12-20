import {mountDocumentDecision} from './document-decision.js';
import {mountDocumentRedaction} from './document-redaction.js';
import {mountAnalysisPlan} from './analysis-plan.js';
import {DOCUMENT_TOPIC_LABELS,verifyDocumentTopicHints} from './document-topics.js';
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const bad=()=>{throw new Error('DOCUMENT_REVIEW_INVALID');};
const sha=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v))),x=>x.toString(16).padStart(2,'0')).join('');
export async function verifyDocumentReview(r,target,documentId=null,offset=0){
 if(!r||r.schemaVersion!==1||r.tenderId!==target.tenderId||r.revisionId!==target.revisionId||r.payloadHash!==target.payloadHash||r.policyVersion!=='document-candidates-v1'||!['REVIEW_REQUIRED','NOT_PREPARED'].includes(r.status)||r.publicationAllowed!==false||r.analysisReady!==false||r.externalAITransfer!==false||r.semanticPrivacyReview!=='NOT_RUN'||!Array.isArray(r.documents)||r.documents.length>11)bad();
 const seen=new Set();for(const d of r.documents){if(!hash(d.documentId)||seen.has(d.documentId)||!['REVIEW_REQUIRED','SOURCE_PROCESSING_FAILED'].includes(d.status)||!Number.isFinite(Date.parse(d.observedAt)))bad();seen.add(d.documentId);}
 if((r.documents.length===0)!==(r.status==='NOT_PREPARED'))bad();
 if(documentId===null){if(r.page!==null)bad();return r;}
 const p=r.page;if(!p||p.documentId!==documentId||p.offset!==offset||r.documents.find(d=>d.documentId===documentId)?.status!=='REVIEW_REQUIRED'||!Number.isInteger(p.total)||p.total<0||p.total>128||!Array.isArray(p.candidates)||p.candidates.length!==Math.min(20,p.total-offset)||p.nextOffset!==(offset+20<p.total?offset+20:null)||!Number.isInteger(p.parserWarnings)||p.parserWarnings<0||typeof p.needsOcr!=='boolean')bad();
 for(const key of ['sourceSegments','sourceLines','candidateLines','excludedLines','limitedLines'])if(!Number.isInteger(p.coverage?.[key])||p.coverage[key]<0)bad();
 if(p.coverage.candidateLines!==p.total||p.coverage.sourceLines!==p.total+p.coverage.excludedLines+p.coverage.limitedLines)bad();
 const ids=new Set();for(const c of p.candidates){const q=c.citation;if(!hash(c.id)||ids.has(c.id)||typeof c.text!=='string'||!c.text||c.text.length>2000||!q||q.documentId!==documentId||q.revisionId!==target.revisionId||![c.quoteHash,q.sourceSha256,q.extractionSha256,q.segmentId,q.segmentTextHash].every(hash)||typeof q.blockPath!=='string'||q.blockPath.length>512||!Number.isInteger(q.start)||q.start<0||q.end-q.start!==c.text.length||q.offsetUnit!=='UTF16'||!((q.page===null&&Number.isInteger(q.section)&&q.section>0)||(q.section===null&&Number.isInteger(q.page)&&q.page>0)))bad();
  if(!hash(c.citationHash)||await sha(JSON.stringify(q))!==c.citationHash||await sha(c.text)!==c.quoteHash||await sha(JSON.stringify([documentId,target.revisionId,q.sourceSha256,q.blockPath,q.segmentTextHash]))!==q.segmentId||await sha(JSON.stringify([documentId,target.revisionId,q.extractionSha256,q.segmentId,q.start,q.end,c.quoteHash]))!==c.id)bad();ids.add(c.id);
 }
 try{verifyDocumentTopicHints(p.topicHints,p);}catch{bad();}
 return r;
}

export function mountDocumentReview({host,tender,request,csrf}){
 const target={tenderId:tender.id,revisionId:tender.source.revisionId,payloadHash:tender.official.revisionHash};
 const el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
 const root=el('section');root.id='document-review';root.className='drawer-section';
 const title=el('h3','첨부 문서 검토 후보'),warning=el('p','Reviewer/Admin 전용 · 자동 선별된 원문 인용입니다. 개인정보·참여 조건을 사람이 확인해야 합니다. 조회는 승인이 아니며 외부 AI로 전송하지 않습니다.');
 const status=el('p');status.setAttribute('role','status');status.tabIndex=-1;const body=el('div'),load=el('button','문서 후보 목록 조회');load.type='button';load.className='button secondary';load.style.minHeight='44px';
 const planHost=el('div');root.append(title,warning,load,status,planHost,body);host.append(root);
 let disposed=false,locked=false,busy=false,generation=0,decisionPanel=null,redactionPanel=null,planPanel=null,selectionSnapshot=null,cancelNavigation=null;const visited=new Map();
 const canLeave=()=> (redactionPanel?.canLeave()??true)&&(decisionPanel?.canLeave()??true);
 const disable=()=>{load.disabled=busy||locked;for(const b of body.querySelectorAll?.('button')??[])b.disabled=busy||locked;};
 const button=(text,fn)=>{const b=el('button',text);b.type='button';b.className='button secondary';b.style.minHeight='44px';b.addEventListener('click',fn);return b;};
 async function refresh(documentId=null,offset=0,trigger=null){
  if(disposed||locked||busy||!canLeave())return;busy=true;const mine=++generation,previousFocus=document.activeElement;
  let follow=trigger?.isConnected===true&&root.contains(trigger);const listening=follow,cancel=()=>{follow=false;};
  const cancelEvents=['pointerdown','keydown','wheel'];
  const release=()=>{cancel();if(listening)for(const type of cancelEvents)document.removeEventListener(type,cancel,true);};cancelNavigation=release;
  if(listening)for(const type of cancelEvents)document.addEventListener(type,cancel,{capture:true,passive:true});
  const reveal=node=>{
   if(!follow||disposed||mine!==generation||!root.isConnected||!node?.isConnected||document.hasFocus?.()===false||![document.body,trigger,previousFocus].includes(document.activeElement))return;
   const header=root.closest?.('.drawer')?.querySelector?.('.drawer-header');node.style.scrollMarginTop=`${Math.max(0,Math.ceil(header?.getBoundingClientRect?.().height??0))+12}px`;
   node.focus?.({preventScroll:true});if(!disposed&&mine===generation&&node.isConnected)node.scrollIntoView?.({behavior:'instant',block:'start',inline:'nearest'});
  };
  try{
   if(planPanel)selectionSnapshot=planPanel.selectedDocumentIds();planPanel?.dispose();planPanel=null;decisionPanel?.dispose();decisionPanel=null;redactionPanel?.dispose();redactionPanel=null;body.replaceChildren();disable();status.textContent='문서 처리 기록과 인용 근거를 확인하는 중입니다.';
   const q=documentId===null?'':`?documentId=${encodeURIComponent(documentId)}&offset=${offset}`;
   const r=await request(`/api/v1/tenders/${encodeURIComponent(target.tenderId)}/document-review${q}`);await verifyDocumentReview(r,target,documentId,offset);
   if(disposed||locked||mine!==generation)return;
   status.textContent=r.status==='NOT_PREPARED'?'이 공고의 검토 후보가 아직 준비되지 않았습니다. 첨부 문서가 없다는 의미는 아닙니다.':`검토 대상 ${r.documents.length}개 · 미승인`;
   const plannable=r.documents.map((d,i)=>({...d,index:i+1})).filter(d=>d.status==='REVIEW_REQUIRED');
   if(plannable.length)planPanel=mountAnalysisPlan({host:planHost,tender,documents:plannable,request,selectedDocumentIds:selectionSnapshot,canChange:canLeave,beforeRead:()=>{redactionPanel?.dispose();redactionPanel=null;return true;}});
   for(const [i,d] of r.documents.entries()){
    const line=el('div');line.append(el('p',`문서 ${i+1} · ${d.documentId.slice(0,12)} · ${d.status==='SOURCE_PROCESSING_FAILED'?'최신 처리 실패':'검토 필요'}`));
    if(d.status!=='SOURCE_PROCESSING_FAILED'){
     line.append(button(`문서 ${i+1} 후보 보기`,event=>refresh(d.documentId,0,event.currentTarget)));
     if(typeof csrf==='function')line.append(button(`문서 ${i+1} 원문·비식별 검토`,()=>{if(!(redactionPanel?.canLeave()??true))return;planPanel?.invalidate();redactionPanel?.dispose();redactionPanel=mountDocumentRedaction({host:body,tender,documentId:d.documentId,request,csrf});redactionPanel.refresh();}));
    }body.append(line);
   }
   let pageHeading=null;if(r.page){const p=r.page;body.append(el('p',`후보 ${p.total}줄 · 위험 제외 ${p.coverage.excludedLines}줄 · 한도 제외 ${p.coverage.limitedLines}줄 · 파서 경고 ${p.parserWarnings} · OCR ${p.needsOcr?'필요':'미요구'}`));
    const hints=p.topicHints,topics=el('section');topics.className='document-topic-summary';topics.append(el('h4','현재 페이지의 주제별 근거'),el('p',`용어 일치 기반 탐색 보조 · ${hints.coverage.returned}/${p.total}후보 · 다른 페이지 ${hints.coverage.outsidePageCandidates}후보 · 미분류 ${hints.coverage.unclassified}후보`),el('p','분류는 의무·자격·위험 판정이 아닙니다. 부정·예외·다른 문맥은 원문으로 확인하세요. 이 페이지에 없거나 미분류라고 해당 조건·서류가 없다는 뜻은 아닙니다.'));
    for(const group of hints.groups)topics.append(el('p',`${DOCUMENT_TOPIC_LABELS[group.analysisType]}: ${group.matches.length}후보`));body.append(topics);
    pageHeading=el('h4',p.total?`후보 ${offset+1}–${offset+p.candidates.length} / ${p.total}`:'선별된 후보 없음');pageHeading.className='document-candidate-page-heading';pageHeading.tabIndex=-1;body.append(pageHeading);
    for(const c of p.candidates){const q=c.citation,matched=hints.groups.flatMap(g=>g.matches.filter(m=>m.candidateId===c.id).map(m=>`${DOCUMENT_TOPIC_LABELS[g.analysisType]} · 일치 용어 ${m.terms.map(t=>c.text.slice(t.start,t.end)).join(', ')}`));
     body.append(el('p',matched.length?matched.join(' / '):'미분류 · 원문 검토 필요'),el('blockquote',c.text),el('small',`${q.page===null?'구역 '+q.section:'페이지 '+q.page} · ${q.blockPath} · UTF16 ${q.start}–${q.end}`));
    }
    if(offset>0)body.append(button('이전 후보',event=>refresh(documentId,Math.max(0,offset-20),event.currentTarget)));if(p.nextOffset!==null)body.append(button('다음 후보',event=>refresh(documentId,p.nextOffset,event.currentTarget)));
    if(typeof csrf==='function'&&p.reviewScope){const key=JSON.stringify(p.reviewScope);let seen=visited.get(key);if(!seen){visited.clear();visited.set(key,seen=new Set());}for(const c of p.candidates)seen.add(c.id);
     const open=button('후보 승인·거부 기록 열기',()=>{if(!canLeave())return;decisionPanel?.dispose();decisionPanel=mountDocumentDecision({host:body,tender,documentId,reviewScope:p.reviewScope,reviewedCount:seen.size,request,csrf});decisionPanel.refresh();});body.append(open);
    }
   }reveal(pageHeading??status);
  }catch(e){if(disposed||mine!==generation)return;body.replaceChildren();locked=[401,403,409].includes(e.status)||e.message==='DOCUMENT_REVIEW_INVALID';status.textContent=e.status===403?'문서 검토는 Reviewer/Admin 권한이 필요합니다.':e.status===409||e.message==='DOCUMENT_REVIEW_INVALID'?'문서 또는 공고 근거가 변경되었습니다. 공고 상세를 다시 여세요.':'문서 후보를 확인할 수 없습니다. 다시 시도해 주세요.';reveal(status);
  }finally{release();if(cancelNavigation===release)cancelNavigation=null;if(!disposed&&mine===generation){busy=false;disable();}}
 }
 load.addEventListener('click',event=>refresh(null,0,event.currentTarget));
 return {refresh,canLeave,updateTender(value){if(value?.id!==target.tenderId||value?.source?.revisionId!==target.revisionId||value?.official?.revisionHash!==target.payloadHash){cancelNavigation?.();cancelNavigation=null;generation++;locked=true;busy=false;selectionSnapshot=null;planPanel?.dispose();planPanel=null;decisionPanel?.dispose();decisionPanel=null;redactionPanel?.dispose();redactionPanel=null;visited.clear();body.replaceChildren();status.textContent='공고 원천이 변경되었습니다. 상세를 다시 여세요.';disable();}},dispose(){cancelNavigation?.();cancelNavigation=null;disposed=true;generation++;selectionSnapshot=null;planPanel?.dispose();planPanel=null;decisionPanel?.dispose();decisionPanel=null;redactionPanel?.dispose();redactionPanel=null;visited.clear();body.replaceChildren();root.remove();}};
}
