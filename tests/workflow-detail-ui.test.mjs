import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowWriter, validateWorkflowDetail, mountWorkflowDetail, validateWorkspaceDetail } from '../public/workflow-detail.js';
import { initialWorkflow, workflowActions } from '../src/domain/workflow.mjs';
const id='t',actor='11111111-1111-4111-8111-111111111111';
const tender=()=>({id,internal:initialWorkflow(),allowedActions:workflowActions(initialWorkflow(),'Reviewer')});
test('workflow current response validates identity, notes/checklist and preserves literal source',()=>{
  const v=tender();assert.equal(validateWorkflowDetail(v,id),v);
  v.internal.notes.push({id:actor,actorId:actor,text:'<script>secret()</script>',createdAt:'2026-09-09T00:00:00.000Z'});assert.equal(validateWorkflowDetail(v,id),v);
  for(const bad of [{...v,id:'other'},{...v,internal:{...v.internal,version:0}},{...v,internal:{...v.internal,notes:[...v.internal.notes,...v.internal.notes]}},{...v,internal:{...v.internal,checklist:[{id:actor,title:'항목',completed:true,required:true,evidence:null}]}}])assert.throws(()=>validateWorkflowDetail(bad,id));
});
test('workflow retry preserves exact command and request ID after ambiguous save, clears on 4xx',async()=>{
  const calls=[];let failure=503;const writer=createWorkflowWriter(async(p,o)=>{calls.push({p,o});if(failure)throw Object.assign(Error('raw'),{status:failure});return {};},()=> 'csrf',id);
  const command={type:'ADD_NOTE',payload:{text:'메모'},expectedVersion:1,requestId:actor};
  await assert.rejects(writer.send(command));command.payload.text='changed';assert.equal(writer.hasPending(),true);await assert.rejects(writer.send(command));assert.equal(calls.length,1);
  failure=0;await writer.send();assert.equal(calls[0].o.body,calls[1].o.body);assert.equal(writer.hasPending(),false);assert.equal(calls[1].o.headers['x-csrf-token'],'csrf');
  failure=409;await assert.rejects(writer.send(command));assert.equal(writer.hasPending(),false);
});
test('detail renderer rejects malformed consumed official/source/AI/derived fields',()=>{
 const value={tender:{...tender(),official:{title:null,agency:'기관',sourceUrl:null,amount:0,deadline:null},source:{revisionId:'r1',firstSeenAt:null},derived:{eligibility:'UNKNOWN'},ai:{status:'NOT_AVAILABLE'}},asOf:'2026-09-09T00:00:00.000Z'};
 assert.equal(validateWorkspaceDetail(value,id),value.tender);
 for(const change of [{official:{...value.tender.official,title:{secret:'x'}}},{official:{...value.tender.official,amount:'123'}},{source:{revisionId:{secret:'x'},firstSeenAt:null}},{derived:{eligibility:'invented'}},{ai:{status:{private:'x'}}}])assert.throws(()=>validateWorkspaceDetail({...value,tender:{...value.tender,...change}},id));
});
class Element {
 constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.events={};this.value='';this.checked=false;this.disabled=false;if(tag==='textarea')Object.defineProperty(this,'type',{get:()=> 'textarea',set(){throw Error('readonly textarea.type');}});}
 append(...nodes){for(const n of nodes){n.parent=this;this.children.push(n);}}
 replaceChildren(...nodes){this.children=[];this.append(...nodes);}
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}
 setAttribute(k,v){this[k]=String(v);}
 addEventListener(k,fn){(this.events[k]??=[]).push(fn);}
 all(){return this.children.flatMap(x=>[x,...x.all()]);}
 querySelectorAll(s){return this.all().filter(x=>x.tag===s);}
 fire(type){const e={preventDefault(){}};for(let n=this;n;n=n.parent)for(const fn of n.events[type]??[])fn(e);}
}
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t,request,initial=tender(),onChanged=()=>{}){
 const prior={document:globalThis.document,window:globalThis.window},host=new Element('host');
 globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={addEventListener(){},confirm:()=>false};
 const component=mountWorkflowDetail({host,tender:initial,request,csrf:()=> 'csrf',onChanged});
 t.after(()=>{component.dispose();for(const[k,v]of Object.entries(prior))if(v===undefined)delete globalThis[k];else globalThis[k]=v;});
 const find=(tag,label)=>host.all().find(x=>x.tag===tag&&x.textContent===label);
 return {host,component,find,field:label=>find('label',label).children[0],submit:label=>find('button',label).parent.parent.fire('submit')};
}
test('mounted workflow guards multiple drafts, freezes ambiguous write, current GET overrides replay',async t=>{
 const calls=[];let failure=true;const f=fixture(t,async(p,o)=>{calls.push({p,o});if(o){if(failure)throw Object.assign(Error('private'),{status:503});return {workflow:{state:{version:999}}};}return p.includes('/events')?{events:[]}:{tender:tender()};});await tick();
 f.field('메모 내용').value='메모';f.field('메모 내용').fire('input');f.field('항목 제목').value='다른 초안';f.field('항목 제목').fire('input');f.submit('메모 저장');await tick();assert.equal(calls.filter(x=>x.o).length,0);
 globalThis.window.confirm=()=>true;f.find('button','업무 최신 정보 불러오기').fire('click');await tick();await tick();
 f.field('메모 내용').value='안전한 메모';f.field('메모 내용').fire('input');f.submit('메모 저장');await tick();assert.equal(f.component.canLeave(),false);assert.ok(f.host.all().filter(x=>x.tag==='fieldset').every(x=>x.disabled));
 failure=false;f.find('button','업무 동일 요청 재시도').fire('click');await tick();await tick();const posts=calls.filter(x=>x.o);assert.equal(posts.length,2);assert.equal(posts[0].o.body,posts[1].o.body);assert.ok(f.host.all().some(x=>x.textContent?.includes('버전 1')));assert.ok(!f.host.all().some(x=>x.textContent?.includes('999')));
});

test('manual reload and save each notify current detail once; rejected reload never notifies',async t=>{
 const changes=[];let failure=false,version=2;
 const f=fixture(t,async(p,o)=>{if(o)return {};if(p.includes('/events'))return {events:[]};if(failure)throw Error('unavailable');return {tender:{...tender(),internal:{...initialWorkflow(),version},official:{deadline:version===2?null:'2026-09-13T00:00:00.000Z'}}};},tender(),v=>changes.push(v));await tick();
 assert.equal(changes.length,0);f.find('button','업무 최신 정보 불러오기').fire('click');await tick();await tick();assert.equal(changes.length,1);assert.equal(changes[0].official.deadline,null);
 version=3;f.field('메모 내용').value='내부 합성 메모';f.submit('메모 저장');await tick();await tick();assert.equal(changes.length,2);assert.equal(changes[1].internal.version,3);assert.equal(changes[1].official.deadline,'2026-09-13T00:00:00.000Z');
 failure=true;f.find('button','업무 최신 정보 불러오기').fire('click');await tick();assert.equal(changes.length,2);
});
test('disposed manual reload never notifies a late refreshed detail',async t=>{
 let resolve;const changes=[];const f=fixture(t,p=>p.includes('/events')?Promise.resolve({events:[]}):new Promise(r=>{resolve=r;}),tender(),v=>changes.push(v));await tick();
 f.find('button','업무 최신 정보 불러오기').fire('click');await tick();f.component.dispose();resolve({tender:tender()});await tick();assert.equal(changes.length,0);
});
test('mounted workflow 409 preserves draft and locks writes; disposal ignores late event response',async t=>{
 const f=fixture(t,async(p,o)=>{if(o)throw Object.assign(Error('raw'),{status:409,code:'STALE_VERSION'});return p.includes('/events')?{events:[]}:{tender:tender()};});await tick();
 f.field('메모 내용').value='충돌시 보존';f.field('메모 내용').fire('input');f.submit('메모 저장');await tick();assert.equal(f.field('메모 내용').value,'충돌시 보존');assert.ok(f.host.all().filter(x=>x.tag==='fieldset').every(x=>x.disabled));assert.equal(f.component.canLeave(),false);
 f.component.dispose();assert.equal(f.host.children.length,0);
});
test('failed current reload clears stale audit and delayed events cannot remount after disposal',async t=>{
 let fail=false;const f=fixture(t,async(p)=>{if(p.includes('/events'))return {events:[{id:actor,actorId:actor,type:'ADD_NOTE',occurredAt:'2026-09-09T00:00:00.000Z'}]};if(fail)throw Error('unavailable');return {tender:tender()};});await tick();
 assert.ok(f.host.all().some(x=>x.textContent?.includes('수행자')));fail=true;f.find('button','업무 최신 정보 불러오기').fire('click');await tick();assert.ok(!f.host.all().some(x=>x.textContent?.includes('수행자')));assert.ok(f.host.all().some(x=>x.textContent?.includes('감사 이력을 표시하지')));
 let resolve;const late=fixture(t,()=>new Promise(r=>{resolve=r;}));late.component.dispose();resolve({events:[]});await tick();assert.equal(late.host.children.length,0);
});

test('approval UI blocks FAIL and requires named assignee reason and explicit UNKNOWN acknowledgement',async t=>{
 const current=()=>({id,internal:{...initialWorkflow(),status:'REVIEWING',version:2},derived:{eligibility:'UNKNOWN'},allowedActions:['ASSIGN','APPROVE_PARTICIPATION']});
 const posts=[];const request=async(p,o)=>{if(o){posts.push(JSON.parse(o.body));return {};}if(p.includes('/assignees'))return {items:[{id:actor,name:'담당자'}],nextAfterId:null};return p.includes('/events')?{events:[]}:{tender:current()};};
 const f=fixture(t,request,current());await tick();globalThis.window.confirm=()=>true;
 const sets=f.host.all().filter(x=>x.tag==='fieldset'),approval=sets.find(s=>s.children.some(x=>x.textContent==='참여 승인 (내부 결정)'));
 const select=approval.all().find(x=>x.tag==='select');select.value=actor;
 f.field('참여 승인 사유').value='내부 검토';f.submit('참여 승인 기록');await tick();assert.equal(posts.length,0);
 f.field('미확인 참여 조건과 증거를 검토했으며 미확인 상태의 내부 승인을 확인합니다').checked=true;
 f.submit('참여 승인 기록');await tick();await tick();assert.equal(posts.length,1);assert.equal(posts[0].payload.assigneeId,actor);assert.equal(posts[0].payload.acknowledgeUnknown,true);assert.equal(posts[0].expectedVersion,2);
 const failed=fixture(t,request,{...current(),derived:{eligibility:'FAIL'}});await tick();assert.equal(failed.find('button','참여 승인 기록'),undefined);
});

test('submission UI requires actual external completion and waiver, converts Korean milliseconds and validates persisted record',async t=>{
 const value={id,internal:{...initialWorkflow(),status:'PARTICIPATING',version:3,checklist:[{id:actor,title:'필수 서류',required:true,completed:false,evidence:null}]},allowedActions:['MARK_SUBMITTED']};
 const posts=[];const f=fixture(t,async(p,o)=>{if(o){posts.push(JSON.parse(o.body));return {};}return p.includes('/events')?{events:[]}:p.includes('/assignees')?{items:[],nextAfterId:null}:{tender:value};},value);await tick();globalThis.window.confirm=()=>true;
 f.field('실제 제출 시각 (한국 시각)').value='2026-09-01T09:01:02.123';f.submit('제출 완료 기록');await tick();assert.equal(posts.length,0);
 f.field('나라장터 등 외부 시스템에서 실제 제출을 완료했음을 확인합니다').checked=true;f.submit('제출 완료 기록');await tick();assert.equal(posts.length,0);
 f.field('필수 서류 미완료 예외를 명시적으로 승인합니다').checked=true;f.field('제출 예외 사유').value='예외 승인 기록';f.submit('제출 완료 기록');await tick();await tick();
 assert.equal(posts[0].payload.submittedAt,'2026-09-01T00:01:02.123Z');assert.equal(posts[0].payload.waiverReason,'예외 승인 기록');
 const saved={...value,internal:{...value.internal,submission:{submittedAt:'2026-09-01T00:01:02.123Z',confirmerId:actor,waiverReason:'<script>literal</script>'}}};assert.equal(validateWorkflowDetail(saved,id),saved);
 for(const submission of [{...saved.internal.submission,confirmerId:'bad'},{...saved.internal.submission,submittedAt:{}},{...saved.internal.submission,waiverReason:{secret:'x'}}])assert.throws(()=>validateWorkflowDetail({...saved,internal:{...saved.internal,submission}},id));
});

test('manual loss requires reason, explicit acknowledgement and confirmation, renders literal outcome',async t=>{
 const submitted={id,internal:{...initialWorkflow(),status:'SUBMITTED',version:5},allowedActions:['CONFIRM_LOSS']};
 const reason='<img src=x onerror=alert(1)> 원문 개찰 결과 확인';
 const saved={...submitted,internal:{...submitted.internal,status:'LOST',version:6,outcome:{kind:'LOST',awardId:null,reason}},allowedActions:[]};
 const posts=[];const f=fixture(t,async(p,o)=>{if(o){posts.push(JSON.parse(o.body));return {};}return p.includes('/events')?{events:[]}:p.includes('/assignees')?{items:[],nextAfterId:null}:{tender:saved};},submitted);await tick();
 f.submit('패찰 결과 기록');await tick();assert.equal(posts.length,0);
 f.field('패찰 확인 근거·사유').value=reason;f.submit('패찰 결과 기록');await tick();assert.equal(posts.length,0);
 f.field('우리 회사의 패찰 결과를 직접 확인했으며 내부 기록으로 저장합니다').checked=true;
 f.submit('패찰 결과 기록');await tick();assert.equal(posts.length,0);
 globalThis.window.confirm=()=>true;f.submit('패찰 결과 기록');await tick();await tick();
 assert.equal(posts.length,1);assert.deepEqual(posts[0].payload,{reason});assert.equal(posts[0].expectedVersion,5);assert.equal(posts[0].type,'CONFIRM_LOSS');
 assert.equal(f.find('button','패찰 결과 기록'),undefined);assert.equal(f.host.all().filter(x=>x.tag==='img').length,0);assert.ok(f.host.all().some(x=>x.textContent===`확인 근거·사유: ${reason}`));
 assert.ok(f.host.all().some(x=>x.textContent==='원천 낙찰자료 연결 없음 · 검토자 수동 기록'));
});
test('outcome consumed DTO rejects missing keys, invalid types and invalid kinds',()=>{
 const v=tender(), valid={kind:'LOST',awardId:null,reason:'확인'};v.internal.status='LOST';
 assert.equal(validateWorkflowDetail({...v,internal:{...v.internal,outcome:valid}},id).internal.outcome,valid);
 for(const outcome of [undefined,[],{}, {...valid,kind:'CANCELLED'},{...valid,reason:{private:'x'}},{...valid,awardId:42},{...valid,extra:true},{...valid,reason:' '}])assert.throws(()=>validateWorkflowDetail({...v,internal:{...v.internal,outcome}},id));
 for(const [status,outcome] of [['LOST',{...valid,kind:'WON'}],['LOST',null],['WON',null],['SUBMITTED',valid]])assert.throws(()=>validateWorkflowDetail({...v,internal:{...v.internal,status,outcome}},id));
});
