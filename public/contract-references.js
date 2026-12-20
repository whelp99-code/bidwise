const SCOPE='STORED_CURRENT_CONTRACTS_SAME_BUSINESS_AND_EXACT_NOTICE';
const warning='공고번호 일치 참고자료입니다. 공고차수·재입찰·우리 회사 낙찰 여부는 확인되지 않았습니다.';
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const text=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max&&!v.includes('\0');
const optional=v=>v===null||typeof v==='string'&&v.length<=4000;
const utc=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const hash=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const invalid=()=>{throw new Error('CONTRACT_RESPONSE_INVALID');};
const validMoney=v=>exact(v,['total','current'])&&[v.total,v.current].every(p=>exact(p,['value','currency'])&&(p.value===null||typeof p.value==='string'&&p.value.length<=25&&/^\d+(?:\.\d+)?$/.test(p.value))&&(p.currency===null||typeof p.currency==='string'&&/^[A-Z]{3}$/.test(p.currency)));
export function formatContractMoney(pair){
 if(pair.value===null)return '미기재';
 const [whole,fraction]=pair.value.split('.');
 const grouped=whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+(fraction===undefined?'':'.'+fraction);
 return `${grouped} ${pair.currency??'통화 미확인'}`;
}
export function validateContractPage(value,{tenderId,revisionId,noticeNo,afterId=null}) {
  if(!object(value)||value.tenderId!==tenderId||!utc(value.asOf)||value.linkage!=='REFERENCE_ONLY'||value.scope!==SCOPE||typeof value.notice!=='string'||!text(value.tenderRevisionId))invalid();
  if(value.tenderRevisionId!==revisionId)throw new Error('CONTRACT_SOURCE_CHANGED');
  if(!Array.isArray(value.items)||value.items.length>20||!Number.isInteger(value.scanned)||value.scanned<value.items.length||value.scanned>20||(value.nextAfterId!==null&&(!hash(value.nextAfterId)||value.scanned!==20||afterId!==null&&value.nextAfterId<=afterId)))invalid();
  let last=afterId;
  for(const item of value.items){
    if(!exact(item,['id','title','agency','amount','money','noticeNo','noticeOrd','referenceField','linkage','source','sourceUrl'])||!validMoney(item.money)||!hash(item.id)||last!==null&&item.id<=last||!optional(item.title)||!optional(item.agency)||!optional(item.sourceUrl)||item.amount!==null&&(typeof item.amount!=='number'||!Number.isFinite(item.amount)||item.amount<0)||item.noticeNo!==noticeNo||item.noticeOrd!==null&&!text(item.noticeOrd)||!['ntceNo','bidNtceNo'].includes(item.referenceField)||item.linkage!=='REFERENCE_ONLY')invalid();
    const s=item.source;
    if(!exact(s,['revisionId','sourceRecordId','payloadHash','status','collectedAt'])||!text(s.revisionId)||!text(s.sourceRecordId)||!hash(s.payloadHash)||!['CURRENT','CONFLICT'].includes(s.status)||!utc(s.collectedAt)||s.collectedAt>value.asOf)invalid();
    if(value.nextAfterId!==null&&item.id>value.nextAfterId)invalid();last=item.id;
  }
  return value;
}
function safeUrl(value){
  try{const url=new URL(value);if(!['https:','http:'].includes(url.protocol)||url.username||url.password)return null;
    if([...url.searchParams.keys()].some(k=>/key|token|secret|auth/i.test(decodeURIComponent(k))))return null;
    return url.href;
  }catch{return null;}
}
const date=v=>new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));
export function mountContractReferences({host,tender,request,onSelect}) {
  const target={tenderId:tender.id,revisionId:tender.source.revisionId,noticeNo:tender.official.noticeNumber};
  let disposed=false,busy=false,generation=0,cursor=null,page=0,locked=false,pendingCursor=null;
  const root=document.createElement('section');root.className='drawer-section contract-references';root.id='contract-references';
  const heading=document.createElement('h3');heading.textContent='계약 참고자료';root.append(heading);
  const caution=document.createElement('p');caution.className='provenance';caution.textContent=warning;root.append(caution);
  const state=document.createElement('p');state.setAttribute('role','status');state.setAttribute('aria-live','polite');root.append(state);
  const list=document.createElement('div');root.append(list);
  const actions=document.createElement('div');actions.className='control-row';root.append(actions);
  const button=(label,click)=>{const b=document.createElement('button');b.type='button';b.className='button secondary';b.textContent=label;b.addEventListener('click',click);actions.append(b);return b;};
  const next=button('계약 참고자료 불러오기',()=>load(cursor));
  const restart=button('계약 참고자료 처음부터',()=>{page=0;load(null);});restart.hidden=true;
  const line=(parent,label,value)=>{const p=document.createElement('p'),strong=document.createElement('strong');strong.textContent=`${label}: `;p.append(strong,document.createTextNode(value));parent.append(p);};
  function controls(){next.disabled=busy||locked;restart.disabled=busy||locked;root.setAttribute('aria-busy',String(busy));}
  function invalidate(){generation++;busy=false;locked=true;list.replaceChildren();state.textContent='공고 원천이 변경되었습니다. 편집 내용을 확인한 뒤 공고 상세를 다시 열어 주세요.';controls();}
  async function load(afterId){
    if(disposed||busy||locked)return;busy=true;pendingCursor=afterId;const mine=++generation;controls();state.textContent='계약 참고자료를 불러오는 중입니다. 기존 표시는 이전 조회 결과입니다.';
    try{
      const query=new URLSearchParams({limit:'20'});if(afterId!==null)query.set('afterId',afterId);
      const result=await request(`/api/v1/tenders/${encodeURIComponent(target.tenderId)}/contracts?${query}`);
      if(disposed||mine!==generation)return;
      validateContractPage(result,{...target,afterId});
      list.replaceChildren();page=afterId===null?1:page+1;cursor=result.nextAfterId;
      for(const item of result.items){
        const article=document.createElement('article');const title=document.createElement('h4');title.textContent=item.title||'계약명 미기재';article.append(title);
        line(article,'총계약금액',formatContractMoney(item.money.total));
        line(article,'금차계약금액',formatContractMoney(item.money.current));
        line(article,'금액 기준','원문 통화 · 환산하지 않음 · 총액과 금차는 합산하지 않음');
        line(article,'계약기관',item.agency||'미기재');line(article,'공고번호',item.noticeNo);line(article,'원천 공고차수',item.noticeOrd??'미확인');
        line(article,'원천 상태',item.source.status==='CONFLICT'?'충돌 자료 있음 · 확정 판단에 사용 금지':'저장된 현재 자료');
        line(article,'수집 시각 (한국)',date(item.source.collectedAt));
        const href=safeUrl(item.sourceUrl);if(href){const a=document.createElement('a');a.href=href;a.target='_blank';a.rel='noopener noreferrer';a.textContent='계약 원문 열기';article.append(a);}
        if(typeof onSelect==='function'){const select=document.createElement('button');select.type='button';select.className='button secondary';select.textContent='이 계약 연결 검토';select.addEventListener('click',()=>{if(!disposed&&!locked&&!busy)onSelect(item.id);});article.append(select);}
        list.append(article);
      }
      state.textContent=`${page}페이지 · 표시 ${result.items.length}건 · 조회 ${date(result.asOf)} (한국). `+(result.items.length?'페이지별 조회 시점은 다를 수 있습니다.':cursor?'이번 범위에는 표시할 자료가 없습니다. 다음 범위를 확인할 수 있습니다.':'저장된 범위에 공고번호가 일치하는 계약 참고자료가 없습니다. 계약 부재를 뜻하지 않습니다.');
      next.textContent='다음 계약 참고자료';next.hidden=cursor===null;restart.hidden=false;
    }catch(error){
      if(disposed||mine!==generation)return;
      if(error.message==='CONTRACT_SOURCE_CHANGED'){invalidate();return;}
      if(error.status===401||error.status===403){locked=true;list.replaceChildren();state.textContent='로그인 또는 조회 권한을 다시 확인해 주세요.';}
      else if(error.message==='CONTRACT_RESPONSE_INVALID'){locked=true;list.replaceChildren();state.textContent='계약 참고자료의 응답을 확인할 수 없습니다. 공고 상세를 다시 열어 주세요.';}
      else {cursor=pendingCursor;next.hidden=false;next.textContent='계약 참고자료 조회 재시도';state.textContent='계약 참고자료를 불러오지 못했습니다. 기존 표시는 이전 조회 결과입니다. 다시 시도해 주세요.';}
    }finally{if(!disposed&&mine===generation){busy=false;controls();}}
  }
  host.append(root);void load(null);
  return {updateTender(value){if(!disposed&&(value.id!==target.tenderId||value.source?.revisionId!==target.revisionId||value.official?.noticeNumber!==target.noticeNo))invalidate();},dispose(){disposed=true;generation++;root.remove();}};
}
