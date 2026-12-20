import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mountInvitations,validateInvitationPage} from '../public/invitations.js';
import {isPanelForbidden} from '../public/workspace.js';
import {workspaceHarness,deferred,tick} from './helpers/workspace-dom.mjs';
const org=randomUUID(),at='2026-09-10T00:00:00.000Z';
const metadata=()=>({dataMode:'LIVE',authMode:'SESSION',workflowBackend:'POSTGRESQL',requestId:randomUUID()});
const item=()=>({id:randomUUID(),email:'person@example.invalid',role:'Viewer',version:1,status:'PENDING_DELIVERY',createdAt:at,expiresAt:'2026-09-11T00:00:00.000Z',createdBy:randomUUID()});
const page=(items=[])=>({...metadata(),organizationId:org,asOf:at,items,nextAfterId:null,delivery:'NOT_CONFIGURED',accountProvisioning:'NOT_IMPLEMENTED'});
const unavailable=()=>({...metadata(),organizationId:org,asOf:at,availability:'NOT_CONFIGURED',delivery:'NOT_CONFIGURED',accountProvisioning:'NOT_IMPLEMENTED'});
test('unconfigured response is a closed non-list state, not evidence of zero invitations',()=>{
 assert.equal(validateInvitationPage(unavailable()).availability,'NOT_CONFIGURED');
 for(const mutate of [v=>v.items=[],v=>v.nextAfterId=null,v=>v.availability='READY',v=>v.delivery='SENT',v=>v.asOf='bad',v=>v.secret='private']){const v=unavailable();mutate(v);assert.throws(()=>validateInvitationPage(v),/INVITATION_RESPONSE_INVALID/);}
 assert.throws(()=>validateInvitationPage(unavailable(),{organizationId:randomUUID()}),/INVITATION_RESPONSE_INVALID/);
});
test('expired invitations cannot retain domain or issuer changed status',()=>{
 for(const status of ['DOMAIN_CHANGED','ISSUER_CHANGED']){
  const r={...item(),status};
  assert.equal(validateInvitationPage(page([r])).items[0].status,status);
  for(const asOf of [r.expiresAt,'2026-09-12T00:00:00.000Z']){
   assert.throws(()=>validateInvitationPage({...page([r]),asOf}),/INVITATION_RESPONSE_INVALID/);
  }
 }
 const r={...item(),status:'EXPIRED'};
 assert.equal(validateInvitationPage({...page([r]),asOf:r.expiresAt}).items[0].status,'EXPIRED');
});
function harness(t){const h=workspaceHarness(),calls=[],host=h.document.createElement('div'),old=globalThis.window;globalThis.window={addEventListener(){}};const panel=mountInvitations({host,request:(path,options)=>{const d=deferred();calls.push({path,options,...d});return d.promise;},csrf:()=> 'csrf-synthetic',confirm:()=>true});t.after(()=>{panel.dispose();if(old===undefined)delete globalThis.window;else globalThis.window=old;});return {...h,host,panel,calls,find:text=>h.created.find(e=>e.type==='button'&&e.textContent===text),field:id=>h.created.find(e=>e.id===id)};}
test('closed invitation response rejects false delivery, cross-org, invalid times and injected keys',()=>{assert.equal(validateInvitationPage(page([item()])).items.length,1);for(const mutate of [v=>v.delivery='SENT',v=>v.accountProvisioning='COMPLETE',v=>v.authMode='NONE',v=>v.items[0].token='secret',v=>v.items[0].expiresAt=at,v=>v.items[0].version=2,v=>v.items.push(v.items[0]),v=>v.nextAfterId=v.items[0].id,v=>v.items[0].email='<img>@example.invalid',v=>v.extra=true]){const v=page([item()]);mutate(v);assert.throws(()=>validateInvitationPage(v),/INVITATION_RESPONSE_INVALID/);}assert.throws(()=>validateInvitationPage(page(),{organizationId:randomUUID()}));assert(isPanelForbidden('/api/v1/invitations','POST'));assert(!isPanelForbidden('/api/v1/invitations-extra'));});
test('create lost response and malformed ACK preserve the exact request, then refresh authoritative list',async t=>{const h=harness(t);h.calls[0].resolve(page());await tick();const email=h.field('invitation-email');email.value='Person@Example.Invalid';await email.fire('input');await h.find('초대 준비 저장').fire('click');await tick();const c=JSON.parse(h.calls[1].options.body);assert.equal(c.payload.email,'person@example.invalid');assert.equal(c.payload.role,'Viewer');assert.equal(h.calls[1].options.headers['x-csrf-token'],'csrf-synthetic');h.calls[1].reject({status:503});await tick();assert(!h.panel.canLeave());assert(h.panel.canLogout());await h.find('동일 초대 요청 재시도').fire('click');await tick();assert.equal(h.calls[1].options.body,h.calls[2].options.body);h.calls[2].resolve({item:{id:c.id,version:1,status:'SENT'},replayed:true,...metadata()});await tick();assert.equal(h.find('동일 초대 요청 재시도').hidden,false);await h.find('동일 초대 요청 재시도').fire('click');h.calls[3].resolve({item:{id:c.id,version:1,status:'PENDING_DELIVERY'},replayed:true,...metadata()});await tick();assert.equal(h.calls[3].options.body,h.calls[1].options.body);h.calls[4].resolve(page([{...item(),id:c.id}]));await tick();assert.equal(email.value,'');assert.equal(h.field('invitation-selection').children.length,2);assert(h.allText().includes('메일 발송 미지원'));assert.deepEqual(h.sinks,{innerHTML:0,outerHTML:0,insertAdjacentHTML:0});});
test('revoke uses selected version; permission loss removes PII and blocks further work',async t=>{const h=harness(t),r=item();h.calls[0].resolve(page([r]));await tick();const list=h.field('invitation-selection');list.value=r.id;await list.fire('change');await h.find('선택한 초대 취소').fire('click');const c=JSON.parse(h.calls[1].options.body);assert.equal(c.type,'REVOKE');assert.equal(c.id,r.id);assert.equal(c.expectedVersion,1);assert.deepEqual(c.payload,{});h.calls[1].reject({status:403});await tick();assert.equal(list.children.length,1);assert.equal(h.field('invitation-email').value,'');assert.equal(h.find('초대 준비 저장').disabled,true);assert.equal(h.find('초대 준비 새로고침').disabled,true);});
test('empty and unconfigured reads never imply delivery; late responses cannot restore disposed data',async t=>{await t.test('not configured',async t=>{const h=harness(t);h.calls[0].reject({status:503});await tick();assert.equal(h.find('초대 준비 저장').disabled,true);assert.equal(h.find('초대 준비 새로고침').disabled,false);});await t.test('disposed',async t=>{const h=harness(t);h.panel.dispose();h.calls[0].resolve(page([item()]));await tick();assert.equal(h.host.children.length,0);});});
test('unconfigured UI stays disabled, explains required configuration, and can recover after refresh',async t=>{
 const h=harness(t);h.calls[0].resolve(unavailable());await tick();assert(h.allText().includes('목록을 조회할 수 없습니다'));assert(h.allText().includes('초대 전용 암호화키'));assert(!h.allText().includes('0건 표시'));assert(h.find('초대 준비 저장').disabled);assert(h.find('선택한 초대 취소').disabled);assert(!h.find('초대 준비 새로고침').disabled);assert(h.panel.canLeave());
 await h.find('초대 준비 새로고침').fire('click');h.calls[1].resolve(page([item()]));await tick();assert(!h.find('초대 준비 저장').disabled);assert.equal(h.field('invitation-selection').children.length,2);
 await h.find('초대 준비 새로고침').fire('click');h.calls[2].resolve(unavailable());await tick();assert.equal(h.field('invitation-selection').children.length,1);const visibleText=e=>[e.textContent,...e.children.map(visibleText)].join(' ');assert(!visibleText(h.host).includes('person@example.invalid'));assert(h.find('초대 준비 저장').disabled);
});
test('configuration loss after an ambiguous write preserves the exact pending request',async t=>{
 const h=harness(t),r=item();h.calls[0].resolve(page([r]));await tick();h.field('invitation-selection').value=r.id;await h.field('invitation-selection').fire('change');h.field('invitation-email').value='person@example.invalid';await h.field('invitation-email').fire('input');await h.find('초대 준비 저장').fire('click');await tick();const body=h.calls[1].options.body;
 h.calls[1].reject({status:503,code:'INVITATIONS_NOT_CONFIGURED'});await tick();assert(h.allText().includes('이전 저장 결과는 미확인'));assert(!h.panel.canLeave());assert(h.find('초대 준비 새로고침').disabled);assert.equal(h.field('invitation-email').value,'');assert.equal(h.field('invitation-selection').children.length,1);const visibleText=e=>[e.textContent,...e.children.map(visibleText)].join(' ');assert(!visibleText(h.host).includes(r.email));assert(!visibleText(h.host).includes('발송 대기 · 아직 발송되지 않음 · 만료'));await h.find('동일 초대 요청 재시도').fire('click');assert.equal(h.calls[2].options.body,body);h.calls[2].reject({status:503,code:'INVITATIONS_NOT_CONFIGURED'});await tick();assert.equal(h.field('invitation-email').value,'');
});
