import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {mountDocumentRedaction,verifyRedactionView,verifyRedactionOriginals,applySelectedRanges} from '../public/document-redaction.js';
import {documentRedactionView} from '../src/server/document-redaction-service.mjs';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
const flags={analysisReady:false,publicationAllowed:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN'};
class E{constructor(tag){this.tag=tag;this.children=[];this.style={};this.value='';this.disabled=false;}append(...xs){for(const x of xs){x.parent=this;this.children.push(x);}}replaceChildren(...xs){this.children=[];this.append(...xs);}setAttribute(k,v){this[k]=v;}addEventListener(k,f){this[k]=f;}remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);}all(){return this.children.flatMap(x=>[x,...x.all()]);}querySelectorAll(tag){return this.all().filter(x=>x.tag===tag);}}
async function fixture(t,{texts=['담당자 김합성 / 사업 범위 구축']}={}){
 const f=await documentSourceFixture(t,{documents:[{texts}]}),documentId=f.documentIds[0],tender={id:f.target.tenderId,source:{revisionId:f.target.revisionId},official:{revisionHash:f.target.payloadHash}};
 let preview=await f.reader.prepareRedaction(f.target,[]),version=0,current=null,history=[],fail=null,late=null;const posted=[];
 const state=()=>({schemaVersion:1,tenderId:tender.id,documentId,scope:preview.scope,scopeHash:preview.scopeHash,version,current,history,historyHasMore:false,validity:current?'CURRENT':'NOT_REVIEWED',preview,...flags});
 const request=async(uri,options)=>{
  if(options)posted.push(JSON.parse(options.body));if(fail)throw fail;if(late&&(!late.originalOnly||uri.includes('document-redaction-originals'))){late.entered?.resolve();return late.promise;}
  if(options){const c=JSON.parse(options.body);preview=await f.reader.prepareRedaction(f.target,c.edits);current={version:++version,requestId:c.requestId,actorId:randomUUID(),actorRole:'Reviewer',recordedAt:new Date().toISOString(),policyVersion:'document-redaction-v1',scopeHash:preview.scopeHash,resultHash:preview.resultHash,decision:c.decision,edits:c.edits.map(e=>({action:e.action,ranges:e.ranges.map(r=>({end:r.end,start:r.start})),reasonCode:e.reasonCode,spanId:e.spanId})),reviewedAllEdits:c.reviewedAllEdits,acknowledgedSourceLimits:c.acknowledgedSourceLimits,coverage:preview.manifest.coverage,sourceSafety:preview.manifest.sourceSafety,parserWarnings:0,needsOcr:false,...flags};history.unshift(current);return {recorded:current,replayed:false,validity:'CURRENT',...flags};}
  const q=new URL(uri,'http://localhost').searchParams;
  if(uri.includes('document-redaction-originals')){const r=await f.reader.readOriginals(f.target,Number(q.get('spanOffset')??0));return {tenderId:tender.id,documentId,scopeHash:r.scopeHash,version,original:r.document,...flags};}
  return documentRedactionView(state(),{sourceOffset:Number(q.get('sourceOffset')??0)});
 };
 const previous=globalThis.document;globalThis.document={createElement:tag=>new E(tag),createTextNode:text=>Object.assign(new E('text'),{textContent:text})};
 const host=new E('host'),panel=mountDocumentRedaction({host,tender,documentId,request,csrf:()=> 'synthetic-only-csrf'});t.after(()=>{panel.dispose();if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
 return {f,host,panel,posted,state,tender,documentId,request,button:label=>host.all().find(n=>n.tag==='button'&&n.textContent===label),areas:()=>host.querySelectorAll('textarea'),check:()=>host.all().find(n=>n.tag==='input'),text:()=>host.all().map(n=>n.textContent??'').join(' '),fail:e=>fail=e,late:v=>late=v};
}
test('client source proof rejects modified originals, stale scope and misleading preview approval',async t=>{
 const x=await fixture(t),view=documentRedactionView(x.state());await verifyRedactionView(view,x);const raw=await x.request('/document-redaction-originals?spanOffset=0');await verifyRedactionOriginals(raw,view,0);
 for(const mutate of [r=>r.original.page.items[0].text='FORGED',r=>r.version++,r=>r.original.sourceScope.payloadHash='f'.repeat(64),r=>r.original.page.items[0].spanId='f'.repeat(64)]){const r=structuredClone(raw);mutate(r);await assert.rejects(verifyRedactionOriginals(r,view,0));}
 const r=structuredClone(view);r.analysisReady=true;await assert.rejects(verifyRedactionView(r,x));
 assert.equal(applySelectedRanges('📄 텍스트',[{start:0,end:2}]),'[비식별] 텍스트');for(const range of [{start:0,end:1},{start:-1,end:2},{start:0,end:99},{start:0.5,end:2}])assert.throws(()=>applySelectedRanges('📄 텍스트',[range]));
});
test('native originals select real UTF16 ranges, preview locally, save draft then attest internal review',async t=>{
 const x=await fixture(t);await x.panel.refresh();const area=x.areas()[0];assert.equal(area.value,'담당자 김합성 / 사업 범위 구축');area.selectionStart=0;area.selectionEnd=area.value.indexOf('사업');await x.button('선택 구간 비식별').click();assert.equal(x.panel.canLeave(),false);assert.ok(x.text().includes('[비식별]사업 범위 구축'));assert.equal(x.button('내부 검토 확인 기록').disabled,true);
 await x.button('초안 저장').click();assert.equal(x.posted.length,1);assert.equal(x.posted[0].decision,'SAVE_DRAFT');assert.equal(x.posted[0].edits[0].ranges[0].start,0);assert.equal(x.panel.canLeave(),true);
 x.check().checked=true;x.check().change();assert.equal(x.button('내부 검토 확인 기록').disabled,false);await x.button('내부 검토 확인 기록').click();assert.equal(x.posted[1].decision,'REVIEW_INTERNAL');assert.equal(x.posted[1].expectedVersion,1);assert.equal(x.posted[1].reviewedAllEdits,true);assert.ok(!JSON.stringify(x.posted).includes('김합성'));
});
test('credentials remain hidden, incomplete page visits disable attestation, and no persistence sinks exist',async t=>{
 const x=await fixture(t,{texts:['password: synthetic-value',...Array.from({length:21},(_,i)=>'합성 조항 '+i)]});await x.panel.refresh();assert.equal(x.areas().length,0);assert.ok(!x.text().includes('synthetic-value'));x.check().checked=true;x.check().change();assert.equal(x.button('내부 검토 확인 기록').disabled,true);
});
test('role/source invalidation wipes original values and pending late reads never restore private DOM',async t=>{
 const x=await fixture(t);await x.panel.refresh();const oldArea=x.areas()[0];x.fail(Object.assign(Error('PRIVATE_SENTINEL'),{status:403}));await x.panel.refresh();assert.equal(oldArea.value,'');assert.equal(x.areas().length,0);assert.ok(!x.text().includes('김합성'));assert.ok(!x.text().includes('PRIVATE_SENTINEL'));
});
test('dispose during a late original read clears panel and ignores the eventual payload',async t=>{
 const x=await fixture(t),response=await x.request('/document-redaction-originals?spanOffset=0'),gate=Promise.withResolvers(),entered=Promise.withResolvers();x.late({...gate,originalOnly:true,entered});const reading=x.panel.refresh();await entered.promise;x.panel.dispose();gate.resolve(response);await reading;assert.equal(x.host.children.length,0);
});
test('unknown POST outcome retains exact retry and blocks navigation and new edits',async t=>{
 const x=await fixture(t);await x.panel.refresh();await x.button('구간 전체 제외').click();x.fail(Object.assign(Error('PRIVATE_SENTINEL'),{status:0}));await x.button('초안 저장').click();assert.equal(x.panel.canLeave(),false);assert.ok(x.button('동일 요청 저장 재확인'));assert.equal(x.button('미저장 수정 취소').disabled,true);await x.button('동일 요청 저장 재확인').click();assert.ok(!x.text().includes('PRIVATE_SENTINEL'));assert.equal(x.posted.length,2);assert.deepEqual(x.posted[1],x.posted[0]);
});
test('contradictory saved decisions and out-of-bounds saved ranges reject before rendering',async t=>{
 const x=await fixture(t);await x.panel.refresh();await x.button('구간 전체 제외').click();await x.button('초안 저장').click();
 for(const change of [r=>{r.current.decision='REVIEW_INTERNAL';r.history[0].decision='REVIEW_INTERNAL';},r=>{r.current.resultHash='a'.repeat(64);r.history[0].resultHash='a'.repeat(64);}]){const r=documentRedactionView(x.state());change(r);await assert.rejects(verifyRedactionView(r,x));}
 const view=documentRedactionView(x.state()),response=await x.request('/document-redaction-originals?spanOffset=0'),i=response.original.page.items[0];view.current.edits=[{spanId:i.spanId,action:'REDACT',reasonCode:'PERSONAL_DATA',ranges:[{start:0,end:i.end-i.start+1}]}];await assert.rejects(verifyRedactionOriginals(response,view,0));
});
