import test from 'node:test';
import assert from 'node:assert/strict';
import {readSearchUrl,searchUrl,canonicalSearch,createSearchNavigation} from '../public/workspace-search-url.js';
import {workspaceHarness,ok,tick} from './helpers/workspace-dom.mjs';
const base='http://127.0.0.1:3409/';
const cursor='abc.'+'a'.repeat(43);
test('all filters and opaque cursor round-trip, order is canonical, null/zero preserved',()=>{
 const input=new URLSearchParams({keyword:'CCTV & 용역',workType:'service',region:'서울',amountMin:'0',amountMax:'100',deadlineFrom:'2026-09-08',deadlineTo:'2026-09-09',eligibility:'UNKNOWN',priority:'ADDITIONAL_REVIEW',status:'REVIEWING',assignee:'UNASSIGNED',freshness:'STALE',favorite:'false',queue:'UNASSIGNED',sort:'AMOUNT_DESC',limit:'25'});
 const url=searchUrl(base,input,cursor),parsed=readSearchUrl(new URL(url,base));
 assert.equal(parsed.query.toString(),canonicalSearch(input).query.toString());assert.equal(parsed.cursor,cursor);assert.equal(parsed.query.get('amountMin'),'0');assert.equal(parsed.query.get('favorite'),'false');
 assert.equal(searchUrl(base,new URLSearchParams([...input].reverse()),cursor),url);
});
test('rejects duplicate/unknown reserved keys, bad dates, cursor syntax and oversized URL',()=>{
 for(const query of ['ws_keyword=a&ws_keyword=b','ws_serviceKey=private','ws_amountMin=-1','ws_limit=1','ws_cursor=abc','ws_cursor=','ws_keyword=%20','ws_status=%20','ws_deadlineFrom=2026-02-30','ws_keyword='+('x'.repeat(20001))])assert.throws(()=>readSearchUrl(base+'?'+query));
 assert.throws(()=>canonicalSearch(new URLSearchParams('keyword=a&keyword=b')));
});

test('deadline-unknown queue survives canonical URL reload and history restoration',()=>{
 const query=new URLSearchParams({queue:'DEADLINE_UNKNOWN',limit:'25'}),url=searchUrl(base,query,cursor);
 assert.equal(readSearchUrl(new URL(url,base)).query.get('queue'),'DEADLINE_UNKNOWN');
 const f=fakeBrowser(),restored=[];const nav=createSearchNavigation({browser:f.browser,onRestore:s=>restored.push(s),onError:assert.fail});
 nav.write(query,cursor,'replace');nav.write(new URLSearchParams({queue:'DEADLINE_SOON'}));f.go(-1);
 assert.equal(restored.at(-1).query.get('queue'),'DEADLINE_UNKNOWN');assert.equal(restored.at(-1).cursor,cursor);nav.dispose();
});
test('only allowlisted query fields persist; unknown query and fragment are never copied',()=>{
 const source=base+'?serviceKey=PRIVATE&session=SECRET&ws_keyword=CCTV#PRIVATE';
 const p=readSearchUrl(source),result=searchUrl(source,p.query);
 assert.ok(!result.includes('PRIVATE'));assert.ok(!result.includes('SECRET'));assert.ok(result.includes('ws_keyword=CCTV'));assert.equal(p.cursor,null);
 assert.ok(searchUrl(base+'#tenders',p.query).endsWith('#tenders'));
});
function fakeBrowser(){
 const listeners=new Map(),entries=[base];let position=0;
 const browser={location:{href:base},history:{},addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}};
 browser.history.pushState=(state,title,url)=>{assert.equal(state,null);entries.splice(++position);entries.push(new URL(url,base).href);browser.location.href=entries[position];};
 browser.history.replaceState=(state,title,url)=>{assert.equal(state,null);entries[position]=new URL(url,base).href;browser.location.href=entries[position];};
 return {browser,entries,go(delta){position+=delta;browser.location.href=entries[position];listeners.get('popstate')?.();},fire(href){browser.location.href=href;listeners.get('popstate')?.();},listeners};
}
test('history restores filters/cursors without a new history entry, anchors do not trigger search',()=>{
 const f=fakeBrowser(),restored=[],errors=[];const nav=createSearchNavigation({browser:f.browser,onRestore:s=>restored.push(s),onError:e=>errors.push(e)});
 nav.write(new URLSearchParams({keyword:'CCTV'}),null,'replace');nav.write(new URLSearchParams({keyword:'CCTV'}),cursor);nav.write(new URLSearchParams({keyword:'서버'}));assert.equal(f.entries.length,3);
 f.go(-1);assert.equal(restored.at(-1).cursor,cursor);assert.equal(restored.at(-1).query.get('keyword'),'CCTV');assert.equal(f.entries.length,3);
 f.go(1);assert.equal(restored.at(-1).query.get('keyword'),'서버');
 const before=restored.length;f.fire(f.browser.location.href+'#tenders');assert.equal(restored.length,before);
 f.fire(base+'?ws_cursor=invalid');assert.equal(errors.length,1);assert.equal(restored.length,before);
 f.fire(f.entries.at(-1));assert.equal(restored.length,before+1); // recover the same valid query after invalid navigation
 nav.dispose();assert.equal(f.listeners.size,0);nav.write(new URLSearchParams({keyword:'after logout'}));assert.equal(f.entries.length,3);
});
test('navigation veto restores prior address without losing current draft state',()=>{
 const f=fakeBrowser();let calls=0;const nav=createSearchNavigation({browser:f.browser,onRestore:()=>{calls++;return false;},onError:assert.fail});
 nav.write(new URLSearchParams({keyword:'first'}),null,'replace');nav.write(new URLSearchParams({keyword:'current'}));
 f.go(-1);assert.equal(calls,1);assert.equal(readSearchUrl(f.browser.location.href).query.get('keyword'),'current');nav.dispose();
});
test('bad cursor preserves validated filters, invalid filters do not get implicit full-search retry',()=>{
 assert.throws(()=>readSearchUrl(base+'?ws_keyword=CCTV&ws_cursor=bad'),e=>new URLSearchParams(e.recoveryQuery).get('keyword')==='CCTV');
 assert.throws(()=>readSearchUrl(base+'?ws_status=INVALID&ws_cursor=bad'),e=>e.recoveryQuery===undefined);
});
const empty=()=>({items:[],total:0,evaluationAt:'2026-09-10T00:00:00.000Z',asOf:'2026-09-10T00:00:00.000Z',nextCursor:null});
test('delayed session initialization reads newest URL and never mixes old cursor with new filters',async()=>{
 let options,href=base+'?ws_keyword=A&ws_cursor='+cursor;
 const h=workspaceHarness({navigationFactory:o=>{options=o;return{read:()=>readSearchUrl(href),write(){},dispose(){}};}});
 const start=h.start({onSessionLost(){},onLogout(){}});await tick();href=base+'?ws_keyword=B';
 assert.equal(options.onRestore(readSearchUrl(href)),false);assert.equal(h.requests.length,1);
 h.requests[0].resolve(ok({csrfToken:'synthetic'}));await tick();
 const requested=new URL(h.requests[1].path,base);assert.equal(requested.searchParams.get('keyword'),'B');assert.equal(requested.searchParams.has('cursor'),false);
 h.requests[1].resolve(ok(empty()));const workspace=await start;workspace.dispose();
});
test('initial malformed cursor retry keeps original keyword; malformed filter sends no list request',async()=>{
 for(const invalidFilter of [false,true]){
  const href=base+(invalidFilter?'?ws_status=%20':'?ws_keyword=CCTV&ws_cursor=bad');
  const h=workspaceHarness({navigationFactory:()=>({read:()=>readSearchUrl(href),write(){},dispose(){}})});
  const start=h.start({onSessionLost(){},onLogout(){}});await tick();h.requests[0].resolve(ok({csrfToken:'synthetic'}));const workspace=await start;assert.equal(h.requests.length,1);
  const retry=h.ids.tableState.children.find(n=>n.textContent==='검색 첫 페이지 다시 조회');
  if(invalidFilter)assert.equal(retry,undefined);else{const loading=retry.fire('click');await tick();assert.equal(new URL(h.requests[1].path,base).searchParams.get('keyword'),'CCTV');h.requests[1].resolve(ok(empty()));await loading;}
  workspace.dispose();
 }
});
