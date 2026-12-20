import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mountSavedFilters,validateSavedFilters} from '../public/saved-filters.js';
import {workspaceHarness,deferred,tick} from './helpers/workspace-dom.mjs';
const organizationId=randomUUID(),actorId=randomUUID(),at='2026-09-10T00:00:00.000Z';
const item=(name='공유 CCTV')=>({id:randomUUID(),version:1,status:'ACTIVE',name,query:{keyword:'CCTV',limit:'50',sort:'DEADLINE_ASC'},updatedAt:at,updatedBy:actorId});
const result=(items=[],write=true)=>({organizationId,asOf:at,scope:'ORGANIZATION',capabilities:{write},items});
function harness(){const h=workspaceHarness(),calls=[],applied=[];const host=h.document.createElement('div');const panel=mountSavedFilters({host,request:(path,options)=>{const d=deferred();calls.push({path,options,...d});return d.promise;},csrf:()=> 'synthetic',getApplied:()=>({keyword:'CURRENT',amountMin:'0'}),onApply:q=>{applied.push(q);return 'APPLIED';},confirm:()=>true});const button=text=>h.created.find(n=>n.type==='button'&&n.textContent===text);return {...h,panel,host,calls,applied,button,input:h.created.find(n=>n.type==='text'),select:h.created.find(n=>n.type==='select')};}
test('saved DTO rejects corruption and duplicate IDs, preserving literal untrusted labels',()=>{
 const row=item('<img onerror=alert(1)>');assert.equal(validateSavedFilters(result([row])).items[0].name,row.name);
 for(const bad of [result([row,row]),result([{...row,query:{cursor:'secret'}}]),result([{...row,version:0}]),result([{...row,status:'DELETED'}]),{...result(),scope:'PRIVATE'}])assert.throws(()=>validateSavedFilters(bad));
});
test('shared UI applies saved query, stores applied not draft query, freezes identical ambiguous retry and reloads current version',async()=>{
 const h=harness(),row=item();h.calls[0].resolve(result([row]));await tick();h.select.value=row.id;await h.select.fire('change');await h.button('선택한 필터 적용').fire('click');assert.equal(h.applied[0].keyword,'CCTV');
 h.input.value='New';await h.input.fire('input');await h.button('현재 적용 조건으로 새 저장').fire('click');await tick();const first=h.calls[1];const command=JSON.parse(first.options.body);assert.equal(command.payload.query.keyword,'CURRENT');assert.equal(command.expectedVersion,0);first.reject({status:503});await tick();assert.equal(h.button('현재 적용 조건으로 새 저장').disabled,true);assert.equal(h.button('동일 요청 재시도').hidden,false);
 void h.button('동일 요청 재시도').fire('click');await tick();assert.equal(h.calls[2].options.body,first.options.body);h.calls[2].resolve({item:{...row,id:command.id,name:'New',query:command.payload.query},replayed:true});await tick();assert.equal(h.calls[3].path,'/api/v1/saved-filters');h.calls[3].resolve(result([{...row,id:command.id,version:2,name:'Newer'}]));await tick();assert.equal(h.input.value,'Newer');assert.equal(h.button('동일 요청 재시도').hidden,true);assert.deepEqual(h.sinks,{innerHTML:0,outerHTML:0,insertAdjacentHTML:0});h.panel.dispose();
});
test('permission failure erases sensitive data and pending body, explicit Viewer reload restores read-only apply',async()=>{
 const h=harness(),row=item('PRIVATE LABEL');h.calls[0].resolve(result([row]));await tick();h.select.value=row.id;await h.select.fire('change');await h.button('선택 필터 삭제').fire('click');await tick();h.calls[1].reject({status:403});await tick();assert.equal(h.input.value,'');assert.equal(h.select.children.length,1);assert.equal(h.button('동일 요청 재시도').hidden,true);assert.equal(h.button('현재 적용 조건으로 새 저장').disabled,true);
 await h.button('저장 필터 새로고침').fire('click');h.calls[2].resolve(result([row],false));await tick();h.select.value=row.id;await h.select.fire('change');assert.equal(h.button('선택한 필터 적용').disabled,false);assert.equal(h.button('선택 필터 삭제').disabled,true);h.panel.dispose();assert.equal(h.host.children.length,0);
});
test('dispose during unresolved load never repopulates removed panel',async()=>{
 const h=harness();h.panel.dispose();h.calls[0].resolve(result([item('PRIVATE LATE')]));await tick();assert.equal(h.host.children.length,0);assert.ok(!h.allText().includes('PRIVATE LATE'));
});
test('organization change clears saved filters and locks reload even after a permission failure',async()=>{
 for(const permissionFailure of [false,true]){
  const h=harness(),row=item('PRIVATE ORIGINAL');h.calls[0].resolve(result([row]));await tick();
  if(permissionFailure){void h.panel.refresh();h.calls.at(-1).reject({status:403});await tick();}
  void h.panel.refresh();h.calls.at(-1).resolve({...result([item('FOREIGN FILTER')]),organizationId:randomUUID()});await tick();
  assert.equal(h.select.children.length,1);assert.equal(h.input.value,'');
  assert.equal(h.button('저장 필터 새로고침').disabled,true);assert.equal(h.button('현재 적용 조건으로 새 저장').disabled,true);
  assert.equal(h.button('선택한 필터 적용').disabled,true);assert.equal(h.button('동일 요청 재시도').hidden,true);
  assert.ok(!h.allText().includes('FOREIGN FILTER'));const count=h.calls.length;await h.panel.refresh();assert.equal(h.calls.length,count);h.panel.dispose();
 }
});
