import test from 'node:test';
import assert from 'node:assert/strict';
import {koreanDeadlineToUtc,utcDeadlineToKorean,validateAssigneePage,mountAssigneePicker} from '../public/workflow-assignee.js';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
test('Korean deadline uses explicit +09 independent of host timezone and preserves milliseconds',()=>{
 assert.equal(koreanDeadlineToUtc('2026-09-10T18:00'),'2026-09-10T09:00:00.000Z');
 assert.equal(koreanDeadlineToUtc('2026-01-01T00:01:02.123'),'2025-12-31T15:01:02.123Z');
 assert.equal(utcDeadlineToKorean('2025-12-31T15:01:02.123Z'),'2026-01-01T00:01:02.123');assert.equal(koreanDeadlineToUtc(''),null);assert.equal(utcDeadlineToKorean(null),'');
 for(const s of ['2026-02-29T12:00','2026-01-01T24:00','2026-09-10','2026-09-10T18:00Z','2026-09-10T18:00+09:00','0000-01-01T00:00','9999-12-31T00:00'])assert.throws(()=>koreanDeadlineToUtc(s));
 assert.equal(koreanDeadlineToUtc('2028-02-29T09:00'),'2028-02-29T00:00:00.000Z');
 for(const v of ['2026-09-10T09:00:00.000Z','2026-09-10T23:59:59.999Z'])assert.equal(koreanDeadlineToUtc(utcDeadlineToKorean(v)),v);
});
test('member pages validate exact minimal fields and monotonic unique continuation',()=>{
 const items=Array.from({length:100},(_,n)=>({id:id(n+1),name:'동명이인'}));assert.equal(validateAssigneePage({items,nextAfterId:id(100)}).items.length,100);
 for(const v of [{items:[items[0]],nextAfterId:items[0].id},{items:[{...items[0],email:'private'}],nextAfterId:null},{items:[items[1],items[0]],nextAfterId:null},{items:[],nextAfterId:id(5)}])assert.throws(()=>validateAssigneePage(v));
 assert.throws(()=>validateAssigneePage({items:[items[0]],nextAfterId:null},null,new Set([items[0].id])));
});
class Element{constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.events={};this.value='';}append(...nodes){for(const n of nodes){n.parent=this;this.children.push(n);}}setAttribute(k,v){this[k]=v;}addEventListener(k,fn){this.events[k]=fn;}all(){return this.children.flatMap(n=>[n,...n.all()]);}querySelectorAll(s){return this.all().filter(n=>n.tag===s);}remove(){this.parent.children=this.parent.children.filter(n=>n!==this);}fire(){return this.events.click?.();}}
const tick=()=>new Promise(r=>setImmediate(r));
test('actual picker preserves assigned-not-loaded value across pages, handles errors and disposal',async t=>{
 const prior=globalThis.document;globalThis.document={createElement:tag=>new Element(tag)};t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
 const host=new Element('host'),calls=[];let fail=true;
 const picker=mountAssigneePicker({host,tenderId:'t',selectedId:id(101),request:async path=>{calls.push(path);if(fail)throw Error('private');return path.includes('afterId')?{items:[{id:id(101),name:'마지막 담당자'}],nextAfterId:null}:{items:Array.from({length:100},(_,n)=>({id:id(n+1),name:'동명이인'})),nextAfterId:id(100)};}});
 await tick();assert.throws(()=>picker.read());fail=false;await host.all().find(n=>n.tag==='button').fire();assert.throws(()=>picker.read());assert.equal(host.all().find(n=>n.tag==='select').value,id(101));await host.all().find(n=>n.tag==='button').fire();assert.equal(picker.read(),id(101));assert.ok(calls.at(-1).includes('afterId'));assert.equal(host.all().filter(n=>n.tag==='option'&&n.value===id(101)).length,1);
 picker.dispose();
 const readonlyHost=new Element('host'),readonly=mountAssigneePicker({host:readonlyHost,tenderId:'t',selectedId:id(1),readOnly:true,request:async()=>({items:[{id:id(1),name:'조회용 담당자'}],nextAfterId:null})});await tick();assert.equal(readonlyHost.all().find(n=>n.tag==='select').disabled,true);assert.equal(readonly.read(),id(1));readonly.dispose();
 let resolve;const late=new Element('host'),disposed=mountAssigneePicker({host:late,tenderId:'t',selectedId:null,request:()=>new Promise(r=>{resolve=r;})});disposed.dispose();resolve({items:[{id:id(1),name:'late'}],nextAfterId:null});await tick();assert.equal(late.all().filter(n=>n.tag==='option').length,1);
});
