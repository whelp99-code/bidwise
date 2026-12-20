import test from 'node:test';
import assert from 'node:assert/strict';
import {buildGroundedAnalysis} from '../src/server/grounded-analysis.mjs';
import {validateGroundedResponse,verifyGroundedResponse,mountGroundedAnalysis} from '../public/grounded-analysis.js';
import {analysisInput} from './helpers/analysis-fixture.mjs';
const input=analysisInput(),target={tenderId:input.tender.id,revisionId:input.tender.source.revisionId,payloadHash:input.tender.official.revisionHash},sample=()=>buildGroundedAnalysis(analysisInput());
test('UI verifies source identity, provider state and all five grounded sections',()=>{
 assert.equal(validateGroundedResponse(sample(),target).sources.length,3);
 for(const mutate of [r=>r.tenderId='other',r=>r.externalTransfer=true,r=>r.providerState='READY',r=>r.analyses.pop(),r=>r.analyses[1]=r.analyses[0],r=>r.analyses[0].items[0].citations=[],r=>r.analyses[0].items[0].citations[0].quoteHash='0'.repeat(64),r=>r.analyses[0].items[0].citations[0].end=9999,r=>r.coverage.excluded=-1]){const r=sample();mutate(r);assert.throws(()=>validateGroundedResponse(r,target));}
 const changed=sample();changed.revisionId='new';assert.throws(()=>validateGroundedResponse(changed,target),/ANALYSIS_SOURCE_CHANGED/);
});
test('browser verification recalculates quote and revision-bound source hashes',async()=>{
 await verifyGroundedResponse(sample(),target);
 for(const change of [r=>{r.sources[0].text='forged';r.analyses[0].items[0].value='forged';r.analyses[0].items[0].citations[0].end=6;},r=>{r.sources[0].quoteHash='0'.repeat(64);r.analyses[0].items[0].citations[0].quoteHash='0'.repeat(64);},r=>r.sources[0].recordId='other']){const r=sample();change(r);await assert.rejects(verifyGroundedResponse(r,target),/ANALYSIS_RESPONSE_INVALID/);}
});
class Element{constructor(tag){this.tag=tag;this.children=[];}append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){this.children=[];this.append(...ns);}setAttribute(k,v){this[k]=v;}addEventListener(k,fn){this[k]=fn;}remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);}all(){return this.children.flatMap(x=>[x,...x.all()]);}}
function fixture(t,request){const prior=globalThis.document;globalThis.document={createElement:tag=>new Element(tag)};const host=new Element('host'),component=mountGroundedAnalysis({host,tender:input.tender,request});t.after(()=>{component.dispose();if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});return{host,component,text:()=>host.all().map(n=>n.textContent??'').join(' '),nodes:tag=>host.all().filter(n=>n.tag===tag)};}
test('manual-only load renders source quotations and absence warning without automatic decisions',async t=>{
 let calls=0;const f=fixture(t,async()=>{calls++;return sample();});assert.equal(calls,0);await f.component.refresh();assert.equal(calls,1);assert.equal(f.nodes('h4').length,5);assert.equal(f.nodes('blockquote').length,3);assert.match(f.text(),/생성형 AI는 아직 연결되지/);assert.match(f.text(),/없다는 뜻은 아닙니다/);assert.equal(f.nodes('a').length,0);
});
test('single flight, source invalidation and dispose discard late results without damaging unrelated drafts',async t=>{
 let resolve,calls=0;const f=fixture(t,()=>{calls++;return new Promise(r=>resolve=r);});const a=f.component.refresh(),b=f.component.refresh();assert.equal(calls,1);f.component.updateTender({...input.tender,source:{revisionId:'new'}});resolve(sample());await Promise.all([a,b]);assert.match(f.text(),/공고 원천이 변경/);assert.equal(f.nodes('h4').length,0);assert.ok(f.nodes('button').every(b=>b.disabled));
});
test('temporary failures permit explicit retry and do not print private errors; dispose removes result',async t=>{
 let fail=true;const f=fixture(t,async()=>{if(fail)throw Object.assign(Error('PRIVATE_SENTINEL'),{status:503});return sample();});await f.component.refresh();assert.ok(!f.text().includes('PRIVATE_SENTINEL'));assert.match(f.text(),/다시 시도/);fail=false;await f.component.refresh();assert.equal(f.nodes('h4').length,5);f.component.dispose();assert.equal(f.host.children.length,0);
});
