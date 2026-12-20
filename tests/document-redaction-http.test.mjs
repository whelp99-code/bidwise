import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';import {randomUUID} from 'node:crypto';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
import {createAuthKernel} from '../src/server/auth/kernel.mjs';
import {hashPassword} from '../src/server/auth/password.mjs';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import {documentRedactionView,createDocumentRedactionService,REDACTION_HTTP_MAX_BYTES} from '../src/server/document-redaction-service.mjs';
import {generativeJobFixture} from './helpers/generative-job-fixture.mjs';
import {documentSourceFixture} from './helpers/document-source-fixture.mjs';
const principal={organizationId:randomUUID(),actorId:randomUUID()},tid='a'.repeat(64),did='b'.repeat(64),scopeHash='c'.repeat(64);
async function httpFixture(t,service){
 let origin,signed=true,sessionId=randomUUID(),sessionActor=principal.actorId,activePrincipal=principal;
 const kernel={resolvePrincipal:async()=>signed?activePrincipal:null,auth:{api:{getSession:async()=>({user:{id:sessionActor},session:{id:sessionId}})}}};
 const server=createServer(async(req,res)=>{const h=createWorkspaceHttp({kernel,documentRedactionService:service,documentDecisionRepository:{get:async()=>({}),execute:async()=>({})},readRepository:{list:async()=>{},get:async()=>{}},workflowRepository:{execute:async()=>{}},origin,csrfSecret:'synthetic-test-secret-at-least-32-chars'});await h.handle(req,res,{pathname:new URL(req.url,origin).pathname,requestId:randomUUID()});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
 return {origin,route:(tender=tid,doc=did)=>origin+`/api/v1/tenders/${tender}/document-redactions?documentId=${doc}`,csrf:async()=>(await(await fetch(origin+'/api/v1/session')).json()).csrfToken,
  signed:v=>signed=v,rotate:()=>sessionId=randomUUID(),wrongActor:()=>sessionActor=randomUUID(),principal:v=>{activePrincipal=v;sessionActor=v.actorId;}};
}
const jsonHeaders=(x,token)=>({origin:x.origin,'x-csrf-token':token,'content-type':'application/json'});
test('redaction HTTP binds current session and CSRF; strict query and no-store on success/failure',async t=>{
 let calls=0;const service={get:async v=>{calls++;assert.deepEqual(v.principal,principal);return {version:0};},execute:async()=>{calls++;return {version:1};}},x=await httpFixture(t,service),token=await x.csrf();
 const get=await fetch(x.route());assert.equal(get.status,200);assert.match(get.headers.get('cache-control'),/no-store/);assert.equal(get.headers.get('x-content-type-options'),'nosniff');
 for(const query of ['&sourceOffset=20','&sourceOffset=-1','&sourceOffset=32768','&sourceOffset=01','&sourceOffset=0.1','&scopeHash='+scopeHash,'&version=0','&version=2147483648&scopeHash='+scopeHash,'&documentId='+did,'&offset=0','&sourceOffset=0&sourceOffset=0'])assert.equal((await fetch(x.route()+query)).status,400);
 assert.equal((await fetch(x.route()+`&sourceOffset=20&scopeHash=${scopeHash}&version=0`)).status,200);
 for(const headers of [{'content-type':'application/json'},jsonHeaders(x,'d'.repeat(64)),{...jsonHeaders(x,token),origin:'https://elsewhere.invalid'}])assert.equal((await fetch(x.route(),{method:'POST',headers,body:'{}'})).status,403);
 assert.equal((await fetch(x.route(),{method:'POST',headers:jsonHeaders(x,token),body:'{}'})).status,200);
 assert.equal((await fetch(x.route()+'&sourceOffset=0',{method:'POST',headers:jsonHeaders(x,token),body:'{}'})).status,400);
 assert.equal((await fetch(x.route(),{method:'DELETE'})).status,405);
 const before=calls;x.rotate();assert.equal((await fetch(x.route(),{method:'POST',headers:jsonHeaders(x,token),body:'{}'})).status,403);
 x.signed(false);const no=await fetch(x.route());assert.equal(no.status,401);assert.match(no.headers.get('cache-control'),/no-store/);x.signed(true);x.wrongActor();assert.equal((await fetch(x.route())).status,401);assert.equal(calls,before);
});
test('redaction larger bounded payload does not raise legacy body limit or expose internal errors',async t=>{
 let calls=0;const x=await httpFixture(t,{get:async()=>{throw Error('PRIVATE_SENTINEL');},execute:async()=>{calls++;return {};}}),token=await x.csrf(),headers=jsonHeaders(x,token),body=JSON.stringify({synthetic:'x'.repeat(18000)});
 assert.equal((await fetch(x.route(),{method:'POST',headers,body})).status,200);
 assert.equal((await fetch(x.route().replace('document-redactions','document-decisions'),{method:'POST',headers,body})).status,413);
 assert.equal((await fetch(x.route(),{method:'POST',headers,body:' '.repeat(REDACTION_HTTP_MAX_BYTES+1)})).status,413);
 assert.equal((await fetch(x.route(),{method:'POST',headers,body:Buffer.from([0xff])})).status,400);
 assert.equal((await fetch(x.route(),{method:'POST',headers:{...headers,'content-type':'text/plain'},body:'{}'})).status,415);assert.equal(calls,1);
 const failure=await fetch(x.route());assert.equal(failure.status,503);assert.ok(!(await failure.text()).includes('PRIVATE_SENTINEL'));
});
function state(){const sources=Array.from({length:41},(_,i)=>({id:String(i),text:'합성 조항 '+i,quoteHash:scopeHash})),record={version:1,scopeHash,edits:[{spanId:did,action:'WITHHOLD',reasonCode:'PERSONAL_DATA',ranges:[]}],scope:{private:'not a history field'}};return {tenderId:tid,documentId:did,scope:{},scopeHash,version:1,validity:'CURRENT',current:record,history:Array.from({length:21},()=>record),historyHasMore:true,preview:{status:'REVIEW_DRAFT',resultHash:scopeHash,sources,manifest:{sourceSafety:'PASS',coverage:{pendingSpans:1},parserWarnings:0,needsOcr:false,provenance:sources.map(s=>({sourceId:s.id,kind:'ORIGINAL',citation:{start:0,end:8}})),privateSentinel:'NOT_FOR_BROWSER'}}};}
test('browser projection pages only screened sources and provenance, bounds history and binds source plus version',()=>{
 const s=state(),one=documentRedactionView(s);assert.equal(one.preview.sources.length,20);assert.equal(one.preview.nextSourceOffset,20);assert.equal(one.history.length,20);assert.equal(one.current.edits.length,1);assert.equal(one.history[0].edits,undefined);assert.equal(one.history[0].scope,undefined);assert.equal(one.preview.manifest,undefined);assert.ok(!JSON.stringify(one).includes('NOT_FOR_BROWSER'));
 const two=documentRedactionView(s,{sourceOffset:20,scopeHash,version:1}),last=documentRedactionView(s,{sourceOffset:40,scopeHash,version:1});assert.equal(two.preview.sources[0].id,'20');assert.equal(last.preview.sources.length,1);assert.equal(last.preview.nextSourceOffset,null);
 for(const [options,code] of [[{sourceOffset:20},'VALIDATION_ERROR'],[{sourceOffset:41,scopeHash,version:1},'VALIDATION_ERROR'],[{scopeHash:'d'.repeat(64),version:1},'STALE_SOURCE'],[{scopeHash,version:0},'STALE_VERSION']])assert.throws(()=>documentRedactionView(s,options),{code});
 s.preview.manifest.sourceSafety='BLOCKED';assert.throws(()=>documentRedactionView(s),{code:'STATE_INVALID'});s.preview.sources=[];assert.equal(documentRedactionView(s).preview.sources.length,0);
 s.current.edits=[{untrustedOversize:'x'.repeat(REDACTION_HTTP_MAX_BYTES)}];assert.throws(()=>documentRedactionView(s),{code:'STATE_INVALID'});
});
test('unconfigured redaction service fails closed without a fallback',async t=>{const x=await httpFixture(t);assert.equal((await fetch(x.route())).status,503);});

test('native source through real PostgreSQL and HTTP stores draft/review, isolates organizations and invalidates stale paging', {skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000},async t=>{
 const db=await generativeJobFixture();t.after(db.cleanup);const f=await documentSourceFixture(t,{state:db.state,documents:[{texts:['담당자 김합성 / 사업 범위 서버 구축',...Array.from({length:40},(_,i)=>'합성 제출 조항 '+i)]}]}),service=createDocumentRedactionService({pool:db.pool,documentReviewReader:f.reviewReader,clock:f.clock}),x=await httpFixture(t,service);x.principal(db.principal);
 const route=x.route(f.target.tenderId,f.documentIds[0]),token=await x.csrf(),firstResponse=await fetch(route);assert.equal(firstResponse.status,200);const first=await firstResponse.json();assert.equal(first.preview.sources.length,20);assert.equal(first.preview.sourceCount,37);assert.equal(first.preview.coverage.pendingSpans,4);assert.ok(!JSON.stringify(first).includes('김합성'));
 const originals=route.replace('document-redactions','document-redaction-originals')+`&scopeHash=${first.scopeHash}&version=0`,originalResponse=await fetch(originals);assert.equal(originalResponse.status,200);assert.match(originalResponse.headers.get('cache-control'),/no-store/);const original=await originalResponse.json();assert.equal(original.original.page.items[0].text,'담당자 김합성 / 사업 범위 서버 구축');assert.equal(original.original.page.items.length,20);assert.equal(original.externalAITransfer,false);
 assert.equal((await fetch(originals+'&spanOffset=20')).status,200);assert.equal((await fetch(originals+'&spanOffset=-1')).status,400);assert.equal((await fetch(originals+'&spanOffset=32768')).status,400);assert.equal((await fetch(originals+'&scopeHash='+scopeHash)).status,400);assert.equal((await fetch(originals,{method:'POST'})).status,405);
 // Existing context screening also holds the three adjacent spans. Explicitly
 // withhold them in this synthetic review; do not weaken the screening policy.
 const spans=(await f.reader.prepareChunks(f.target)).documents[0].manifest.spans,edits=spans.filter(s=>s.disposition==='REVIEW_REQUIRED').map((s,i)=>({spanId:s.id,action:i===0?'REDACT':'WITHHOLD',reasonCode:'PERSONAL_DATA',ranges:i===0?[{start:0,end:11}]:[]}));
 const command={requestId:randomUUID(),expectedVersion:0,scopeHash:first.scopeHash,edits,decision:'SAVE_DRAFT',reviewedAllEdits:false,acknowledgedSourceLimits:false};
 const post=c=>fetch(route,{method:'POST',headers:jsonHeaders(x,token),body:JSON.stringify(c)}),draft=await post(command);assert.equal(draft.status,200);assert.equal((await draft.json()).recorded.version,1);
 const oldPage=await fetch(route+`&sourceOffset=20&scopeHash=${first.scopeHash}&version=0`);assert.equal(oldPage.status,409);
 assert.equal((await fetch(originals)).status,409);
 const fresh=await(await fetch(route)).json();assert.equal(fresh.current.version,1);assert.equal(fresh.preview.sources[0].provenance.kind,'REDACTED');assert.equal(fresh.preview.sources[0].provenance.citation,undefined);assert.ok(!JSON.stringify(fresh).includes('김합성'));
 const reviewed=await post({...command,requestId:randomUUID(),expectedVersion:1,decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true});assert.equal(reviewed.status,200);assert.equal((await reviewed.json()).externalAITransfer,false);
 const replay=await(await post(command)).json();assert.equal(replay.replayed,true);assert.equal(replay.validity,'HISTORICAL_NOT_REVALIDATED');
 x.principal({...db.principal,organizationId:db.other});assert.equal((await(await fetch(route)).json()).version,0);x.principal(db.principal);
 await db.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[db.principal.organizationId,db.principal.actorId]);assert.equal((await fetch(route)).status,403);assert.equal((await post(command)).status,403);
 assert.equal((await fetch(originals)).status,403);
 await db.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[db.principal.organizationId,db.principal.actorId]);assert.equal((await fetch(route)).status,404);
 const rows=(await db.pool.query('SELECT payload::text p FROM document_redaction')).rows;assert.equal(rows.length,2);assert.ok(rows.every(r=>!r.p.includes('김합성')&&!r.p.includes('[비식별]')));
});
test('real auth kernel and TOTP gate redaction HTTP; logout and role loss deny existing cookies', {skip:process.env.GENERATIVE_JOBS_PG_TEST!=='1',timeout:30000},async t=>{
 const db=await generativeJobFixture();t.after(db.cleanup);const f=await documentSourceFixture(t,{state:db.state,documents:[{texts:['합성 제출 서류 목록']}]});
 let workspace;const server=createServer((req,res)=>workspace.handle(req,res,{pathname:new URL(req.url,origin).pathname,requestId:randomUUID()}));await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin=`http://127.0.0.1:${server.address().port}`;t.after(()=>{server.closeAllConnections();return new Promise(r=>server.close(r));});
 const secret=randomUUID()+randomUUID(),kernel=createAuthKernel({pool:db.pool,secret,baseURL:origin,organizationId:db.principal.organizationId,allowInsecureLocalhost:true}),service=createDocumentRedactionService({pool:db.pool,documentReviewReader:f.reviewReader,clock:f.clock});
 workspace=createWorkspaceHttp({kernel,documentRedactionService:service,readRepository:{list:async()=>{},get:async()=>{}},workflowRepository:{execute:async()=>{}},origin,csrfSecret:secret});
 const context=await kernel.auth.$context,password=randomUUID()+'Qa!',user=await context.internalAdapter.createUser({name:'Synthetic Reviewer',email:randomUUID()+'@example.invalid',emailVerified:true});
 await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(password)});
 await db.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role) VALUES($1,$2,'Reviewer')",[db.principal.organizationId,user.id]);
 const auth=(path,body,cookie)=>kernel.auth.handler(new Request(origin+'/api/auth'+path,{method:'POST',headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)}));
 const cookies=r=>r.headers.getSetCookie().map(v=>v.split(';')[0]).join('; '),route=origin+`/api/v1/tenders/${f.target.tenderId}/document-redactions?documentId=${f.documentIds[0]}`;
 assert.equal((await fetch(route)).status,401);const login=await auth('/sign-in/email',{email:user.email,password});assert.equal(login.status,200);const pre=cookies(login);assert.equal((await fetch(route,{headers:{cookie:pre}})).status,401);
 assert.equal((await auth('/two-factor/enable',{password,method:'totp'},pre)).status,200);
 const encrypted=(await db.pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1',[user.id])).rows[0].secret,otp=createOTP(await symmetricDecrypt({key:secret,data:encrypted}));
 const verified=await auth('/two-factor/verify-totp',{code:await otp.totp()},pre);assert.equal(verified.status,200);const cookie=cookies(verified);
 assert.equal((await fetch(route,{headers:{cookie:pre}})).status,401);const response=await fetch(route,{headers:{cookie}});assert.equal(response.status,200);const view=await response.json();
 const originalRoute=route.replace('document-redactions','document-redaction-originals')+`&scopeHash=${view.scopeHash}&version=0`;
 assert.equal((await fetch(originalRoute,{headers:{cookie:pre}})).status,401);assert.equal((await fetch(originalRoute,{headers:{cookie}})).status,200);
 const csrfToken=(await(await fetch(origin+'/api/v1/session',{headers:{cookie}})).json()).csrfToken;
 const command={requestId:randomUUID(),expectedVersion:0,scopeHash:view.scopeHash,edits:[],decision:'SAVE_DRAFT',reviewedAllEdits:false,acknowledgedSourceLimits:false},post=()=>fetch(route,{method:'POST',headers:{origin,cookie,'content-type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(command)});
 assert.equal((await post()).status,200);
 await db.pool.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2",[db.principal.organizationId,user.id]);assert.equal((await fetch(route,{headers:{cookie}})).status,403);assert.equal((await post()).status,403);
 await db.pool.query("UPDATE workflow_member SET role='Reviewer' WHERE organization_id=$1 AND actor_id=$2",[db.principal.organizationId,user.id]);assert.equal((await auth('/sign-out',{},cookie)).status,200);assert.equal((await fetch(route,{headers:{cookie}})).status,401);assert.equal((await post()).status,401);
 assert.equal((await fetch(originalRoute,{headers:{cookie}})).status,401);
 assert.equal((await db.pool.query('SELECT count(*)::int n FROM document_redaction')).rows[0].n,1);
});
