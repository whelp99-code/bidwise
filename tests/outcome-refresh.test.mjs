import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mountOutcomeRefresh,validateRefreshJob,validateRefreshStatus,validateRefreshWrite} from '../public/outcome-refresh.js';
import {isPanelForbidden} from '../public/workspace.js';
const tenderId='a'.repeat(64),organizationId=randomUUID(),at='2026-09-09T00:00:00.000Z';
const meta=()=>({dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID()});
const job=()=>({id:randomUUID(),requestId:randomUUID(),workflowVersion:4,status:'PENDING',queuedAt:at,startedAt:null,completedAt:null,runId:null,requests:0,code:null});
const status=(j=null)=>({...meta(),organizationId,tenderId,asOf:at,enabled:true,job:j});
const terminal=(state)=>({...job(),status:state,startedAt:at,completedAt:at,runId:randomUUID(),requests:1,code:state==='SUCCEEDED'?null:'TIMEOUT'});
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.dataset={};}
 append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){this.children=[];this.append(...ns);}remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
 setAttribute(k,v){this[k]=v;}addEventListener(k,f){(this.events[k]??=[]).push(f);}all(){return this.children.flatMap(n=>[n,...n.all()]);}fire(k){for(const f of this.events[k]??[])f();}
}
const tick=()=>new Promise(r=>setImmediate(r));
test('403 panel handling matches only known paths and methods, not company prefix lookalikes',()=>{
 for(const path of ['/api/v1/company-profile','/api/v1/company-profile/evidence','/api/v1/company-profile/reviews','/api/v1/company-profile/identity',`/api/v1/tenders/${tenderId}/outcome-refresh`])for(const method of ['GET','POST'])assert.equal(isPanelForbidden(path,method),true);
 assert.equal(isPanelForbidden(`/api/v1/company-profile/evidence?afterId=${randomUUID()}`),true);
 assert.equal(isPanelForbidden(`/api/v1/company-profile/evidence/${randomUUID()}`),true);
 for(const [path,method] of [['/api/v1/company-profile-unknown','GET'],['/api/v1/company-profile/unknown','POST'],['/api/v1/company-profile','DELETE'],[`/api/v1/company-profile/evidence/${randomUUID()}`,'POST'],[`/api/v1/tenders/${tenderId}/outcome-refresh-extra`,'GET'],[`/api/v1/tenders/${tenderId}/outcome-refresh`,'PUT'],['/api/v1/session','GET'],['/api/v1/dashboard','GET']])assert.equal(isPanelForbidden(path,method),false);
});
function fixture(t){
 const old={document:globalThis.document,window:globalThis.window};globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={confirm:()=>true};t.after(()=>Object.assign(globalThis,old));
 let read=status(),failure=0,allowed=true,contextWait=null;const host=new Element('div'),calls=[];
 const context={organizationId,workflowVersion:9,reason:'EVIDENCE_UNAVAILABLE'};
 const request=async(path,options={})=>{calls.push({path,options});if(options.method!=='POST')return structuredClone(read);
  if(failure===202)return {};if(failure)throw Object.assign(Error('RAW_PRIVATE_ERROR'),{status:failure});
  const c=JSON.parse(options.body);return {...meta(),job:{...job(),requestId:c.requestId,workflowVersion:c.expectedVersion},replayed:false};
 };
 const panel=mountOutcomeRefresh({host,tenderId,request,csrf:()=> 'csrf',beforeRequest:()=>allowed,getContext:async()=>contextWait?await contextWait:context});t.after(()=>panel.dispose());
 return {panel,host,calls,context,button:text=>host.all().find(n=>n.tag==='button'&&n.textContent===text),setRead:v=>read=v,setFailure:v=>failure=v,setAllowed:v=>allowed=v,setWait:v=>contextWait=v};
}
test('refresh DTO exact tenant, metadata, state/date/budget/code and command binding',()=>{
 const cases=[job(),{...job(),status:'RUNNING',startedAt:at},...['SUCCEEDED','FAILED','INTERRUPTED'].map(terminal)];
 for(const j of cases)assert.equal(validateRefreshStatus(status(j),tenderId).job.status,j.status);
 for(const mutate of [j=>j.extra='secret',j=>j.requests=21,j=>j.workflowVersion=0,j=>j.code='PRIVATE_ERROR',j=>j.status='DONE',j=>j.startedAt=at,j=>j.runId=randomUUID()]){const j=job();mutate(j);assert.throws(()=>validateRefreshJob(j));}
 for(const j of [{...terminal('SUCCEEDED'),runId:null},{...terminal('SUCCEEDED'),code:'TIMEOUT'},{...terminal('FAILED'),code:null},{...terminal('FAILED'),completedAt:'2026-09-08T00:00:00.000Z'},{...job(),status:'RUNNING',startedAt:at,requests:1}])assert.throws(()=>validateRefreshJob(j));
 for(const mutate of [v=>delete v.authMode,v=>v.organizationId=randomUUID(),v=>v.enabled='true',v=>v.job.queuedAt='2026-09-10T00:00:00.000Z',v=>v.privateHash='secret']){const v=status(job());mutate(v);assert.throws(()=>validateRefreshStatus(v,tenderId,organizationId));}
 const j=job(),c={requestId:j.requestId,expectedVersion:j.workflowVersion},v={...meta(),job:j,replayed:true};validateRefreshWrite(v,c);
 assert.throws(()=>validateRefreshWrite(v,{...c,requestId:randomUUID()}));assert.throws(()=>validateRefreshWrite(v,{...c,expectedVersion:5}));assert.throws(()=>validateRefreshWrite({...v,privateHash:'secret'},c));
});
test('new request reads current workflow version, not latest job version; no auto POST and guards active states',async t=>{
 const f=fixture(t);assert.equal(f.panel.blocksOutcome(),true);await f.panel.load();assert.equal(f.calls.length,1);assert.equal(f.panel.blocksOutcome(),false);
 f.setRead(status(terminal('SUCCEEDED')));await f.panel.load();f.button('원천 재수집 요청').fire('click');await tick();
 const command=JSON.parse(f.calls.find(c=>c.options.method==='POST').options.body);assert.equal(command.expectedVersion,9);assert.deepEqual(Object.keys(command).sort(),['expectedVersion','requestId']);assert.equal(f.panel.blocksOutcome(),true);assert.equal(f.panel.canLeave(),true);
 const count=f.calls.length;f.button('원천 재수집 요청').fire('click');await tick();assert.equal(f.calls.length,count);
 f.setRead(status({...job(),status:'RUNNING',startedAt:at}));await f.panel.load();assert.equal(f.panel.blocksOutcome(),true);
 for(const state of ['FAILED','INTERRUPTED','SUCCEEDED']){f.setRead(status(terminal(state)));await f.panel.load();assert.equal(f.panel.blocksOutcome(),false);}
});
test('ambiguous 503 or malformed202 preserves exact command, blocks GET and leave even if another reviewer latest job changes',async t=>{
 for(const failure of [503,202])await t.test(String(failure),async t=>{
  const f=fixture(t);await f.panel.load();f.setFailure(failure);f.button('원천 재수집 요청').fire('click');await tick();const original=f.calls.at(-1).options.body;
  assert.equal(f.panel.canLeave(),false);assert.equal(f.panel.blocksOutcome(),true);assert.equal(f.button('재수집 동일 요청 재시도').hidden,false);
  f.setRead(status(terminal('SUCCEEDED')));const count=f.calls.length;assert.equal(await f.panel.load(),false);assert.equal(f.calls.length,count);
  f.setFailure(0);f.button('재수집 동일 요청 재시도').fire('click');await tick();assert.equal(f.calls.at(-1).options.body,original);assert.equal(f.panel.canLeave(),true);
  assert.ok(!f.host.all().some(n=>n.textContent?.includes('RAW_PRIVATE_ERROR')));
 });
});
test('closed 403/409 unlock exact pending but keep new request and outcome blocked until successful status read',async t=>{
 for(const code of [403,409])await t.test(String(code),async t=>{
  const f=fixture(t);await f.panel.load();f.setFailure(code);f.button('원천 재수집 요청').fire('click');await tick();assert.equal(f.panel.canLeave(),true);assert.equal(f.panel.blocksOutcome(),true);assert.equal(f.button('원천 재수집 요청').disabled,true);assert.equal(f.button('재수집 동일 요청 재시도').hidden,true);
  f.setRead({...status(),enabled:false});await f.panel.load();assert.equal(f.button('원천 재수집 요청').disabled,true);assert.equal(f.panel.blocksOutcome(),false);
 });
});
test('parent edit during context lookup prevents POST; disposed panel ignores late context',async t=>{
 for(const disposed of [false,true])await t.test(String(disposed),async t=>{
  const f=fixture(t);await f.panel.load();let done;f.setWait(new Promise(r=>done=r));f.button('원천 재수집 요청').fire('click');await tick();assert.equal(f.panel.canLeave(),false);
  if(disposed)f.panel.dispose();else f.setAllowed(false);done(f.context);await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);if(disposed)assert.equal(f.host.children.length,0);
 });
});
