import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConditionValue, validateConditionGroups, validateConditionsResponse, mountTenderConditions } from '../public/tender-conditions.js';
import { validateTenderConditionsCommand } from '../src/domain/tender-conditions.mjs';
const empty=()=>({LICENSE:null,REGION:null,CERTIFICATION:null,GOODS:null,PERFORMANCE:null,JOINT_VENTURE:null});
const evidence={sourceLabel:'공고',location:'1항',quote:'원문\n조건',rightsConfirmed:true};
test('condition UI keeps leading zeros, false and zero; rejects blank, coercion, duplicate codes',()=>{
 assert.deepEqual(parseConditionValue('codes','0040\n0001'),['0040','0001']);assert.equal(parseConditionValue('integer','0'),0);assert.equal(parseConditionValue('boolean','false'),false);
 for(const [type,value] of [['codes',''],['codes','0040\n'],['codes','0040\n0040'],['codes',' 0040'],['integer','-1'],['integer','1e3'],['integer','9007199254740992'],['boolean','yes']])assert.throws(()=>parseConditionValue(type,value));
});
test('UI six groups and OR/AND contract matches server without unknown becoming unrestricted',()=>{
 const groups={...empty(),LICENSE:{alternatives:[[{field:'codes',operator:'ALL_OF',value:['0040']}],[{field:'codes',operator:'ANY_OF',value:['0050']}]],evidence},GOODS:{alternatives:[],evidence},PERFORMANCE:{alternatives:[[{field:'amount',operator:'MINIMUM',value:0}]],evidence},JOINT_VENTURE:{alternatives:[[{field:'enabled',operator:'EQUALS',value:false}]],evidence}};
 assert.equal(validateConditionGroups(groups),groups);assert.equal(groups.REGION,null);
 assert.deepEqual(validateTenderConditionsCommand({requestId:'11111111-1111-4111-8111-111111111111',expectedVersion:0,sourceRevision:'r1',type:'SAVE_DRAFT',payload:{groups}}).payload.groups,groups);
 for(const group of [{alternatives:[[]],evidence},{alternatives:[],evidence:{...evidence,rightsConfirmed:false}},{alternatives:[[{field:'code',operator:'ANY_OF',value:['0040']}]],evidence}])assert.throws(()=>validateConditionGroups({...empty(),LICENSE:group}));
});
test('UI current response rejects cross-tender and incoherent effective approval',()=>{
 const v={tenderId:'t',sourceRevision:'r2',sourceStatus:'CURRENT',capabilities:{edit:true,review:false},requirements:null};assert.equal(validateConditionsResponse(v,'t'),v);assert.throws(()=>validateConditionsResponse(v,'other'));
 const r={version:1,sourceRevision:'r1',sourcePayloadHash:'a'.repeat(64),payloadHash:'b'.repeat(64),recordedAt:'2026-09-09T00:00:00.000Z',scope:'HUMAN_TRANSCRIPTION_NOT_LEGAL_ELIGIBILITY',status:'APPROVED',effectiveStatus:'STALE_SOURCE',reason:'원문 대조',groups:empty()};
 assert.ok(validateConditionsResponse({...v,requirements:r},'t'));assert.throws(()=>validateConditionsResponse({...v,requirements:{...r,effectiveStatus:'APPROVED'}},'t'));
 assert.throws(()=>validateConditionsResponse({...v,capabilities:{edit:false,review:true}},'t'));assert.throws(()=>validateConditionsResponse({...v,requirements:undefined},'t'));
});

// Small DOM event adapter runs the real component; browser tests separately verify native layout/disabled behavior.
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.events={};this.value='';this.checked=false;this.disabled=false;}
 append(...nodes){for(const n of nodes){n.parent=this;this.children.push(n);}}
 replaceChildren(...nodes){for(const n of this.children)n.parent=null;this.children=[];this.append(...nodes);}
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}
 setAttribute(k,v){this[k]=String(v);}
 addEventListener(k,fn){(this.events[k]??=[]).push(fn);}
 all(){return this.children.flatMap(x=>[x,...x.all()]);}
 querySelectorAll(selector){return this.all().filter(x=>x.tag===selector);}
 fire(type){const e={preventDefault(){}};for(let n=this;n;n=n.parent)for(const fn of n.events[type]??[])fn(e);}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function mountFixture(t,request,sourceRevision='r1'){
 const previous={document:globalThis.document,window:globalThis.window},host=new Element('host');
 globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener(){},confirm:()=>false};
 const component=mountTenderConditions({host,tenderId:'t',sourceRevision,request,csrf:()=> 'csrf'});
 t.after(()=>{component.dispose();for(const [k,v] of Object.entries(previous))if(v===undefined)delete globalThis[k];else globalThis[k]=v;});
 const find=(tag,label)=>host.all().find(n=>n.tag===tag&&n.textContent===label);
 return {host,component,find,field:label=>find('label',label).children[0]};
}
const response=()=>({tenderId:'t',sourceRevision:'r1',sourceStatus:'CURRENT',capabilities:{edit:true,review:true},requirements:null});
test('real mounted condition form emits source-bound six-group command and freezes exact uncertain retry',async t=>{
 const calls=[];let fail=true;
 const f=mountFixture(t,async(path,options)=>{calls.push({path,options});if(options?.method==='POST'){if(fail)throw Object.assign(new Error('private failure'),{status:503});return {recorded:{version:999}};}return response();});await tick();
 const mode=f.field('면허·업종 확인 상태');mode.value='CONDITIONS';mode.fire('change');f.find('button','OR 대안 추가').fire('click');
 f.field('조건 값').value='0040';f.field('근거 문서명').value='공고';f.field('근거 위치').value='1항';f.field('원문 인용').value='원문 대조';f.field('공개 내용의 등록 권한을 확인했습니다.').checked=true;
 f.host.all().find(n=>n.tag==='form').fire('submit');await tick();
 const sent=JSON.parse(calls[1].options.body);assert.equal(sent.sourceRevision,'r1');assert.equal(sent.expectedVersion,0);assert.equal(sent.type,'SAVE_DRAFT');assert.equal(sent.payload.groups.REGION,null);assert.deepEqual(sent.payload.groups.LICENSE.alternatives[0][0].value,['0040']);
 assert.equal(f.find('button','조건 동일 요청 재시도').hidden,false);assert.ok(f.host.all().filter(n=>n.tag==='fieldset').every(n=>n.disabled));assert.equal(f.component.canLeave(),false);
 fail=false;f.find('button','조건 동일 요청 재시도').fire('click');await tick();await tick();assert.equal(calls[1].options.body,calls[2].options.body);assert.equal(calls[3].options,undefined);assert.ok(f.host.all().some(n=>n.textContent?.includes('조건 버전 0')));assert.ok(!f.host.all().some(n=>n.textContent?.includes('999')));
});
test('real mounted source mismatch blocks writes and post-save failed current GET stays locked',async t=>{
 let gets=0,posts=0,failGet=false;const f=mountFixture(t,async(_p,o)=>{if(o?.method==='POST'){posts++;failGet=true;return {recorded:{version:1}};}gets++;if(failGet)throw Error('get lost');return {...response(),sourceRevision:gets===1?'r2':'r1'};});await tick();
 assert.ok(f.host.all().filter(n=>n.tag==='fieldset').every(n=>n.disabled));f.host.all().find(n=>n.tag==='form').fire('submit');await tick();assert.equal(posts,0);
 f.find('button','조건 최신 정보 불러오기').fire('click');await tick();f.host.all().find(n=>n.tag==='form').fire('submit');await tick();assert.equal(posts,1);assert.ok(f.host.all().filter(n=>n.tag==='fieldset').every(n=>n.disabled));
 failGet=false;f.find('button','조건 최신 정보 불러오기').fire('click');await tick();assert.ok(f.host.all().filter(n=>n.tag==='fieldset').some(n=>!n.disabled));
});
test('real mounted disposal removes private DOM and ignores delayed response',async t=>{
 let resolve;const f=mountFixture(t,()=>new Promise(r=>{resolve=r;}));f.component.dispose();resolve(response());await tick();assert.equal(f.host.children.length,0);f.component.dispose();
});

test('real scoring context editor preserves null and rejects duplicate JSON keys before POST',async t=>{
 const {SOURCE_METRIC_DEFAULTS}=await import('../public/source-metric-values.js');
 const calls=[],f=mountFixture(t,async(p,o)=>{if(o?.method==='POST'){calls.push(JSON.parse(o.body));return {recorded:{version:1}};}return response();});await tick();
 f.field('추천 계산 범위를 원문에서 확인했습니다.').checked=true;
 f.field('추천 범위 JSON').value=JSON.stringify({...SOURCE_METRIC_DEFAULTS,categoryCodes:['001'],requiredStaff:0});
 f.field('추천 범위 근거 문서명').value='문서';f.field('추천 범위 근거 위치').value='2항';f.field('추천 범위 원문 인용').value='공개 근거';f.field('추천 범위 공개 내용 등록 권한을 확인했습니다.').checked=true;
 f.host.all().find(n=>n.tag==='form').fire('submit');await tick();await tick();assert.equal(calls.length,1);assert.equal(calls[0].payload.groups.SCORING.values.requiredStaff,0);assert.equal(calls[0].payload.groups.SCORING.values.performanceFrom,null);
 f.field('추천 계산 범위를 원문에서 확인했습니다.').checked=true;f.field('추천 범위 JSON').value='{"requiredStaff":0,"requiredStaff":5}';f.host.all().find(n=>n.tag==='form').fire('submit');await tick();assert.equal(calls.length,1);
});
