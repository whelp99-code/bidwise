import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {validateContractLinkView,mountContractLink} from '../public/contract-link.js';
const cid='a'.repeat(64),cid2='b'.repeat(64),hash='c'.repeat(64),id='t',organizationId=randomUUID(),actorId=randomUUID(),winId=randomUUID(),evidenceId=randomUUID(),asOf='2026-09-10T00:00:00.000Z';
const recorded=(version=1,action='APPROVE',contractId=cid)=>({version,action,contractId,contractRevision:'cr',sourceRevision:'tr',winEventId:winId,evidenceId,reviewerId:actorId,reviewedAt:asOf,reason:'Synthetic <img onerror=x> reason',previousVersion:version-1});
const data=(contractId=null,r=null)=>({asOf,organizationId,tenderId:id,linkage:'HUMAN_ATTESTED_CONTRACT_LINK',officialVerification:'UNKNOWN',recorded:r,effectiveStatus:r?r.action==='REVOKE'?'REVOKED':'APPROVED':'NOT_RECORDED',context:{asOf,principal:{organizationId,actorId},role:'Reviewer',tenderId:id,workflowVersion:5,workflowStatus:'WON',sourceRevision:'tr',sourcePayloadHash:hash,businessType:'service',tenderConflicted:false,winEventId:winId,winSourceRevision:'tr',awardId:'a',contract:contractId?{id:contractId,revisionId:'cr',payloadHash:hash,businessType:'service',conflicted:false}:null},capabilities:{review:true},history:r?[r]:[],nextBeforeVersion:null});
test('contract link DTO keeps selected candidate independent from recorded contract and fails closed',()=>{
 assert.equal(validateContractLinkView(data(cid2,recorded()),{tenderId:id,contractId:cid2}).recorded.contractId,cid);
 for(const mutate of [v=>v.officialVerification='VERIFIED',v=>v.tenderId='other',v=>v.context.principal.organizationId=randomUUID(),v=>v.context.contract.id=cid2,v=>v.recorded.reason=12,v=>v.effectiveStatus='REVOKED',v=>v.history.push(v.history[0]),v=>v.nextBeforeVersion=1,v=>v.capabilities.review=false,v=>v.context.workflowStatus='REVIEWING']){const v=data(cid,recorded());mutate(v);assert.throws(()=>validateContractLinkView(v,{tenderId:id,contractId:cid}),/CONTRACT_LINK_RESPONSE_INVALID/);}
});
class Element{
 constructor(tag){this.tag=tag;this.children=[];this.events={};this.value='';this.checked=false;this.hidden=false;this.disabled=false;this.classList={add(){}};}
 append(...nodes){for(const n of nodes){n.parent=this;n.parentElement=this;this.children.push(n);}}
 replaceChildren(...nodes){this.children=[];this.append(...nodes);}
 remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);}
 setAttribute(k,v){this[k]=String(v);}
 addEventListener(k,fn){(this.events[k]??=[]).push(fn);}
 all(){return this.children.flatMap(x=>[x,...x.all()]);}
 querySelectorAll(selector){const names=selector.split(',');return this.all().filter(e=>names.includes(e.tag));}
 blocked(){for(let e=this;e;e=e.parent)if(e.disabled||e.hidden)return true;return false;}
 fire(kind){if(!this.blocked())for(const fn of this.events[kind]??[])fn({preventDefault(){}});}
 click(){this.fire('click');}focus(){}scrollIntoView(){}
}
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t,request,options={}){
 const previous={document:globalThis.document,window:globalThis.window},host=new Element('host');globalThis.document={createElement:tag=>new Element(tag)};globalThis.window={confirm:()=>true,addEventListener(){}};
 const component=mountContractLink({host,tender:{id},request,csrf:()=>hash,...options});
 t.after(()=>{component.dispose();for(const key of ['document','window'])if(previous[key]===undefined)delete globalThis[key];else globalThis[key]=previous[key];});
 return {host,component,find:label=>host.all().find(e=>e.textContent===label),field:label=>host.all().find(e=>e.tag==='label'&&e.textContent===label).children[0],text:()=>host.all().map(e=>e.textContent??'').join('\n')};
}
function draft(f){f.field('등록된 회사 계약 근거 ID').value=evidenceId;f.field('등록된 회사 계약 근거 ID').fire('input');f.field('계약 연결 검토·철회 사유').value='Synthetic reason';f.field('계약 연결 검토·철회 사유').fire('input');f.field('실제 회사 계약 근거와 선택한 계약을 직접 대조했습니다').checked=true;}
test('unapprovable source and candidate states explain the disabled approval without a write',async t=>{
 const cases=[
  [v=>{v.context.tenderConflicted=true;},'공고 원천에 충돌'],
  [v=>{v.context.contract.conflicted=true;},'선택한 계약 원천에 충돌'],
  [v=>{v.context.contract.businessType='goods';},'공고와 계약의 업무 구분이 다릅니다'],
  [v=>{v.context.winSourceRevision='old';},'수주 기록의 공고 원천이 현재와 다릅니다'],
  [v=>{v.context.winEventId=null;},'수주 근거 기록을 확인할 수 없습니다'],
 ];
 for(const [mutate,message]of cases)await t.test(message,async t=>{let writes=0;const f=fixture(t,async(path,options)=>{if(options){writes++;return {};}const selected=new URL(path,'https://local.invalid').searchParams.get('contractId');const v=data(selected);if(selected)mutate(v);return v;});
  await tick();f.component.selectContract(cid);await tick();draft(f);assert.equal(f.find('계약 연결 승인').disabled,true);f.find('계약 연결 승인').click();assert.equal(writes,0);assert.ok(f.text().includes(message),message);
 });
});
test('approval lost response retries identical JSON, reloads canonical status and preserves reference semantics',async t=>{
 const bodies=[];let stored=null,fail=true;const f=fixture(t,async(path,options)=>{
  if(options?.method==='POST'){const c=JSON.parse(options.body);bodies.push(options.body);stored={...recorded(c.expectedVersion+1,c.type,c.payload.contractId),reason:c.payload.reason};if(fail){fail=false;throw Object.assign(Error('PRIVATE'),{status:503});}return {recorded:stored,replayed:true};}
  return data(new URL(path,'https://local.invalid').searchParams.get('contractId'),stored);
 });await tick();assert.match(f.text(),/UNKNOWN/);assert.equal(f.component.selectContract(cid),true);await tick();draft(f);f.find('계약 연결 승인').click();await tick();assert.equal(bodies.length,1);assert.equal(f.component.canLeave(),false);assert.match(f.text(),/저장 여부 미확인/);assert.equal(f.component.selectContract(cid2),false);
 f.find('계약 연결 동일 요청 재시도').click();await tick();assert.equal(bodies[0],bodies[1]);assert.match(f.text(),/내부 계약 연결 승인/);assert.equal(f.field('계약 연결 검토·철회 사유').value,'');assert.equal(f.component.canLeave(),true);assert.ok(!f.text().includes('PRIVATE'));
});
test('4xx preserves draft, forces refresh and prevents replacement without renewed acknowledgement',async t=>{
 let writes=0;const f=fixture(t,async(path,options)=>{if(options){writes++;throw Object.assign(Error('conflict'),{status:409});}return data(new URL(path,'https://local.invalid').searchParams.get('contractId'));});await tick();f.component.selectContract(cid);await tick();draft(f);f.find('계약 연결 승인').click();await tick();assert.equal(writes,1);assert.equal(f.field('계약 연결 검토·철회 사유').value,'Synthetic reason');assert.equal(f.find('계약 연결 승인').disabled,true);assert.equal(f.find('계약 연결 동일 요청 재시도').hidden,true);
 f.find('계약 연결 최신 조회').click();await tick();assert.equal(f.field('계약 연결 검토·철회 사유').value,'Synthetic reason');assert.equal(f.field('실제 회사 계약 근거와 선택한 계약을 직접 대조했습니다').checked,false);f.find('계약 연결 승인').click();await tick();assert.equal(writes,1);
});
test('other-panel gate, work changes, auth failure and late reads cannot discard or restore sensitive drafts',async t=>{
 let resolve,mode='ok',writes=0;const f=fixture(t,async(path,options)=>{if(options){writes++;return {};}if(mode==='wait')return new Promise(r=>{resolve=r;});if(mode==='auth')throw Object.assign(Error('PRIVATE'),{status:403});return data(new URL(path,'https://local.invalid').searchParams.get('contractId'));},{beforeSave:()=>false});
 await tick();f.component.selectContract(cid);await tick();draft(f);f.find('계약 연결 승인').click();assert.equal(writes,0);assert.match(f.text(),/다른 업무/);
 f.component.updateTender({id});assert.equal(f.find('계약 연결 승인').disabled,true);assert.equal(f.field('계약 연결 검토·철회 사유').value,'Synthetic reason');
 mode='auth';f.find('계약 연결 최신 조회').click();await tick();assert.equal(f.field('계약 연결 검토·철회 사유').value,'');assert.equal(f.field('등록된 회사 계약 근거 ID').value,'');assert.ok(!f.text().includes('Synthetic reason'));
 const late=fixture(t,()=>new Promise(r=>{resolve=r;}));late.component.dispose();resolve(data());await tick();assert.equal(late.host.children.length,0);
});
test('source change during read rejects late response and history reasons are literal text',async t=>{
 let resolve;const f=fixture(t,()=>new Promise(r=>{resolve=r;}));f.component.updateTender({id});resolve(data());await tick();assert.equal(f.find('계약 연결 승인').disabled,true);assert.match(f.text(),/업무 기록이 변경/);
 const literal=fixture(t,async()=>data(null,recorded()));await tick();assert.ok(literal.text().includes('<img onerror=x>'));assert.equal(literal.host.all().filter(e=>e.tag==='img').length,0);
});
test('late access failure wins over a newer workflow generation; POST 404 erases previous secrets',async t=>{
 let reject,waiting=false;const f=fixture(t,async(path,options)=>{if(options)throw Object.assign(Error('membership gone'),{status:404});if(waiting)return new Promise((_,r)=>{reject=r;});return data(new URL(path,'https://local.invalid').searchParams.get('contractId'),recorded());});
 await tick();f.component.selectContract(cid);await tick();draft(f);waiting=true;f.find('계약 연결 최신 조회').click();f.component.updateTender({id});reject(Object.assign(Error('late denial'),{status:403}));await tick();assert.equal(f.field('계약 연결 검토·철회 사유').value,'');assert.ok(!f.text().includes('Synthetic <img'));assert.equal(f.find('계약 연결 최신 조회').disabled,true);
 const gone=fixture(t,async(path,options)=>{if(options)throw Object.assign(Error('membership gone'),{status:404});return data(new URL(path,'https://local.invalid').searchParams.get('contractId'),recorded());});await tick();gone.component.selectContract(cid);await tick();draft(gone);gone.find('계약 연결 승인').click();await tick();assert.equal(gone.field('등록된 회사 계약 근거 ID').value,'');assert.ok(!gone.text().includes('Synthetic <img'));assert.equal(gone.find('계약 연결 최신 조회').disabled,true);
});
