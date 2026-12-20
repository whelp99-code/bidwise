import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequestBudget, fetchLivePage } from "../src/server/ingestion/live-client.mjs";
import { normalizeLiveItem, sanitizeLiveItem } from "../src/server/ingestion/live-normalize.mjs";
import { liveHealth, readLiveState, syncLive } from "../src/server/ingestion/live-sync.mjs";

const window = { start: "202609010000", end: "202609012359" };
const now = () => new Date("2026-09-01T01:00:00.000Z");
const runtime = async () => path.join(await mkdtemp(path.join(os.tmpdir(), "live-ingestion-")), "state.json");
const tender = (overrides = {}) => ({ bidNtceNo: "LIVE-1", bidNtceOrd: "1", bidNtceNm: "안전 조명", ntceInsttNm: "기관", bidNtceDt: "202609010900", bidClseDt: "202609021000", presmptPrce: "1000", ...overrides });
const envelope = (items, pageNo = 1, rows = 100, total = items.length) => new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { pageNo, numOfRows: rows, totalCount: total, items: { item: items } } } }));
const fetchFor = (pages) => async (url) => envelope(...pages[Number(new URL(url).searchParams.get("pageNo")) - 1]);

test("client validates before network, uses fixed endpoint and bounded shared budget", async () => {
  let calls = 0;
  await assert.rejects(fetchLivePage({ operationId: "opening-detail", serviceKey: "key", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => { calls += 1; } }), (e) => e.code === "OPERATION_NOT_ALLOWED");
  await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "key", window: { ...window, start: "202602300000" }, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => { calls += 1; } }), (e) => e.code === "INVALID_INPUT");
  assert.equal(calls, 0);
  const page = await fetchLivePage({ operationId: "tender-service", serviceKey: "a%2B%2F%3D", window, pageNo: 1, rows: 1, budget: createRequestBudget(2), fetchImpl: async (url, init) => { calls += 1; assert.equal(new URL(url).hostname, "apis.data.go.kr"); assert.equal(init.redirect, "error"); assert.equal(new URL(url).searchParams.get("serviceKey"), "a+/="); return envelope([tender()], 1, 1); } });
  assert.equal(page.items.length, 1); assert.equal(page.attempts, 1);
});

test("client returns only closed failures for HTTP, portal, and exhausted retry budget", async () => {
  const request = (fetchImpl, budget = createRequestBudget(3)) => fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 1, budget, fetchImpl });
  await assert.rejects(request(async () => new Response("private response", { status: 503 })), (error) => error.code === "HTTP_ERROR" && error.message === "HTTP_ERROR");
  const portalFailure = async () => new Response(JSON.stringify({ response: { header: { resultCode: "20" }, body: { pageNo: 1, numOfRows: 1, totalCount: 0, items: "" } } }));
  await assert.rejects(request(portalFailure), (error) => error.code === "PORTAL_ERROR");
  await assert.rejects(request(async () => new Response("", { status: 503 }), createRequestBudget(1)), (error) => error.code === "REQUEST_BUDGET_EXCEEDED");
});

test("client retries normalized portal 01/04/23 only, not portal 20/22/30/31", async () => {
  const request = (fetchImpl) => fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 100, budget: createRequestBudget(3), fetchImpl, retryDelayMs: 0 });
  for (const retryCode of ["01", "04", "23"]) {
    let calls = 0;
    const result = await request(async () => { calls += 1; return calls < 3 ? new Response(JSON.stringify({ response: { header: { resultCode: retryCode }, body: {} } })) : envelope([], 1, 100, 0); });
    assert.equal(result.attempts, 3);
    assert.equal(calls, 3);
  }
  for (const noRetryCode of ["20", "22", "30", "31"]) {
    let calls = 0;
    await assert.rejects(request(async () => { calls += 1; return new Response(JSON.stringify({ response: { header: { resultCode: noRetryCode }, body: {} } })); }), (error) => error.code === "PORTAL_ERROR");
    assert.equal(calls, 1);
  }
});

test("client uses bounded full jitter and rejects invalid random samples without another request", async () => {
  const delays = [];
  let calls = 0;
  const result = await fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 100, budget: createRequestBudget(3), retryDelayMs: 1000, random: (() => { const values = [0, 0.999]; return () => values.shift(); })(), sleep: async (delay) => { delays.push(delay); }, fetchImpl: async () => { calls += 1; return calls < 3 ? new Response("", { status: 503 }) : envelope([], 1, 100, 0); } });
  assert.equal(result.attempts, 3);
  assert.deepEqual(delays, [0, 1998]);
  let invalidCalls = 0;
  await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 100, budget: createRequestBudget(3), retryDelayMs: 1000, random: () => 1, sleep: async () => { throw new Error("must not sleep"); }, fetchImpl: async () => { invalidCalls += 1; return new Response("", { status: 503 }); } }), (error) => error.code === "INVALID_INPUT");
  assert.equal(invalidCalls, 1);
  let noNetwork = 0;
  await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 100, budget: createRequestBudget(), random: "invalid", fetchImpl: async () => { noNetwork += 1; } }), (error) => error.code === "INVALID_INPUT");
  assert.equal(noNetwork, 0);
});

test("client requires real resultCode and item shape, sends inqryDiv, and sanitizes returned items", async () => {
  let requestUrl;
  const page = await fetchLivePage({ operationId: "tender-service", serviceKey: "a%2B%2F%3D", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async (url) => {
    requestUrl = new URL(url);
    return envelope([{ ...tender(), email: "person@example.test", bidNtceDtlUrl: "https://x.test/?serviceKey=a%2B%2F%3D" }], 1, 1);
  } });
  assert.equal(requestUrl.searchParams.get("inqryDiv"), "1"); assert.equal(page.items[0].email, undefined); assert.ok(!page.items[0].bidNtceDtlUrl || !/a%2B|a\+\//.test(page.items[0].bidNtceDtlUrl));
  for (const body of [{ pageNo: 1, numOfRows: 1, totalCount: 0, items: {} }, { pageNo: 1, numOfRows: 1, totalCount: 0, items: "x" }]) {
    await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => new Response(JSON.stringify({ response: { header: {}, body } })) }), (error) => error.code === "MALFORMED_RESPONSE");
  }
  await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "KEY_MISSING", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => null }), (error) => error.code === "KEY_MISSING");
  await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "%", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => null }), (error) => error.code === "INVALID_INPUT");
  for (const totalCount of [null, "", true]) {
    await assert.rejects(fetchLivePage({ operationId: "tender-service", serviceKey: "key", window, pageNo: 1, rows: 1, budget: createRequestBudget(), fetchImpl: async () => new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { pageNo: 1, numOfRows: 1, totalCount, items: "" } } })) }), (error) => error.code === "MALFORMED_RESPONSE");
  }
});

test("normalization enforces award composite identity, KST time, and safe minimal raw", () => {
  const sanitizedAward = sanitizeLiveItem(
    tender({ bidClsfcNo: "A", rbidNo: "2", email: "drop", bidNtceDtlUrl: "https://x.test/a?serviceKey=secret" }),
    { serviceKey: "secret" },
  );
  const award = normalizeLiveItem(sanitizedAward, { operationId: "award-service", fetchedAt: "2026-09-01T00:00:00.000Z" });
  assert.equal(award.naturalKey, "LIVE-1:1:A:2"); assert.equal(award.publishedAt, "2026-09-01T00:00:00.000Z");
  assert.equal(normalizeLiveItem(sanitizeLiveItem({ bidNtceNo: "A", dminsttNm: "수요기관" }, { serviceKey: "key" }), { operationId: "award-service", fetchedAt: "x" }).agency, "수요기관");
  assert.equal(award.raw.email, undefined); assert.ok(!award.sourceUrl || !/secret/.test(award.sourceUrl));
  assert.equal(normalizeLiveItem(sanitizeLiveItem({ untyCntrctNo: "C-1", cntrctNm: "계약", cntrctDtlInfoUrl: "ftp://bad" }, { serviceKey: "x" }), { operationId: "contract-service", fetchedAt: "x" }).noticeNo, null);
  assert.throws(() => sanitizeLiveItem({ ...tender(), bidNtceNo: "secret" }, { serviceKey: "secret" }), (e) => e.code === "NORMALIZATION_FAILED");
  const unknowns = normalizeLiveItem(sanitizeLiveItem(tender({ bidNtceDt: "", presmptPrce: "", bdgtAmt: "" }), { serviceKey: "key" }), { operationId: "tender-service", fetchedAt: "x" });
  assert.equal(unknowns.publishedAt, null); assert.equal(unknowns.amount, null); assert.equal(unknowns.eligibility, "UNKNOWN");
  assert.equal(normalizeLiveItem(sanitizeLiveItem(tender({ bidNtceDt: "2026-09-01 09:00:59" }), { serviceKey: "key" }), { operationId: "tender-service", fetchedAt: "x" }).publishedAt, "2026-09-01T00:00:59.000Z");
});

test("sync completes paginated collection idempotently and maintains one CURRENT revision", async () => {
  const statePath = await runtime(); const pages = [[[tender()], 1, 1, 2], [[tender({ bidNtceNo: "LIVE-2" })], 2, 1, 2]];
  const first = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor(pages), now });
  const second = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor(pages), now });
  const state = await readLiveState(statePath);
  assert.equal(first.status, "SUCCEEDED"); assert.equal(second.inserted, 0); assert.equal(state.revisions.filter((r) => r.disposition === "CURRENT").length, 2); assert.ok(state.checkpoints["tender-service"]);
});

test("0 rows advances checkpoint without deleting current; broken pagination preserves it", async () => {
  const statePath = await runtime();
  await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor([[[tender()], 1, 1, 1]]), now });
  const empty = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor([[[], 1, 1, 0]]), now });
  const checkpoint = (await readLiveState(statePath)).checkpoints["tender-service"];
  const broken = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor([[[tender()], 1, 1, 2], [[], 2, 1, 2]]), now });
  const state = await readLiveState(statePath);
  assert.equal(empty.status, "SUCCEEDED"); assert.equal(Object.keys(state.current.tenders).length, 1); assert.equal(broken.code, "PAGINATION_INCONSISTENT"); assert.deepEqual(state.checkpoints["tender-service"], checkpoint);
});

test("total changes, repeat page, and request exhaustion are safe failures", async () => {
  for (const pages of [
    [[[tender()], 1, 1, 2], [[tender({ bidNtceNo: "LIVE-2" })], 2, 1, 3]],
    [[[tender()], 1, 1, 2], [[tender()], 2, 1, 2]],
  ]) { const result = await syncLive({ statePath: await runtime(), operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor(pages), now }); assert.equal(result.code, "PAGINATION_INCONSISTENT"); }
  const exhausted = await syncLive({ statePath: await runtime(), operationId: "tender-service", serviceKey: "key", window, rows: 1, maxRequests: 1, fetchImpl: fetchFor([[[tender()], 1, 1, 2], [[tender({ bidNtceNo: "LIVE-2" })], 2, 1, 2]]), now });
  assert.equal(exhausted.code, "REQUEST_BUDGET_EXCEEDED");
});

test("older revision remains older and same revision timestamp conflict never replaces current", async () => {
  const statePath = await runtime();
  const run = (row) => syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor([[[row], 1, 1, 1]]), now });
  await run(tender({ bidNtceOrd: "2", chgDt: "202609011000" })); await run(tender({ bidNtceOrd: "1", chgDt: "202609011100", bidNtceNm: "older" })); await run(tender({ bidNtceOrd: "2", chgDt: "202609011000", bidNtceNm: "conflict" }));
  const revisions = (await readLiveState(statePath)).revisions; assert.equal(revisions.filter((r) => r.disposition === "CURRENT").length, 1); assert.ok(revisions.some((r) => r.disposition === "OLDER")); assert.ok(revisions.some((r) => r.disposition === "CONFLICT"));
});

test("secret query and non-HTTP URL are blocked; lock contention is safe", async () => {
  const safe = sanitizeLiveItem(tender({ bidNtceDtlUrl: "https://x.test/a?token=secret&x=1" }), { serviceKey: "secret" }); assert.equal(safe.bidNtceDtlUrl, "https://x.test/a?x=1");
  assert.equal(sanitizeLiveItem(tender({ bidNtceDtlUrl: "file:///tmp/a" }), { serviceKey: "secret" }).bidNtceDtlUrl, undefined);
  assert.equal(sanitizeLiveItem(tender({ bidNtceDtlUrl: "https://example.test/?email=person@example.test" }), { serviceKey: "mock" }).bidNtceDtlUrl, undefined);
  assert.equal(sanitizeLiveItem(tender({ bidNtceDtlUrl: "https://example.test/?tel=%2B82-10-1234-5678" }), { serviceKey: "mock" }).bidNtceDtlUrl, undefined);
  assert.equal(sanitizeLiveItem(tender({ bidNtceDtlUrl: "https://example.test/?bidNtceNo=R26BK01012345" }), { serviceKey: "mock" }).bidNtceDtlUrl, "https://example.test/?bidNtceNo=R26BK01012345");
  const statePath = await runtime(); await mkdir(path.dirname(statePath), { recursive: true }); await writeFile(`${statePath}.lock`, "busy", { mode: 0o600 });
  const result = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, fetchImpl: fetchFor([[[], 1, 100, 0]]), now }); assert.equal(result.code, "SYNC_BUSY");
});

test("invalid state does not reset and health reports failed before stale", async () => {
  const statePath = await runtime(); await writeFile(statePath, "{}", "utf8");
  const result = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, fetchImpl: fetchFor([[[], 1, 100, 0]]), now }); assert.equal(result.code, "STATE_INVALID"); assert.equal(await readFile(statePath, "utf8"), "{}");
  assert.equal(liveHealth({ version: 1, sourceRecords: [], current: { tenders: {}, awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [{ status: "FAILED", completedAt: "2026-01-01T00:00:00.000Z" }] }, { now }).status, "FAILED");
});

test("malformed and non-dictionary live state fail closed as STATE_INVALID", async () => {
  for (const contents of ["{", JSON.stringify({ version: 1, sourceRecords: [], current: { tenders: [], awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [] }), JSON.stringify({ ...await readLiveState(await runtime()), unexpected: true })]) {
    const statePath = await runtime(); await writeFile(statePath, contents, "utf8");
    await assert.rejects(readLiveState(statePath), (error) => error.code === "STATE_INVALID" && error.message === "STATE_INVALID");
  }
});

test("a later failed run retains its prior checkpoint even with the same injected clock", async () => {
  const statePath = await runtime();
  await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, fetchImpl: fetchFor([[[tender()], 1, 1, 1]]), now });
  const failed = await syncLive({ statePath, operationId: "tender-service", serviceKey: "key", window, rows: 1, maxRequests: 1, fetchImpl: fetchFor([[[tender({ bidNtceNo: "new" })], 1, 1, 2], [[tender({ bidNtceNo: "later" })], 2, 1, 2]]), now });
  assert.equal(failed.code, "REQUEST_BUDGET_EXCEEDED"); assert.ok(failed.checkpoint);
});
