import test from 'node:test';import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';import {createServer} from 'node:http';import {createHash} from 'node:crypto';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
import {normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {validateExtraction} from '../src/server/ingestion/document-processing.mjs';
import {screenDocumentExtraction} from '../src/server/document-candidates.mjs';
import {verifyDocumentReview,mountDocumentReview} from '../public/document-review.js';
import {isPanelForbidden} from '../public/workspace.js';
import {buildDocumentTopicHints} from '../public/document-topics.js';
const sha=v=>createHash('sha256').update(v).digest('hex'),org='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222',principal={organizationId:org,actorId:actor};
const source={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'합성 공고',rgstDt:'2026-09-09 09:00:00'},record=normalizeLiveItem(source,{operationId:'tender-service',fetchedAt:'2026-09-09T00:00:00.000Z'});
const revisionId=sha(record.id+record.payloadHash),target={tenderId:record.id,revisionId,payloadHash:record.payloadHash},documentId='a'.repeat(64),tender={id:record.id,source:{revisionId},official:{revisionHash:record.payloadHash}};
function pool(role='Reviewer',conflicted=false){const client=new EventEmitter(),calls=[];const date=v=>v===null?null:new Date(v);const row={id:record.id,source:record.source,business_type:record.businessType,natural_key:record.naturalKey,notice_no:record.noticeNo,title:record.title,amount:record.amount,deadline:date(record.deadline),source_as_of:date(record.sourceAsOf),collected_at:date(record.collectedAt),record,revision_id:revisionId,revision_entity_id:record.id,source_record_id:'source',payload_hash:record.payloadHash,notice_ord:record.noticeOrd,revision_time:date(record.revisionTime),disposition:'CURRENT',revision_record:structuredClone(record),source_operation_id:record.operationId,source_raw:source,redaction:'ALLOWLIST_V1',version:null,state:null,first_seen:new Date(record.collectedAt)};
 client.query=async(sql,args)=>{calls.push({sql,args});return {rows:sql.includes('transaction_timestamp')?[{as_of:new Date(record.collectedAt)}]:sql.startsWith('SELECT role')?(role?[{role}]:[]):sql.startsWith('SELECT t.id')?[row]:sql.startsWith('SELECT EXISTS')?[{conflicted}]:[]};};client.release=()=>calls.push({sql:'RELEASE'});return {pool:{connect:async()=>client},calls};}
function sample(offset=null){const e=validateExtraction({schemaVersion:1,parser:'kordoc@4.13.1',format:'hwpx',pageMode:'section',pageCount:1,warningCount:0,needsOcr:false,segments:Array.from({length:21},(_,i)=>({text:'합성 제출 조항 '+i,blockPath:`blocks.${i}.text`,pageNumber:1}))},{documentId,revisionId,sourceSha256:'b'.repeat(64)}),s=screenDocumentExtraction({extraction:e,documentId,revisionId,sourceSha256:'b'.repeat(64),extractionSha256:sha(JSON.stringify(e))});
 const page=offset===null?null:{documentId,offset,nextOffset:offset+20<21?offset+20:null,total:21,coverage:s.coverage,parserWarnings:0,needsOcr:false,candidates:s.candidates.slice(offset,offset+20).map(c=>({...c,citationHash:sha(JSON.stringify(c.citation))}))};if(page)page.topicHints=buildDocumentTopicHints(page);
 return {schemaVersion:1,...target,asOf:record.collectedAt,policyVersion:'document-candidates-v1',status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false,semanticPrivacyReview:'NOT_RUN',documents:[{documentId,observedAt:record.collectedAt,status:'REVIEW_REQUIRED'}],page};
}
test('repository authorizes active Reviewer/Admin before private reads; denies Analyst/Viewer/missing membership and conflicts',async()=>{
 for(const role of ['Reviewer','Admin','Analyst','Viewer',null]){const p=pool(role);let reads=0;const repo=createPostgresWorkspaceRepository({...p,documentReviewReader:async input=>{reads++;assert.deepEqual(input,{principal,...target,documentId:null,offset:0});return sample();}}),call=repo.documentReview({principal,tenderId:record.id,documentId:null,offset:0});
  if(['Reviewer','Admin'].includes(role)){await call;assert.equal(reads,1);assert.ok(p.calls.some(x=>x.sql==='COMMIT'));}else {await assert.rejects(call,{code:role?'FORBIDDEN':'NOT_FOUND'});assert.equal(reads,0);}
  assert.ok(!p.calls.some(x=>x.sql.includes('company_profile')));assert.deepEqual(p.calls.find(x=>x.sql.startsWith('SELECT role')).args,[org,actor]);
 }
 let reads=0;await assert.rejects(createPostgresWorkspaceRepository({...pool('Reviewer',true),documentReviewReader:async()=>{reads++;}}).documentReview({principal,tenderId:record.id,documentId:null,offset:0}),{code:'STALE_SOURCE'});assert.equal(reads,0);
});
test('HTTP read boundary rejects unauthenticated/cross-origin/mutation/unknown query and keeps no-store; private read behind repository',async t=>{
 let origin,role='Reviewer',signed=true,reads=0;const kernel={resolvePrincipal:async()=>signed?principal:null,auth:{api:{getSession:async()=>null}}};
 const server=createServer(async(req,res)=>{const readRepository=createPostgresWorkspaceRepository({...pool(role),documentReviewReader:async()=>{reads++;return sample();}});const h=createWorkspaceHttp({kernel,readRepository,workflowRepository:{execute:async()=>{}},origin,csrfSecret:'synthetic-secret-long-enough-for-tests'});await h.handle(req,res,{pathname:new URL(req.url,origin).pathname,requestId:'synthetic-request'});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;t.after(()=>new Promise(r=>server.close(r)));const route=`${origin}/api/v1/tenders/${record.id}/document-review`;
 let r=await fetch(route);assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);assert.equal((await r.json()).page,null);assert.equal(reads,1);
 for(const tail of ['?offset=20','?documentId=../secret','?unknown=1','?representation=CHUNKS','?complete=true','?offset=0&offset=0','?documentId='+documentId+'&offset=128']){assert.equal((await fetch(route+tail)).status,400);}
 assert.equal((await fetch(route,{method:'POST'})).status,405);assert.equal((await fetch(route,{headers:{origin:'https://outside.invalid'}})).status,403);
 role='Analyst';assert.equal((await fetch(route)).status,403);assert.equal(reads,1);signed=false;assert.equal((await fetch(route)).status,401);assert.equal(reads,1);
});
test('UI verifies bound pagination and exact quote hashes, rejects forged states and provenance',async()=>{
 await verifyDocumentReview(sample(),target);await verifyDocumentReview(sample(0),target,documentId,0);await verifyDocumentReview(sample(20),target,documentId,20);
 for(const mutate of [r=>r.publicationAllowed=true,r=>r.revisionId='wrong',r=>r.page.nextOffset=null,r=>r.page.candidates[0].text='forged',r=>r.page.candidates[0].citation.start++,r=>r.page.candidates[0].citation.section=null,r=>r.page.total=99]){const r=sample(0);mutate(r);await assert.rejects(verifyDocumentReview(r,target,documentId,0));}
 assert.equal(isPanelForbidden(`/api/v1/tenders/${record.id}/document-review?offset=0`),true);
 for(const mutate of [r=>r.page.candidates[0].citation.blockPath='blocks.999.text',r=>r.page.candidates[0].citation.sourceSha256='f'.repeat(64),r=>r.page.candidates[0].citation.section=99,r=>r.documents[0].status='SOURCE_PROCESSING_FAILED']){const r=sample(0);mutate(r);await assert.rejects(verifyDocumentReview(r,target,documentId,0));}
});
test('UI rejects missing forged stale cross-page topic hints before displaying a page',async()=>{
 for(const mutate of [r=>delete r.page.topicHints,r=>r.page.topicHints.policyVersion='future',r=>r.page.topicHints.groups[2].matches.push({candidateId:r.page.candidates[0].id,terms:[]}),r=>r.page.topicHints.unclassified=[],r=>r.page.topicHints=sample(20).page.topicHints,r=>r.page.topicHints.mandatoryDetermination='REQUIRED']){const r=sample(0);mutate(r);await assert.rejects(verifyDocumentReview(r,target,documentId,0),/DOCUMENT_REVIEW_INVALID/);}
});
class Element{constructor(tag){this.tag=tag;this.children=[];this.style={};this.scrolls=[];}get isConnected(){return this.connected===true||this.parent?.isConnected===true;}contains(n){return n===this||this.children.some(c=>c.contains(n));}append(...ns){for(const n of ns){n.parent=this;this.children.push(n);}}replaceChildren(...ns){if(this.children.some(n=>n.contains(document.activeElement)))document.activeElement=document.body;for(const n of this.children)n.parent=null;this.children=[];this.append(...ns);}setAttribute(k,v){this[k]=v;}addEventListener(k,fn){this[k]=fn;}remove(){if(this.contains(document.activeElement))document.activeElement=document.body;if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}all(){return this.children.flatMap(x=>[x,...x.all()]);}querySelectorAll(tag){return this.all().filter(n=>n.tag===tag);}focus(options){if(this.isConnected){document.activeElement=this;this.focusOptions=options;}}scrollIntoView(options){this.scrolls.push(options);}}
function ui(t,request){const previous=globalThis.document,listeners=new Map(),body=new Element('body');body.connected=true;globalThis.document={body,activeElement:body,createElement:tag=>new Element(tag),addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,new Set());listeners.get(type).add(fn);},removeEventListener(type,fn){listeners.get(type)?.delete(fn);}};const host=new Element('host');body.append(host);const panel=mountDocumentReview({host,tender,request});t.after(()=>{panel.dispose();if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});return {host,panel,text:()=>host.all().map(n=>n.textContent??'').join(' '),interact:type=>{for(const fn of listeners.get(type)??[])fn();},listenerCount:()=>[...listeners.values()].reduce((n,s)=>n+s.size,0)};}
test('review panel is manual only; paged quotations and warning are rendered with no approval action',async t=>{
 let calls=0;const u=ui(t,async path=>{calls++;return path.includes('?')?sample(Number(new URL(path,'http://local').searchParams.get('offset'))):sample();});assert.equal(calls,0);await u.panel.refresh();assert.match(u.text(),/미승인/);await u.panel.refresh(documentId,0);assert.equal(u.host.querySelectorAll('blockquote').length,20);assert.match(u.text(),/다음 후보/);assert.match(u.text(),/조회는 승인이 아니/);assert.equal(u.host.querySelectorAll('a').length,0);
 assert.match(u.text(),/현재 페이지의 주제별 근거/);assert.match(u.text(),/미분류 20후보/);assert.match(u.text(),/다른 페이지 1후보/);assert.match(u.text(),/없다는 뜻은 아닙니다/);assert.match(u.text(),/분류는 의무·자격·위험 판정이 아닙니다/);
});
test('review panel discards late responses on source change/dispose and handles role denial locally',async t=>{
 let resolve,calls=0;const u=ui(t,()=>{calls++;return new Promise(r=>resolve=r);});const pending=u.panel.refresh(documentId,0);await u.panel.refresh();assert.equal(calls,1);u.panel.updateTender({...tender,source:{revisionId:'new'}});resolve(sample(0));await pending;assert.equal(u.host.querySelectorAll('blockquote').length,0);assert.match(u.text(),/원천이 변경/);assert.ok(u.host.querySelectorAll('button').every(b=>b.disabled));
});
test('review panel never renders private exception text and locks on 403',async t=>{let calls=0;const u=ui(t,async()=>{calls++;throw Object.assign(Error('PRIVATE_SENTINEL'),{status:403});});await u.panel.refresh();await u.panel.refresh();assert.equal(calls,1);assert.match(u.text(),/Reviewer\/Admin 권한/);assert.ok(!u.text().includes('PRIVATE_SENTINEL'));});
const byLabel=(u,label)=>u.host.querySelectorAll('button').find(n=>n.textContent===label);
const click=button=>{button.focus();return button.click({currentTarget:button});};
const pageReply=path=>sample(Number(new URL(path,'http://local').searchParams.get('offset')));
test('user next and previous navigation focus and reveal verified candidate range, programmatic reads do not',async t=>{
 const u=ui(t,async path=>pageReply(path));await u.panel.refresh(documentId,0);assert.equal(document.activeElement,document.body);
 await click(byLabel(u,'다음 후보'));let heading=document.activeElement;assert.equal(heading.textContent,'후보 21–21 / 21');assert.equal(heading.tabIndex,-1);assert.deepEqual(heading.focusOptions,{preventScroll:true});assert.deepEqual(heading.scrolls,[{behavior:'instant',block:'start',inline:'nearest'}]);assert.equal(u.listenerCount(),0);
 await click(byLabel(u,'이전 후보'));heading=document.activeElement;assert.equal(heading.textContent,'후보 1–20 / 21');assert.equal(u.host.querySelectorAll('blockquote').length,20);assert.equal(u.listenerCount(),0);
});
test('waiting navigation never steals focus after pointer or keyboard interaction',async t=>{
 for(const type of ['pointerdown','keydown']){await t.test(type,async child=>{let resolve;const u=ui(child,async path=>Number(new URL(path,'http://local').searchParams.get('offset'))===20?new Promise(r=>resolve=r):sample(0));await u.panel.refresh(documentId,0);
  const pending=click(byLabel(u,'다음 후보'));u.interact(type);const outside=new Element('button');document.body.append(outside);outside.focus();resolve(sample(20));await pending;
  assert.equal(document.activeElement,outside);assert.equal(u.host.all().reduce((n,e)=>n+e.scrolls.length,0),0);assert.equal(u.listenerCount(),0);assert.equal(u.host.querySelectorAll('blockquote').length,1);
 });}
});
test('source invalidation or disposal during navigation leaves no late focus, scroll or event listener',async t=>{
 for(const invalidate of ['source','dispose']){await t.test(invalidate,async child=>{let resolve;const u=ui(child,async path=>Number(new URL(path,'http://local').searchParams.get('offset'))===20?new Promise(r=>resolve=r):sample(0));await u.panel.refresh(documentId,0);const pending=click(byLabel(u,'다음 후보'));
  if(invalidate==='source')u.panel.updateTender({...tender,source:{revisionId:'changed'}});else u.panel.dispose();assert.equal(u.listenerCount(),0);resolve(sample(20));await pending;assert.equal(document.activeElement,document.body);assert.equal(u.host.querySelectorAll('blockquote').length,0);assert.equal(u.listenerCount(),0);
 });}
});
test('wheel during pending navigation cancels follow even when focus remains on body',async t=>{
 let resolve;const u=ui(t,async path=>Number(new URL(path,'http://local').searchParams.get('offset'))===20?new Promise(r=>resolve=r):sample(0));await u.panel.refresh(documentId,0);const pending=click(byLabel(u,'다음 후보'));
 assert.equal(document.activeElement,document.body);u.interact('wheel');resolve(sample(20));await pending;assert.equal(document.activeElement,document.body);assert.equal(u.host.all().reduce((n,e)=>n+e.scrolls.length,0),0);assert.equal(u.listenerCount(),0);assert.equal(u.host.querySelectorAll('blockquote').length,1);
});
test('zero candidates has an honest empty heading rather than a 1–0 range',async t=>{
 const reply=sample(0);Object.assign(reply.page,{total:0,nextOffset:null,candidates:[],coverage:{sourceSegments:0,sourceLines:0,candidateLines:0,excludedLines:0,limitedLines:0}});reply.page.topicHints=buildDocumentTopicHints(reply.page);
 const u=ui(t,async()=>reply);await u.panel.refresh(documentId,0);assert.match(u.text(),/선별된 후보 없음/);assert.ok(!u.text().includes('1–0'));assert.equal(u.host.querySelectorAll('blockquote').length,0);assert.equal(document.activeElement,document.body);assert.equal(u.listenerCount(),0);
});
test('failed user navigation exposes only safe status and does not focus unverified quote content',async t=>{
 let reject=false;const u=ui(t,async()=>{if(reject)throw Object.assign(Error('PRIVATE_SENTINEL'),{status:403});return sample(0);});await u.panel.refresh(documentId,0);reject=true;await click(byLabel(u,'다음 후보'));
 assert.equal(document.activeElement.textContent,'문서 검토는 Reviewer/Admin 권한이 필요합니다.');assert.equal(u.host.querySelectorAll('blockquote').length,0);assert.ok(!u.text().includes('PRIVATE_SENTINEL'));assert.equal(u.listenerCount(),0);
});
