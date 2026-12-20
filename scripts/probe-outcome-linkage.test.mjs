import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runOutcomeProbe } from './probe-outcome-linkage.mjs';

const window = { start: '202609030000', end: '202609091200' };
const award = { bidNtceNo: 'N-1', bidNtceOrd: '001', bidClsfcNo: '1', rbidNo: '0', bidwinnrBizno: '0123456789', bidwinnrNm: 'PRIVATE_COMPANY' };
const row = { bidNtceNo: 'N-1', bidNtceOrd: '001', ntceKindNm: '등록공고' };
const response = (items = [], total = items.length, overrides = {}) => new Response(JSON.stringify({ response: { header: { resultCode: '00' }, body: { items, totalCount: total, pageNo: 1, numOfRows: 20, ...overrides } } }));
const run = (responses, extra = {}) => { let n = 0; return runOutcomeProbe({ serviceKey: 'PRIVATE_KEY', window, fetchImpl: async () => responses[n++], ...extra }); };

test('opening opt-in uses official notice mode 4 and emits only aggregate structural evidence', async () => {
  const seen = [];
  const r = await run([], { includeOpening: true, fetchImpl: async (url, init) => {
    seen.push(new URL(url)); assert.equal(init.redirect, 'error');
    return seen.length === 1 ? response([award]) : seen.length === 4 ? response([row]) : seen.length === 5 ? response([{ ...award, progrsDivCdNm: '개찰완료', opengCorpInfo: 'PRIVATE_COMPOSITE', opengRsltNtcCntnts: 'PRIVATE_KEY' }]) : response();
  } });
  assert.equal(r.schemaVersion, 3); assert.equal(r.requestLimit, 5); assert.equal(r.requestsUsed, 5);
  const u = seen[4]; assert.equal(u.origin, 'https://apis.data.go.kr');
  assert.equal(u.pathname, '/1230000/as/ScsbidInfoService/getOpengResultListInfoServc');
  assert.equal(u.searchParams.get('inqryDiv'), '4'); assert.equal(u.searchParams.get('bidNtceNo'), 'N-1');
  assert.deepEqual([...u.searchParams.keys()].sort(), ['serviceKey','type','pageNo','numOfRows','inqryDiv','bidNtceNo'].sort());
  assert.equal(r.opening.status, 'MATCHED_COMPLETE_SAMPLE'); assert.equal(r.opening.exactComposite, 1);
  assert.equal(r.opening.progressCounts['개찰완료'], 1); assert.equal(r.decisions.companyWin, 'UNKNOWN');
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE_|0123456789|N-1|opengCorpInfo|opengRsltNtcCntnts/);
});
test('opening never coerces scope types or padding and distinguishes partial/ambiguous/foreign', async () => {
  const cases = [
    [[{...award,rbidNo:'000'}],1,'UNKNOWN'],
    [[{...award,bidClsfcNo:'01'}],1,'UNKNOWN'],
    [[{...award,bidNtceOrd:'1'}],1,'UNKNOWN'],
    [[{...award,rbidNo:0}],1,'UNKNOWN'],
    [[{...award,bidClsfcNo:' 1'}],1,'UNKNOWN'],
    [[award,award],2,'AMBIGUOUS'],
    [[award,{...award,bidNtceNo:'OTHER'}],2,'MISMATCH'],
    [[award,{}],2,'UNKNOWN'],
    [Array.from({length:20},(_,i)=>({...award,bidClsfcNo:String(i)})),21,'PARTIAL_SAMPLE'],
    [[award,{...award,rbidNo:'1'}],2,'MATCHED_COMPLETE_SAMPLE'],
    [[],0,'UNKNOWN'],
  ];
  for(const [items,total,status] of cases){
    const r=await run([response([award]),response(),response(),response([row]),response(items,total)],{includeOpening:true});
    assert.equal(r.opening.status,status); assert.equal(r.opening.lookup.quality,'UNKNOWN');
  }
});
test('opening candidate requires four exact safe strings; failures never leak upstream values',async()=>{
  for(const source of [{...award,rbidNo:null},{...award,bidClsfcNo:1},{...award,bidClsfcNo:' '},{...award,bidNtceNo:'https://evil.example'}]){
    const r=await run([response([source]),response(),response(),response([row])],{includeOpening:true});
    assert.ok(r.requestsUsed<=4); assert.equal(r.opening.reason,'NO_VALID_AWARD_SCOPE'); assert.equal(r.opening.lookup,null);
  }
  for(const bad of [new Response('PRIVATE_KEY',{status:403}),response([],1),response([{...award,progrsDivCdNm:'PRIVATE_KEY'}])]){
    const r=await run([response([award]),response(),response(),response([row]),bad],{includeOpening:true});
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE_KEY/); assert.equal(r.decisions.companyWin,'UNKNOWN');
  }
  let calls=0;
  await assert.rejects(runOutcomeProbe({serviceKey:'PRIVATE_KEY',window,includeOpening:'true',fetchImpl:async()=>{calls++;}}));
  assert.equal(calls,0);
});
test('opening records documented input datetime coverage independently of opening datetime',async()=>{
  // Official DOCX1.1 table30 and portal Swagger declare BOTH inptDt and
  // opengDt. They are different timestamps, not aliases or fallback values.
  for(const [extra,present] of [[{inptDt:'2026-09-08 09:00:00',opengDt:'2026-09-07 09:00:00'},1],[{opengDt:'2026-09-07 09:00:00'},0]]){
    const r=await run([response([award]),response(),response(),response([row]),response([{...award,...extra}])],{includeOpening:true});
    assert.equal(r.opening.lookup.fieldCoverage.inptDt.present,present);
    assert.equal(r.opening.lookup.fieldCoverage.inptDt.missing,1-present);
    assert.equal(r.opening.lookup.quality,'UNKNOWN');
  }
});
test('opening-specific transport failures keep status UNKNOWN without leaking or exceeding budget',async()=>{
  for(const bad of [async()=>response([],1),async()=>new Response('PRIVATE_KEY',{status:403}),async()=>new Response('{bad PRIVATE_KEY'),()=>new Promise(()=>{})]){
    let n=0;
    const r=await run([], {includeOpening:true,timeoutMs:10,fetchImpl:async()=>{
      n++;return n===1?response([award]):n===4?response([row]):n===5?bad():response();
    }});
    assert.equal(n,5);assert.equal(r.requestsUsed,5);assert.equal(r.opening.status,'UNKNOWN');
    assert.notEqual(r.opening.lookup.errorCode,null);assert.doesNotMatch(JSON.stringify(r),/PRIVATE_KEY/);
  }
});

test('bounded fixed-host queries decode once, no private values or automatic decisions', async () => {
  const seen = [];
  const r = await run([], { serviceKey: 'a%2Bb', fetchImpl: async (url, init) => {
    seen.push([new URL(url), init]); return seen.length === 1 ? response([award]) : seen.length === 4 ? response([row]) : response();
  } });
  assert.equal(r.requestsUsed, 4); assert.equal(r.linkage.status, 'MATCHED_SAMPLE');
  for (const [u, init] of seen) { assert.equal(u.origin, 'https://apis.data.go.kr'); assert.equal(u.searchParams.get('serviceKey'), 'a+b'); assert.equal(u.searchParams.get('numOfRows'), '20'); assert.equal(u.searchParams.get('pageNo'), '1'); assert.equal(init.redirect, 'error'); }
  assert.deepEqual(seen.map(([u]) => u.pathname.split('/').at(-1)), ['getScsbidListSttusServc', 'getBidPblancListInfoServc', 'getCntrctInfoListServc', 'getBidPblancListInfoServc']);
  assert.equal(seen[3][0].searchParams.get('inqryDiv'), '2'); assert.equal(seen[3][0].searchParams.get('bidNtceNo'), 'N-1'); assert.equal(seen[3][0].searchParams.has('inqryBgnDt'), false);
  assert.ok(Object.values(r.decisions).every(x => x === 'UNKNOWN'));
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE_COMPANY|0123456789|N-1|a\+b|a%2Bb/);
  assert.equal(r.operations[0].winnerIdentifierFormat.tenDigits, 1);
});
test('empty sample proves response access, not quality or linkage', async () => {
  const r = await run([response(), response(), response()]);
  assert.equal(r.requestsUsed, 3); assert.equal(r.linkage.status, 'UNKNOWN');
  assert.ok(r.operations.every(x => x.access === 'PASS' && x.contract === 'PASS' && x.sampleStatus === 'SAMPLE_EMPTY' && x.quality === 'UNKNOWN' && x.contractScope === 'ENVELOPE_PAGE_ITEM_OBJECTS'));
});
test('exact string order comparison, foreign notices, ambiguous duplicates, and missing IDs', async () => {
  for (const [items, status] of [[[{ ...row, bidNtceOrd: '1' }], 'UNKNOWN'], [[{ ...row, bidNtceNo: 'OTHER' }], 'MISMATCH'], [[row, row], 'AMBIGUOUS'], [[row, {}], 'UNKNOWN']]) {
    const r = await run([response([award]), response(), response(), response(items)]);
    assert.equal(r.linkage.status, status);
  }
});
test('invalid award identity cannot become a follow-up request', async () => {
  const r = await run([response([{ ...award, bidNtceNo: 'https://evil.example/' }]), response(), response()]);
  assert.equal(r.requestsUsed, 3); assert.equal(r.linkage.reason, 'NO_VALID_AWARD_SAMPLE');
});
test('nonempty order strings outside a digits format compare exactly without coercion', async () => {
  const extended = { ...award, bidNtceOrd: 'REV-0001' };
  const r = await run([response([extended]), response(), response(), response([{ ...row, bidNtceOrd: 'REV-0001' }])]);
  assert.equal(r.linkage.status, 'MATCHED_SAMPLE'); assert.equal(r.requestsUsed, 4);
  assert.equal(r.operations[0].coverageScope, 'RETURNED_PAGE_ITEMS');
});
test('strict pagination, numbers, row types and malformed success are rejected', async () => {
  for (const bad of [response([], 1), response([row], 0), response([row], 21), response([null]), response([], 0, { pageNo: 2 }), response([], 0, { numOfRows: '20x' }), response([], '9007199254740993')]) {
    const r = await run([bad, response(), response()]);
    assert.equal(r.operations[0].access, 'PASS'); assert.equal(r.operations[0].contract, 'FAIL');
    assert.equal(r.operations[0].errorCode, 'MALFORMED_RESPONSE');
  }
});
test('partial coverage and duplicate identities never imply complete collection', async () => {
  const items = Array.from({ length: 20 }, () => ({ ...award, bidwinnrBizno: null }));
  const r = await run([response(items, 42), response(), response(), response([row])]);
  assert.equal(r.operations[0].pagination, 'PARTIAL'); assert.equal(r.operations[0].duplicateCompositeIdentity, 19);
  assert.equal(r.operations[0].winnerIdentifierFormat.otherOrMissing, 20);
  assert.equal(r.decisions.companyWin, 'UNKNOWN');
});
test('source strings cannot inject dynamic report keys, values or cancellation semantics', async () => {
  const r = await run([response(), response([{ ...row, ntceKindNm: 'PRIVATE_KEY', bidNtceNm: '취소공고' }, { ...row, ntceKindNm: '취소공고' }]), response()]);
  assert.equal(r.operations[1].noticeKinds.OTHER_OR_MISSING, 1); assert.equal(r.operations[1].noticeKinds['취소공고'], 1);
  assert.equal(r.decisions.officialCancellationSemantics, 'UNKNOWN'); assert.doesNotMatch(JSON.stringify(r), /PRIVATE_KEY|bidNtceNm/);
});
test('closed transport and portal errors never copy upstream text', async () => {
  for (const fetchImpl of [async () => { throw new Error('PRIVATE_KEY'); }, async () => new Response('PRIVATE_KEY', { status: 403 }), async () => new Response(JSON.stringify({ response: { header: { resultCode: 'PRIVATE_KEY', resultMsg: 'PRIVATE_KEY' } } })), async () => new Response('<xml>PRIVATE_KEY</xml>')]) {
    const r = await run([], { fetchImpl }); assert.equal(r.operations[0].access, 'UNKNOWN'); assert.equal(r.operations[0].contract, 'UNKNOWN'); assert.doesNotMatch(JSON.stringify(r), /PRIVATE_KEY/);
  }
});
test('oversized and invalid UTF-8 streams rejected; fetch and body timeouts bounded', async () => {
  const large = await run([], { fetchImpl: async () => new Response(new Uint8Array(1024 * 1024 + 1)) });
  assert.equal(large.operations[0].errorCode, 'RESPONSE_TOO_LARGE');
  const utf8 = await run([], { fetchImpl: async () => new Response(new Uint8Array([0xff])) }); assert.equal(utf8.operations[0].errorCode, 'MALFORMED_RESPONSE');
  for (const fetchImpl of [() => new Promise(() => {}), async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => new Promise(() => {}) }))]) {
    const started = Date.now(); const r = await run([], { timeoutMs: 10, fetchImpl });
    assert.ok(Date.now() - started < 1000); assert.ok(r.operations.every(x => x.errorCode === 'TIMEOUT'));
  }
});
test('bad configuration fails before any network call', async () => {
  let calls = 0;
  for (const extra of [{ serviceKey: 'KEY_MISSING' }, { window: { ...window, start: '202602300000' } }, { window: { ...window, end: 1 } }, { window: { ...window, extra: true } }, { endpoint: 'https://evil.example' }, { timeoutMs: 20001 }]) {
    await assert.rejects(runOutcomeProbe({ serviceKey: 'PRIVATE_KEY', window, fetchImpl: async () => { calls++; }, ...extra }));
  }
  assert.equal(calls, 0);
});
test('incomplete raw fields are measured, not certified as a row contract or quality PASS', async () => {
  const r = await run([response([{}]), response([{ bidNtceNo: 4, ntceKindNm: ' ' }]), response()]);
  assert.equal(r.operations[0].contractScope, 'ENVELOPE_PAGE_ITEM_OBJECTS');
  assert.equal(r.operations[0].quality, 'UNKNOWN'); assert.equal(r.operations[0].sampleStatus, 'SAMPLED');
  assert.equal(r.operations[0].missingCompositeIdentity, 1); assert.equal(r.operations[1].fieldCoverage.bidNtceNo.nonStringOrBlank, 1);
});
test('timeout aborts each signal, cancels bodies and discards responses arriving after expiry', async () => {
  const signals = []; let cancelled = 0;
  const r = await run([], { timeoutMs: 10, fetchImpl: async (url, init) => {
    signals.push(init.signal);
    await new Promise(resolve => setTimeout(resolve, 25));
    return new Response(new ReadableStream({ cancel() { cancelled++; } }));
  } });
  assert.ok(signals.every(s => s.aborted)); assert.ok(r.operations.every(o => o.errorCode === 'TIMEOUT'));
  await new Promise(resolve => setTimeout(resolve, 35)); assert.equal(cancelled, 3);
  const bodySignals = []; let bodyCancelled = 0;
  await run([], { timeoutMs: 10, fetchImpl: async (url, init) => {
    bodySignals.push(init.signal);
    return new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel() { bodyCancelled++; } }));
  } });
  assert.ok(bodySignals.every(s => s.aborted)); assert.equal(bodyCancelled, 3);
});
test('CLI import/no args has no network; explicit run writes mode600 aggregate and preserves source', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'outcome-probe-test-')), exec = promisify(execFile);
  try {
    await mkdir(path.join(dir, '.runtime/live'), { recursive: true });
    const source = '{"synthetic":true}'; await writeFile(path.join(dir, '.runtime/live/ingestion.json'), source);
    const preload = path.join(dir, 'fake.mjs');
    await writeFile(preload, `globalThis.fetch=async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:20,totalCount:1,items:[${JSON.stringify({ ...award, ...row })}]}}}));`);
    const script = path.resolve('scripts/probe-outcome-linkage.mjs');
    await exec(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify('file://' + script)});`], { cwd: dir });
    const noArgs = await exec(process.execPath, [script], { cwd: dir }); assert.match(noArgs.stdout, /usage/); assert.equal((await readdir(dir)).includes('artifacts'), false);
    const result = await exec(process.execPath, ['--import', preload, script, '--run'], { cwd: dir, env: { ...process.env, DATA_GO_KR_SERVICE_KEY: 'PRIVATE_KEY' } }); assert.match(result.stdout, /requests=4/);
    const [file] = await readdir(path.join(dir, 'artifacts')), full = path.join(dir, 'artifacts', file);
    const artifact = await readFile(full, 'utf8'); assert.doesNotMatch(artifact, /PRIVATE_KEY|PRIVATE_COMPANY|0123456789|N-1/); assert.equal((await stat(full)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(artifact).sourceIntegrity.unchanged, true); assert.equal(await readFile(path.join(dir, '.runtime/live/ingestion.json'), 'utf8'), source);
    const openingResult = await exec(process.execPath, ['--import', preload, script, '--run', '--opening'], { cwd: dir, env: { ...process.env, DATA_GO_KR_SERVICE_KEY: 'PRIVATE_KEY' } });
    assert.match(openingResult.stdout, /requests=5/);
    const files = await readdir(path.join(dir, 'artifacts')); assert.equal(files.length, 2);
    const openingPath = path.join(dir, 'artifacts', files.find(f => f !== file));
    const openingText = await readFile(openingPath, 'utf8'), openingReport = JSON.parse(openingText);
    assert.equal(openingReport.schemaVersion, 3); assert.equal(openingReport.opening.status, 'MATCHED_COMPLETE_SAMPLE');
    assert.doesNotMatch(openingText, /PRIVATE_KEY|PRIVATE_COMPANY|0123456789|N-1/); assert.equal((await stat(openingPath)).mode & 0o777, 0o600);
    assert.equal(await readFile(path.join(dir, '.runtime/live/ingestion.json'), 'utf8'), source);
    await assert.rejects(exec(process.execPath, [script, '--unknown'], { cwd: dir }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
