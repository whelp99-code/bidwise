import {FILTERS,filterQuery} from './workspace-filters.js';
const PREFIX='ws_';
const cursorPattern=/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const invalid=()=>{throw Error('검색 URL의 조건 또는 페이지 형식이 올바르지 않습니다. 조건을 다시 적용하세요.');};
export function canonicalSearch(query,cursor=null){
 const entries=[...query];
 if(new Set(entries.map(([k])=>k)).size!==entries.length)invalid();
 const parsed=filterQuery(Object.fromEntries(entries));
 if(cursor!==null&&(typeof cursor!=='string'||cursor.length>8192||!cursorPattern.test(cursor)))invalid();
 const normalized=new URLSearchParams();
 for(const [name]of FILTERS)if(parsed.has(name))normalized.set(name,parsed.get(name));
 return {query:normalized,cursor};
}
export function readSearchUrl(href){
 const u=new URL(href);if(u.search.length>20000)invalid();
 const fields=new URLSearchParams();let cursor=null;
 for(const [key,value]of u.searchParams){
  if(!key.startsWith(PREFIX))continue;
  if(u.searchParams.getAll(key).length!==1||value.trim()==='')invalid();
  const name=key.slice(PREFIX.length);
  if(name==='cursor')cursor=value;else if(FILTERS.some(([k])=>k===name))fields.set(name,value);else invalid();
 }
 const selection=canonicalSearch(fields);
 try{return canonicalSearch(selection.query,cursor);}catch(e){e.recoveryQuery=selection.query.toString();throw e;}
}
export function searchUrl(href,query,cursor=null){
 const u=new URL(href),selection=canonicalSearch(query,cursor),params=new URLSearchParams();
 for(const [key,value]of selection.query)params.set(PREFIX+key,value);
 if(selection.cursor!==null)params.set(PREFIX+'cursor',selection.cursor);
 // Never copy arbitrary query parameters or fragments into a persisted URL.
 const hash=['','#tenders','#dashboard','#saved','#memos'].includes(u.hash)?u.hash:'';
 return u.pathname+'?'+params+hash;
}

export function createSearchNavigation({browser=window,onRestore,onError}){
 let current=null,currentUrl=null,disposed=false;
 const key=s=>s.query.toString()+'|'+(s.cursor??'');
 const write=(query,cursor=null,mode='push')=>{
  if(disposed)return;
  const s=canonicalSearch(query,cursor),url=searchUrl(browser.location.href,s.query,s.cursor);
  if(!['push','replace','restore'].includes(mode))invalid();
  if(mode!=='restore'){
   const same=current&&key(s)===key(current);
   browser.history[mode==='replace'||same?'replaceState':'pushState'](null,'',url);
  }
  current=s;currentUrl=url;
 };
 const restore=()=>{
  if(disposed)return;
  let selection;try{selection=readSearchUrl(browser.location.href);}catch(e){current=null;onError(e);return;}
  if(current&&key(selection)===key(current))return; // ordinary anchor navigation
  if(onRestore(selection)===false){
   try{if(currentUrl)browser.history.replaceState(null,'',currentUrl);}catch{onError(Error('검색 주소를 복원하지 못했습니다. 입력을 보존했습니다.'));}
   return;
  }
  write(selection.query,selection.cursor,'restore');
 };
 browser.addEventListener('popstate',restore);
 return {read:()=>readSearchUrl(browser.location.href),write,dispose(){disposed=true;browser.removeEventListener('popstate',restore);current=null;currentUrl=null;}};
}
