import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENDPOINTS, validateLiveRequest } from '../src/server/ingestion/live-client.mjs';
import { assertArtifactRedacted, createDateWindow, normalizeServiceKey } from './procurement-smoke.mjs';
import {OPENING_OPERATIONS} from '../src/server/ingestion/opening-contract.mjs';
import {normalizeSupplementRows,buildSupplementSnapshot} from '../src/server/ingestion/supplement-normalize.mjs';
import {AWARD_CONTRACTS} from '../src/server/ingestion/award-contract.mjs';
import {normalizeFinalWinner} from '../src/server/ingestion/final-winner-client.mjs';
import {createCompanyIdentityCodec} from '../src/server/company-identity-codec.mjs';
import {CONTRACT_CONTRACTS,contractAmounts,contractIdentity} from '../src/server/ingestion/contract-contract.mjs';
import {normalizeLiveItem,sanitizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
import {contractNoticeReference} from '../src/server/ingestion/contract-reference.mjs';

// Diagnostic only: raw values stay in memory. This is not a workflow producer,
// company-identity verifier, national census, or incremental-sync writer.
const MAX_BYTES = 1024 * 1024;
const CODES = new Set(['TIMEOUT', 'NETWORK_ERROR', 'HTTP_ERROR', 'PORTAL_ERROR', 'MALFORMED_RESPONSE', 'RESPONSE_TOO_LARGE', 'INVALID_INPUT', 'KEY_MISSING', 'PROBE_FAILED']);
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const integer = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
const text = v => typeof v === 'string' && v.trim().length > 0;
const identity = r => typeof r?.bidNtceNo === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(r.bidNtceNo) && text(r.bidNtceOrd);
const scopeFields = ['bidNtceNo', 'bidNtceOrd', 'bidClsfcNo', 'rbidNo'];
const scoped = r => scopeFields.every(k => typeof r?.[k] === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(r[k]));
// Official award reference 1.1, request table 29: notice lookup is 4, not
// tender-service's 2. No arbitrary endpoint and no automatic ingestion enable.
const openingUrl = 'https://apis.data.go.kr/1230000/as/ScsbidInfoService/getOpengResultListInfoServc';
const fields = {
  'award-service': ['bidNtceNo', 'bidNtceOrd', 'bidClsfcNo', 'rbidNo', 'bidwinnrBizno', 'bidwinnrNm', 'fnlSucsfDate', 'sucsfbidAmt'],
  'tender-service': ['bidNtceNo', 'bidNtceOrd', 'bidClsfcNo', 'rbidNo', 'ntceKindNm', 'rgstDt', 'chgDt'],
  'opening-service': [...scopeFields, 'progrsDivCdNm', 'inptDt'],
  'contract-service': ['untyCntrctNo', 'dcsnCntrctNo', 'bidNtceNo', 'ntceNo', 'cntrctCnclsDate', 'totCntrctAmt'],
};
function coverage(items, names) {
  return Object.fromEntries(names.map(name => [name, {
    present: items.filter(r => text(r[name])).length,
    missing: items.filter(r => r[name] == null || r[name] === '').length,
    nonStringOrBlank: items.filter(r => r[name] != null && r[name] !== '' && !text(r[name])).length,
  }]));
}
async function request(url, fetchImpl, timeoutMs) {
  const controller = new AbortController(); let timer, reader, httpStatus = null, access = 'UNKNOWN';
  const started = performance.now();
  const work = (async () => {
    const response = await fetchImpl(url, { redirect: 'error', signal: controller.signal, headers: { accept: 'application/json' } });
    if (controller.signal.aborted) { response.body?.cancel().catch(() => {}); fail('TIMEOUT'); }
    httpStatus = response.status;
    if (!response.ok) fail('HTTP_ERROR');
    if (!response.body) fail('MALFORMED_RESPONSE');
    reader = response.body.getReader(); let bytes = 0; const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) fail('TIMEOUT');
      if (done) break;
      bytes += value.byteLength; if (bytes > MAX_BYTES) fail('RESPONSE_TOO_LARGE'); chunks.push(value);
    }
    let payload; try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { fail('MALFORMED_RESPONSE'); }
    const e = payload?.response ?? payload;
    if (!plain(e) || !plain(e.header) || !Object.hasOwn(e.header, 'resultCode')) fail('MALFORMED_RESPONSE');
    if (![0, '0', '00', '0000'].includes(e.header.resultCode)) fail('PORTAL_ERROR');
    access = 'PASS';
    const b = e.body;
    if (!plain(b) || integer(b.totalCount) === null || integer(b.pageNo) !== 1 || integer(b.numOfRows) !== 20) fail('MALFORMED_RESPONSE');
    const raw = b.items, total = integer(b.totalCount);
    const items = Array.isArray(raw) ? raw : plain(raw) && Array.isArray(raw.item) ? raw.item : plain(raw) && plain(raw.item) ? [raw.item] : total === 0 && (raw == null || raw === '' || (plain(raw) && raw.item === '')) ? [] : null;
    if (!items || items.some(r => !plain(r)) || items.length !== Math.min(total, 20)) fail('MALFORMED_RESPONSE');
    return { items, total };
  })();
  const alarm = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })), timeoutMs); });
  try {
    const value = await Promise.race([work, alarm]);
    return { ...value, meta: { access, contract: 'PASS', httpStatus, errorCode: null, elapsedMs: Math.round(performance.now() - started) } };
  } catch (error) {
    const code = CODES.has(error?.code) ? error.code : 'NETWORK_ERROR';
    return { items: [], total: null, meta: { access, contract: access === 'PASS' && code === 'MALFORMED_RESPONSE' ? 'FAIL' : 'UNKNOWN', httpStatus, errorCode: code, elapsedMs: Math.round(performance.now() - started) } };
  } finally {
    clearTimeout(timer); controller.abort();
    // Don't await an uncooperative stream's cancellation; timeout remains bounded.
    if (reader) { reader.cancel().catch(() => {}); }
  }
}
function summary(id, value) {
  const { items, total, meta } = value;
  const names = fields[id];
  const keys = ['award-service', 'opening-service'].includes(id) ? scopeFields : id === 'tender-service' ? ['bidNtceNo', 'bidNtceOrd'] : ['untyCntrctNo'];
  const complete = items.filter(r => keys.every(k => text(r[k]))).map(r => JSON.stringify(keys.map(k => r[k])));
  return { id, ...meta, contractScope: 'ENVELOPE_PAGE_ITEM_OBJECTS', totalCount: total, receivedCount: items.length,
    sampleStatus: meta.contract !== 'PASS' ? 'UNKNOWN' : !items.length ? 'SAMPLE_EMPTY' : 'SAMPLED',
    quality: 'UNKNOWN',
    pagination: total === null ? 'UNKNOWN' : total > items.length ? 'PARTIAL' : 'COMPLETE_SAMPLE_WINDOW',
    missingCompositeIdentity: items.length - complete.length, duplicateCompositeIdentity: complete.length - new Set(complete).size,
    coverageScope: 'RETURNED_PAGE_ITEMS', fieldCoverage: coverage(items, names),
    ...(id === 'award-service' ? { winnerIdentifierFormat: { tenDigits: items.filter(r => typeof r.bidwinnrBizno === 'string' && /^\d{10}$/.test(r.bidwinnrBizno)).length, otherOrMissing: items.filter(r => typeof r.bidwinnrBizno !== 'string' || !/^\d{10}$/.test(r.bidwinnrBizno)).length } } : {}),
    ...(id === 'tender-service' ? { noticeKinds: Object.fromEntries(['등록공고', '변경공고', '재공고', '취소공고'].map(k => [k, items.filter(r => r.ntceKindNm === k).length]).concat([['OTHER_OR_MISSING', items.filter(r => !['등록공고', '변경공고', '재공고', '취소공고'].includes(r.ntceKindNm)).length]])) } : {}),
  };
}
export async function runOutcomeProbe(options) {
  if (!plain(options) || Object.keys(options).some(k => !['serviceKey', 'window', 'fetchImpl', 'timeoutMs', 'includeOpening'].includes(k))) fail('INVALID_INPUT');
  const { window, fetchImpl = fetch, timeoutMs = 20000, includeOpening = false } = options;
  if (typeof includeOpening !== 'boolean') fail('INVALID_INPUT');
  if (!plain(window) || Object.keys(window).length !== 2 || typeof window.start !== 'string' || typeof window.end !== 'string' || typeof fetchImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000) fail('INVALID_INPUT');
  validateLiveRequest({ operationId: 'award-service', serviceKey: options.serviceKey, window });
  const key = normalizeServiceKey(options.serviceKey), results = new Map(), operations = []; let requestsUsed = 0;
  async function call(id, params) {
    const url = new URL(id === 'opening-service' ? openingUrl : ENDPOINTS[id].url);
    for (const [k, v] of Object.entries({ serviceKey: key, type: 'json', pageNo: 1, numOfRows: 20, ...params })) url.searchParams.set(k, String(v));
    requestsUsed++; return request(url, fetchImpl, timeoutMs);
  }
  for (const id of ['award-service', 'tender-service', 'contract-service']) {
    const value = await call(id, { inqryDiv: 1, inqryBgnDt: window.start, inqryEndDt: window.end });
    results.set(id, value); operations.push(summary(id, value));
  }
  const candidate = results.get('award-service').items.find(identity);
  let linkage = { status: 'UNKNOWN', reason: 'NO_VALID_AWARD_SAMPLE', exactNoticeAndOrder: 0, otherOrder: 0, foreignNotice: 0, invalidIdentity: 0, lookup: null };
  if (candidate) {
    const value = await call('tender-service', { inqryDiv: 2, bidNtceNo: candidate.bidNtceNo });
    const exact = value.items.filter(r => identity(r) && r.bidNtceNo === candidate.bidNtceNo && r.bidNtceOrd === candidate.bidNtceOrd).length;
    const foreign = value.items.filter(r => identity(r) && r.bidNtceNo !== candidate.bidNtceNo).length;
    const invalid = value.items.filter(r => !identity(r)).length;
    linkage = { status: value.meta.contract !== 'PASS' ? 'UNKNOWN' : foreign ? 'MISMATCH' : invalid ? 'UNKNOWN' : exact > 1 ? 'AMBIGUOUS' : exact === 1 ? 'MATCHED_SAMPLE' : 'UNKNOWN',
      reason: 'STRUCTURAL_ONLY_NOT_COMPANY_WIN', exactNoticeAndOrder: exact,
      otherOrder: value.items.filter(r => identity(r) && r.bidNtceNo === candidate.bidNtceNo && r.bidNtceOrd !== candidate.bidNtceOrd).length,
      foreignNotice: foreign, invalidIdentity: invalid, lookup: summary('tender-service', value) };
  }
  let opening;
  if (includeOpening) {
    const source = results.get('award-service').items.find(scoped);
    opening = { status: 'UNKNOWN', reason: 'NO_VALID_AWARD_SCOPE', lookup: null };
    if (source) {
      const value = await call('opening-service', { inqryDiv: 4, bidNtceNo: source.bidNtceNo });
      const valid = value.items.filter(scoped);
      const exact = valid.filter(r => scopeFields.every(k => r[k] === source[k]));
      const foreign = valid.filter(r => r.bidNtceNo !== source.bidNtceNo).length;
      const duplicates = valid.length - new Set(valid.map(r => JSON.stringify(scopeFields.map(k => r[k])))).size;
      const invalid = value.items.length - valid.length;
      const status = value.meta.contract !== 'PASS' ? 'UNKNOWN' : foreign ? 'MISMATCH' : invalid ? 'UNKNOWN' : duplicates ? 'AMBIGUOUS' : value.total > value.items.length ? 'PARTIAL_SAMPLE' : exact.length === 1 ? 'MATCHED_COMPLETE_SAMPLE' : 'UNKNOWN';
      opening = { status, reason: 'STRUCTURAL_ONLY_NOT_SUBMISSION_OR_COMPANY_WIN', lookup: summary('opening-service', value),
        exactComposite: exact.length, foreignNotice: foreign, invalidIdentity: invalid, duplicateComposite: duplicates,
        otherScope: valid.length - exact.length - foreign,
        progressCounts: Object.fromEntries(['개찰완료', '유찰', '재입찰'].map(k => [k, value.items.filter(r => r.progrsDivCdNm === k).length]).concat([['OTHER_OR_MISSING', value.items.filter(r => !['개찰완료', '유찰', '재입찰'].includes(r.progrsDivCdNm)).length]])) };
    }
  }
  return { schemaVersion: includeOpening ? 3 : 2, observedAt: new Date().toISOString(), window: { ...window }, requestsUsed, requestLimit: includeOpening ? 5 : 4, rowsPerRequest: 20, operations, linkage,
    ...(includeOpening ? { opening } : {}),
    decisions: { companyWin: 'UNKNOWN', companyLoss: 'UNKNOWN', officialCancellationSemantics: 'UNKNOWN', contractLinkage: 'UNKNOWN' } };
}
const sha = value => createHash('sha256').update(value).digest('hex');
// Bounded read-only contract probe. No raw rows, notice IDs, company data or
// fingerprints are persisted. A sampled page is not national quality evidence.
export async function runOpeningBusinessProbe(options){
 if(!plain(options)||Object.keys(options).some(k=>!['serviceKey','window','fetchImpl','timeoutMs'].includes(k)))fail('INVALID_INPUT');
 const {serviceKey,window,fetchImpl=fetch,timeoutMs=20000}=options;
 validateLiveRequest({operationId:'award-service',serviceKey,window});
 if(typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)fail('INVALID_INPUT');
 const key=normalizeServiceKey(serviceKey),operations=[];let requestsUsed=0;
 for(const [businessType,operation] of Object.entries(OPENING_OPERATIONS)){
  const call=async(params)=>{const url=new URL(operation,'https://apis.data.go.kr/1230000/as/ScsbidInfoService/');for(const[k,v]of Object.entries({serviceKey:key,type:'json',pageNo:1,numOfRows:20,...params}))url.searchParams.set(k,String(v));requestsUsed++;return request(url,fetchImpl,timeoutMs);};
  const dated=await call({inqryDiv:1,inqryBgnDt:window.start,inqryEndDt:window.end});
  const candidate=dated.items.find(scoped);let lookup=null;
  if(candidate){
   const result=await call({inqryDiv:4,bidNtceNo:candidate.bidNtceNo});
   const target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),noticeNo:candidate.bidNtceNo,noticeOrd:candidate.bidNtceOrd,businessType};
   let normalization='UNKNOWN';
   if(result.meta.contract==='PASS'&&result.items.length)try{const rows=normalizeSupplementRows({kind:'opening',target,items:result.items,serviceKey:key});buildSupplementSnapshot({kind:'opening',target,items:rows});normalization='PASS';}catch{normalization='FAIL';}
   lookup={...summary('opening-service',result),id:'opening-'+businessType,normalization,normalizationScope:'RETURNED_PAGE_ONLY',aliasCoverage:coverage(result.items,['rbidNo','rbidNtceNo'])};
  }
  operations.push({businessType,operation,dateSample:{...summary('opening-service',dated),id:'opening-'+businessType,aliasCoverage:coverage(dated.items,['rbidNo','rbidNtceNo'])},noticeLookup:lookup});
 }
 return {schemaVersion:1,probe:'OPENING_BUSINESS_CONTRACT',observedAt:new Date().toISOString(),window:{...window},requestsUsed,requestLimit:8,rowsPerRequest:20,operations,nationalQuality:'UNKNOWN',companyWin:'UNKNOWN',companySubmission:'UNKNOWN',publication:'NONE'};
}
// Ephemeral synthetic organization/HMAC exist only to exercise the real private
// adapter. Neither fingerprints nor raw source rows are returned or persisted.
export async function runFinalWinnerBusinessProbe(options){
 if(!plain(options)||Object.keys(options).some(k=>!['serviceKey','window','fetchImpl','timeoutMs'].includes(k)))fail('INVALID_INPUT');
 const {serviceKey,window,fetchImpl=fetch,timeoutMs=20000}=options;
 validateLiveRequest({operationId:'award-service',serviceKey,window});
 if(typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)fail('INVALID_INPUT');
 const key=normalizeServiceKey(serviceKey),organizationId=randomUUID(),codec=createCompanyIdentityCodec(randomBytes(32).toString('hex')),observedAt=new Date().toISOString();
 const operations=[];let requestsUsed=0;
 const analyze=(items,businessType,noticeNo)=>{
  const counts={pass:0,missingFinalDate:0,invalid:0,missingNormalizedAmount:0};
  for(const item of items){
   try{const normalized=normalizeFinalWinner(item,{target:{businessType,noticeNo:noticeNo??item.bidNtceNo},organizationId,codec,serviceKey:key,observedAt});counts.pass++;if(normalized.record.amount===null)counts.missingNormalizedAmount++;}
   catch(e){if(e?.code==='FINAL_DATE_MISSING')counts.missingFinalDate++;else counts.invalid++;}
  }
  return counts;
 };
 for(const[businessType,contract]of Object.entries(AWARD_CONTRACTS)){
  const call=async params=>{const url=new URL(contract.url);for(const[k,v]of Object.entries({serviceKey:key,type:'json',pageNo:1,numOfRows:20,...params}))url.searchParams.set(k,String(v));requestsUsed++;return request(url,fetchImpl,timeoutMs);};
  const dated=await call({inqryDiv:1,inqryBgnDt:window.start,inqryEndDt:window.end}),candidate=dated.items.find(scoped);
  const describe=value=>({...summary('award-service',value),id:contract.operationId,finalDateCaseCoverage:coverage(value.items,['fnlSucsfDate','FnlSucsfDate'])});
  let lookup=null;
  if(candidate){
   const value=await call({inqryDiv:4,bidNtceNo:candidate.bidNtceNo}),normalized=analyze(value.items,businessType,candidate.bidNtceNo);
   const exact=value.items.filter(r=>scopeFields.every(k=>r[k]===candidate[k])).length;
   const scopes=value.items.filter(scoped).map(r=>JSON.stringify(scopeFields.map(k=>r[k]))),duplicates=scopes.length-new Set(scopes).size;
   lookup={...describe(value),normalization:normalized,exactComposite:exact,
    status:value.meta.contract!=='PASS'?'UNKNOWN':value.total>value.items.length?'PARTIAL_SAMPLE':normalized.invalid||normalized.missingFinalDate?'INCOMPLETE_EVIDENCE':duplicates?'AMBIGUOUS':exact!==1?'UNVERIFIED_SCOPE':'MATCHED_COMPLETE_SAMPLE'};
  }
  operations.push({businessType,operationId:contract.operationId,currency:contract.currency,dateSample:{...describe(dated),normalization:analyze(dated.items,businessType)},noticeLookup:lookup});
 }
 return {schemaVersion:1,probe:'FINAL_WINNER_BUSINESS_CONTRACT',observedAt,window:{...window},requestsUsed,requestLimit:8,rowsPerRequest:20,operations,nationalQuality:'UNKNOWN',companyWin:'UNKNOWN',companySubmission:'UNKNOWN',publication:'NONE'};
}
export async function runContractBusinessProbe(options){
 if(!plain(options)||Object.keys(options).some(k=>!['serviceKey','window','fetchImpl','timeoutMs'].includes(k)))fail('INVALID_INPUT');
 const {serviceKey,window,fetchImpl=fetch,timeoutMs=20000}=options;
 validateLiveRequest({operationId:'contract-service',serviceKey,window});
 if(typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)fail('INVALID_INPUT');
 const key=normalizeServiceKey(serviceKey),observedAt=new Date().toISOString(),operations=[];let requestsUsed=0;
 const usable=r=>typeof r?.untyCntrctNo==='string'&&/^[A-Za-z0-9-]{1,40}$/.test(r.untyCntrctNo)&&!r.untyCntrctNo.includes('REDACTED');
 for(const [businessType,c]of Object.entries(CONTRACT_CONTRACTS)){
  const call=async params=>{const url=new URL(c.url);for(const[k,v]of Object.entries({serviceKey:key,type:'json',pageNo:1,numOfRows:20,...params}))url.searchParams.set(k,String(v));requestsUsed++;return request(url,fetchImpl,timeoutMs);};
  const describe=r=>{
   const normalization={scope:'STRUCTURAL',pass:0,invalid:0,missingTitle:0,missingCurrentValue:0,missingCurrentCurrency:0,nonKrwCurrent:0};
   for(const item of r.items)try{contractIdentity(item);const raw=sanitizeLiveItem(item,{serviceKey:key}),n=normalizeLiveItem(raw,{operationId:c.operationId,fetchedAt:observedAt}),money=contractAmounts(raw,businessType);normalization.pass++;if(typeof n.title!=='string'||!n.title.trim())normalization.missingTitle++;if(money.current.value===null)normalization.missingCurrentValue++;if(money.current.currency===null)normalization.missingCurrentCurrency++;else if(money.current.currency!=='KRW')normalization.nonKrwCurrent++;}catch{normalization.invalid++;}
   const completeness=normalization.invalid||normalization.missingTitle||normalization.missingCurrentValue||normalization.missingCurrentCurrency?'INCOMPLETE':normalization.pass?'SAMPLE_COMPLETE':'NOT_OBSERVED';
   return {...summary('contract-service',r),id:c.operationId,normalization,completeness,completenessScope:'RETURNED_ITEMS_TITLE_CURRENT_ORIGINAL_AMOUNT_CURRENCY',fields:coverage(r.items,['untyCntrctNo','dcsnCntrctNo','ntceNo',c.titleField,'totCntrctAmt','thtmCntrctAmt','totCntrctAmtCrncy','thtmCntrctAmtCrncy'])};
  };
  const dated=await call({inqryDiv:c.dateDivision,inqryBgnDt:window.start,inqryEndDt:window.end}),candidate=dated.items.find(usable);let lookup=null;
  if(candidate){const r=await call({inqryDiv:c.identityDivision,untyCntrctNo:candidate.untyCntrctNo}),view=describe(r),exact=r.items.filter(x=>x.untyCntrctNo===candidate.untyCntrctNo).length;
   lookup={...view,exactIdentity:exact,status:r.meta.contract!=='PASS'?'UNKNOWN':view.normalization.invalid?'INVALID_RECORD':r.total>r.items.length?'PARTIAL_SAMPLE':r.items.length!==1||exact!==1?'UNVERIFIED_IDENTITY':'MATCHED_COMPLETE_SAMPLE'};
  }
  operations.push({businessType,operationId:c.operationId,dateSample:describe(dated),identityLookup:lookup});
 }
 return {schemaVersion:2,probe:'CONTRACT_BUSINESS_CONTRACT',observedAt,window:{...window},requestsUsed,requestLimit:8,rowsPerRequest:20,operations,nationalQuality:'UNKNOWN',noticeLinkage:'UNKNOWN',companyWin:'UNKNOWN',publication:'NONE'};
}
export function contractProbeExitCode(report){
 if(report?.sourceIntegrity?.unchanged!==true)return 1;
 const expected=Object.values(CONTRACT_CONTRACTS).map(c=>c.operationId),operations=report.operations;
 if(!Array.isArray(operations)||operations.length!==expected.length||new Set(operations.map(o=>o.operationId)).size!==expected.length)return 2;
 return operations.every(o=>expected.includes(o.operationId)&&o.dateSample?.contract==='PASS'&&o.dateSample.completeness==='SAMPLE_COMPLETE'&&o.dateSample.normalization?.invalid===0&&o.identityLookup?.status==='MATCHED_COMPLETE_SAMPLE'&&o.identityLookup.completeness==='SAMPLE_COMPLETE')?0:2;
}
// Source-only diagnostic. Start from a final award identity, confirm it with the
// tender API, then query documented contract PPSSrch mode4. Never split IDs.
export async function runContractLinkageProbe(options){
 if(!plain(options)||Object.keys(options).some(k=>!['serviceKey','window','fetchImpl','timeoutMs'].includes(k)))fail('INVALID_INPUT');
 const {serviceKey,window,fetchImpl=fetch,timeoutMs=20000}=options;
 validateLiveRequest({operationId:'contract-service',serviceKey,window});
 if(typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)fail('INVALID_INPUT');
 const key=normalizeServiceKey(serviceKey),operations=[],observedAt=new Date().toISOString();let requestsUsed=0;
 const safeId=v=>typeof v==='string'&&/^[A-Za-z0-9-]{1,40}$/.test(v)&&!v.includes('REDACTED');
 const call=async(endpoint,params)=>{const url=new URL(endpoint);for(const[k,v]of Object.entries({serviceKey:key,type:'json',pageNo:1,numOfRows:20,...params}))url.searchParams.set(k,String(v));requestsUsed++;return request(url,fetchImpl,timeoutMs);};
 for(const[businessType,c]of Object.entries(CONTRACT_CONTRACTS)){
  const dated=await call(c.url,{inqryDiv:1,inqryBgnDt:window.start,inqryEndDt:window.end});
  const award=await call(AWARD_CONTRACTS[businessType].url,{inqryDiv:1,inqryBgnDt:window.start,inqryEndDt:window.end});
  const candidate=award.items.find(r=>safeId(r.bidNtceNo)&&safeId(r.bidNtceOrd));let tenderLookup=null,contractLookup=null;
  if(candidate){
   const tender=await call(ENDPOINTS['tender-'+businessType].url,{inqryDiv:2,bidNtceNo:candidate.bidNtceNo});
   const exact=tender.items.filter(r=>r.bidNtceNo===candidate.bidNtceNo&&r.bidNtceOrd===candidate.bidNtceOrd).length;
   const verified=tender.meta.contract==='PASS'&&tender.total===tender.items.length&&exact===1&&tender.items.every(r=>safeId(r.bidNtceNo)&&safeId(r.bidNtceOrd)&&r.bidNtceNo===candidate.bidNtceNo);
   tenderLookup={...summary('tender-service',tender),id:'tender-'+businessType,exactComposite:exact,status:verified?'EXACT_TENDER_SAMPLE':'UNVERIFIED'};
   if(verified){
    const result=await call(c.url+'PPSSrch',{inqryDiv:4,ntceNo:candidate.bidNtceNo});
    const counts={exactNumber:0,exactNumberAndOrder:0,unmatched:0,missing:0,invalid:0,conflict:0};
    for(const row of result.items){const ref=contractNoticeReference(row);if(ref.status==='INVALID')counts.invalid++;else if(ref.status==='CONFLICT')counts.conflict++;else if(ref.status==='UNKNOWN')counts.missing++;else if(ref.noticeNo===candidate.bidNtceNo)counts.exactNumber++;else if(ref.sourceField==='ntceNo'&&ref.noticeNo===candidate.bidNtceNo+candidate.bidNtceOrd)counts.exactNumberAndOrder++;else counts.unmatched++;}
    contractLookup={...summary('contract-service',result),id:c.operationId,counts,status:result.meta.contract!=='PASS'?'UNKNOWN':result.total>result.items.length?'PARTIAL_SAMPLE':!result.items.length?'EMPTY_SAMPLE':counts.invalid||counts.conflict||counts.unmatched||counts.missing?'MIXED_OR_UNVERIFIED':'MATCHED_REFERENCE_SAMPLE'};
   }
  }
  operations.push({businessType,dateSample:{...summary('contract-service',dated),id:c.operationId},awardSample:{...summary('award-service',award),id:AWARD_CONTRACTS[businessType].operationId},tenderLookup,contractLookup});
 }
 return {schemaVersion:1,probe:'CONTRACT_NOTICE_LINKAGE',observedAt,window:{...window},requestsUsed,requestLimit:16,rowsPerRequest:20,operations,nationalQuality:'UNKNOWN',companyWin:'UNKNOWN',publication:'NONE'};
}
async function cli() {
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && args[0] === '--help')) { console.log('usage: node --env-file=.env.local scripts/probe-outcome-linkage.mjs --run [--opening | --opening-businesses | --final-winner-businesses | --contract-businesses | --contract-linkage]'); return 0; }
  if (args[0] !== '--run' || args.length > 2 || args.length === 2 && !['--opening','--opening-businesses','--final-winner-businesses','--contract-businesses','--contract-linkage'].includes(args[1])) fail('INVALID_INPUT');
  const source = '.runtime/live/ingestion.json', before = await readFile(source);
  const businessProbe=args[1]==='--opening-businesses';
  const winnerProbe=args[1]==='--final-winner-businesses';
  const contractProbe=args[1]==='--contract-businesses';
  const linkageProbe=args[1]==='--contract-linkage';
  const report = linkageProbe?await runContractLinkageProbe({serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,window:createDateWindow(7)}):contractProbe?await runContractBusinessProbe({serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,window:createDateWindow(7)}):winnerProbe?await runFinalWinnerBusinessProbe({serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,window:createDateWindow(7)}):businessProbe?await runOpeningBusinessProbe({serviceKey:process.env.DATA_GO_KR_SERVICE_KEY,window:createDateWindow(7)}):await runOutcomeProbe({ serviceKey: process.env.DATA_GO_KR_SERVICE_KEY, window: createDateWindow(7), includeOpening: args[1] === '--opening' });
  const after = await readFile(source);
  const saved = { ...report, sourceIntegrity: { beforeSha256: sha(before), afterSha256: sha(after), unchanged: before.equals(after) } };
  assertArtifactRedacted(saved, [process.env.DATA_GO_KR_SERVICE_KEY, normalizeServiceKey(process.env.DATA_GO_KR_SERVICE_KEY)]);
  const output = path.resolve('artifacts', `outcome-linkage-probe-${randomUUID()}.json`);
  await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  await writeFile(output, `${JSON.stringify(saved, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`report=${output} requests=${report.requestsUsed}`);
  if(linkageProbe)return !saved.sourceIntegrity.unchanged?1:report.operations.every(o=>o.tenderLookup?.status==='EXACT_TENDER_SAMPLE'&&o.contractLookup?.status==='MATCHED_REFERENCE_SAMPLE')?0:2;
  if(contractProbe)return contractProbeExitCode(saved);
  if(winnerProbe)return !saved.sourceIntegrity.unchanged?1:report.operations.every(o=>o.dateSample.contract==='PASS'&&o.noticeLookup?.status==='MATCHED_COMPLETE_SAMPLE')?0:2;
  if(businessProbe)return !saved.sourceIntegrity.unchanged?1:report.operations.every(o=>o.dateSample.contract==='PASS'&&o.noticeLookup?.normalization==='PASS')?0:2;
  return !saved.sourceIntegrity.unchanged ? 1 : report.operations.some(o => o.contract !== 'PASS') || report.linkage.status !== 'MATCHED_SAMPLE' || report.opening && report.opening.status !== 'MATCHED_COMPLETE_SAMPLE' ? 2 : 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) cli().then(code => { process.exitCode = code; }).catch(error => { console.error(CODES.has(error?.code) ? error.code : 'PROBE_FAILED'); process.exitCode = 1; });
