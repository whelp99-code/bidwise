import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mountCompanyIdentity,validateCompanyIdentityView} from '../public/company-identity.js';
import {createProfileWriter} from '../public/company-profile.js';
const org=randomUUID(),doc=randomUUID(),actor=randomUUID(),at='2026-09-09T00:00:00.000Z';
const snapshot=()=>({organizationId:org,asOf:at,observation:'TRANSACTION_SNAPSHOT',scope:'HUMAN_ATTESTED_COMPANY_IDENTITY',registrationValidation:'UNKNOWN',awardVerification:'UNKNOWN',recorded:null,effectiveStatus:'NOT_RECORDED',capabilities:{approve:true,revoke:false}});
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.dataset={};this.value='';this.checked=false;this.disabled=false;this.hidden=false;}
 append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){this.children=[];this.append(...ns);}remove(){if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);}
 setAttribute(k,v){this[k]=v;}addEventListener(k,f){(this.events[k]??=[]).push(f);}all(){return this.children.flatMap(n=>[n,...n.all()]);}querySelectorAll(tag){return this.all().filter(n=>n.tag===tag);}
 fire(type){const e={preventDefault(){}};for(let n=this;n;n=n.parent)for(const f of n.events[type]??[])f(e);}
}
const tick=()=>new Promise(r=>setImmediate(r));
async function until(predicate){const end=Date.now()+1000;while(!predicate()&&Date.now()<end)await new Promise(r=>setTimeout(r,1));assert.ok(predicate(),'expected asynchronous evidence validation to finish');}
function fixture(t,{approve=true,revoke=false}={}){
 const previous={document:globalThis.document,window:globalThis.window};globalThis.document={createElement:t=>new Element(t)};globalThis.window={confirm:()=>true,addEventListener(){}};
 t.after(()=>{globalThis.document=previous.document;globalThis.window=previous.window;});
 const host=new Element('div'),calls=[];let view=snapshot(),failure=0,late=null,readFailure=false,writeReadFailure=false,evidenceLate=null;
 view.capabilities={approve,revoke};
 const request=async(path,options={})=>{calls.push({path,options});if(options.method==='POST'){
  if(failure===200)return {};if(failure)throw Object.assign(Error('PRIVATE_ERROR'),{status:failure});const c=JSON.parse(options.body);
  view.recorded={version:c.expectedVersion+1,action:c.action,recordedStatus:c.action==='APPROVE'?'APPROVED':'REVOKED',evidenceId:doc,reviewerId:actor,reason:c.payload.reason,validUntil:c.payload.validUntil??view.recorded.validUntil,reviewedAt:at};view.effectiveStatus=view.recorded.recordedStatus;view.capabilities.revoke=c.action==='APPROVE';if(writeReadFailure)readFailure=true;
  return {recorded:structuredClone(view.recorded),effectiveVersion:view.recorded.version,effectiveStatus:view.effectiveStatus,asOf:at,replayed:false};
 }
 if(path.endsWith('/identity')){if(late)return late;if(readFailure)throw Error('PRIVATE_READ');return structuredClone(view);}
 if(evidenceLate)return evidenceLate;
 if(path==='/api/v1/company-profile/evidence')return {items:[{id:doc,sourceLabel:'receipt',registeredAt:at}],nextAfterId:null};
 if(path.endsWith('/'+doc))return {dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID(),id:doc,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'receipt',contentText:'<script>private evidence</script>',contentHash:createHash('sha256').update('<script>private evidence</script>').digest('hex'),registeredBy:actor,registeredAt:at};throw Error('UNKNOWN_ROUTE');};
 const panel=mountCompanyIdentity({host,request,csrf:()=> 'csrf',createWriter:createProfileWriter});panel.start();t.after(()=>panel.dispose());
 const button=text=>host.all().find(n=>n.tag==='button'&&n.textContent===text),field=text=>host.all().find(n=>n.tag==='label'&&n.textContent===text)?.children[0];
 const submit=text=>button(text).parent.parent.fire('submit');
 async function fill(){field('사업자등록번호 (하이픈 없이 10자리)').value='0123456789';field('사업자등록번호 (하이픈 없이 10자리)').fire('input');field('확인 유효기간 끝 (한국 시각)').value='2027-01-01T09:00:00.123';button('회사 식별 증빙 목록').fire('click');await tick();field('회사 식별 근거 문서').value=doc;field('회사 식별 근거 문서').fire('change');button('회사 식별 증빙 내용 확인').fire('click');await until(()=>host.all().some(n=>n.tag==='pre'&&!n.hidden));field('회사 식별 승인 사유').value='direct review';field('증빙의 회사 번호를 직접 대조했습니다').checked=true;}
 return {host,calls,panel,button,field,submit,fill,setFailure:n=>failure=n,setView:n=>view=n,setLate:p=>late=p,setReadFailure:n=>readFailure=n,setWriteReadFailure:n=>writeReadFailure=n,setEvidenceLate:p=>evidenceLate=p};
}
test('identity view validates status, expiry and organization coherence without trusting verification claims',()=>{
 validateCompanyIdentityView(snapshot());for(const change of [v=>v.asOf='bad',v=>v.capabilities.approve='true',v=>v.effectiveStatus='APPROVED',v=>v.registrationValidation='VERIFIED',v=>v.capabilities.revoke=true,v=>v.fingerprint='forged',v=>v.capabilities.extra=true]){const v=snapshot();change(v);assert.throws(()=>validateCompanyIdentityView(v));}assert.throws(()=>validateCompanyIdentityView(snapshot(),randomUUID()));
 const v=snapshot();v.recorded={version:1,action:'APPROVE',recordedStatus:'APPROVED',evidenceId:doc,reviewerId:actor,reason:'valid',validUntil:'2027-01-01T00:00:00.000Z',reviewedAt:at};v.effectiveStatus='APPROVED';validateCompanyIdentityView(v);
 for(const change of [x=>x.recorded.version=2147483648,x=>x.recorded.extra='x',x=>x.recorded.validUntil='2020-01-01T00:00:00.000Z',x=>x.effectiveStatus='EXPIRED',x=>x.recorded.action='REVOKE']){const copy=structuredClone(v);change(copy);assert.throws(()=>validateCompanyIdentityView(copy));}
});
test('identity UI requires full direct attestation, sends exact leading zero and Korean UTC, then clears number',async t=>{
 const f=fixture(t);await tick();f.submit('회사 식별정보 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
 await f.fill();const number=f.field('사업자등록번호 (하이픈 없이 10자리)');assert.equal(f.host.all().find(n=>n.tag==='pre').textContent,'receipt\n<script>private evidence</script>');f.submit('회사 식별정보 승인');await tick();
 const c=JSON.parse(f.calls.find(c=>c.options.method==='POST').options.body);assert.equal(c.payload.businessRegistrationNumber,'0123456789');assert.equal(c.payload.validUntil,'2027-01-01T00:00:00.123Z');assert.equal(c.payload.evidenceId,doc);assert.equal(number.value,'');assert.equal(f.field('사업자등록번호 (하이픈 없이 10자리)').value,'');
 f.field('회사 식별 철회 사유').value='withdraw';f.submit('회사 식별정보 승인 철회');await tick();assert.equal(JSON.parse(f.calls.filter(c=>c.options.method==='POST').at(-1).options.body).action,'REVOKE');
});
test('ambiguous POST freezes exact body and blocks leave; malformed success retains number until retry',async t=>{
 const f=fixture(t);await tick();await f.fill();f.setFailure(200);f.submit('회사 식별정보 승인');await tick();assert.equal(f.panel.canLeave(),false);assert.equal(f.field('사업자등록번호 (하이픈 없이 10자리)').value,'0123456789');const body=f.calls.find(c=>c.options.method==='POST').options.body;
 f.setFailure(503);f.button('회사 식별정보 동일 요청 재시도').fire('click');await tick();assert.equal(f.panel.canLeave(),false);f.setFailure(0);f.button('회사 식별정보 동일 요청 재시도').fire('click');await tick();for(const c of f.calls.filter(c=>c.options.method==='POST'))assert.equal(c.options.body,body);assert.equal(f.panel.canLeave(),true);
});
test('409 retains input and locks new writes; failed current GET cannot reopen forms',async t=>{
 const f=fixture(t);await tick();await f.fill();f.setFailure(409);f.submit('회사 식별정보 승인');await tick();assert.equal(f.field('사업자등록번호 (하이픈 없이 10자리)').value,'0123456789');assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);f.submit('회사 식별정보 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,1);
 f.setReadFailure(true);f.button('회사 식별정보 최신 조회').fire('click');await tick();assert.equal(f.host.all().find(n=>n.tag==='fieldset').disabled,true);assert.equal(f.button('회사 식별정보 최신 조회').disabled,false);assert.ok(f.host.all().some(n=>n.textContent?.startsWith('이전 조회:')));assert.ok(!f.host.all().some(n=>n.textContent?.includes('PRIVATE_')));
});
test('confirmed write clears sensitive draft even if post-save GET fails',async t=>{
 const f=fixture(t);await tick();await f.fill();f.setWriteReadFailure(true);f.submit('회사 식별정보 승인');await tick();assert.equal(f.field('사업자등록번호 (하이픈 없이 10자리)').value,'');assert.equal(f.host.all().find(n=>n.tag==='pre').textContent,'');assert.equal(f.button('회사 식별정보 동일 요청 재시도').hidden,true);
});
test('Viewer or key-missing new identity never fetches private evidence or presents approve',async t=>{
 const f=fixture(t,{approve:false});await tick();assert.equal(f.calls.length,1);assert.equal(f.button('회사 식별정보 승인'),undefined);assert.equal(f.button('회사 식별 증빙 목록'),undefined);
});
test('key-unavailable existing approval remains revocable and has no number input',async t=>{
 const f=fixture(t);await tick();await f.fill();f.submit('회사 식별정보 승인');await tick();const v=snapshot();v.recorded={version:1,action:'APPROVE',recordedStatus:'APPROVED',evidenceId:doc,reviewerId:actor,validUntil:'2027-01-01T00:00:00.000Z',reviewedAt:at,reason:'old'};v.effectiveStatus='KEY_UNAVAILABLE';v.capabilities={approve:false,revoke:true};f.setView(v);f.button('회사 식별정보 최신 조회').fire('click');await tick();assert.equal(f.field('사업자등록번호 (하이픈 없이 10자리)'),undefined);f.field('회사 식별 철회 사유').value='remove';f.submit('회사 식별정보 승인 철회');await tick();assert.equal(JSON.parse(f.calls.filter(c=>c.options.method==='POST').at(-1).options.body).action,'REVOKE');
});
test('changing evidence or company number clears attestation; separate drafts never discard each other',async t=>{
 const f=fixture(t);await tick();await f.fill();f.field('사업자등록번호 (하이픈 없이 10자리)').fire('input');assert.equal(f.field('증빙의 회사 번호를 직접 대조했습니다').checked,false);f.submit('회사 식별정보 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
 await f.fill();f.submit('회사 식별정보 승인');await tick();f.field('회사 식별 승인 사유').value='draft';f.field('회사 식별 승인 사유').fire('input');f.field('회사 식별 철회 사유').value='withdraw';f.submit('회사 식별정보 승인 철회');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,1);
});
test('dispose clears detached number and evidence nodes and ignores late evidence completion',async t=>{
 const f=fixture(t);await tick();await f.fill();const number=f.field('사업자등록번호 (하이픈 없이 10자리)'),pre=f.host.all().find(n=>n.tag==='pre');let done;f.setEvidenceLate(new Promise(r=>done=r));f.button('회사 식별 증빙 내용 확인').fire('click');f.panel.dispose();done({id:doc,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'old',contentText:'LATE_PRIVATE',registeredAt:at});await tick();assert.equal(number.value,'');assert.equal(pre.textContent,'');assert.equal(f.host.children.length,0);
});
test('identity rejects a corrupted evidence digest and cannot approve with an old acknowledgment',async t=>{
 const f=fixture(t);await tick();await f.fill();
 f.setEvidenceLate(Promise.resolve({dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID(),id:doc,kind:'MANUAL_TRANSCRIPTION',rightsStatus:'USER_ATTESTED',sourceLabel:'receipt',contentText:'<script>private evidence</script>',contentHash:'0'.repeat(64),registeredBy:actor,registeredAt:at}));
 f.button('회사 식별 증빙 내용 확인').fire('click');await until(()=>f.host.all().some(n=>n.textContent==='선택한 증빙을 확인할 수 없습니다.'));
 assert.equal(f.field('증빙의 회사 번호를 직접 대조했습니다').checked,false);assert.equal(f.host.all().find(n=>n.tag==='pre').hidden,true);
 f.field('증빙의 회사 번호를 직접 대조했습니다').checked=true;f.submit('회사 식별정보 승인');await tick();assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
});
