import test from 'node:test';
import assert from 'node:assert/strict';
import {initialWorkflow} from '../src/domain/workflow.mjs';
import {mountContractLink} from '../public/contract-link.js';
import {mountSubmissionScope} from '../public/submission-scope.js';
import {mountWorkflowDetail,validateWorkflowDetail} from '../public/workflow-detail.js';
import {mountTenderConditions} from '../public/tender-conditions.js';
import {mountOutcomeReview} from '../public/outcome-review.js';
import {mountOutcomeRefresh} from '../public/outcome-refresh.js';

class Element{
 constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.events={};this.value='';this.checked=false;this.disabled=false;}
 append(...children){for(const child of children){child.parent=this;this.children.push(child);}}
 replaceChildren(...children){this.children=[];this.append(...children);}
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
 setAttribute(key,value){this[key]=String(value);}
 addEventListener(key,fn){(this.events[key]??=[]).push(fn);}
 all(){return this.children.flatMap(n=>[n,...n.all()]);}
 querySelectorAll(selector){return this.all().filter(n=>selector.split(',').includes(n.tag));}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const kinds=[
 ['contract-link',o=>mountContractLink(o)],
 ['submission-scope',o=>mountSubmissionScope(o)],
 ['workflow-detail',o=>mountWorkflowDetail(o)],
 ['conditions',o=>mountTenderConditions(o)],
 ['outcome-review',o=>mountOutcomeReview({...o,validateState:validateWorkflowDetail})],
 ['outcome-refresh',o=>{const p=mountOutcomeRefresh({...o,getContext:async()=>assert.fail('no mutation preparation')});void p.load();return p;}],
];
for(const [kind,mount]of kinds)test(`${kind}: pending read without draft does not trap navigation or unload; late rejection stays disposed`,async()=>{
 const previous={document:globalThis.document,window:globalThis.window},host=new Element('host'),unloads=[],rejects=[];let confirms=0,reads=0,panel;
 globalThis.document={createElement:tag=>new Element(tag)};
 globalThis.window={confirm:()=>{confirms++;return false;},addEventListener:(type,fn)=>{if(type==='beforeunload')unloads.push(fn);}};
 try{
  const request=(_path,options)=>{assert.ok(!options||options.method==='GET','no workflow write');reads++;return new Promise((_resolve,reject)=>rejects.push(reject));};
  panel=mount({host,tenderId:'t',sourceRevision:'r',tender:{id:'t',internal:initialWorkflow(),allowedActions:[]},request,csrf:()=>assert.fail('read needs no CSRF')});await tick();assert.ok(reads>0);
  assert.equal(panel.canLeave(),true);assert.equal(confirms,0);
  let prevented=0;for(const handler of unloads)handler({preventDefault(){prevented++;},returnValue:undefined});assert.equal(prevented,0);
 }finally{
  panel?.dispose();for(const reject of rejects)reject(Error('SYNTHETIC_LATE_READ_FAILURE'));await tick();await tick();assert.equal(host.children.length,0);
  for(const [key,value]of Object.entries(previous))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});
