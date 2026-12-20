import test from 'node:test';
import assert from 'node:assert/strict';
import { validateContractPage, mountContractReferences, formatContractMoney } from '../public/contract-references.js';
const hash=n=>n.toString(16).padStart(64,'0');
const target={tenderId:'t',revisionId:'r',noticeNo:'R26TEST'};
const item=n=>({id:hash(n),title:'<img src=x onerror=alert(1)> 계약',agency:'기관',amount:123000,money:{total:{value:'0',currency:'KRW'},current:{value:'123000',currency:'KRW'}},noticeNo:target.noticeNo,noticeOrd:null,referenceField:'ntceNo',linkage:'REFERENCE_ONLY',source:{revisionId:'cr',sourceRecordId:'sr',payloadHash:hash(9),status:'CURRENT',collectedAt:'2026-09-01T00:00:00.000Z'},sourceUrl:'https://example.invalid/contract'});
const page=(items=[item(1)],nextAfterId=null,scanned=items.length)=>({asOf:'2026-09-09T00:00:00.000Z',tenderId:'t',tenderRevisionId:'r',items,nextAfterId,scanned,linkage:'REFERENCE_ONLY',scope:'STORED_CURRENT_CONTRACTS_SAME_BUSINESS_AND_EXACT_NOTICE',notice:'reference only'});
test('contract page checks identity, exact consumed fields, amounts and forward-only bounded cursor',()=>{
 assert.equal(validateContractPage(page(),target).items.length,1);
 assert.equal(validateContractPage(page([],hash(20),20),target).items.length,0);
 const invalid=[{...page(),tenderId:'other'},{...page(),scanned:0},{...page(),nextAfterId:'bad',scanned:20},page([item(2),item(1)]),page([item(1),item(1)]),page([{...item(1),amount:'123'}]),page([{...item(1),noticeNo:'other'}]),page([{...item(1),secret:'unknown'}]),page([{...item(1),source:{...item(1).source,status:'VERIFIED'}}]),page([{...item(1),source:{...item(1).source,collectedAt:'2026-09-10T00:00:00.000Z'}}])];
 for(const value of invalid)assert.throws(()=>validateContractPage(value,target),/CONTRACT_RESPONSE_INVALID/);
 assert.throws(()=>validateContractPage({...page(),tenderRevisionId:'new'},target),/CONTRACT_SOURCE_CHANGED/);
 assert.throws(()=>validateContractPage(page([],hash(20),20),{...target,afterId:hash(20)}));
});
test('exact original money preserves precision, currencies, zero and missing values without won fallback',()=>{
 assert.equal(formatContractMoney({value:'9007199254740993.1234567',currency:'USD'}),'9,007,199,254,740,993.1234567 USD');
 assert.equal(formatContractMoney({value:'0',currency:'EUR'}),'0 EUR');
 assert.equal(formatContractMoney({value:'12.00',currency:null}),'12.00 통화 미확인');
 assert.equal(formatContractMoney({value:null,currency:'KRW'}),'미기재');
 for(const money of [null,{}, {total:{value:0,currency:'KRW'},current:{value:'1',currency:'KRW'}}, {total:{value:'-1',currency:'USD'},current:{value:'1',currency:'KRW'}}, {total:{value:'1',currency:'USD'},current:{value:'1',currency:'<img>'}}, {total:{value:'1',currency:'USD'},current:{value:'1',currency:'KRW',converted:true}}])assert.throws(()=>validateContractPage(page([{...item(1),money}]),target));
});
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.disabled=false;this.hidden=false;}
 append(...nodes){for(const n of nodes){n.parent=this;this.children.push(n);}}
 replaceChildren(...nodes){this.children=[];this.append(...nodes);}
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}
 setAttribute(k,v){this[k]=String(v);}
 addEventListener(k,fn){(this.events[k]??=[]).push(fn);}
 all(){return this.children.flatMap(x=>[x,...x.all()]);}
 click(){if(!this.disabled&&!this.hidden)for(const fn of this.events.click??[])fn();}
}
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t,request){
 const prior=globalThis.document,host=new Element('host');globalThis.document={createElement:tag=>new Element(tag),createTextNode:text=>Object.assign(new Element('#text'),{textContent:text})};
 const component=mountContractReferences({host,tender:{id:'t',source:{revisionId:'r'},official:{noticeNumber:'R26TEST'}},request});
 t.after(()=>{component.dispose();if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
 return {host,component,find:label=>host.all().find(x=>x.textContent===label),nodes:tag=>host.all().filter(x=>x.tag===tag),text:()=>host.all().map(x=>x.textContent??'').join('\n')};
}
test('renders literal reference, conflict warning, KST and only safe links',async t=>{
 const items=[item(1),{...item(2),sourceUrl:'javascript:alert(1)',source:{...item(2).source,status:'CONFLICT'}},{...item(3),sourceUrl:'https://example.invalid/?serviceKey=secret'},{...item(4),sourceUrl:'https://user:password@example.invalid/'}];
 const f=fixture(t,async()=>page(items));await tick();
 assert.equal(f.nodes('article').length,4);assert.equal(f.nodes('img').length,0);assert.equal(f.nodes('a').length,1);assert.equal(f.nodes('a')[0].rel,'noopener noreferrer');
 assert.match(f.text(),/충돌 자료 있음 · 확정 판단에 사용 금지/);assert.match(f.text(),/123,000 KRW/);assert.ok(f.text().includes(new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'medium',timeStyle:'short'}).format(new Date('2026-09-01T00:00:00.000Z'))));assert.match(f.text(),/우리 회사 낙찰 여부는 확인되지/);
});
test('one flight, empty scan progress, manual next replaces page and failed request retries same cursor',async t=>{
 const calls=[];let resolve,fail=true;const f=fixture(t,async p=>{calls.push(p);if(calls.length===1)return new Promise(r=>{resolve=r;});if(fail)throw Object.assign(Error('not shown'),{status:503});return page([item(21)]);});
 f.find('계약 참고자료 불러오기').click();assert.equal(calls.length,1);resolve(page([],hash(20),20));await tick();assert.match(f.text(),/다음 범위를 확인/);assert.equal(calls.length,1);
 f.find('다음 계약 참고자료').click();await tick();assert.equal(f.nodes('article').length,0);fail=false;f.find('계약 참고자료 조회 재시도').click();await tick();
 assert.equal(calls[1],calls[2]);assert.match(calls[2],new RegExp('afterId='+hash(20)));assert.equal(f.nodes('article').length,1);assert.equal(f.find('다음 계약 참고자료').hidden,true);
});
test('next page leaves unrelated drafts intact and restart is explicit',async t=>{
 const calls=[];const f=fixture(t,async p=>{calls.push(p);return calls.length===1?page(Array.from({length:20},(_,i)=>item(i+1)),hash(20),20):page([item(21)]);});
 const draft=new Element('textarea');draft.value='미저장 메모';f.host.append(draft);await tick();f.find('다음 계약 참고자료').click();await tick();assert.equal(f.nodes('article').length,1);assert.equal(draft.value,'미저장 메모');assert.ok(f.host.children.includes(draft));
 f.find('계약 참고자료 처음부터').click();await tick();assert.ok(!calls[2].includes('afterId'));
});
test('source change clears prior page and locks; late response after dispose cannot restore data',async t=>{
 let resolve;const f=fixture(t,()=>new Promise(r=>{resolve=r;}));f.component.updateTender({id:'t',source:{revisionId:'new'},official:{noticeNumber:'R26TEST'}});resolve(page());await tick();assert.equal(f.nodes('article').length,0);assert.match(f.text(),/공고 원천이 변경/);assert.ok(f.nodes('button').every(x=>x.disabled));
 const late=fixture(t,()=>new Promise(r=>{resolve=r;}));late.component.dispose();resolve(page());await tick();assert.equal(late.host.children.length,0);
});
test('authentication and malformed responses fail closed without raw errors',async t=>{
 for(const result of [Object.assign(Error('PRIVATE'),{status:401}),{...page(),tenderRevisionId:'new'},page([{...item(1),linkage:'WIN_VERIFIED'}])]){
  const f=fixture(t,async()=>{if(result instanceof Error)throw result;return result;});await tick();assert.equal(f.nodes('article').length,0);assert.ok(f.nodes('button').every(x=>x.disabled));assert.ok(!f.text().includes('PRIVATE'));
 }
});
