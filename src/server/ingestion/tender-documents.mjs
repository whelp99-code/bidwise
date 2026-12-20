import {createHash} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {BlockList,isIPv4} from 'node:net';
import {isDeepStrictEqual} from 'node:util';
import {mkdir,mkdtemp,lstat,realpath,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {ENDPOINTS} from './live-client.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from './live-normalize.mjs';
import {portalServiceDenied} from './portal-denial.mjs';

export const DOCUMENT_FIELDS=Object.freeze(['stdNtceDocUrl',...Array.from({length:10},(_,i)=>`ntceSpecDocUrl${i+1}`)]);
const ORIGIN='https://www.g2b.go.kr',DOWNLOAD_PATH='/pn/pnp/pnpe/UntyAtchFile/downloadFile.do';
export const DOCUMENT_USER_AGENT='Bidwise/0.2 (public-procurement-document-ingestion)';
const PARAMETERS=['bidPbancNo','bidPbancOrd','fileType','fileSeq','prcmBsneSeCd'];
const CODES=new Set(['INVALID_INPUT','KEY_MISSING','STATE_INVALID','SOURCE_CHANGED','SOURCE_CONFLICT','RESPONSE_INVALID','RESPONSE_TOO_LARGE','URL_NOT_ALLOWED','DNS_NOT_ALLOWED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','MIME_NOT_ALLOWED','FORMAT_NOT_ALLOWED','STORE_UNSAFE','STORE_FAILED','CLEANUP_FAILED']);
const HOOK_CODES=new Set(['INVALID_INPUT','KEY_MISSING','STATE_INVALID','SOURCE_CHANGED','SOURCE_CONFLICT','TIMEOUT','DB_UNAVAILABLE','NOT_FOUND','FORBIDDEN','POLICY_MISSING','POLICY_EXPIRED','PAUSED','DAILY_BUDGET_EXCEEDED','REQUEST_BUDGET_EXCEEDED']);
for(const code of HOOK_CODES)CODES.add(code);
export class DocumentError extends Error{constructor(code){super(CODES.has(code)?code:'STATE_INVALID');this.code=this.message;}}
const fail=code=>{throw new DocumentError(code);};
const sha=v=>createHash('sha256').update(v).digest('hex');
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const stamp=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const stable=v=>Array.isArray(v)?v.map(stable):object(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
function validateRecord(record){
 if(!object(record)||record.kind!=='tender'||!hash(record.id)||!hash(record.payloadHash)||!Object.hasOwn(ENDPOINTS,record.operationId)||ENDPOINTS[record.operationId].service!=='tender'||!stamp(record.collectedAt)||typeof record.noticeNo!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(record.noticeNo)||typeof record.noticeOrd!=='string'||!/^\d{1,3}$/.test(record.noticeOrd))fail('STATE_INVALID');
 const reconstructed=normalizeLiveItem(record.raw,{operationId:record.operationId,fetchedAt:record.collectedAt});
 if(!isDeepStrictEqual(reconstructed,record))fail('STATE_INVALID');
 return record;
}
export function selectDocumentRecord(state,tenderId){
 if(!hash(tenderId)||!object(state)||!object(state.current?.tenders)||!Array.isArray(state.revisions)||!Array.isArray(state.sourceRecords))fail('STATE_INVALID');
 const record=validateRecord(state.current.tenders[tenderId]);if(record.id!==tenderId)fail('STATE_INVALID');
 const revisions=state.revisions.filter(r=>r.entityId===tenderId);if(revisions.some(r=>r.disposition==='CONFLICT'))fail('SOURCE_CONFLICT');
 const current=revisions.filter(r=>r.disposition==='CURRENT');if(current.length!==1)fail('STATE_INVALID');const r=current[0];
 if(r.id!==sha(record.id+record.payloadHash)||r.payloadHash!==record.payloadHash||r.noticeOrd!==record.noticeOrd||r.revisionTime!==record.revisionTime||!isDeepStrictEqual(r.record,record))fail('STATE_INVALID');
 const sources=state.sourceRecords.filter(s=>s.id===r.sourceRecordId);if(sources.length!==1)fail('STATE_INVALID');const s=sources[0];
 if(s.id!==sha(JSON.stringify(stable({operationId:record.operationId,raw:record.raw})))||s.operationId!==record.operationId||s.redaction!=='ALLOWLIST_V1'||!isDeepStrictEqual(s.raw,record.raw))fail('STATE_INVALID');
 return record;
}
// URL fields are a separate revision-bound observation: changing the legacy raw
// allowlist would change immutable canonical hashes and create false conflicts.
export function validateDocumentUrl(value,record){
 if(typeof value!=='string'||value.length>2048||value.trim()!==value||/[\u0000-\u0020\u007f\\]/.test(value))fail('URL_NOT_ALLOWED');
 let u;try{u=new URL(value);}catch{fail('URL_NOT_ALLOWED');}
 if(u.origin!==ORIGIN||u.pathname!==DOWNLOAD_PATH||u.username||u.password||u.hash||u.port)fail('URL_NOT_ALLOWED');
 const keys=[...u.searchParams.keys()];
 if(keys.length!==PARAMETERS.length||!PARAMETERS.every(k=>u.searchParams.getAll(k).length===1)||keys.some(k=>!PARAMETERS.includes(k)))fail('URL_NOT_ALLOWED');
 if(u.searchParams.get('bidPbancNo')!==record.noticeNo||u.searchParams.get('bidPbancOrd')!==record.noticeOrd)fail('URL_NOT_ALLOWED');
 // Official live responses include fileType= (present but empty). Keep that
 // exact case, without permitting empty sequence/business or arbitrary fields.
 if(!/^[A-Za-z0-9_-]{0,20}$/.test(u.searchParams.get('fileType')))fail('URL_NOT_ALLOWED');
 for(const k of ['fileSeq','prcmBsneSeCd'])if(!/^[A-Za-z0-9_-]{1,20}$/.test(u.searchParams.get(k)))fail('URL_NOT_ALLOWED');
 // Rebuild in a fixed order; no unknown query field or embedded credential survives.
 const canonical=new URL(DOWNLOAD_PATH,ORIGIN);for(const k of PARAMETERS)canonical.searchParams.set(k,u.searchParams.get(k));return canonical.href;
}
export function buildDocumentManifest({record,upstream,serviceKey,observedAt}){
 validateRecord(record);if(!object(upstream)||!stamp(observedAt)||typeof serviceKey!=='string'||!serviceKey.trim())fail('INVALID_INPUT');
 let sanitized;try{sanitized=sanitizeLiveItem(upstream,{serviceKey});}catch{fail('RESPONSE_INVALID');}
 if(!isDeepStrictEqual(sanitized,record.raw))fail('SOURCE_CHANGED');
 const documents=[],seen=new Set(),secrets=new Set([serviceKey,encodeURIComponent(serviceKey)]);try{secrets.add(decodeURIComponent(serviceKey));}catch{}let rejected=0;
 for(const field of DOCUMENT_FIELDS){const value=upstream[field];if(value==null||value==='')continue;
  try{if(typeof value==='string'&&[...secrets].some(s=>s&&value.includes(s)))fail('URL_NOT_ALLOWED');const url=validateDocumentUrl(value,record);if(seen.has(url))continue;seen.add(url);documents.push({id:sha(JSON.stringify([record.id,record.payloadHash,url])),field,url});}catch{rejected++;}
 }
 return {schemaVersion:1,tenderId:record.id,revisionId:sha(record.id+record.payloadHash),payloadHash:record.payloadHash,noticeNo:record.noticeNo,noticeOrd:record.noticeOrd,operationId:record.operationId,observedAt,status:documents.length?'DISCOVERED':rejected?'REVIEW_REQUIRED':'EMPTY_UNVERIFIED',rejected,documents};
}
// Exactly one upstream request, full body bound and total deadline. No retry or
// current-state write. A changed canonical response cannot bind old revisions.
export function normalizeDocumentServiceKey(value){
 if(typeof value!=='string')fail('KEY_MISSING');let key;try{key=decodeURIComponent(value.trim()).trim();}catch{fail('KEY_MISSING');}
 if(!key||key.length>4096||/[\u0000-\u0020\u007f]/.test(key)||/^(?:KEY_MISSING|REPLACE_ME|CHANGE_ME|YOUR(?:_|-|\s))/i.test(key))fail('KEY_MISSING');return key;
}
export async function discoverTenderDocuments({record,serviceKey,fetchImpl=fetch,timeoutMs=20000,now=()=>new Date(),beforeRequest,beforeRequestTimeoutMs=10000}){
 validateRecord(record);const key=normalizeDocumentServiceKey(serviceKey);
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000||beforeRequest!==undefined&&typeof beforeRequest!=='function'||!Number.isInteger(beforeRequestTimeoutMs)||beforeRequestTimeoutMs<1||beforeRequestTimeoutMs>10000)fail('INVALID_INPUT');
 const u=new URL(ENDPOINTS[record.operationId].url);
 for(const[k,v]of Object.entries({serviceKey:key,type:'json',inqryDiv:'2',bidNtceNo:record.noticeNo,pageNo:'1',numOfRows:'100'}))u.searchParams.set(k,v);
 if(beforeRequest){
  const reservationController=new AbortController();let reservationTimer;
  try{await Promise.race([Promise.resolve().then(()=>beforeRequest({signal:reservationController.signal})),new Promise((_,reject)=>{reservationTimer=setTimeout(()=>{reservationController.abort();reject(new DocumentError('TIMEOUT'));},beforeRequestTimeoutMs);})]);}
  catch(e){throw new DocumentError(HOOK_CODES.has(e?.code)?e.code:'DB_UNAVAILABLE');}
  finally{clearTimeout(reservationTimer);reservationController.abort();}
 }
 const controller=new AbortController();let timer,reader;
 const alarm=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new DocumentError('TIMEOUT'));},timeoutMs);});
 try{return await Promise.race([(async()=>{
  const response=await fetchImpl(u,{signal:controller.signal,redirect:'error',headers:{accept:'application/json'}});
  if(!response.ok){const e=new DocumentError('HTTP_ERROR');e.serviceDenied=portalServiceDenied({status:response.status});throw e;}if(!response.body)fail('RESPONSE_INVALID');
  reader=response.body.getReader();const chunks=[];let bytes=0;
  for(;;){const{done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>2*1024*1024)fail('RESPONSE_TOO_LARGE');chunks.push(value);}
  let p;try{p=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('RESPONSE_INVALID');}
  const e=p.response??p,b=e.body;let items=b?.items?.item??b?.items;if(items==null||items==='')items=[];if(object(items))items=[items];
  if(portalServiceDenied({resultCode:e.header?.resultCode})){const error=new DocumentError('RESPONSE_INVALID');error.serviceDenied=true;throw error;}
  if(!['0','00','0000'].includes(String(e.header?.resultCode))||!Array.isArray(items)||items.length>100||!/^\d+$/.test(String(b?.totalCount))||Number(b.totalCount)!==items.length||Number(b.pageNo)!==1||Number(b.numOfRows)!==100)fail('RESPONSE_INVALID');
  if(items.some(x=>!object(x)||x.bidNtceNo!==record.noticeNo))fail('RESPONSE_INVALID');
  const matches=items.filter(x=>x.bidNtceOrd===record.noticeOrd);if(matches.length!==1)fail('SOURCE_CHANGED');
  return buildDocumentManifest({record,upstream:matches[0],serviceKey:key,observedAt:now().toISOString()});
 })(),alarm]);}catch(e){throw e instanceof DocumentError?e:new DocumentError(controller.signal.aborted?'TIMEOUT':'NETWORK_ERROR');}
 finally{clearTimeout(timer);controller.abort();reader?.cancel().catch(()=>{});}
}

const denied=new BlockList();
for(const [address,prefix]of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])denied.addSubnet(address,prefix,'ipv4');
export const publicDocumentAddress=value=>typeof value==='string'&&isIPv4(value)&&!denied.check(value,'ipv4');
const MIME=new Set(['application/pdf','application/octet-stream','application/zip','application/x-zip-compressed','application/haansofthwp','application/x-hwp','application/hwp','application/vnd.hancom.hwp','application/vnd.hancom.hwpx','binary/octet-stream']);
export function detectDocumentContainer(bytes){
 if(bytes.subarray(0,5).equals(Buffer.from('%PDF-')))return 'PDF';
 if(bytes.subarray(0,8).equals(Buffer.from('d0cf11e0a1b11ae1','hex')))return 'OLE_CONTAINER';
 if(bytes.subarray(0,4).equals(Buffer.from('504b0304','hex')))return 'ZIP_CONTAINER';
 fail('FORMAT_NOT_ALLOWED');
}
// Native HTTPS pins a checked IPv4 address in lookup, while TLS still verifies
// www.g2b.go.kr. Redirects, cookies, authorization and automatic proxy use absent.
export async function downloadTenderDocument({document,record,maxBytes=10*1024*1024,timeoutMs=20000,lookupImpl=lookup,requestImpl=request}){
 validateRecord(record);if(!object(document)||!DOCUMENT_FIELDS.includes(document.field)||!hash(document.id)||!Number.isSafeInteger(maxBytes)||maxBytes<8||maxBytes>10*1024*1024||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)fail('INVALID_INPUT');
 const url=validateDocumentUrl(document.url,record);if(document.id!==sha(JSON.stringify([record.id,record.payloadHash,url])))fail('STATE_INVALID');
 let req,timer,ended=false;
 try{return await new Promise((resolve,reject)=>{
  const finish=(error,value)=>{if(ended)return;ended=true;clearTimeout(timer);if(error){req?.destroy();reject(error instanceof DocumentError?error:new DocumentError('NETWORK_ERROR'));}else resolve(value);};
  timer=setTimeout(()=>finish(new DocumentError('TIMEOUT')),timeoutMs);
  Promise.resolve().then(()=>lookupImpl('www.g2b.go.kr',{all:true,family:4})).then(addresses=>{
   if(ended)return;if(!Array.isArray(addresses)||!addresses.length||addresses.some(a=>a.family!==4||!publicDocumentAddress(a.address)))return finish(new DocumentError('DNS_NOT_ALLOWED'));
   const pinned=addresses[0].address;
   // G2B's public download route returns 500 without User-Agent (live A/B
   // reproduced). Identify this product honestly; do not impersonate a browser.
   req=requestImpl(new URL(url),{method:'GET',agent:false,servername:'www.g2b.go.kr',rejectUnauthorized:true,headers:{accept:'application/octet-stream, application/pdf, application/zip','accept-encoding':'identity','user-agent':DOCUMENT_USER_AGENT},lookup:(_host,options,cb)=>options?.all?cb(null,[{address:pinned,family:4}]):cb(null,pinned,4)},response=>{
    if(ended){response.destroy();return;}
    const rejectBody=code=>{response.destroy();finish(new DocumentError(code));};
    if(response.statusCode!==200)return rejectBody('HTTP_ERROR');
    const mime=String(response.headers['content-type']??'').split(';')[0].trim().toLowerCase();
    if(!MIME.has(mime)||response.headers['content-encoding']&&response.headers['content-encoding']!=='identity')return rejectBody('MIME_NOT_ALLOWED');
    const length=response.headers['content-length'];if(length!==undefined&&(!/^\d+$/.test(String(length))||Number(length)>maxBytes))return rejectBody('RESPONSE_TOO_LARGE');
    const chunks=[];let size=0;
    response.on('data',chunk=>{if(ended)return;size+=chunk.length;if(size>maxBytes)return rejectBody('RESPONSE_TOO_LARGE');chunks.push(chunk);});
    response.on('error',()=>finish(new DocumentError('NETWORK_ERROR')));response.on('aborted',()=>finish(new DocumentError('NETWORK_ERROR')));
    response.on('end',()=>{if(ended)return;try{if(length!==undefined&&Number(length)!==size)fail('RESPONSE_INVALID');const bytes=Buffer.concat(chunks),container=detectDocumentContainer(bytes);if(mime==='application/pdf'&&container!=='PDF')fail('FORMAT_NOT_ALLOWED');finish(null,{bytes,sha256:sha(bytes),size,mime,container,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN'});}catch(e){finish(e);}});
   });req.on('error',()=>finish(new DocumentError('NETWORK_ERROR')));req.end();
  }).catch(()=>finish(new DocumentError('NETWORK_ERROR')));
 });}finally{clearTimeout(timer);req?.destroy();}
}

export async function discardQuarantine(directory,{remove=rm}={}){
 if(typeof directory!=='string'||!path.isAbsolute(directory)||!/^run-[A-Za-z0-9_-]+$/.test(path.basename(directory)))fail('CLEANUP_FAILED');
 try{await remove(directory,{recursive:true,force:true});}catch{fail('CLEANUP_FAILED');}
}
// Internal operator boundary, trusted single-user runtime only. Same-UID hostile
// path replacement is NOT isolated by these permission checks: production needs
// a dedicated worker UID/private mount. No untrusted HTTP caller may supply root,
// record, manifest, download or transport adapters. Source authenticity is proven
// by collect's API/chain checks, not by accepting a caller-built manifest here.
// This creates neither a READY document nor an AI input. Promotion must later
// validate bytes, malware scan, retention authority and current revision.
export async function quarantineTenderDocuments({root,record,manifest,limit=1,download=downloadTenderDocument}){
 validateRecord(record);if(typeof root!=='string'||!path.isAbsolute(root)||!Number.isInteger(limit)||limit<1||limit>3||!object(manifest)||manifest.tenderId!==record.id||manifest.payloadHash!==record.payloadHash||manifest.revisionId!==sha(record.id+record.payloadHash)||!Array.isArray(manifest.documents)||manifest.documents.length>11)fail('INVALID_INPUT');
 if(!exact(manifest,['schemaVersion','tenderId','revisionId','payloadHash','noticeNo','noticeOrd','operationId','observedAt','status','rejected','documents'])||manifest.schemaVersion!==1||manifest.noticeNo!==record.noticeNo||manifest.noticeOrd!==record.noticeOrd||manifest.operationId!==record.operationId||!stamp(manifest.observedAt)||!Number.isSafeInteger(manifest.rejected)||manifest.rejected<0||manifest.rejected>11||manifest.status!==(manifest.documents.length?'DISCOVERED':manifest.rejected?'REVIEW_REQUIRED':'EMPTY_UNVERIFIED'))fail('INVALID_INPUT');
 const ids=new Set();for(const document of manifest.documents){if(!exact(document,['id','field','url'])||!DOCUMENT_FIELDS.includes(document.field)||!hash(document.id)||ids.has(document.id))fail('INVALID_INPUT');const url=validateDocumentUrl(document.url,record);if(document.id!==sha(JSON.stringify([record.id,record.payloadHash,url])))fail('STATE_INVALID');ids.add(document.id);}
 let directory;
 try{
  await mkdir(root,{recursive:true,mode:0o700});const stat=await lstat(root);if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||stat.uid!==process.getuid()||await realpath(root)!==root)fail('STORE_UNSAFE');
  directory=await mkdtemp(path.join(root,'run-'));const results=[];
  for(const document of manifest.documents.slice(0,limit)){
   let result;try{result=await download({document,record});}catch(e){if(!(e instanceof DocumentError)||!['DNS_NOT_ALLOWED','TIMEOUT','NETWORK_ERROR','HTTP_ERROR','MIME_NOT_ALLOWED','FORMAT_NOT_ALLOWED','RESPONSE_TOO_LARGE','RESPONSE_INVALID'].includes(e.code))throw e;results.push({documentId:document.id,field:document.field,status:'FAILED',code:e.code});continue;}
   if(!Buffer.isBuffer(result.bytes)||result.size!==result.bytes.length||result.sha256!==sha(result.bytes)||result.size>10*1024*1024||result.status!=='QUARANTINED'||result.malwareScan!=='NOT_RUN'||result.extraction!=='NOT_RUN')fail('STATE_INVALID');
   const container=detectDocumentContainer(result.bytes);const blob=document.id+'.bin';await writeFile(path.join(directory,blob),result.bytes,{flag:'wx',mode:0o600});
   results.push({documentId:document.id,field:document.field,blob,sha256:result.sha256,size:result.size,mime:result.mime,container,status:'QUARANTINED',malwareScan:'NOT_RUN',extraction:'NOT_RUN'});
  }
  const failures=results.filter(r=>r.status==='FAILED').length;
  const receipt={schemaVersion:1,tenderId:record.id,revisionId:manifest.revisionId,payloadHash:record.payloadHash,observedAt:manifest.observedAt,documentsDiscovered:manifest.documents.length,documentsRejected:manifest.rejected,documentsNotDownloaded:Math.max(0,manifest.documents.length-limit),status:failures?failures===results.length?'FAILED':'PARTIAL':results.length?'QUARANTINED':manifest.rejected?'REVIEW_REQUIRED':'EMPTY_UNVERIFIED',results};
  await writeFile(path.join(directory,'manifest.json'),JSON.stringify({discovery:manifest,receipt},null,2),{flag:'wx',mode:0o600});return {directory,receipt};
 }catch(e){if(directory)await discardQuarantine(directory);throw e instanceof DocumentError?e:new DocumentError('STORE_FAILED');}
}
