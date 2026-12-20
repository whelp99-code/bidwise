import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,webcrypto,createHash} from 'node:crypto';
import {mountSubmissionScope,validateSubmissionScopeView} from '../public/submission-scope.js';
const id='t',org=randomUUID(),submission=randomUUID(),run=randomUUID(),evidence=randomUUID(),actor=randomUUID(),at='2026-09-09T00:00:00.000Z';
const snapshot=()=>({asOf:at,observation:'TRANSACTION_SNAPSHOT',organizationId:org,tenderId:id,linkage:'HUMAN_ATTESTED_SUBMISSION_SCOPE',companyIdentity:'UNKNOWN',awardVerification:'UNKNOWN',recorded:null,effectiveStatus:'NOT_RECORDED',capabilities:{review:true},context:{workflowVersion:4,sourceRevision:'revision',submissionEventId:submission,openingRunId:run,openingSnapshotId:'a'.repeat(64),openingStatus:'READY',conflicted:false,scopes:[{bidNtceNo:'N',bidNtceOrd:'001',bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'}]}});
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.dataset={};this.value='';this.checked=false;this.disabled=false;this.hidden=false;}
 append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){this.children=[];this.append(...ns);}remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
 setAttribute(k,v){this[k]=v;}addEventListener(k,f){(this.events[k]??=[]).push(f);}all(){return this.children.flatMap(n=>[n,...n.all()]);}querySelectorAll(tag){return this.all().filter(n=>n.tag===tag);}
 fire(type){const e={preventDefault(){}};for(let n=this;n;n=n.parent)for(const fn of n.events[type]??[])fn(e);}
}
const tick=()=>new Promise(r=>setImmediate(r));
async function until(predicate){const end=Date.now()+1000;while(!predicate()&&Date.now()<end)await new Promise(r=>setTimeout(r,1));assert.ok(predicate(),'expected asynchronous evidence validation to finish');}
function fixture(t,{review=true}={}){
 const previous={document:globalThis.document,window:globalThis.window};globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={confirm:()=>true,addEventListener(){}};
 t.after(()=>{globalThis.document=previous.document;globalThis.window=previous.window;});
 const host=new Element('div'),calls=[];let v=snapshot(),failure=0,late=null,lateEvidence=null;v.capabilities.review=review;
 const request=async(path,options={})=>{calls.push({path,options});if(options.method==='POST'){if(failure===200)return {};if(failure)throw Object.assign(Error('PRIVATE_ERROR'),{status:failure});const c=JSON.parse(options.body);v.recorded={version:c.expectedVersion+1,status:c.type==='APPROVE'?'APPROVED':'REVOKED',sourceRevision:'revision',submissionEventId:submission,openingRunId:run,snapshotId:'a'.repeat(64),bidClsfcNo:'1',rbidNo:'000',evidenceId:evidence,reason:c.payload.reason,reviewerId:actor,reviewedAt:at};v.effectiveStatus=v.recorded.status;return {recorded:v.recorded,effectiveStatus:v.effectiveStatus,replayed:false};}
  if(path.endsWith('/submission-scope')){if(late)return late;return structuredClone(v);}
  if(path.startsWith('/api/v1/company-profile/evidence')&&lateEvidence)return lateEvidence;
  if(path==='/api/v1/company-profile/evidence')return {items:[{id:evidence,sourceLabel:'<script>receipt</script>',registeredAt:at}],nextAfterId:null};
  if(path.endsWith('/'+evidence))return {dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID(),id:evidence,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'receipt',contentText:'<script>inert evidence</script>',contentHash:createHash('sha256').update('<script>inert evidence</script>').digest('hex'),registeredBy:actor,registeredAt:at};throw Error('UNEXPECTED_PATH');
 };
 const panel=mountSubmissionScope({host,tenderId:id,request,csrf:()=> 'csrf'});t.after(()=>panel.dispose());
 const button=text=>host.all().find(n=>n.tag==='button'&&n.textContent===text),field=text=>host.all().find(n=>n.tag==='label'&&n.textContent===text)?.children[0];
 const submit=text=>button(text).parent.parent.fire('submit');
 async function fill(){field('실제 제출한 개찰 범위').value='0';button('증빙 목록 불러오기').fire('click');await tick();field('등록된 제출 근거 문서').value=evidence;field('등록된 제출 근거 문서').fire('change');button('선택한 증빙 내용 확인').fire('click');await until(()=>host.all().some(n=>n.tag==='pre'&&!n.hidden));field('제출 범위 대조 사유').value='direct review';field('이 문서의 실제 제출 범위를 직접 대조했습니다').checked=true;}
 return {host,calls,panel,button,field,submit,fill,setFailure:n=>failure=n,setView:n=>v=n,setLate:p=>late=p,setLateEvidence:p=>lateEvidence=p};
}
test('view rejects malformed identity, status, scope and false verification',()=>{
 assert.equal(validateSubmissionScopeView(snapshot(),id).context.scopes[0].rbidNo,'000');
 for(const mutate of [v=>v.tenderId='other',v=>v.asOf='bad',v=>v.companyIdentity='VERIFIED',v=>v.effectiveStatus='APPROVED',v=>v.context.scopes[0].rbidNo=0,v=>v.capabilities.review='true']){const v=snapshot();mutate(v);assert.throws(()=>validateSubmissionScopeView(v,id));}
});
test('view separates current observation from approved audit and rejects missing or unequal content bindings',()=>{
 const v=snapshot();v.effectiveStatus='APPROVED';v.context.openingRunId=randomUUID();v.recorded={version:1,status:'APPROVED',sourceRevision:'revision',submissionEventId:submission,openingRunId:run,snapshotId:'a'.repeat(64),bidClsfcNo:'1',rbidNo:'000',evidenceId:evidence,reason:'reviewed',reviewerId:actor,reviewedAt:at};
 assert.equal(validateSubmissionScopeView(v,id),v);
 for(const mutate of [v=>delete v.context.openingSnapshotId,v=>v.context.openingSnapshotId='b'.repeat(64),v=>v.recorded.snapshotId=null,v=>v.context.openingRunId=null,v=>v.context.openingStatus='FAILED',v=>v.context.scopes=[],v=>v.context.scopes[0].rbidNo='001',v=>v.context.conflicted=true,v=>v.context.submissionEventId=randomUUID()]){const bad=structuredClone(v);mutate(bad);assert.throws(()=>validateSubmissionScopeView(bad,id));}
});
test('scope UI requires explicit scope, fetched evidence, reason and acknowledgment then approves and revokes',async t=>{
 const f=fixture(t);await tick();assert.equal(f.field('실제 제출한 개찰 범위').value,'');f.submit('제출 범위 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
 await f.fill();assert.equal(f.host.all().find(n=>n.tag==='pre').textContent,'receipt\n<script>inert evidence</script>');f.submit('제출 범위 승인');await tick();
 const saved=JSON.parse(f.calls.find(c=>c.options.method==='POST').options.body);assert.equal(saved.payload.rbidNo,'000');assert.equal(saved.payload.submissionEventId,submission);assert.equal(saved.payload.evidenceId,evidence);assert.equal(saved.payload.expectedWorkflowVersion,4);assert.equal(saved.type,'APPROVE');
 f.field('제출 범위 철회 사유').value='withdraw';f.submit('제출 범위 승인 철회');await tick();assert.ok(f.host.all().some(n=>n.textContent==='제출 범위 승인 철회'));
 assert.equal(JSON.parse(f.calls.filter(c=>c.options.method==='POST').at(-1).options.body).type,'REVOKE');
});
test('lost POST freezes exact retry and blocks leave; 409 preserves input and locks approval',async t=>{
 const f=fixture(t);await tick();await f.fill();f.setFailure(503);f.submit('제출 범위 승인');await tick();assert.equal(f.panel.canLeave(),false);const original=f.calls.find(c=>c.options.method==='POST').options.body;f.setFailure(0);f.button('제출 범위 동일 요청 재시도').fire('click');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').at(-1).options.body,original);
 await f.fill();f.setFailure(409);f.submit('제출 범위 승인');await tick();assert.equal(f.field('제출 범위 대조 사유').value,'direct review');assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);assert.ok(!f.host.all().some(n=>n.textContent?.includes('PRIVATE_ERROR')));
});
test('Viewer never loads private evidence; failed reload and invalidation cannot enable stale view',async t=>{
 const f=fixture(t,{review:false});await tick();assert.equal(f.button('증빙 목록 불러오기'),undefined);assert.equal(f.calls.length,1);
 let done;f.setLate(new Promise(r=>done=r));f.button('제출 범위 최신 조회').fire('click');f.panel.invalidate();done(snapshot());await tick();assert.equal(f.button('제출 범위 승인'),undefined);f.panel.dispose();assert.equal(f.host.children.length,0);
});
test('malformed successful POST remains pending and preserves draft',async t=>{
 const f=fixture(t);await tick();await f.fill();f.setFailure(200);f.submit('제출 범위 승인');await tick();assert.equal(f.panel.canLeave(),false);assert.equal(f.field('제출 범위 대조 사유').value,'direct review');assert.equal(f.button('제출 범위 동일 요청 재시도').hidden,false);
});
test('late evidence detail cannot restore preview after workflow invalidation',async t=>{
 const f=fixture(t);await tick();await f.fill();let done;f.setLateEvidence(new Promise(r=>done=r));f.button('선택한 증빙 내용 확인').fire('click');f.panel.invalidate();done({id:evidence,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'old',contentText:'STALE_PRIVATE',registeredAt:at});await tick();assert.equal(f.host.all().find(n=>n.tag==='pre').hidden,true);assert.equal(f.host.all().find(n=>n.tag==='pre').textContent,'');assert.ok(f.host.all().some(n=>n.textContent?.includes('업무 기록이 변경')));
});
test('approval and revoke drafts cannot silently discard each other',async t=>{
 const f=fixture(t);await tick();await f.fill();f.submit('제출 범위 승인');await tick();f.field('제출 범위 대조 사유').value='other draft';f.field('제출 범위 대조 사유').fire('input');f.field('제출 범위 철회 사유').value='withdraw';f.field('제출 범위 철회 사유').fire('input');f.submit('제출 범위 승인 철회');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,1);assert.equal(f.field('제출 범위 대조 사유').value,'other draft');
});
test('submission scope rejects a corrupted evidence digest even with an existing acknowledgment',async t=>{
 const f=fixture(t);await tick();await f.fill();
 f.setLateEvidence(Promise.resolve({dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID(),id:evidence,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'receipt',contentText:'<script>inert evidence</script>',contentHash:'0'.repeat(64),registeredBy:actor,registeredAt:at}));
 f.button('선택한 증빙 내용 확인').fire('click');await until(()=>f.host.all().some(n=>n.textContent==='선택한 증빙을 확인할 수 없습니다.'));
 assert.equal(f.host.all().find(n=>n.tag==='pre').hidden,true);assert.equal(f.field('이 문서의 실제 제출 범위를 직접 대조했습니다').checked,false);f.field('이 문서의 실제 제출 범위를 직접 대조했습니다').checked=true;f.submit('제출 범위 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
});
