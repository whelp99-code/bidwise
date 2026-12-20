import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkspaceRepository } from "../src/server/db/postgres-workspace.mjs";
import { readTenderSupplements } from "../src/server/db/postgres-supplement-read.mjs";
import { createRequestBudget } from "../src/server/ingestion/live-client.mjs";
import { normalizeLiveItem, sanitizeLiveItem } from "../src/server/ingestion/live-normalize.mjs";
import { syncTenderSupplement } from "../src/server/ingestion/postgres-supplement.mjs";
import { syncPostgres } from "../src/server/ingestion/postgres-sync.mjs";
import { setSchedulerPolicy } from "../src/server/ingestion/scheduled-runner.mjs";
import { fetchSupplementPage } from "../src/server/ingestion/supplement-client.mjs";
import { buildSupplementSnapshot, normalizeSupplementRows } from "../src/server/ingestion/supplement-normalize.mjs";
import { initialWorkflow } from "../src/domain/workflow.mjs";
import {createOwnedSupplementFixture} from "./helpers/owned-supplement-fixture.mjs";
import {assertMigrationManifest} from "./helpers/assert-migration-manifest.mjs";

const target = { tenderId: "a".repeat(64), revisionId: "b".repeat(64), noticeNo: "R26BK-1", noticeOrd: "1", businessType: "construction" };
const region = (extra = {}) => ({ bidNtceNo: "R26BK-1", bidNtceOrd: "001", bsnsDivNm: "공사", rgstDt: "2026-09-08 09:00:00", lmtSno: "1", prtcptPsblRgnNm: "서울", ...extra });
const license = (extra = {}) => ({ bidNtceNo: "R26BK-1", bidNtceOrd: "001", bsnsDivNm: "공사", rgstDt: "2026-09-08 09:00:00", lmtSno: "1", lmtGrpNo: "1", lcnsLmtNm: "건설업", permsnIndstrytyList: null, indstrytyMfrcFldList: null, ...extra });
const response = (items, pageNo = 1, rows = 100, total = items.length) => new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { pageNo, numOfRows: rows, totalCount: total, items: { item: items } } } }));
const stream = (text) => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); controller.close(); } }));
const request = (options = {}) => fetchSupplementPage({ kind: "regions", target, serviceKey: "a%2B%2F%3D", pageNo: 1, rows: 1, budget: createRequestBudget(2), beforeRequest: async () => {}, fetchImpl: async () => response([region()]), ...options });
const e = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const eReady = process.env.PGTEST_HOST === e.host && process.env.PGTEST_PORT === e.port && process.env.PGWORKFLOW_TEST_DATABASE === e.database;
const pg = eReady ? await import("pg") : null;
async function allBackendGuard(pool) {
  // No exemptions or termination. DDL still requires ALL other E backends gone.
  let row;
  for(let i=0;i<100;i++){
    row=(await pool.query("SELECT current_database() name,(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) peers")).rows[0];
    if(row.peers===0)break;await new Promise(resolve=>setTimeout(resolve,25));
  }
  return row;
}
function createFixturePool(config) {
  assert.equal(eReady, true); assert.equal(config.host, e.host); assert.equal(config.database, e.database);
  const pool = new pg.Pool(config), pids = new Set();
  pool.on('connect', client => pids.add(client.processID));
  const end = pool.end.bind(pool);
  pool.end = async () => {
    await end();
    // pool.end can finish before a discarded client's server backend exits.
    // Observe only this pool's PIDs; never make a new E peer or kill a session.
    const probe = new pg.Client({ host: e.host, port: Number(e.port), database: 'postgres', connectionTimeoutMillis: 5000, statement_timeout: 1000 });
    try {
      await probe.connect(); const deadline = performance.now() + 5000;
      for (;;) {
        const { rows } = await probe.query('SELECT count(*)::int n FROM pg_stat_activity WHERE datname=$1 AND pid=ANY($2::int[])', [e.database, [...pids]]);
        if (rows[0].n === 0) break;
        assert.ok(performance.now() < deadline, 'fixture-owned backend drain timeout');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    } finally { await probe.end(); }
  };
  return pool;
}
async function openFixture(t,applicationName){
 if(process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined)return createOwnedSupplementFixture({registerCleanup:cleanup=>t.after(cleanup)});
 assert.equal(eReady,true,"supplement tests require explicit owned QA or the exact E environment");
 const config={host:e.host,port:Number(e.port),database:e.database,...(applicationName?{application_name:applicationName}:{})};
 const pool=createFixturePool(config);let closing;const close=()=>closing??=pool.end();
 try{t.after(close);}catch(error){await close();throw error;}
 return{pool,name:e.database,close,createPool:options=>createFixturePool({...config,...options}),reset:()=>pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public")};
}
const pgNow = () => new Date("2026-09-08T04:00:00.000Z");
const pgWindow = { start: "202609080000", end: "202609080100" };
const tenderPage = () => new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { pageNo: 1, numOfRows: 1, totalCount: 1, items: { item: [{ bidNtceNo: "SUP-1", bidNtceOrd: "1", bidNtceNm: "공사", ntceInsttNm: "기관", bidNtceDt: "202609080900" }] } } } }));
const policy = { version: 1, day: "2026-09-08", enabled: true, services: { tender: { limit: 20, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } };
const waitForOwnedSessions = async (pool) => {
  const deadline = Date.now() + 5000;
  for (;;) {
    const peers = await pool.query("SELECT count(*)::int count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND application_name LIKE 'b2a2-t%' ");
    if (peers.rows[0].count === 0) return;
    if (Date.now() >= deadline) throw new Error("owned session drain timeout");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("normalizer retains exactly the allowlist, canonicalizes order, and hashes stable snapshots", () => {
  const rows = normalizeSupplementRows({ kind: "regions", target, serviceKey: "secret", items: [region({ ignored: "secret", lmtSno: "2" }), region({ lmtSno: "1" })] });
  assert.deepEqual(Object.keys(rows[0]), ["bidNtceNo", "bidNtceOrd", "bsnsDivNm", "rgstDt", "lmtSno", "prtcptPsblRgnNm"]);
  const first = buildSupplementSnapshot({ kind: "regions", target, items: rows });
  const second = buildSupplementSnapshot({ kind: "regions", target: { ...target, noticeOrd: "001" }, items: [...rows].reverse() });
  assert.equal(first.id, "df1fa683c297769fc4a16c2097c393f294464071dd3752bfdb0320979db97640"); assert.equal(first.id, second.id);
  assert.deepEqual(first.payload, { schemaVersion: 1, kind: "regions", tenderId: "a".repeat(64), revisionId: "b".repeat(64), noticeNo: "R26BK-1", noticeOrd: "001", businessType: "construction", items: [rows[1], rows[0]], quality: "RESTRICTIONS_PRESENT" });
  assert.equal(buildSupplementSnapshot({ kind: "licenses", target, items: [] }).payload.quality, "EMPTY_UNVERIFIED");
});

test("normalizer rejects identity, required type, PII, secret, mismatch, and snapshot extras", () => {
  for (const item of [region({ lmtSno: "" }), region({ bidNtceOrd: "1" }), region({ prtcptPsblRgnNm: "person@example.test" }), region({ prtcptPsblRgnNm: "02-123-4567" }), region({ prtcptPsblRgnNm: "key%2Bvalue" }), region({ prtcptPsblRgnNm: "x".repeat(201) }), region({ bidNtceNo: "OTHER" }), region({ bsnsDivNm: "용역" }), region({ rgstDt: "2026-02-30 09:00:00" })]) assert.throws(() => normalizeSupplementRows({ kind: "regions", target, serviceKey: "key+value", items: [item] }), { code: "NORMALIZATION_FAILED" });
  assert.throws(() => normalizeSupplementRows({ kind: "licenses", target, items: [license({ permsnIndstrytyList: "010-1234-5678" })] }), { code: "NORMALIZATION_FAILED" });
  assert.throws(() => normalizeSupplementRows({ kind: "regions", target, items: [region(), region()] }), { code: "NORMALIZATION_FAILED" });
  assert.throws(() => buildSupplementSnapshot({ kind: "regions", target, items: [{ ...region(), extra: "x" }] }), { code: "NORMALIZATION_FAILED" });
  assert.throws(() => normalizeSupplementRows({ kind: "regions", target: { ...target, tenderId: { toString: () => "a".repeat(64) } }, items: [] }), { code: "NORMALIZATION_FAILED" });
  const internalHash = `${"a".repeat(24)}01012345678${"b".repeat(29)}`;
  assert.equal(normalizeSupplementRows({ kind: "regions", target: { ...target, tenderId: internalHash }, items: [region()] }).length, 1);
});

test("snapshot accepts reordered semantic rows while preserving null optional fields and bounds", () => {
  const row = region(); const reordered = Object.fromEntries(Object.entries(row).reverse());
  assert.equal(buildSupplementSnapshot({ kind: "regions", target, items: [reordered] }).id, "d44aae0070b83e8ee5b9efdf86232caf5fdfbc06281b089a7f1384d31d47fb72");
  const normalized = normalizeSupplementRows({ kind: "licenses", target, items: [license({ permsnIndstrytyList: " ", indstrytyMfrcFldList: "x".repeat(4000) })] });
  assert.equal(normalized[0].permsnIndstrytyList, null); assert.equal(normalized[0].indstrytyMfrcFldList.length, 4000);
  assert.throws(() => normalizeSupplementRows({ kind: "licenses", target, items: [license({ indstrytyMfrcFldList: "x".repeat(4001) })] }), { code: "NORMALIZATION_FAILED" });
});

test("client uses only official HTTPS request details and normalized streamed response", async () => {
  let seen; let reserved = 0;
  const result = await request({ fetchImpl: async (url, init) => { seen = new URL(url); assert.equal(init.redirect, "error"); return stream(JSON.stringify({ response: { header: { resultCode: "00" }, body: { pageNo: 1, numOfRows: 1, totalCount: 1, items: { item: [region()] } } } })); }, beforeRequest: async () => { reserved += 1; } });
  assert.equal(seen.origin, "https://apis.data.go.kr"); assert.equal(seen.pathname, "/1230000/ad/BidPublicInfoService/getBidPblancListInfoPrtcptPsblRgn");
  assert.equal(seen.searchParams.get("serviceKey"), "a+/="); assert.equal(seen.searchParams.get("inqryDiv"), "2"); assert.equal(reserved, 1); assert.equal(result.items[0].bidNtceOrd, "001");
});

test("client rejects echoed transmitted keys after whitespace normalization", async () => {
  for (const serviceKey of ["  plain-secret  ", "  encoded%2Bsecret  "]) {
    let transmitted;
    const accepted = await fetchSupplementPage({
      kind: "regions",
      target,
      serviceKey,
      pageNo: 1,
      rows: 1,
      budget: createRequestBudget(1),
      beforeRequest: async () => {},
      fetchImpl: async (url) => {
        transmitted = url.searchParams.get("serviceKey");
        return response([region()], 1, 1, 1);
      }
    });
    assert.equal(accepted.items.length, 1);
    await assert.rejects(fetchSupplementPage({
      kind: "regions",
      target,
      serviceKey,
      pageNo: 1,
      rows: 1,
      budget: createRequestBudget(1),
      beforeRequest: async () => {},
      fetchImpl: async () => response([region({ prtcptPsblRgnNm: transmitted })], 1, 1, 1)
    }), { code: "NORMALIZATION_FAILED" });
  }
});

test("collector rejects malformed pool and tender IDs before I/O", async () => {
  let connects = 0;
  let queries = 0;
  let fetches = 0;
  const pool = {
    connect: async () => {
      connects += 1;
      return { query: async () => { queries += 1; } };
    }
  };
  const input = {
    pool,
    tenderId: "a".repeat(64),
    kind: "regions",
    serviceKey: "synthetic",
    fetchImpl: async () => { fetches += 1; }
  };
  for (const invalid of [{ ...input, pool: {} }, { ...input, tenderId: "x" }, { ...input, tenderId: "A".repeat(64) }]) {
    assert.deepEqual(await syncTenderSupplement(invalid), {
      status: "FAILED",
      code: "INVALID_INPUT",
      runId: null,
      requests: 0,
      received: 0,
      snapshotId: null,
      quality: null
    });
  }
  assert.deepEqual([connects, queries, fetches], [0, 0, 0]);
  const missing = await syncTenderSupplement({ ...input, pool: {}, tenderId: "x", serviceKey: " " });
  assert.deepEqual([missing.status, missing.code, connects, queries, fetches], ["FAILED", "KEY_MISSING", 0, 0, 0]);
});

test("client validates before request and keeps budget and paging failures closed", async () => {
  let calls = 0;
  for (const options of [{ kind: "unknown" }, { target: { ...target, noticeNo: "bad space" } }, { beforeRequest: undefined }, { budget: createRequestBudget(1), pageNo: 0 }]) await assert.rejects(request({ ...options, fetchImpl: async () => { calls += 1; } }), (error) => error.code === "INVALID_INPUT");
  assert.equal(calls, 0);
  await assert.rejects(request({ budget: createRequestBudget(1), fetchImpl: async () => response([region()], 2, 1, 1) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ fetchImpl: async () => response([], 1, 1, 1) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ fetchImpl: async () => response([region(), region({ lmtSno: "2" })], 1, 1, 2) }), { code: "MALFORMED_RESPONSE" });
  const exhausted = createRequestBudget(1); exhausted.consume();
  await assert.rejects(request({ budget: exhausted, fetchImpl: async () => response([region()]) }), { code: "REQUEST_BUDGET_EXCEEDED" });
});

test("client requires scalar result codes and scalar page counters while accepting valid digit strings", async () => {
  const envelope = (header, body) => new Response(JSON.stringify({ response: { header, body } }));
  const body = { pageNo: 1, numOfRows: 1, totalCount: 1, items: { item: [region()] } };
  for (const [header, changed] of [[{ resultCode: [0] }, body], [[], body], [{ resultCode: "00" }, { ...body, pageNo: true }], [{ resultCode: "00" }, { ...body, numOfRows: [1] }]]) await assert.rejects(request({ fetchImpl: async () => envelope(header, changed) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ fetchImpl: async () => envelope({ resultCode: true }, body) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ fetchImpl: async () => envelope({ resultCode: 20 }, body) }), { code: "PORTAL_ERROR" });
  for (const totalCount of ["9007199254740993", "9".repeat(400)]) await assert.rejects(request({ fetchImpl: async () => envelope({ resultCode: "00" }, { ...body, totalCount }) }), { code: "MALFORMED_RESPONSE" });
  const page = await request({ fetchImpl: async () => response([region()], "1", "1", "1") });
  assert.equal(page.totalCount, 1);
});

test("client closes HTTP portal redirect body and timeout failures without leaking values", async () => {
  await assert.rejects(request({ fetchImpl: async () => new Response("private", { status: 500 }) }), { code: "HTTP_ERROR" });
  await assert.rejects(request({ fetchImpl: async () => new Response(JSON.stringify({ response: { header: { resultCode: "20" } } })) }), { code: "PORTAL_ERROR" });
  await assert.rejects(request({ fetchImpl: async () => ({ ok: true, body: new ReadableStream({ pull() {} }) }), timeoutMs: 1 }), { code: "TIMEOUT" });
  await assert.rejects(request({ fetchImpl: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); controller.close(); } })) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ beforeRequest: async () => { throw new Error("private"); } }), (error) => error.code === "DB_UNAVAILABLE" && error.message === "DB_UNAVAILABLE");
  await assert.rejects(request({ beforeRequest: async () => { const error = new Error("private"); error.code = "POLICY_EXPIRED"; throw error; } }), (error) => error.code === "POLICY_EXPIRED" && error.message === "POLICY_EXPIRED");
  await assert.rejects(request({ fetchImpl: async () => { const error = new Error("synthetic-private-message"); error.code = "TIMEOUT"; throw error; } }), (error) => error.code === "TIMEOUT" && error.message === "TIMEOUT");
  const leakingBudget = { limit: 1, used: 0, consume() { const error = new Error("synthetic-private-message"); error.code = "PAUSED"; throw error; } };
  await assert.rejects(request({ budget: leakingBudget }), (error) => error.code === "PAUSED" && error.message === "PAUSED");
});

test("deadline settles despite nonterminating stream cleanup and does not require an outer test timeout", async () => {
  let cancelled = 0;
  const stuck = new ReadableStream({ pull() {}, cancel() { cancelled += 1; return new Promise(() => {}); } });
  const settled = await Promise.race([request({ fetchImpl: async () => new Response(stuck), timeoutMs: 1 }).then(() => "resolved", (error) => error.code), new Promise((resolve) => setTimeout(() => resolve("outer-timeout"), 80))]);
  assert.equal(settled, "TIMEOUT"); assert.equal(cancelled, 1);
  const rejectedCancel = new ReadableStream({ pull() {}, cancel() { return Promise.reject(new Error("private-cancel")); } });
  await assert.rejects(request({ fetchImpl: async () => new Response(rejectedCancel), timeoutMs: 1 }), { code: "TIMEOUT" });
  const oversized = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel() { return new Promise(() => {}); } });
  await assert.rejects(request({ fetchImpl: async () => new Response(oversized) }), { code: "MALFORMED_RESPONSE" });
  await assert.rejects(request({ fetchImpl: async () => ({ ok: true, body: null }) }), { code: "MALFORMED_RESPONSE" });
});

test("legacy six-operation canonical outputs remain preserved", () => {
  const base = { bidNtceNo: "LEGACY-1", bidNtceOrd: "1", bidNtceNm: "공고", ntceInsttNm: "기관", bidNtceDt: "202609080900" };
  const expected = { "tender-service": ["0321c61eaca6768eac7fa5ebf44b3a2c4f87d28c7d6c31ad5397fdf9076047b0", "c2c02efc669229f7eb2f6273dac468d6bbb7dbd656bd0121e3f910f019f8bcca"], "tender-goods": ["0232cf64048145bd1900783ba48b75ac5cd4461e20b9e29e04a849bdf60407e5", "c2c02efc669229f7eb2f6273dac468d6bbb7dbd656bd0121e3f910f019f8bcca"], "tender-construction": ["e7bc67e045f8c4601b4d37be386ea0ba676016a4a0eba8fdc6172969c83c72d3", "c2c02efc669229f7eb2f6273dac468d6bbb7dbd656bd0121e3f910f019f8bcca"], "tender-foreign": ["00103ff643268de220d61db2bc221155cd41e19bea96f28348f62640e6e4863e", "c2c02efc669229f7eb2f6273dac468d6bbb7dbd656bd0121e3f910f019f8bcca"], "award-service": ["a859f4b36811a5b3f1a4f145950e964ed4f63ca7ed144186d2d25fbce4594732", "c2c02efc669229f7eb2f6273dac468d6bbb7dbd656bd0121e3f910f019f8bcca"], "contract-service": ["40a8cef18817512e9d76d67062093d4360405dac8da0d2996d17032dc93b83bd", "ce2caa644f8a7e94df5fd4eeb997404ccdcf836778dc3fc69a11203465984018"] };
  for (const operationId of Object.keys(expected)) {
    const raw = sanitizeLiveItem(operationId === "contract-service" ? { ...base, untyCntrctNo: "C-1", cntrctNm: "계약" } : base, { serviceKey: "legacy" });
    const item = normalizeLiveItem(raw, { operationId, fetchedAt: "2026-09-08T00:00:00.000Z" });
    assert.equal(item.operationId, operationId); assert.equal(item.raw, raw); assert.deepEqual([item.id, item.payloadHash], expected[operationId]);
  }
});

test("T2 real E regions collect A to A to B to A with deduped snapshots and sequence reader", async t => {
  const fixture=await openFixture(t);const pool=fixture.pool;
  try {
    assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
    await fixture.reset();
    await createPostgresLiveRepository({ pool }).migrate();
    const imported = await syncPostgres({ pool, operationId: "tender-construction", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => tenderPage() });
    assert.equal(imported.status, "SUCCEEDED");
    await setSchedulerPolicy({ pool, policy, now: pgNow });
    const state = await createPostgresLiveRepository({ pool }).readState(); const record = Object.values(state.current.tenders)[0]; const revision = state.revisions.find((row) => row.entityId === record.id && row.disposition === "CURRENT");
    const collect = (name) => syncTenderSupplement({ pool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 2, now: pgNow, fetchImpl: async (url) => response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: name, lmtSno: url.searchParams.get("pageNo") })], Number(url.searchParams.get("pageNo")), 1, 2) });
    const first = await collect("A"); const second = await collect("A"); const third = await collect("B"); const fourth = await collect("A");
    for (const result of [first, second, third, fourth]) assert.deepEqual([result.status, result.code, result.requests, result.received], ["SUCCEEDED", null, 2, 2]);
    assert.equal(first.snapshotId, second.snapshotId); assert.notEqual(first.snapshotId, third.snapshotId); assert.equal(first.snapshotId, fourth.snapshotId);
    assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot")).rows[0].count, 2); assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_run")).rows[0].count, 4);
    const client = await pool.connect(); const read = await readTenderSupplements(client, { tenderId: record.id, revisionId: revision.id, noticeNo: record.noticeNo, noticeOrd: revision.noticeOrd, businessType: record.businessType }); client.release();
    assert.equal(read.regions.lastAttempt.sequence, "4"); assert.equal(read.regions.snapshot.items[0].prtcptPsblRgnNm, "A"); assert.ok(read.regions.observedAt);
  } finally { await fixture.close(); }
});

test("T2 real E failures preserve prior snapshot, quota, and atomic publish", async t => {
  const fixture=await openFixture(t);const pool=fixture.pool;
  try {
    assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
    await fixture.reset(); await createPostgresLiveRepository({ pool }).migrate();
    let tick = 0; const now = () => new Date(+pgNow() + tick++ * 1000);
    const imported = await syncPostgres({ pool, operationId: "tender-construction", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now, retryDelayMs: 0, fetchImpl: async () => tenderPage() }); assert.equal(imported.status, "SUCCEEDED");
    await setSchedulerPolicy({ pool, policy, now });
    const state = await createPostgresLiveRepository({ pool }).readState(); const record = Object.values(state.current.tenders)[0];
    const target = { tenderId: record.id, revisionId: state.revisions.find((row) => row.entityId === record.id && row.disposition === "CURRENT").id, noticeNo: record.noticeNo, noticeOrd: record.noticeOrd, businessType: record.businessType };
    const read = async () => { const client = await pool.connect(); try { return await readTenderSupplements(client, target); } finally { client.release(); } };
    const collect = (fetchImpl, maxRequests = 2, source = pool) => syncTenderSupplement({ pool: source, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests, now, fetchImpl });
    const goodPage = (name, pageNo) => response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: name, lmtSno: String(pageNo) })], pageNo, 1, 2);
    const good = await collect(async (url) => goodPage("GOOD", Number(url.searchParams.get("pageNo")))); assert.equal(good.status, "SUCCEEDED");
    const before = (await pool.query("SELECT id,payload,created_at FROM tender_supplement_snapshot ORDER BY id")).rows; const observed = (await pool.query("SELECT completed_at FROM tender_supplement_run WHERE id=$1", [good.runId])).rows[0].completed_at.toISOString();
    const usageBefore = (await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used;
    const failures = [
      async (url) => Number(url.searchParams.get("pageNo")) === 1 ? goodPage("HTTP", 1) : new Response("x", { status: 500 }),
      async (url) => Number(url.searchParams.get("pageNo")) === 1 ? goodPage("TOTAL", 1) : response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: "TOTAL", lmtSno: "2" })], 2, 1, 3),
      async (url) => { const pageNo = Number(url.searchParams.get("pageNo")); return response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: "DUP", lmtSno: "1" })], pageNo, 1, 2); },
    ];
    for (const [fetchImpl, code] of failures.map((value, index) => [value, index === 0 ? "HTTP_ERROR" : "PAGINATION_INCONSISTENT"])) { let calls = 0; const failed = await collect(async (url) => { calls += 1; return fetchImpl(url); }); assert.deepEqual([failed.status, failed.code, failed.requests, calls], ["FAILED", code, 2, 2]); const result = await read(); assert.deepEqual([result.regions.status, result.regions.lastAttempt.id, result.regions.lastAttempt.code, result.regions.observedAt, result.regions.snapshot], ["FAILED", failed.runId, code, observed, before[0].payload]); }
    let limitCalls = 0; const limited = await collect(async (url) => { limitCalls += 1; return goodPage("LIMIT", Number(url.searchParams.get("pageNo"))); }, 1); assert.deepEqual([limited.status, limited.code, limited.requests, limitCalls], ["FAILED", "REQUEST_BUDGET_EXCEEDED", 1, 1]);
    const limitedRead = await read(); assert.deepEqual([limitedRead.regions.status, limitedRead.regions.lastAttempt.id, limitedRead.regions.snapshot], ["FAILED", limited.runId, before[0].payload]);
    assert.deepEqual((await pool.query("SELECT id,payload,created_at FROM tender_supplement_snapshot ORDER BY id")).rows, before);
    const runs = await pool.query("SELECT status,requests FROM tender_supplement_run ORDER BY sequence"); assert.deepEqual(runs.rows.slice(1).map((row) => [row.status, row.requests]), [["FAILED",2],["FAILED",2],["FAILED",2],["FAILED",1]]);
    assert.equal((await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, usageBefore + 7);
    const stableSnapshotCount = (await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot")).rows[0].count;
    const usageStable = (await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used;
    const connect = pool.connect.bind(pool); const faultPool = { connect: async () => { const client = await connect(); const query = client.query.bind(client); client.query = async (...args) => { const result = await query(...args); if (/UPDATE tender_supplement_run SET status='SUCCEEDED'/.test(String(args[0]))) throw new Error("publish fault"); return result; }; const release = client.release.bind(client); client.release = (...args) => { client.query = query; return release(...args); }; return client; } };
    const atomicRows = normalizeSupplementRows({ kind: "regions", target, items: [region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: "ATOMIC", lmtSno: "1" }), region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", prtcptPsblRgnNm: "ATOMIC", lmtSno: "2" })] });
    const atomicId = buildSupplementSnapshot({ kind: "regions", target, items: atomicRows }).id;
    const atomic = await collect(async (url) => goodPage("ATOMIC", Number(url.searchParams.get("pageNo"))), 2, faultPool); assert.equal(atomic.status, "FAILED");
    assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot WHERE id=$1", [atomicId])).rows[0].count, 0);
    assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot")).rows[0].count, stableSnapshotCount);
    assert.equal((await pool.query("SELECT status FROM tender_supplement_run WHERE id=$1", [atomic.runId])).rows[0].status, "FAILED");
    assert.equal(atomic.requests, 2); assert.equal((await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, usageStable + 2);
    assert.equal((await pool.query("SELECT completed_at FROM tender_supplement_run WHERE id=$1", [good.runId])).rows[0].completed_at.toISOString(), observed);
    const atomicRead = await read(); assert.deepEqual([atomicRead.regions.status, atomicRead.regions.lastAttempt.id, atomicRead.regions.snapshot, atomicRead.regions.observedAt], ["FAILED", atomic.runId, before[0].payload, observed]);
    const zero = await collect(async () => response([], 1, 1, 0)); assert.deepEqual([zero.status, zero.quality], ["SUCCEEDED", "EMPTY_UNVERIFIED"]); const zeroRead = await read(); assert.deepEqual([zeroRead.regions.status, zeroRead.regions.snapshot.quality, zeroRead.regions.snapshot.items.length], ["EMPTY_UNVERIFIED", "EMPTY_UNVERIFIED", 0]);
  } finally { await fixture.close(); }
});

test("T3 real E collector policy, quota, pause, concurrency, and advisory lock remain fail-closed", async t => {
  const fixture=await openFixture(t);const pool=fixture.pool;
  const guard = async () => assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
  try {
    await guard(); await fixture.reset(); await createPostgresLiveRepository({ pool }).migrate();
    const imported = await syncPostgres({ pool, operationId: "tender-construction", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => tenderPage() }); assert.equal(imported.status, "SUCCEEDED");
    const record = Object.values((await createPostgresLiveRepository({ pool }).readState()).current.tenders)[0];
    const collect = (extra = {}) => { let calls = 0; const result = syncTenderSupplement({ pool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 2, now: pgNow, fetchImpl: async (url) => { calls += 1; const pageNo = Number(url.searchParams.get("pageNo")); return response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", lmtSno: String(pageNo) })], pageNo, 1, 2); }, ...extra }); return { result, calls: () => calls }; };
    const used = async () => (await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-08'")).rows[0].used;
    for (const [configure, now, code] of [
      [async () => {}, pgNow, "POLICY_MISSING"],
      [async () => setSchedulerPolicy({ pool, policy, now: pgNow }), () => new Date("2026-09-09T04:00:00.000Z"), "POLICY_EXPIRED"],
      [async () => setSchedulerPolicy({ pool, policy: { ...policy, enabled: false }, now: pgNow }), pgNow, "PAUSED"],
    ]) { await configure(); const before = await used(); const attempt = collect({ now }); const result = await attempt.result; assert.deepEqual([result.status, result.code, result.requests, attempt.calls(), await used()], ["FAILED", code, 0, 0, before]); }
    await setSchedulerPolicy({ pool, policy, now: pgNow }); await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='PERMANENT_UPSTREAM' WHERE operation_id='tender-service'");
    const pausedUsed = await used(); const paused = collect(); const pausedResult = await paused.result; assert.deepEqual([pausedResult.status, pausedResult.code, pausedResult.requests, paused.calls(), await used()], ["FAILED", "PAUSED", 0, 0, pausedUsed]); assert.match((await pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-service'")).rows[0].paused_reason, /^(PERMANENT_UPSTREAM|DENSE_WINDOW)$/);
    await pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id='tender-service'");
    await setSchedulerPolicy({ pool, policy: { ...policy, services: { ...policy.services, tender: { limit: 2, externalUsed: 0 } } }, now: pgNow });
    const domesticPool = fixture.createPool({ max: 1 }); const supplementPool = fixture.createPool({ max: 1 }); let domesticCalls = 0; let supplementCalls = 0;
    try {
      const [domesticPid, supplementPid] = await Promise.all([domesticPool.query("SELECT pg_backend_pid()::int pid"), supplementPool.query("SELECT pg_backend_pid()::int pid")]); assert.notEqual(domesticPid.rows[0].pid, supplementPid.rows[0].pid);
      const domestic = syncPostgres({ pool: domesticPool, operationId: "tender-goods", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => { domesticCalls += 1; return tenderPage(); } });
      const supplement = syncTenderSupplement({ pool: supplementPool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 1, now: pgNow, fetchImpl: async () => { supplementCalls += 1; return response([], 1, 1, 0); } });
      const [domesticResult, supplementResult] = await Promise.all([domestic, supplement]); assert.equal([domesticResult, supplementResult].filter((result) => result.status === "SUCCEEDED").length, 1); assert.equal(domesticCalls + supplementCalls, 1);
      assert.equal((await domesticPool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-08'")).rows[0].used, 2);
    } finally { await Promise.all([domesticPool.end(), supplementPool.end()]); }
    await setSchedulerPolicy({ pool, policy, now: pgNow }); await pool.query("UPDATE ingestion_daily_usage SET used=budget_limit WHERE service='tender' AND day='2026-09-08'"); const exhaustedUsed = await used(); const exhausted = collect(); const exhaustedResult = await exhausted.result; assert.deepEqual([exhaustedResult.status, exhaustedResult.code, exhaustedResult.requests, exhausted.calls(), await used()], ["FAILED", "DAILY_BUDGET_EXCEEDED", 0, 0, exhaustedUsed]);
    const tomorrow = () => new Date("2026-09-09T04:00:00.000Z"); const tomorrowPolicy = { ...policy, day: "2026-09-09" }; await setSchedulerPolicy({ pool, policy: tomorrowPolicy, now: tomorrow });
    let pages = 0; const pauseBetweenPages = await syncTenderSupplement({ pool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 2, now: tomorrow, fetchImpl: async (url) => { pages += 1; if (pages === 1) await pool.query("UPDATE ingestion_scheduler_policy SET enabled=false WHERE singleton=true"); const pageNo = Number(url.searchParams.get("pageNo")); return response([region({ bidNtceNo: "SUP-1", bsnsDivNm: "공사", lmtSno: String(pageNo) })], pageNo, 1, 2); } }); assert.deepEqual([pauseBetweenPages.status, pauseBetweenPages.code, pauseBetweenPages.requests, pages, (await pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-09'")).rows[0].used], ["FAILED", "PAUSED", 1, 1, 1]);
    await setSchedulerPolicy({ pool, policy: tomorrowPolicy, now: tomorrow });
    const holderPool = fixture.createPool({ max: 1 }); const runnerPool = fixture.createPool({ max: 1 }); const holder = await holderPool.connect();
    try {
      const before = await runnerPool.query("SELECT count(*)::int runs,(SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-09')::int used FROM tender_supplement_run"); let calls = 0; await holder.query("SELECT pg_advisory_lock(73103300)");
      const busy = await syncTenderSupplement({ pool: runnerPool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", now: tomorrow, fetchImpl: async () => { calls += 1; return response([], 1, 1, 0); } }); assert.deepEqual([busy.status, busy.code, busy.requests, calls], ["FAILED", "SYNC_BUSY", 0, 0]); assert.deepEqual((await runnerPool.query("SELECT count(*)::int runs,(SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-09')::int used FROM tender_supplement_run")).rows, before.rows);
      await holder.query("SELECT pg_advisory_unlock(73103300)"); const released = await syncTenderSupplement({ pool: runnerPool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", now: tomorrow, fetchImpl: async () => response([], 1, 100, 0) }); assert.deepEqual([released.status, released.code], ["SUCCEEDED", null]);
    } finally { try { await holder.query("SELECT pg_advisory_unlock(73103300)"); } finally { holder.release(); await Promise.all([holderPool.end(), runnerPool.end()]); } }
  } finally { await fixture.close(); }
});

test("T4 real E rejects a stale revision, recovers orphan runs, and releases broken locks", async t => {
  const fixture=await openFixture(t,"b2a2-t4-main");const pool=fixture.pool;
  const guard = async () => assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
  const livePage = (title, changed = "202609080900") => response([{ bidNtceNo: "SUP-1", bidNtceOrd: "1", bidNtceNm: title, ntceInsttNm: "기관", bidNtceDt: changed, chgDt: changed }], 1, 1, 1);
  try {
    await guard(); await fixture.reset(); await createPostgresLiveRepository({ pool }).migrate();
    assert.equal((await syncPostgres({ pool, operationId: "tender-construction", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => livePage("before") })).status, "SUCCEEDED"); await setSchedulerPolicy({ pool, policy, now: pgNow });
    const before = Object.values((await createPostgresLiveRepository({ pool }).readState()).current.tenders)[0]; const oldRevision = (await pool.query("SELECT current_revision_id FROM tender WHERE id=$1", [before.id])).rows[0].current_revision_id;
    const collect = (extra = {}) => syncTenderSupplement({ pool, tenderId: before.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 1, now: pgNow, fetchImpl: async () => response([region({ bidNtceNo: "SUP-1", bidNtceOrd: "001", lmtSno: "1" })], 1, 1, 1), ...extra });
    assert.equal((await collect()).status, "SUCCEEDED"); await pool.query("INSERT INTO organization(id,slug,name) VALUES('11111111-1111-4111-8111-111111111111','t4','T4'); INSERT INTO workflow_member VALUES('11111111-1111-4111-8111-111111111111','66666666-6666-4666-8666-666666666666','Viewer',true)");
    let entered; const enteredFetch = new Promise((resolve) => { entered = resolve; }); let release; const fetchGate = new Promise((resolve) => { release = resolve; }); let racing; let stale; let current;
    try {
      racing = collect({ fetchImpl: async () => { entered(); await fetchGate; return response([region({ bidNtceNo: "SUP-1", bidNtceOrd: "001", lmtSno: "2" })], 1, 1, 1); } }); let timer; await Promise.race([enteredFetch, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("fetch gate timeout")), 1000); })]).finally(() => clearTimeout(timer));
      const revisionPool = fixture.createPool({ max: 1, application_name: "b2a2-t4-revision" }); try { assert.equal((await syncPostgres({ pool: revisionPool, operationId: "tender-construction", serviceKey: "synthetic", window: { start: "202609080101", end: "202609080200" }, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => livePage("after", "202609081000") })).status, "SUCCEEDED"); } finally { await revisionPool.end(); }
      current = (await pool.query("SELECT current_revision_id FROM tender WHERE id=$1", [before.id])).rows[0].current_revision_id; assert.notEqual(current, oldRevision);
    } finally { release?.(); if (racing) stale = await racing; }
    assert.deepEqual([stale.status, stale.code], ["FAILED", "STALE_REVISION"]); assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot")).rows[0].count, 1); assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot WHERE revision_id=$1", [current])).rows[0].count, 0);
    const workspace = createPostgresWorkspaceRepository({ pool }); const visible = await workspace.get({ principal: { organizationId: "11111111-1111-4111-8111-111111111111", actorId: "66666666-6666-4666-8666-666666666666" }, tenderId: before.id }); assert.deepEqual([visible.tender.source.revisionId, visible.tender.supplements.regions.status, visible.tender.supplements.regions.snapshot], [current, "NOT_COLLECTED", null]);
    const orphan = "11111111-1111-4111-8111-111111111112"; await pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at) VALUES($1,$2,$3,'licenses','RUNNING',$4)", [orphan, before.id, current, pgNow().toISOString()]);
    const empty = (source = pool, fetchImpl = async () => response([], 1, 1, 0)) => syncTenderSupplement({ pool: source, tenderId: before.id, kind: "licenses", serviceKey: "synthetic", rows: 1, maxRequests: 1, now: pgNow, fetchImpl }); const recovered = await empty(); const equalClock = await empty(); assert.deepEqual([recovered.status, equalClock.status], ["SUCCEEDED", "SUCCEEDED"]);
    const runs = await pool.query("SELECT id,status,code,sequence::text sequence FROM tender_supplement_run WHERE kind='licenses' ORDER BY sequence"); assert.deepEqual(runs.rows[0], { id: orphan, status: "INTERRUPTED", code: "RUN_INTERRUPTED", sequence: runs.rows[0].sequence }); assert.ok(BigInt(runs.rows[1].sequence) < BigInt(runs.rows[2].sequence)); const reader = await pool.connect(); try { assert.equal((await readTenderSupplements(reader, { tenderId: before.id, revisionId: current, noticeNo: before.noticeNo, noticeOrd: "1", businessType: "construction" })).licenses.lastAttempt.id, equalClock.runId); } finally { reader.release(); }
    const brokenPool = fixture.createPool({ max: 1, application_name: "b2a2-t4-broken" }); const killerPool = fixture.createPool({ max: 1, application_name: "b2a2-t4-killer" }); let workerPid,workerIdentity;
    try {
      let terminated; const connect = brokenPool.connect.bind(brokenPool); const broken = await empty({ connect: async () => { const client = await connect(); workerIdentity=(await client.query("SELECT pg_backend_pid()::int pid,current_database() name,backend_start::text started FROM pg_stat_activity WHERE pid=pg_backend_pid()")).rows[0];assert.equal(workerIdentity.name,fixture.name);workerPid=workerIdentity.pid; return client; } }, async () => { const killed=await killerPool.query("SELECT pg_terminate_backend(pid) terminated FROM pg_stat_activity WHERE pid=$1 AND datname=$2 AND backend_start::text=$3 AND usename=current_user AND backend_type=\'client backend\'",[workerPid,fixture.name,workerIdentity.started]);assert.equal(killed.rowCount,1);terminated=killed.rows[0].terminated; return response([], 1, 1, 0); }); assert.equal(terminated, true); assert.deepEqual([broken.status, broken.code], ["FAILED", "DB_UNAVAILABLE"]);
      const replacementPid = (await brokenPool.query("SELECT pg_backend_pid()::int pid")).rows[0].pid; assert.notEqual(replacementPid, workerPid); assert.equal((await empty(brokenPool)).status, "SUCCEEDED");
      const interrupted = await pool.query("SELECT status,code FROM tender_supplement_run WHERE id=$1", [broken.runId]);
      assert.equal(interrupted.rowCount, 1);
      assert.deepEqual(interrupted.rows[0], { status: "INTERRUPTED", code: "RUN_INTERRUPTED" });
    } finally { await Promise.all([brokenPool.end(), killerPool.end()]); }
  } finally { await fixture.close(); }
});

test("T5 real E workspace authorizes read-only supplements and rejects tampered query rows", async t => {
  const fixture=await openFixture(t,"b2a2-t5-main");const pool=fixture.pool;
  const orgA = "11111111-1111-4111-8111-111111111111";
  const orgB = "22222222-2222-4222-8222-222222222222";
  const viewerA = "66666666-6666-4666-8666-666666666666";
  const viewerB = "33333333-3333-4333-8333-333333333333";
  const snapshot = async () => ({
    source: (await pool.query("SELECT id,operation_id,raw FROM source_record ORDER BY id")).rows,
    tender: (await pool.query("SELECT id,current_revision_id,record FROM tender ORDER BY id")).rows,
    revision: (await pool.query("SELECT id,entity_id,record FROM tender_revision ORDER BY id")).rows,
    snapshots: (await pool.query("SELECT id,tender_id,revision_id,kind,payload FROM tender_supplement_snapshot ORDER BY id")).rows,
    runs: (await pool.query("SELECT id,sequence::text sequence,status,code,requests FROM tender_supplement_run ORDER BY sequence")).rows,
    workflow: (await pool.query("SELECT organization_id,tender_id,version,state FROM workflow_record ORDER BY organization_id")).rows,
    quota: (await pool.query("SELECT service,day,used,budget_limit FROM ingestion_daily_usage ORDER BY service")).rows,
  });
  try {
    await waitForOwnedSessions(pool);
    assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
    await fixture.reset();
    await createPostgresLiveRepository({ pool }).migrate();
    const imported = await syncPostgres({ pool, operationId: "tender-construction", serviceKey: "synthetic", window: pgWindow, rows: 1, maxRequests: 1, dailyLimit: 20, now: pgNow, retryDelayMs: 0, fetchImpl: async () => tenderPage() });
    assert.equal(imported.status, "SUCCEEDED");
    await setSchedulerPolicy({ pool, policy, now: pgNow });
    const record = Object.values((await createPostgresLiveRepository({ pool }).readState()).current.tenders)[0];
    const collect = (kind, fetchImpl, now = pgNow) => syncTenderSupplement({ pool, tenderId: record.id, kind, serviceKey: "synthetic", rows: 1, maxRequests: 1, now, fetchImpl });
    assert.equal((await collect("regions", async () => response([region({ bidNtceNo: "SUP-1", bidNtceOrd: "001" })], 1, 1, 1))).status, "SUCCEEDED");
    assert.equal((await collect("licenses", async () => response([license({ bidNtceNo: "SUP-1", bidNtceOrd: "001", indstrytyMfrcFldList: "optional" })], 1, 1, 1))).status, "SUCCEEDED");
    const stateA = initialWorkflow();
    const stateB = { ...initialWorkflow(), favorite: true };
    await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'t5a','T5A'),($2,'t5b','T5B')", [orgA, orgB]);
    await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Viewer',true),($1,$3,'Viewer',false),($4,$5,'Viewer',true)", [orgA, viewerA, "88888888-8888-4888-8888-888888888888", orgB, viewerB]);
    await pool.query("INSERT INTO workflow_record(organization_id,tender_id,version,state,updated_at) VALUES($1,$2,1,$3,$4),($5,$2,1,$6,$4)", [orgA, record.id, stateA, pgNow().toISOString(), orgB, stateB]);
    const seen = [];
    const connect = pool.connect.bind(pool);
    const audited = { connect: async () => {
      const client = await connect();
      const query = client.query.bind(client);
      const release = client.release.bind(client);
      client.query = async (...args) => {
        const sql = String(args[0]);
        seen.push(sql);
        if (sql.includes("FROM tender t LEFT JOIN")) {
          assert.equal((await query("SHOW transaction_read_only")).rows[0].transaction_read_only, "on");
          assert.equal((await query("SHOW transaction_isolation")).rows[0].transaction_isolation, "repeatable read");
        }
        return query(...args);
      };
      client.release = (...args) => { client.query = query; client.release = release; return release(...args); };
      return client;
    } };
    const repo = createPostgresWorkspaceRepository({ pool: audited });
    const principalA = { organizationId: orgA, actorId: viewerA };
    const beforeReads = await snapshot();
    const gotA = await repo.get({ principal: principalA, tenderId: record.id });
    const listedA = await repo.list({ principal: principalA, afterId: null, limit: 10, favorite: null });
    const gotB = await repo.get({ principal: { organizationId: orgB, actorId: viewerB }, tenderId: record.id });
    assert.deepEqual([gotA.tender.supplements.regions.status, gotA.tender.supplements.licenses.status, gotA.tender.derived.eligibility, gotA.tender.derived.score, gotA.tender.supplements.licenses.snapshot.items[0].indstrytyMfrcFldList], ["READY", "READY", "UNKNOWN", null, "optional"]);
    assert.equal(gotA.tender.internal.favorite, false);
    assert.equal(gotB.tender.internal.favorite, true);
    assert.equal(Object.hasOwn(listedA.items[0], "supplements"), false);
    assert.deepEqual(await snapshot(), beforeReads);
    assert.equal(seen.filter((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql.trim())).length, 0);
    const failed = await collect("regions", async () => new Response("x", { status: 500 }), () => new Date("2026-09-08T04:01:00.000Z"));
    const afterFail = await repo.get({ principal: principalA, tenderId: record.id });
    assert.deepEqual([failed.code, afterFail.tender.supplements.regions.status, afterFail.tender.supplements.regions.lastAttempt.id, afterFail.tender.supplements.regions.snapshot, afterFail.tender.supplements.regions.observedAt], ["HTTP_ERROR", "FAILED", failed.runId, gotA.tender.supplements.regions.snapshot, gotA.tender.supplements.regions.observedAt]);
    for (const denied of [{ organizationId: orgB, actorId: viewerA }, { organizationId: orgA, actorId: "88888888-8888-4888-8888-888888888888" }, { organizationId: orgA, actorId: "99999999-9999-4999-8999-999999999999" }]) {
      for (const method of ["get", "list"]) {
        const supplementQueries = seen.filter((sql) => sql.includes("tender_supplement_run")).length;
        const input = method === "get" ? { principal: denied, tenderId: record.id } : { principal: denied, afterId: null, limit: 10, favorite: null };
        await assert.rejects(repo[method](input), { code: "NOT_FOUND" });
        assert.equal(seen.filter((sql) => sql.includes("tender_supplement_run")).length, supplementQueries);
      }
    }
    const tampered = (mutate) => createPostgresWorkspaceRepository({ pool: { connect: async () => {
      const client = await connect(); const query = client.query.bind(client); const release = client.release.bind(client);
      client.query = async (...args) => { const result = await query(...args); if (String(args[0]).includes("WITH latest")) { const rows = structuredClone(result.rows); mutate(rows); return { rows }; } return result; };
      client.release = (...args) => { client.query = query; client.release = release; return release(...args); }; return client;
    } } });
    for (const mutate of [
      (rows) => { rows.find((row) => row.kind === "licenses" && row.payload).snapshot_id = "f".repeat(64); },
      (rows) => { rows.find((row) => row.kind === "licenses" && row.payload).payload.noticeOrd = "002"; },
      (rows) => { rows.find((row) => row.kind === "licenses" && row.payload).payload.items[0].indstrytyMfrcFldList = "tampered"; },
    ]) await assert.rejects(tampered(mutate).get({ principal: principalA, tenderId: record.id }), { code: "STATE_INVALID" });
    const revision = (await pool.query("SELECT current_revision_id FROM tender WHERE id=$1", [record.id])).rows[0].current_revision_id;
    const target = { tenderId: record.id, revisionId: revision, noticeNo: record.noticeNo, noticeOrd: "1", businessType: record.businessType };
    for (const mutate of [(rows) => { rows[0].id = "bad"; }, (rows) => { rows[0].sequence = "0"; }, (rows) => { rows[0].sequence = ["1"]; }, (rows) => { rows[0].started_at = null; }, (rows) => { rows[0].status = "RUNNING"; rows[0].code = ""; rows[0].completed_at = null; rows[0].snapshot_id = null; }]) {
      const client = await pool.connect(); const query = client.query.bind(client);
      try { await assert.rejects(readTenderSupplements({ query: async (...args) => { const result = await query(...args); if (!String(args[0]).includes("WITH latest")) return result; const rows = structuredClone(result.rows); mutate(rows); return { rows }; } }, target), { code: "STATE_INVALID" }); }
      finally { client.release(); }
    }
    const legacy = await readTenderSupplements({ query: async () => ({ rows: [] }) }, { tenderId: "legacy", revisionId: "revision-0", noticeNo: "legacy", noticeOrd: null, businessType: "construction" });
    assert.equal(legacy.regions.status, "NOT_COLLECTED");
    assert.equal(legacy.licenses.status, "NOT_COLLECTED");
  } finally { await fixture.close(); }
});

test("T6 real E upgrades eight migrations atomically and preserves immutable supplement constraints", async t => {
  const fixture=await openFixture(t,"b2a2-t6-main");const pool=fixture.pool; const names = ["001-foundation.sql", "002a-tenders.sql", "002b-outcomes.sql", "002c-ingestion-runs.sql", "002d-ingestion-scheduler.sql", "003-workflow.sql", "004-auth.sql", "005-foreign-tenders.sql"];
  const hash = (sql) => crypto.createHash("sha256").update(JSON.stringify(sql)).digest("hex");
  try {
    await waitForOwnedSessions(pool);
    assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
    await fixture.reset();
    const files = await Promise.all(names.map(async (name) => ({
      name,
      sql: await readFile(new URL(`../src/server/db/migrations/${name}`, import.meta.url), "utf8")
    })));
    const bootstrap = await pool.connect();
    try {
      for (const file of files) {
        await bootstrap.query("BEGIN");
        try {
          await bootstrap.query(file.sql);
          await bootstrap.query("INSERT INTO schema_migration(version,checksum) VALUES($1,$2)", [file.name, hash(file.sql)]);
          await bootstrap.query("COMMIT");
        } catch (error) {
          await bootstrap.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      bootstrap.release();
    }
    // Bootstrap the legacy eight-migration data contract directly. Today's
    // syncPostgres requires migration010 query_divisions and must not be run
    // against the intentionally pre-upgrade database under test.
    const rawLegacy={bidNtceNo:'SUP-1',bidNtceOrd:'1',bidNtceNm:'공사',ntceInsttNm:'기관',bidNtceDt:'202609080900'},observed=pgNow().toISOString();
    const record=normalizeLiveItem(rawLegacy,{operationId:'tender-construction',fetchedAt:observed});
    await createPostgresLiveRepository({pool}).importState({version:1,sourceRecords:[{id:'t6-source',operationId:'tender-construction',raw:rawLegacy,firstObservedAt:observed,lastObservedAt:observed,redaction:'ALLOWLIST_V1'}],revisions:[{id:crypto.createHash('sha256').update('t6-legacy-revision').digest('hex'),entityId:record.id,sourceRecordId:'t6-source',payloadHash:record.payloadHash,noticeOrd:record.noticeOrd,revisionTime:record.revisionTime,disposition:'CURRENT',record}],current:{tenders:{[record.id]:record},awards:{},contracts:{}},checkpoints:{},fetches:[]});
    await pool.query("INSERT INTO organization(id,slug,name) VALUES('11111111-1111-4111-8111-111111111111','t6','T6'); INSERT INTO workflow_member VALUES('11111111-1111-4111-8111-111111111111','66666666-6666-4666-8666-666666666666','Viewer',true)"); await pool.query("INSERT INTO workflow_record(organization_id,tender_id,version,state,updated_at) VALUES('11111111-1111-4111-8111-111111111111',$1,1,$2,$3)", [record.id, initialWorkflow(), pgNow().toISOString()]);
    const old = await pool.query("SELECT version,checksum FROM schema_migration ORDER BY version");
    assert.deepEqual(old.rows,files.map(file=>({version:file.name,checksum:hash(file.sql)})));
    const preserved = async () => ({ source: (await pool.query("SELECT * FROM source_record ORDER BY id")).rows, tender: (await pool.query("SELECT * FROM tender ORDER BY id")).rows, revision: (await pool.query("SELECT * FROM tender_revision ORDER BY id")).rows, organization: (await pool.query("SELECT * FROM organization ORDER BY id")).rows, member: (await pool.query("SELECT * FROM workflow_member ORDER BY organization_id,actor_id")).rows, workflow: (await pool.query("SELECT * FROM workflow_record ORDER BY organization_id,tender_id")).rows });
    const before = await preserved();
    const constraints = await pool.query("SELECT conname,contype FROM pg_constraint WHERE conrelid='tender_revision'::regclass ORDER BY conname");
    const connect = pool.connect.bind(pool); const fault = { connect: async () => { const client = await connect(), query = client.query.bind(client), release = client.release.bind(client); client.query = async (...args) => { if (String(args[0]).startsWith("INSERT INTO schema_migration") && args[1]?.[0] === "006-tender-supplements.sql") throw new Error("metadata fault"); return query(...args); }; client.release = (...args) => { client.query = query; client.release = release; return release(...args); }; return client; } };
    await assert.rejects(createPostgresLiveRepository({ pool: fault }).migrate(), { code: "DB_UNAVAILABLE" });
    const absent = await pool.query("SELECT to_regclass('tender_supplement_snapshot') snapshot,to_regclass('tender_supplement_run') run,to_regprocedure('reject_tender_supplement_mutation()') fn,to_regclass('tender_supplement_run_latest') idx,to_regclass('tender_supplement_run_sequence_seq') seq");
    assert.deepEqual(absent.rows[0], { snapshot: null, run: null, fn: null, idx: null, seq: null });
    assert.deepEqual((await pool.query("SELECT version,checksum FROM schema_migration ORDER BY version")).rows, old.rows);
    assert.deepEqual(await preserved(), before);
    const live = createPostgresLiveRepository({ pool }); await live.migrate(); await live.migrate();
    await assertMigrationManifest(pool);
    assert.deepEqual((await pool.query("SELECT version,checksum FROM schema_migration WHERE version=ANY($1::text[]) ORDER BY version", [names])).rows, old.rows);
    assert.deepEqual(await preserved(), before);
    assert.deepEqual((await pool.query("SELECT conname,contype FROM pg_constraint WHERE conrelid='tender_revision'::regclass ORDER BY conname")).rows, constraints.rows);
    assert.deepEqual((await pool.query("SELECT to_regclass('tender_supplement_snapshot') snapshot,to_regclass('tender_supplement_run') run")).rows[0], { snapshot: "tender_supplement_snapshot", run: "tender_supplement_run" });
    const revision = (await pool.query("SELECT current_revision_id FROM tender WHERE id=$1", [record.id])).rows[0].current_revision_id;
    await assert.rejects(pool.query("INSERT INTO tender_supplement_snapshot(id,tender_id,revision_id,kind,payload,created_at) VALUES(repeat('a',64),$1,$2,'bad','{}',now())", [record.id, revision]), (error) => error.code === "23514");
    await assert.rejects(pool.query("INSERT INTO tender_supplement_run(id,tender_id,revision_id,kind,status,started_at,completed_at,code) VALUES('11111111-1111-4111-8111-111111111113',$1,$2,'regions','bad',now(),now(),'HTTP_ERROR')", [record.id, revision]), (error) => error.code === "23514");
    await assert.rejects(pool.query("INSERT INTO tender_supplement_snapshot(id,tender_id,revision_id,kind,payload,created_at) VALUES(repeat('b',64),repeat('c',64),repeat('d',64),'regions','{}',now())"), (error) => error.code === "23503");
    await setSchedulerPolicy({ pool, policy, now: pgNow });
    const saved = await syncTenderSupplement({ pool, tenderId: record.id, kind: "regions", serviceKey: "synthetic", rows: 1, maxRequests: 1, now: pgNow, fetchImpl: async () => response([], 1, 1, 0) });
    assert.equal(saved.status, "SUCCEEDED");
    const payload = (await pool.query("SELECT payload FROM tender_supplement_snapshot WHERE id=$1", [saved.snapshotId])).rows[0].payload;
    for (const sql of ["UPDATE tender_supplement_snapshot SET payload='{}' WHERE id=$1", "DELETE FROM tender_supplement_snapshot WHERE id=$1"]) await assert.rejects(pool.query(sql, [saved.snapshotId]), (error) => error.code === "55000");
    assert.deepEqual((await pool.query("SELECT payload FROM tender_supplement_snapshot WHERE id=$1", [saved.snapshotId])).rows[0].payload, payload);
  } finally { await fixture.close(); }
});

test("security real E rejects whitespace-normalized echoed keys before publication", async t => {
  const fixture=await openFixture(t,"b2a2-key-normalization");const pool=fixture.pool;
  try {
    await waitForOwnedSessions(pool);
    assert.deepEqual(await allBackendGuard(pool), { name: fixture.name, peers: 0 });
    await fixture.reset();
    await createPostgresLiveRepository({ pool }).migrate();
    const imported = await syncPostgres({
      pool,
      operationId: "tender-construction",
      serviceKey: "synthetic",
      window: pgWindow,
      rows: 1,
      maxRequests: 1,
      dailyLimit: 20,
      now: pgNow,
      retryDelayMs: 0,
      fetchImpl: async () => tenderPage()
    });
    assert.equal(imported.status, "SUCCEEDED");
    await setSchedulerPolicy({ pool, policy, now: pgNow });
    const record = Object.values((await createPostgresLiveRepository({ pool }).readState()).current.tenders)[0];
    const attempts = [
      { name: "plain", kind: "regions", serviceKey: "  plain-secret  ", field: (key) => key },
      { name: "decoded", kind: "licenses", serviceKey: "  encoded%2Bsecret  ", field: (key) => key },
      { name: "encoded", kind: "licenses", serviceKey: "  encoded%2Bsecret  ", field: (key) => encodeURIComponent(key) }
    ];
    const transmitted = [];
    for (const attempt of attempts) {
      let sent;
      const result = await syncTenderSupplement({
        pool,
        tenderId: record.id,
        kind: attempt.kind,
        serviceKey: attempt.serviceKey,
        rows: 1,
        maxRequests: 1,
        now: pgNow,
        fetchImpl: async (url) => {
          sent = url.searchParams.get("serviceKey");
          const item = attempt.kind === "regions"
            ? region({ bidNtceNo: "SUP-1", prtcptPsblRgnNm: attempt.field(sent) })
            : license({ bidNtceNo: "SUP-1", indstrytyMfrcFldList: attempt.field(sent) });
          return response([item], 1, 1, 1);
        }
      });
      transmitted.push(sent);
      assert.deepEqual([result.status, result.code, result.requests], ["FAILED", "NORMALIZATION_FAILED", 1], attempt.name);
      assert.deepEqual((await pool.query("SELECT status,code FROM tender_supplement_run WHERE id=$1", [result.runId])).rows[0], { status: "FAILED", code: "NORMALIZATION_FAILED" });
      assert.equal((await pool.query("SELECT count(*)::int count FROM tender_supplement_snapshot")).rows[0].count, 0);
    }
    const persisted = await pool.query("SELECT raw::text value FROM source_record UNION ALL SELECT record::text FROM tender UNION ALL SELECT record::text FROM tender_revision UNION ALL SELECT payload::text FROM tender_supplement_snapshot");
    for (const key of transmitted) for (const row of persisted.rows) assert.equal(row.value.includes(key), false);
  } finally {
    await fixture.close();
  }
});
