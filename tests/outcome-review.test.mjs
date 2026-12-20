import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mountOutcomeReview,validateOutcomeStatus} from '../public/outcome-review.js';
import {validateWorkflowDetail} from '../public/workflow-detail.js';
import {initialWorkflow} from '../src/domain/workflow.mjs';
const id='a'.repeat(64),awardId='b'.repeat(64),org=randomUUID(),actor=randomUUID(),at='2026-09-09T00:00:00.000Z';
const meta=()=>({dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID()});
const view=()=>({...meta(),organizationId:org,tenderId:id,asOf:at,observation:'LOCKED_TRANSACTION',workflowVersion:4,status:'READY',reason:null,candidate:{awardId,outcome:'WON',observedAt:at,expiresAt:'2026-09-09T00:15:00.000Z',noticeNo:'N',noticeOrd:'001',bidClsfcNo:'1',rbidNo:'000'}});
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.dataset={};this.value='';this.checked=false;this.disabled=false;this.hidden=false;}
 append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){this.children=[];this.append(...ns);}remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
 setAttribute(k,v){this[k]=v;}addEventListener(k,f){(this.events[k]??=[]).push(f);}all(){return this.children.flatMap(n=>[n,...n.all()]);}querySelectorAll(tag){return this.all().filter(n=>n.tag===tag);}
 fire(type){const e={preventDefault(){}};for(let n=this;n;n=n.parent)for(const fn of n.events[type]??[])fn(e);}
}
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t){
 const previous={document:globalThis.document,window:globalThis.window};globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={confirm:()=>true,addEventListener(){}};
 t.after(()=>Object.assign(globalThis,previous));
 const host=new Element('div'),calls=[];let v=view(),failure=0,late=null,clock=0,allow=true,saved=0,refreshView={...meta(),organizationId:org,tenderId:id,asOf:at,enabled:false,job:null};
 const request=async(path,options={})=>{calls.push({path,options});if(path.endsWith('/outcome-refresh'))return structuredClone(refreshView);if(options.method!=='POST'){if(late)return late;return structuredClone(v);}if(failure===200)return {};if(failure)throw Object.assign(Error('PRIVATE_ERROR'),{status:failure});
  const c=JSON.parse(options.body),kind=c.type==='CONFIRM_WIN'?'WON':'LOST';const state={...initialWorkflow(),status:kind,version:c.expectedVersion+1,reason:c.payload.reason,submission:{submittedAt:at,confirmerId:actor,waiverReason:null},outcome:{kind,awardId:c.payload.awardId,reason:c.payload.reason}};
  v={...v,status:'UNAVAILABLE',reason:'NOT_SUBMITTED',candidate:null,workflowVersion:state.version};return {...meta(),workflow:{organizationId:org,tenderId:id,state,auditEventId:randomUUID()}};
 };
 const panel=mountOutcomeReview({host,tenderId:id,request,csrf:()=> 'csrf',validateState:validateWorkflowDetail,beforeSave:()=>allow,onSaved:async()=>{saved++;},clock:()=>clock});t.after(()=>panel.dispose());
 const button=text=>host.all().find(n=>n.tag==='button'&&n.textContent===text),reason=()=>host.all().find(n=>n.tag==='textarea'),ack=()=>host.all().find(n=>n.tag==='input');
 const submit=()=>host.all().find(n=>n.tag==='form').fire('submit');
 const fill=()=>{reason().value='<script>literal</script> reviewed';reason().fire('input');ack().checked=true;};
 return {panel,host,calls,button,reason,ack,submit,fill,saved:()=>saved,setFailure:n=>failure=n,setView:n=>v=n,setLate:p=>late=p,setClock:n=>clock=n,setAllow:n=>allow=n,setRefresh:n=>refreshView=n};
}
test('status DTO rejects unknown fields, wrong tenant, stale expiry and invented scope',()=>{
 assert.equal(validateOutcomeStatus(view(),id).candidate.rbidNo,'000');
 for(const change of [v=>delete v.authMode,v=>v.extra=true,v=>v.candidate.fingerprint='secret',v=>v.candidate.expiresAt=at,v=>v.candidate.rbidNo=0,v=>v.candidate.outcome='UNKNOWN',v=>v.reason='OK']){const v=view();change(v);assert.throws(()=>validateOutcomeStatus(v,id));}
 assert.throws(()=>validateOutcomeStatus(view(),id,randomUUID()));
});
test('refresh activity and malformed status invalidate previous proof without discarding reason; completed empty source never becomes LOSS',async t=>{
 const f=fixture(t);await tick();f.fill();const j={id:randomUUID(),requestId:randomUUID(),workflowVersion:4,status:'PENDING',queuedAt:at,startedAt:null,completedAt:null,runId:null,requests:0,code:null};
 f.setRefresh({...meta(),organizationId:org,tenderId:id,asOf:at,enabled:true,job:j});f.button('재수집 상태 조회').fire('click');await tick();f.submit();await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);assert.equal(f.reason().value,'<script>literal</script> reviewed');assert.equal(f.ack().checked,false);
 f.setRefresh({invalid:true});f.button('낙찰 근거 최신 조회').fire('click');await tick();assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);
 f.setRefresh({...meta(),organizationId:org,tenderId:id,asOf:at,enabled:true,job:{...j,status:'SUCCEEDED',startedAt:at,completedAt:at,runId:randomUUID(),requests:1}});
 f.setView({...view(),status:'UNAVAILABLE',reason:'EVIDENCE_UNAVAILABLE',candidate:null});f.button('낙찰 근거 최신 조회').fire('click');await tick();assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);assert.equal(f.reason().value,'<script>literal</script> reviewed');assert.ok(!f.host.all().some(n=>n.tag==='h4'&&n.textContent.includes('패찰 근거')));
});
test('UI requires current proof, explicit acknowledgement, reason and parent gate; sends correct source command',async t=>{
 const f=fixture(t);await tick();f.submit();await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);f.fill();f.setAllow(false);f.submit();await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
 f.setAllow(true);f.submit();await tick();const c=JSON.parse(f.calls.find(c=>c.options.method==='POST').options.body);assert.equal(c.type,'CONFIRM_WIN');assert.equal(c.payload.awardId,awardId);assert.equal(c.expectedVersion,4);assert.equal(c.payload.reason,'<script>literal</script> reviewed');assert.equal(f.saved(),1);assert.equal(f.reason().value,'');
});
test('ambiguous and malformed success freeze exact retry and block leave without clearing reason',async t=>{
 for(const failure of [503,200])await t.test(String(failure),async t=>{
  const f=fixture(t);await tick();f.fill();f.setFailure(failure);f.submit();await tick();assert.equal(f.panel.canLeave(),false);assert.equal(f.reason().value,'<script>literal</script> reviewed');const original=f.calls.find(c=>c.options.method==='POST').options.body;
  f.setFailure(0);f.button('결과 동일 요청 재시도').fire('click');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').at(-1).options.body,original);assert.equal(f.saved(),1);
 });
});
test('expiry and invalidation cannot submit old proof; failed lookup preserves reason without stale confirmed heading',async t=>{
 const f=fixture(t);await tick();f.fill();f.setClock(900000);f.submit();await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);assert.equal(f.ack().checked,false);
 let done;f.setLate(new Promise(r=>done=r));f.button('낙찰 근거 최신 조회').fire('click');f.panel.invalidate();done(view());await tick();assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);assert.ok(!f.host.all().some(n=>n.tag==='h4'&&n.textContent.includes('확인됨')));assert.equal(f.reason().value,'<script>literal</script> reviewed');
});
test('LOST proof sends source-linked LOSS and 409 locks while preserving draft',async t=>{
 const f=fixture(t),v=view();v.candidate.outcome='LOST';f.setView(v);await tick();f.button('낙찰 근거 최신 조회').fire('click');await tick();f.fill();f.setFailure(409);f.submit();await tick();const c=JSON.parse(f.calls.find(c=>c.options.method==='POST').options.body);assert.equal(c.type,'CONFIRM_LOSS');assert.equal(c.payload.awardId,awardId);assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);assert.equal(f.reason().value,'<script>literal</script> reviewed');assert.ok(!f.host.all().some(n=>n.textContent?.includes('PRIVATE_ERROR')));
});
test('expired response latency and denied writes remove confirmed candidate from DOM',async t=>{
 for(const status of [401,403,409])await t.test(String(status),async t=>{
  const f=fixture(t);await tick();f.fill();f.setFailure(status);f.submit();await tick();assert.ok(!f.host.all().find(n=>n.className==='outcome-summary').all().some(n=>n.tag==='h4'));assert.equal(f.ack().checked,false);assert.equal(f.reason().value,'<script>literal</script> reviewed');
 });
 await t.test('request round-trip deducted from TTL',async t=>{
  const f=fixture(t);await tick();let done;f.setLate(new Promise(r=>done=r));f.button('낙찰 근거 최신 조회').fire('click');f.setClock(900001);done(view());await tick();assert.ok(!f.host.all().find(n=>n.className==='outcome-summary').all().some(n=>n.tag==='h4'));assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);
 });
});
