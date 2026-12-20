import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, symlink, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildUrl,
  assertArtifactRedacted,
  duplicateCompositeKeys,
  ENDPOINTS,
  ALL_OPERATION_ENDPOINTS,
  extractItems,
  fieldCoverage,
  paginationVerdict,
  inspectPortalPayload,
  isMissingServiceKey,
  normalizeServiceKey,
  parseArgs,
  redactSecrets,
  redactArtifact,
  requestPortal,
  runSmoke,
  qualityReport,
  reportVerdicts,
} from "./procurement-smoke.mjs";
import { validateOpenApiReport } from "./verify-openapi.mjs";
import { profileProcurementSnapshot } from "./profile-procurement-snapshot.mjs";

test('offline profile accepts collected fixtures and rejects unsafe or inconsistent files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'procurement-profile-'));
  const output = path.join(root, 'snapshot');
  try {
    await runSmoke({serviceKey:'synthetic-key',days:1,rows:1,maxRequests:5,output,
      fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:'0',items:[]}}}))});
    const profile = profileProcurementSnapshot(output);
    assert.equal(profile.serviceAccess,'PASS');
    assert.equal(profile.linkage.verdict,'UNKNOWN');
    assert.equal(profile.sampleAtLeastTenPerCoreEndpoint,false);
    assert.equal(profile.sources.length,6);
    assert(!JSON.stringify(profile).includes('synthetic-key'));
    const file = path.join(output,'01-tender-service.json');
    const original = await readFile(file);
    await rm(file);
    const outside = path.join(root,'outside.json');
    await writeFile(outside,original);
    await symlink(outside,file);
    assert.throws(()=>profileProcurementSnapshot(output));
    await rm(file);
    await mkdir(file);
    assert.throws(()=>profileProcurementSnapshot(output));
    await rm(file,{recursive:true});
    await writeFile(file,Buffer.alloc(4_000_001));
    assert.throws(()=>profileProcurementSnapshot(output),/SNAPSHOT_PROFILE_INVALID/);
    await writeFile(file,JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:'1',items:[{}]}}}));
    assert.throws(()=>profileProcurementSnapshot(output),/SNAPSHOT_PROFILE_INVALID/);
    await writeFile(file,original);
    assert.equal(profileProcurementSnapshot(output).endpoints[0].rows,0);
  } finally {await rm(root,{recursive:true,force:true});}
});

test('낙찰과 개찰 참여업체의 단위를 분리하고 실제 중복은 검출한다',()=>{const row={bidNtceNo:'N1',bidNtceOrd:'000',bidClsfcNo:'1',rbidNo:'0'},entry=(id,service,items)=>({endpoint:{id,service},record:{status:'PASS'},items}),opening=Array.from({length:10},(_,i)=>({...row,prcbdrBizno:'SYNTHETIC-'+i})),data=[entry('tender-service','tender',[row]),entry('tender-goods','tender',[row]),entry('award-service','award',[row,{...row,rbidNo:'1'}]),entry('opening-detail','award',opening),entry('contract-service','contract',[])];let q=qualityReport(data);assert.equal(q.award.rows,2);assert.equal(q.opening.rows,10);assert.equal(q.award.duplicateKeys.length,0);assert.equal(q.tender.duplicateKeys.length,0);assert.equal(q.opening.duplicateKeys.length,0);assert(!q.award.coverage.some(f=>f.label==='순위'));data[3].items.push(opening[0]);q=qualityReport(data);assert.deepEqual(q.opening.duplicateKeys,[{count:2}]);assert(!JSON.stringify(q).includes('SYNTHETIC-0'));});
test('표본 연결은 업무와 차수를 보존하고 계약 번호 중첩을 확정 연결로 승격하지 않는다',()=>{const row={bidNtceNo:'N1',bidNtceOrd:'000'},entry=(id,service,items)=>({endpoint:{id,service},record:{status:'PASS'},items});const data=[entry('tender-goods','tender',[row]),entry('award-service','award',[row]),entry('contract-service','contract',[{ntceNo:'N1'}])];let l=reportVerdicts(data).linkage;assert.equal(l.award.matchedToTenderSample,0);assert.equal(l.contract.matchedToTenderSample,0);data[0].endpoint.id='tender-service';data[1].items[0]={...row,bidNtceOrd:'001'};l=reportVerdicts(data).linkage;assert.equal(l.award.matchedToTenderSample,0);assert.equal(l.contract.matchedToTenderSample,1);assert.equal(l.integrityVerdict,'UNKNOWN');data[1].items[0]=row;l=reportVerdicts(data).linkage;assert.equal(l.verdict,'UNKNOWN');assert.equal(l.sampleOverlapVerdict,'PASS');assert.equal(l.integrityVerdict,'UNKNOWN');data[2].items=[{ntceNo:'N1',bidNtceNo:'OTHER'}];assert.equal(reportVerdicts(data).linkage.contract.matchedToTenderSample,0);});

test('업무별 품질 집계는 operation ID별 coverage를 별도로 보존한다', () => {
  const entry = (id, service, items) => ({ endpoint: { id, service }, record: { status: 'PASS' }, items });
  const q = qualityReport([
    entry('tender-service', 'tender', [{ bidNtceNo: 'S', bidNtceOrd: '000' }]),
    entry('tender-goods', 'tender', [{ bidNtceNo: 'G', bidNtceOrd: '000', bidClseDt: '202609101200' }]),
    entry('award-service', 'award', []),
  ]);
  assert.equal(q.byOperation['tender-service'].rows, 1);
  assert.equal(q.byOperation['tender-goods'].rows, 1);
  assert.equal(q.byOperation['tender-service'].coverage.find((x) => x.label === '입찰마감').present, 0);
  assert.equal(q.byOperation['tender-goods'].coverage.find((x) => x.label === '입찰마감').present, 1);
  assert.equal(q.byOperation['award-service'].rows, 0);
});

test('전체 operation 모드는 세 서비스의 12개 endpoint를 보존한다', () => {
  assert.equal(ALL_OPERATION_ENDPOINTS.length, 12);
  assert.equal(new Set(ALL_OPERATION_ENDPOINTS.map((endpoint) => endpoint.id)).size, 12);
  assert.deepEqual(new Set(ALL_OPERATION_ENDPOINTS.map((endpoint) => endpoint.service)), new Set(['tender', 'award', 'contract']));
});

test('pagination 판정은 totalCount보다 작은 첫 페이지를 PARTIAL로 표시한다', () => {
  const data = [{ endpoint: { id: 'contract-goods', service: 'contract' }, record: { status: 'PASS', totalCount: 101 }, items: Array.from({ length: 100 }, () => ({})) }];
  assert.equal(paginationVerdict(data).verdict, 'PARTIAL');
  assert.equal(paginationVerdict(data).rows[0].status, 'PARTIAL_FIRST_PAGE');
});

test('CLI pages 옵션은 기본 1페이지를 유지하고 최대 10페이지를 허용한다', () => {
  assert.equal(parseArgs([]).pages, 1);
  assert.equal(parseArgs(['--pages', '3']).pages, 3);
  assert.throws(() => parseArgs(['--pages', '11']), /범위/);
});

test("Encoding/Decoding 형식 인증키를 한 번만 정규화한다", () => {
  assert.equal(normalizeServiceKey("abc+/="), "abc+/=");
  assert.equal(normalizeServiceKey("abc%2B%2F%3D"), "abc+/=");
  assert.equal(normalizeServiceKey("  abc%2B%2F%3D  "), "abc+/=");
});

test("빈 값과 문서용 placeholder 인증키를 모두 누락으로 판정한다", () => {
  for (const value of [undefined, "", "KEY_MISSING", "YOUR_SERVICE_KEY", "REPLACE_ME", "<서비스키>"]) {
    assert.equal(isMissingServiceKey(value), true);
  }
  assert.equal(isMissingServiceKey("real-looking-key+/="), false);
});

test("URL과 환경변수 문자열에서 인증키를 가린다", () => {
  const key = "abc+/=";
  const input = `https://example.test?a=1&serviceKey=abc%2B%2F%3D&b=2 DATA_GO_KR_SERVICE_KEY=${key}`;
  const redacted = redactSecrets(input, [key]);
  assert.doesNotMatch(redacted, /abc/);
  assert.match(redacted, /\[REDACTED\]/);
});

test("raw/report 산출물은 중첩된 비밀 키를 가리고 JSON 원시 타입은 보존한다", () => {
  const key = "secret+/=";
  const safe = redactArtifact({ nested: [{ serviceKey: key, token: "other", value: encodeURIComponent(key), count: 3, ok: false, absent: null }] }, [key]);
  assert.equal(safe.nested[0].serviceKey, "[REDACTED]");
  assert.equal(safe.nested[0].token, "[REDACTED]");
  assert.equal(safe.nested[0].count, 3);
  assert.equal(safe.nested[0].ok, false);
  assert.equal(safe.nested[0].absent, null);
  assert.doesNotThrow(() => assertArtifactRedacted(safe, [key]));
  assert.throws(() => assertArtifactRedacted({ value: key }, [key]), /저장을 거부/);
});

test("현재 조달청 API 경로와 URL 인코딩을 유지한다", () => {
  assert.deepEqual(
    [...new Set(ENDPOINTS.map(({ url }) => new URL(url).pathname.split("/")[2]))].sort(),
    ["ad", "ao", "as"],
  );
  const url = buildUrl(ENDPOINTS[0].url, "abc+/=", { type: "json" });
  assert.equal(url.searchParams.get("serviceKey"), "abc+/=");
  assert.match(url.search, /serviceKey=abc%2B%2F%3D/);
});

test("response 봉투와 배열 item을 해석한다", () => {
  const result = inspectPortalPayload({
    response: {
      header: { resultCode: "00", resultMsg: "NORMAL SERVICE" },
      body: { totalCount: "2", items: { item: [{ id: 1 }, { id: 2 }] } },
    },
  });
  assert.equal(result.totalCount, 2);
  assert.deepEqual(result.items, [{ id: 1 }, { id: 2 }]);
});

test("최상위 봉투와 단일 item을 해석한다", () => {
  const result = inspectPortalPayload({
    header: { resultCode: "0", resultMsg: "OK" },
    body: { items: { item: { id: 1 } } },
  });
  assert.deepEqual(result.items, [{ id: 1 }]);
});

test("header/resultCode가 없는 임의 JSON을 malformed 응답으로 거부한다", () => {
  assert.throws(
    () => inspectPortalPayload({ arbitrary: "json" }),
    (error) => error.code === "MALFORMED_RESPONSE" && /resultCode/.test(error.message),
  );
});

test("공통 OpenAPI_ServiceResponse 오류 봉투를 해석한다", () => {
  assert.throws(
    () => inspectPortalPayload({
      OpenAPI_ServiceResponse: {
        cmmMsgHeader: { returnReasonCode: "30", returnAuthMsg: "SERVICE KEY IS NOT REGISTERED" },
      },
    }),
    (error) => error.code === "30" && /인증키가 올바른지/.test(error.message),
  );
});

test("malformed JSON 응답을 NON_JSON_RESPONSE로 거부한다", async () => {
  const budget = { used: 0, consume() { this.used += 1; } };
  await assert.rejects(
    requestPortal({ url: ENDPOINTS[0].url, budget, fetchImpl: async () => new Response("{not-json", { status: 200 }) }),
    (error) => error.code === "NON_JSON_RESPONSE" && /해석할 수 없는/.test(error.message),
  );
});

test("HTTP 오류 본문의 포털 오류를 HTTP 상태보다 우선 해석하고 키를 가린다", async () => {
  const key = "secret+/=";
  const budget = { used: 0, consume() { this.used += 1; } };
  await assert.rejects(
    requestPortal({
      url: ENDPOINTS[0].url,
      budget,
      serviceKey: key,
      fetchImpl: async () => new Response(JSON.stringify({
        OpenAPI_ServiceResponse: {
          cmmMsgHeader: { returnReasonCode: "30", returnAuthMsg: `bad key ${key}` },
        },
      }), { status: 403 }),
    }),
    (error) => error.code === "30" && /인증키가 올바른지/.test(error.message) && !error.message.includes(key),
  );
});

test("HTTP 200 포털 오류에서도 인증키를 가린다", async () => {
  const key = "secret+/=";
  const budget = { used: 0, consume() { this.used += 1; } };
  await assert.rejects(
    requestPortal({
      url: ENDPOINTS[0].url,
      budget,
      serviceKey: key,
      fetchImpl: async () => new Response(JSON.stringify({
        response: {
          header: { resultCode: "30", resultMsg: `bad key ${key}` },
          body: { items: [] },
        },
      }), { status: 200 }),
    }),
    (error) => error.code === "30" && !error.message.includes(key),
  );
});

test("빈 items 변형을 빈 배열로 처리한다", () => {
  assert.deepEqual(extractItems(null), []);
  assert.deepEqual(extractItems({ items: null }), []);
  assert.deepEqual(extractItems({ items: { item: null } }), []);
  assert.deepEqual(extractItems({ items: [] }), []);
});

test("HTTP 200 내부 포털 오류도 실패로 판정한다", () => {
  assert.throws(
    () =>
      inspectPortalPayload({
        response: { header: { resultCode: "20", resultMsg: "SERVICE ACCESS DENIED" } },
      }),
    (error) => error.code === "20" && /활용신청/.test(error.message),
  );
});

test("현재 포털 코드별 안전한 분류와 재시도 계약을 적용한다", () => {
  for (const code of ["01", "04", "05", "23"]) {
    assert.throws(
      () => inspectPortalPayload({ response: { header: { resultCode: code, resultMsg: "temporary" } } }),
      (error) => error.code === code && error.retryable,
    );
  }
  for (const code of ["10", "12", "20", "22", "29", "30", "31"]) {
    assert.throws(
      () => inspectPortalPayload({ response: { header: { resultCode: code, resultMsg: "denied" } } }),
      (error) => error.code === code && !error.retryable && error.message.includes("포털 오류"),
    );
  }
});

test("복합키 중복을 집계한다", () => {
  const rows = [
    { bidNtceNo: "A", bidNtceOrd: "00" },
    { bidNtceNo: "A", bidNtceOrd: "00" },
    { bidNtceNo: "A", bidNtceOrd: "01" },
  ];
  assert.deepEqual(duplicateCompositeKeys(rows, ["bidNtceNo", "bidNtceOrd"]), [
    { key: "A|00", count: 2 },
  ]);
});

test("복합키 대체 필드를 하나의 식별자로 집계한다", () => {
  assert.deepEqual(
    duplicateCompositeKeys(
      [{ untyCntrctNo: "A" }, { dcsnCntrctNo: "A" }, { untyCntrctNo: "B" }],
      [["untyCntrctNo", "dcsnCntrctNo"]],
    ),
    [{ key: "A", count: 2 }],
  );
});

test("계약 참고번호는 대소문자나 공백을 추정 변환하여 연결하지 않는다", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "procurement-linkage-"));
  try {
    const response = (items) => new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { totalCount: String(items.length), items } } }));
    const result = await runSmoke({
      serviceKey: "safe-key",
      days: 1,
      rows: 1,
      maxRequests: 5,
      output,
      fetchImpl: async (url) => {
        const service = new URL(url).pathname.includes("Cntrct") ? "contract" : new URL(url).pathname.includes("Scsbid") ? "award" : "tender";
        return response(service === "contract" ? [{ ntceNo: " A-1 ", cntrctCnclsDate: "20260101", cntrctDate: "20260102" }] : [{ bidNtceNo: "a-1" }]);
      },
    });
    assert.equal(result.report.linkage.contract.matchedToTenderSample, 0);
    assert.equal(result.report.quality.coverage.contract.coverage.find((field) => field.label === "계약체결일자").present, 1);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("누락 또는 KEY_MISSING 키는 네트워크 없이 BLOCKED와 UNKNOWN을 기록한다", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "procurement-blocked-"));
  try {
    let calls = 0;
    let result;
    for (const serviceKey of ["KEY_MISSING", "YOUR_SERVICE_KEY", "REPLACE_ME"]) {
      result = await runSmoke({ serviceKey, days: 1, rows: 1, maxRequests: 5, output, fetchImpl: async () => { calls += 1; } });
      assert.equal(result.report.serviceAccess, "BLOCKED");
      assert.equal(result.report.quality.verdict, "UNKNOWN");
    }
    assert.equal(calls, 0);
    assert.equal(result.report.quality.freshness.verdict, "UNKNOWN");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("OpenAPI 검증 래퍼는 닫힌 보고서 스키마만 수용한다", () => {
  const report = {
    overall: "BLOCKED", generatedAt: "2026-01-01T00:00:00.000Z", window: { start: "202601010000", end: "202601010000" },
    requestBudget: { used: 0, limit: 5 }, endpoints: [], serviceAccess: "BLOCKED", envelopeContract: "UNKNOWN",
    quality: { verdict: "UNKNOWN" }, linkage: { verdict: "UNKNOWN" },
    pagination: { verdict: "UNKNOWN", rows: [] },
  };
  assert.equal(validateOpenApiReport(report), report);
  assert.throws(() => validateOpenApiReport({ ...report, extra: true }), /closed schema/);
});

test("construction 계약명은 공식 cnstwkNm 대체 필드로 품질 집계한다", () => {
  const quality = qualityReport([{ endpoint: { id: "contract-construction", service: "contract" }, record: { status: "PASS" }, items: [{ cnstwkNm: "공사명" }] }]);
  const title = quality.contract.coverage.find((field) => field.label === "계약명");
  assert.deepEqual([title.present, title.total, title.rate], [1, 1, 1]);
});

test("대체 필드가 있는 품질 항목의 충족률을 계산한다", () => {
  const coverage = fieldCoverage(
    [{ presmptPrce: "100" }, { bdgtAmt: "200" }, {}],
    [["금액", "presmptPrce", "bdgtAmt"]],
  );
  assert.deepEqual(coverage[0], {
    label: "금액",
    fields: ["presmptPrce", "bdgtAmt"],
    present: 2,
    total: 3,
    rate: 0.6667,
  });
});

test("CLI 인자 기본값과 유효값을 읽는다", () => {
  const now = new Date("2026-07-15T00:00:00.000Z");
  const defaults = parseArgs([], now);
  assert.equal(defaults.days, 2);
  assert.equal(defaults.rows, 10);
  assert.equal(defaults.maxRequests, 20);
  const parsed = parseArgs(["--days=7", "--rows", "25", "--max-requests", "20"], now);
  assert.deepEqual(
    { days: parsed.days, rows: parsed.rows, maxRequests: parsed.maxRequests },
    { days: 7, rows: 25, maxRequests: 20 },
  );
});

test("잘못된 CLI 인자를 거부한다", () => {
  assert.throws(() => parseArgs(["--rows", "101"]), /1~100/);
  assert.throws(() => parseArgs(["--unknown", "1"]), /알 수 없는 옵션/);
  assert.throws(() => parseArgs(["--days"]), /값을 입력/);
  assert.throws(() => parseArgs(["--max-requests", "4"]), /5~100/);
  assert.throws(() => parseArgs(["--max-requests", "101"]), /5~100/);
});

test("재시도는 요청 예산 안에서 수행되고 성공 시 시도 횟수를 남긴다", async () => {
  let calls = 0;
  const budget = { used: 0, limit: 3, consume() { this.used += 1; } };
  const result = await requestPortal({
    url: ENDPOINTS[0].url,
    budget,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("temporary", { status: 503 });
      return new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { items: [] } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(result.attempts, 2);
  assert.equal(budget.used, 2);
});

test("성공한 빈 표본은 접근과 봉투만 PASS로 기록하고 품질과 연결성은 UNKNOWN이다", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "procurement-smoke-"));
  try {
    const result = await runSmoke({
      serviceKey: "abc%2B%2F%3D",
      days: 1,
      rows: 1,
      maxRequests: 5,
      output,
      now: new Date("2026-07-15T00:00:00.000Z"),
      fetchImpl: async () => new Response(JSON.stringify({
        response: { header: { resultCode: "00", resultMsg: "NORMAL SERVICE" }, body: { totalCount: "0", items: [] } },
      }), { status: 200 }),
    });
    assert.equal(result.report.overall, "PASS");
    assert.equal(result.report.serviceAccess, "PASS");
    assert.equal(result.report.envelopeContract, "PASS");
    assert.equal(result.report.quality.verdict, "UNKNOWN");
    assert.equal(result.report.linkage.verdict, "UNKNOWN");
    assert.equal(result.report.requestBudget.used, 5);
    assert.equal(result.report.endpoints.filter((row) => row.status === "PASS").length, 5);
    assert.equal(JSON.parse(await readFile(path.join(output, "report.json"))).overall, "PASS");
    assert.match(await readFile(path.join(output, "report.md"), "utf8"), /표본 없음/);
    assert.equal(JSON.parse(await readFile(path.join(output, "01-tender-service.json"))).response.body.totalCount, "0");
    assert.doesNotThrow(() => validateOpenApiReport(result.report));
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("독립 목록의 부모 공고가 표본에 없으면 linkage UNKNOWN이다", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "procurement-unmatched-"));
  try {
    const response = (items) => new Response(JSON.stringify({
      response: { header: { resultCode: "00" }, body: { totalCount: String(items.length), items } },
    }));
    const result = await runSmoke({
      serviceKey: "safe-key",
      days: 1,
      rows: 1,
      maxRequests: 6,
      output,
      fetchImpl: async (url) => {
        const pathname = new URL(url).pathname;
        if (pathname.includes("Cntrct")) return response([{ ntceNo: "CONTRACT-ONLY" }]);
        if (pathname.includes("Scsbid")) return response([{ bidNtceNo: "AWARD-ONLY" }]);
        return response([{ bidNtceNo: "TENDER-ONLY" }]);
      },
    });
    assert.equal(result.report.linkage.verdict, "UNKNOWN");
    assert.equal(result.report.linkage.award.matchedToTenderSample, 0);
    assert.equal(result.report.linkage.contract.matchedToTenderSample, 0);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
