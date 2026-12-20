import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtemp,mkdir,realpath,readFile,writeFile,stat,readdir,rm,symlink} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {DocumentError,DOCUMENT_USER_AGENT,buildDocumentManifest,discoverTenderDocuments,validateDocumentUrl,downloadTenderDocument,publicDocumentAddress,detectDocumentContainer,quarantineTenderDocuments,selectDocumentRecord,discardQuarantine} from '../src/server/ingestion/tender-documents.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {syncLive} from '../src/server/ingestion/live-sync.mjs';
import {collectTenderDocuments} from '../scripts/collect-tender-documents.mjs';
const at='2026-09-09T00:00:00.000Z';const key='synthetic-service-key';
const upstream={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'문서 시험',rgstDt:'2026-09-09 09:00:00'};
const record=normalizeLiveItem(sanitizeLiveItem(upstream,{serviceKey:key}),{operationId:'tender-service',fetchedAt:at});
const url='https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01713093&bidPbancOrd=000&fileType=1&fileSeq=1&prcmBsneSeCd=05';
const manifest=()=>buildDocumentManifest({record,upstream:{...upstream,ntceSpecDocUrl1:url},serviceKey:key,observedAt:at});
const sha=b=>createHash('sha256').update(b).digest('hex');
const pdf=Buffer.from('%PDF-1.7\nsynthetic untrusted bytes\n%%EOF');
const envelope=(items,extra={})=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:items.length,items,...extra}}}));
const lookupImpl=async()=>[{address:'8.8.8.8',family:4}];
function transport({body=pdf,status=200,headers={'content-type':'application/pdf'},chunks,inspect=()=>{}}={}){
 return (u,options,callback)=>{inspect(u,options);const req=new EventEmitter();req.destroy=()=>{req.destroyed=true;};req.end=()=>queueMicrotask(()=>{if(req.destroyed)return;const response=new PassThrough();response.statusCode=status;response.headers=headers;callback(response);if(!response.destroyed){for(const b of chunks??[body])response.write(b);response.end();}});return req;};
}
const download=(options={})=>downloadTenderDocument({document:manifest().documents[0],record,lookupImpl,requestImpl:transport(),...options});
const checkedError=code=>e=>e.code===code&&e.message===code;
async function temp(t){const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'tender-docs-')));t.after(()=>rm(root,{recursive:true,force:true}));return root;}

test('manifest preserves current canonical, deduplicates only exact URLs and records rejected fields',()=>{
 const raw={...upstream,ntceSpecDocUrl1:url,ntceSpecDocUrl2:url,stdNtceDocUrl:'https://evil.test',ntceSpecDocUrl3:42,email:'secret@example.test'};
 const m=buildDocumentManifest({record,upstream:raw,serviceKey:key,observedAt:at});assert.equal(m.documents.length,1);assert.equal(m.rejected,2);assert.equal(m.status,'DISCOVERED');assert.equal(m.payloadHash,record.payloadHash);assert.ok(!JSON.stringify(m).includes('secret'));assert.equal(record.raw.ntceSpecDocUrl1,undefined);
 assert.throws(()=>buildDocumentManifest({record,upstream:{...raw,bidNtceNm:'변경 공고'},serviceKey:key,observedAt:at}),checkedError('SOURCE_CHANGED'));
 assert.equal(buildDocumentManifest({record,upstream,serviceKey:key,observedAt:at}).status,'EMPTY_UNVERIFIED');
});
test('URL boundary rejects foreign host credentials redirects injection query drift and mismatched notice',()=>{
 const bad=[url.replace('www.g2b.go.kr','127.0.0.1'),url.replace('www.g2b.go.kr','www.g2b.go.kr.evil.test'),url.replace('https:','http:'),url.replace('https://','https://u:p@'),url+'#secret',url+'&token=secret',url+'&fileSeq=2',url.replace('fileType=1','fileType=hello%40example.com'),url.replace('bidPbancOrd=000','bidPbancOrd=001'),url.replace('downloadFile.do','../downloadFile.do'),url.replace('www.g2b.go.kr','www.g2b.go.kr:444'),url.replace('fileSeq=1','fileSeq=%2Fetc%2Fpasswd')];
 for(const value of bad)assert.throws(()=>validateDocumentUrl(value,record),checkedError('URL_NOT_ALLOWED'));
 assert.equal(validateDocumentUrl(url,record),url);
 assert.equal(validateDocumentUrl(url.replace('fileType=1','fileType='),record),url.replace('fileType=1','fileType='));
 for(const v of [url.replace('fileSeq=1','fileSeq='),url.replace('fileType=1&','')])assert.throws(()=>validateDocumentUrl(v,record),checkedError('URL_NOT_ALLOWED'));
});
test('discovery one exact-notice request strips secrets and refuses partial/mixed/duplicate results',async()=>{
 let calls=0;const m=await discoverTenderDocuments({record,serviceKey:key,now:()=>new Date(at),fetchImpl:async(u,options)=>{calls++;assert.equal(u.searchParams.get('inqryDiv'),'2');assert.equal(u.searchParams.get('bidNtceNo'),record.noticeNo);assert.equal(options.redirect,'error');return envelope([{...upstream,ntceSpecDocUrl1:url}]);}});assert.equal(calls,1);assert.equal(m.documents.length,1);assert.ok(!JSON.stringify(m).includes(key));
 for(const response of [envelope([upstream],{totalCount:101}),envelope([{...upstream,bidNtceNo:'OTHER'}]),envelope([upstream,upstream]),envelope([]),new Response('<html>private</html>'),new Response('private',{status:403})])await assert.rejects(discoverTenderDocuments({record,serviceKey:key,fetchImpl:async()=>response}),e=>['RESPONSE_INVALID','SOURCE_CHANGED','HTTP_ERROR'].includes(e.code)&&!e.message.includes('private'));
});
test('discovery enforces total timeout and 2MiB decoded body limit',async()=>{
 await assert.rejects(discoverTenderDocuments({record,serviceKey:key,timeoutMs:10,fetchImpl:()=>new Promise(()=>{})}),checkedError('TIMEOUT'));
 await assert.rejects(discoverTenderDocuments({record,serviceKey:key,fetchImpl:async()=>new Response('a'.repeat(2*1024*1024+1))}),checkedError('RESPONSE_TOO_LARGE'));
 const started=performance.now();await assert.rejects(discoverTenderDocuments({record,serviceKey:key,timeoutMs:10,fetchImpl:async()=>({ok:true,body:{getReader:()=>({read:()=>new Promise(()=>{}),cancel:()=>new Promise(()=>{})})}})}),checkedError('TIMEOUT'));assert.ok(performance.now()-started<1000);
});
test('download pins only public IPv4, retains TLS hostname, and sends no credential cookies or proxy',async()=>{
 const d=await download({requestImpl:transport({inspect:(u,o)=>{assert.equal(u.hostname,'www.g2b.go.kr');assert.equal(o.agent,false);assert.equal(o.rejectUnauthorized,true);assert.equal(o.servername,'www.g2b.go.kr');assert.deepEqual(Object.keys(o.headers).sort(),['accept','accept-encoding','user-agent']);assert.equal(o.headers['user-agent'],DOCUMENT_USER_AGENT);assert.equal(DOCUMENT_USER_AGENT,'Bidwise/0.2 (public-procurement-document-ingestion)');o.lookup('www.g2b.go.kr',{},(e,ip,f)=>{assert.equal(e,null);assert.equal(ip,'8.8.8.8');assert.equal(f,4);});o.lookup('www.g2b.go.kr',{all:true},(e,list)=>assert.deepEqual(list,[{address:'8.8.8.8',family:4}]));}})});
 assert.equal(d.status,'QUARANTINED');assert.equal(d.malwareScan,'NOT_RUN');assert.equal(d.sha256,sha(pdf));assert.equal(d.container,'PDF');
});
test('DNS rejects loopback private link-local documentation multicast CGNAT and IPv6 without request',async()=>{
 let network=0;for(const address of ['0.1.2.3','10.1.2.3','100.64.1.1','127.0.0.1','169.254.169.254','172.16.1.1','192.0.0.1','192.0.2.1','192.88.99.1','192.168.1.1','198.18.1.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1']){assert.equal(publicDocumentAddress(address),false);await assert.rejects(download({lookupImpl:async()=>[{address,family:4}],requestImpl:()=>{network++;}}),checkedError('DNS_NOT_ALLOWED'));}assert.equal(network,0);
 await assert.rejects(download({lookupImpl:async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]}),checkedError('DNS_NOT_ALLOWED'));
});
test('timeout covers DNS and slow response, late DNS cannot initiate network',async()=>{
 let finish,network=0;await assert.rejects(download({timeoutMs:10,lookupImpl:()=>new Promise(r=>{finish=r;}),requestImpl:()=>{network++;}}),checkedError('TIMEOUT'));finish([{address:'8.8.8.8',family:4}]);await new Promise(r=>setImmediate(r));assert.equal(network,0);
 let req;await assert.rejects(download({timeoutMs:10,requestImpl:()=>{req=new EventEmitter();req.end=()=>{};req.destroy=()=>{req.destroyed=true;};return req;}}),checkedError('TIMEOUT'));assert.equal(req.destroyed,true);
});
test('HTTP redirects and content encoding/MIME rejected before body publication',async()=>{
 for(const status of [301,302,307,308,401,404,500])await assert.rejects(download({requestImpl:transport({status,headers:{location:'http://127.0.0.1/'}})}),checkedError('HTTP_ERROR'));
 for(const headers of [{'content-type':'text/html'},{'content-type':'application/javascript'},{'content-type':'application/pdf','content-encoding':'gzip'},{}])await assert.rejects(download({requestImpl:transport({headers})}),checkedError('MIME_NOT_ALLOWED'));
});
test('body size is bounded with and without length, wrong length and wrong magic fail closed',async()=>{
 for(const headers of [{'content-type':'application/pdf','content-length':'900'},{'content-type':'application/pdf','content-length':'oops'}])await assert.rejects(download({maxBytes:30,requestImpl:transport({headers})}),checkedError('RESPONSE_TOO_LARGE'));
 await assert.rejects(download({maxBytes:30,requestImpl:transport({chunks:[Buffer.from('%PDF-'),Buffer.alloc(26)]})}),checkedError('RESPONSE_TOO_LARGE'));
 await assert.rejects(download({requestImpl:transport({headers:{'content-type':'application/pdf','content-length':'10'}})}),checkedError('RESPONSE_INVALID'));
 for(const body of [Buffer.from('<html>error</html>'),Buffer.from('MZbad'),Buffer.alloc(0)])await assert.rejects(download({requestImpl:transport({body})}),checkedError('FORMAT_NOT_ALLOWED'));
});
test('OLE and ZIP are containers not falsely claimed HWP or HWPX parser results',async()=>{
 for(const [hex,container]of [['d0cf11e0a1b11ae1','OLE_CONTAINER'],['504b030400000000','ZIP_CONTAINER']]){const bytes=Buffer.from(hex,'hex');assert.equal(detectDocumentContainer(bytes),container);const d=await download({requestImpl:transport({body:bytes,headers:{'content-type':'application/octet-stream'}})});assert.equal(d.container,container);assert.equal(d.extraction,'NOT_RUN');await assert.rejects(download({requestImpl:transport({body:bytes})}),checkedError('FORMAT_NOT_ALLOWED'));}
});
test('private quarantine writes exact bytes with 0600, bounded partial coverage and no ready promotion',async t=>{
 const root=await temp(t),m=manifest();m.documents.push(...buildDocumentManifest({record,upstream:{...upstream,ntceSpecDocUrl2:url.replace('fileSeq=1','fileSeq=2')},serviceKey:key,observedAt:at}).documents);
 const saved=await quarantineTenderDocuments({root,record,manifest:m,download:()=>download()});assert.equal(saved.receipt.results.length,1);assert.equal(saved.receipt.documentsNotDownloaded,1);const blob=path.join(saved.directory,saved.receipt.results[0].blob);assert.deepEqual(await readFile(blob),pdf);assert.equal((await stat(blob)).mode&0o777,0o600);assert.equal((await stat(saved.directory)).mode&0o777,0o700);assert.equal(saved.receipt.results[0].malwareScan,'NOT_RUN');assert.equal(saved.receipt.results[0].extraction,'NOT_RUN');assert.ok(!JSON.stringify(saved.receipt).includes('https://'));
});
test('quarantine refuses symlink/world-readable root, traversal id and partial failure cleans run',async t=>{
 const parent=await temp(t),root=path.join(parent,'unsafe');await mkdir(root,{mode:0o755});await assert.rejects(quarantineTenderDocuments({root,record,manifest:manifest(),download:()=>download()}),checkedError('STORE_UNSAFE'));
 const link=path.join(parent,'link');await symlink(root,link);await assert.rejects(quarantineTenderDocuments({root:link,record,manifest:manifest()}),checkedError('STORE_UNSAFE'));
 const m=manifest();m.documents[0].id='../escape';await assert.rejects(quarantineTenderDocuments({root:parent,record,manifest:m}),checkedError('INVALID_INPUT'));
 const valid=path.join(parent,'valid');await assert.rejects(quarantineTenderDocuments({root:valid,record,manifest:manifest(),download:async()=>{throw Error('private file');}}),checkedError('STORE_FAILED'));assert.deepEqual(await readdir(valid),[]);
});
test('fully rejected URLs remain REVIEW_REQUIRED rather than an empty successful discovery',async t=>{
 const root=await temp(t);const m=buildDocumentManifest({record,upstream:{...upstream,ntceSpecDocUrl1:'http://127.0.0.1/'},serviceKey:key,observedAt:at});
 const result=await quarantineTenderDocuments({root,record,manifest:m,download:()=>{throw Error('must not fetch');}});assert.equal(result.receipt.status,'REVIEW_REQUIRED');assert.equal(result.receipt.documentsRejected,1);
});
test('quarantine retains bounded failure evidence without pretending HTTP error is missing documents',async t=>{
 const root=await temp(t);const saved=await quarantineTenderDocuments({root,record,manifest:manifest(),download:async()=>{throw new DocumentError('HTTP_ERROR');}});
 assert.equal(saved.receipt.status,'FAILED');assert.deepEqual(saved.receipt.results,[{documentId:manifest().documents[0].id,field:'ntceSpecDocUrl1',status:'FAILED',code:'HTTP_ERROR'}]);assert.deepEqual(await readdir(saved.directory),['manifest.json']);
});
test('manifest strict schema rejects secret extra data and changed source metadata before writes',async t=>{
 const root=await temp(t);for(const mutate of [m=>m.privateNote='secret',m=>m.noticeNo='OTHER',m=>m.documents[0].token='secret',m=>m.schemaVersion=2,m=>m.observedAt='bad']){const m=manifest();mutate(m);await assert.rejects(quarantineTenderDocuments({root,record,manifest:m}),checkedError('INVALID_INPUT'));}assert.deepEqual(await readdir(root),[]);
 const k='sekret';const m=buildDocumentManifest({record,upstream:{...upstream,ntceSpecDocUrl1:url.replace('fileType=1','fileType='+k)},serviceKey:k,observedAt:at});assert.equal(m.rejected,1);assert.equal(m.documents.length,0);
});
async function stateFixture(t){const root=await temp(t),sourcePath=path.join(root,'source.json');await syncLive({statePath:sourcePath,operationId:'tender-service',serviceKey:key,window:{start:'202609090000',end:'202609092359'},rows:1,fetchImpl:async()=>envelope([upstream],{numOfRows:1}),now:()=>new Date(at)});return {root,sourcePath,state:JSON.parse(await readFile(sourcePath))};}
test('source chain validates canonical hash and rejects conflict tampered raw or revision',async t=>{
 const f=await stateFixture(t);assert.deepEqual(selectDocumentRecord(f.state,record.id),record);
 for(const mutate of [s=>s.sourceRecords[0].raw.bidNtceNm='bad',s=>s.revisions[0].payloadHash='a'.repeat(64),s=>s.revisions.push({...s.revisions[0],disposition:'CONFLICT'}),s=>s.current.tenders[record.id].payloadHash='a'.repeat(64)]){const s=structuredClone(f.state);mutate(s);assert.throws(()=>selectDocumentRecord(s,record.id),e=>['STATE_INVALID','SOURCE_CONFLICT'].includes(e.code));}
});
test('operator collection reaches private disk without altering source and returns no raw or credential',async t=>{
 const f=await stateFixture(t),before=await readFile(f.sourcePath);let calls=0;
 const report=await collectTenderDocuments({tenderId:record.id,serviceKey:key,sourcePath:f.sourcePath,root:path.join(f.root,'quarantine'),fetchImpl:async()=>{calls++;return envelope([{...upstream,ntceSpecDocUrl1:url}]);},download:()=>download()});
 assert.equal(calls,1);assert.equal(report.status,'QUARANTINED');assert.equal(report.analysisReady,false);assert.equal(report.apiRequests,1);assert.equal(report.documentAttempts,1);assert.equal(report.externalAITransfer,false);assert.equal(report.sourceIntegrity.sha256,sha(before));assert.deepEqual(await readFile(f.sourcePath),before);assert.ok(!JSON.stringify(report).includes(key));assert.ok(!JSON.stringify(report).includes(url));
});
test('source changes during download delete unpublished quarantine rather than attach to old revision',async t=>{
 const f=await stateFixture(t),root=path.join(f.root,'quarantine');await assert.rejects(collectTenderDocuments({tenderId:record.id,serviceKey:key,sourcePath:f.sourcePath,root,fetchImpl:async()=>envelope([{...upstream,ntceSpecDocUrl1:url}]),download:async()=>{await writeFile(f.sourcePath,'changed');return download();}}),checkedError('SOURCE_CHANGED'));assert.deepEqual(await readdir(root),[]);
});
test('cleanup failure never exposes underlying paths or errors and never claims removed',async()=>{
 await assert.rejects(discardQuarantine('/private/test/run-fixture',{remove:async()=>{throw Error('EACCES private key file path');}}),checkedError('CLEANUP_FAILED'));
 let calls=0;await assert.rejects(discardQuarantine('/private/test/source.json',{remove:async()=>{calls++;}}),checkedError('CLEANUP_FAILED'));assert.equal(calls,0);
});
test('partial batch preserves good quarantined bytes and separate failed document record',async t=>{
 const root=await temp(t);const m=buildDocumentManifest({record,upstream:{...upstream,ntceSpecDocUrl1:url,ntceSpecDocUrl2:url.replace('fileSeq=1','fileSeq=2')},serviceKey:key,observedAt:at});let count=0;
 const saved=await quarantineTenderDocuments({root,record,manifest:m,limit:2,download:async()=>{if(count++)throw new DocumentError('HTTP_ERROR');return download();}});
 assert.equal(saved.receipt.status,'PARTIAL');assert.deepEqual(saved.receipt.results.map(r=>r.status),['QUARANTINED','FAILED']);assert.equal((await readdir(saved.directory)).filter(f=>f.endsWith('.bin')).length,1);
});
test('collector rejects invalid limits before IO/network and hides missing-source filesystem details',async()=>{
 let calls=0;await assert.rejects(collectTenderDocuments({tenderId:record.id,limit:4,serviceKey:key,fetchImpl:()=>{calls++;}}),checkedError('INVALID_INPUT'));assert.equal(calls,0);
 await assert.rejects(collectTenderDocuments({tenderId:record.id,serviceKey:key,sourcePath:'/nonexistent-private-directory/source.json'}),checkedError('STATE_INVALID'));
});
test('G2B compatibility sends honest product user agent without weakening destination or content validation',async()=>{
 const upstreamRequest=(u,o,cb)=>transport({status:o.headers['user-agent']===DOCUMENT_USER_AGENT?200:500})(u,o,cb);
 const good=await download({requestImpl:upstreamRequest});assert.equal(good.sha256,sha(pdf));assert.equal(good.status,'QUARANTINED');
 await assert.rejects(download({requestImpl:(u,o,cb)=>{const headers={...o.headers};delete headers['user-agent'];return upstreamRequest(u,{...o,headers},cb);}}),checkedError('HTTP_ERROR'));
 await assert.rejects(download({requestImpl:transport({headers:{'content-type':'text/html'}})}),checkedError('MIME_NOT_ALLOWED'));
});
