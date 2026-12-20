import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkspaceRepository } from "../src/server/db/postgres-workspace.mjs";
import { createRequestBudget, fetchLivePage } from "../src/server/ingestion/live-client.mjs";
import { normalizeLiveItem } from "../src/server/ingestion/live-normalize.mjs";
import { syncPostgres } from "../src/server/ingestion/postgres-sync.mjs";
import { readSchedulerStatus } from "../src/server/ingestion/ingestion-worker.mjs";
import { runIngestionTick, setSchedulerPolicy } from "../src/server/ingestion/scheduled-runner.mjs";

const configured = ["PGTEST_HOST", "PGTEST_PORT", "PGSYNC_TEST_DATABASE"].every((key) => process.env[key]);
const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_live03b_test" };
const pg = configured ? await import("pg") : null;
const now = () => new Date("2026-09-07T03:00:00.000Z");
const window = { start: "202609070000", end: "202609070100" };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const old = ["001-foundation.sql", "002a-tenders.sql", "002b-outcomes.sql", "002c-ingestion-runs.sql", "002d-ingestion-scheduler.sql", "003-workflow.sql", "004-auth.sql"];

function item(id, extra = {}) {
  return { bidNtceNo: `FOREIGN-${id}`, bidNtceOrd: "1", bidNtceNm: `외자 ${id}`, rgstDt: "2026-09-07 01:00:00", presmptPrce: "1.25", ...extra };
}
function page(items, totalCount, pageNo, rows = 1, status = 200) {
  return { ok: status < 300, status, json: async () => ({ response: { header: { resultCode: "00" }, body: { totalCount, pageNo, numOfRows: rows, items: { item: items } } } }) };
}
function checkTarget() {
  assert.equal(process.env.PGTEST_HOST, target.host);
  assert.equal(process.env.PGTEST_PORT, target.port);
  assert.equal(process.env.PGSYNC_TEST_DATABASE, target.database);
}
async function database(legacy = false) {
  checkTarget();
  const pool = new pg.Pool({ host: target.host, port: Number(target.port), database: target.database });
  const client = await pool.connect();
  try {
    assert.equal((await client.query("SELECT current_database() AS name")).rows[0].name, target.database);
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    if (legacy) for (const name of old) {
      const sql = await readFile(path.join(root, "src/server/db/migrations", name), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migration(version,checksum) VALUES($1,$2)", [name, crypto.createHash("sha256").update(JSON.stringify(sql)).digest("hex")]);
    }
  } finally { client.release(); }
  const repository = createPostgresLiveRepository({ pool });
  if (!legacy) await repository.migrate();
  return { pool, repository };
}
function schedulerPolicy(limit = 20) {
  return { version: 1, day: "2026-09-07", enabled: true, services: { tender: { limit, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } };
}
function sync(db, fetchImpl, extra = {}) {
  return syncPostgres({ pool: db.pool, operationId: "tender-foreign", serviceKey: "synthetic", window, rows: 1, maxRequests: 2, dailyLimit: 20, fetchImpl, retryDelayMs: 0, sleep: async () => {}, now, ...extra });
}
async function upgradeSnapshot(pool) {
  const tables = ["ingestion_scheduler_operation", "ingestion_scheduler_policy", "ingestion_daily_usage", "ingestion_job", "tender", "tender_revision"];
  const values = await Promise.all(tables.map(async (name) => [name, (await pool.query(name === "ingestion_scheduler_operation" ? "SELECT * FROM ingestion_scheduler_operation WHERE operation_id <> 'tender-foreign' ORDER BY 1" : `SELECT * FROM ${name} ORDER BY 1`)).rows]));
  return Object.fromEntries([...values, ["migrations", (await pool.query("SELECT version,checksum FROM schema_migration WHERE version NOT IN ('005-foreign-tenders.sql','006-tender-supplements.sql','007-company-profile.sql','008-company-evidence.sql','009-tender-conditions.sql') ORDER BY version")).rows]]);
}

test("foreign fetch fixes protocol query redaction and request exhaustion", async () => {
  let request;
  const budget = createRequestBudget(1);
  const result = await fetchLivePage({ operationId: "tender-foreign", serviceKey: "synthetic-key", window, pageNo: 1, rows: 1, budget, fetchImpl: async (url, init) => {
    request = { url, init };
    return page([item(1, { bidNtceNm: "a@b.co.kr 010-1234-5678", bidNtceDtlUrl: "https://x.invalid/?serviceKey=synthetic-key" })], 1, 1);
  } });
  assert.equal(request.url.origin, "https://apis.data.go.kr");
  assert.equal(request.url.pathname, "/1230000/ad/BidPublicInfoService/getBidPblancListInfoFrgcpt");
  assert.deepEqual(Object.fromEntries(["type", "inqryDiv", "inqryBgnDt", "inqryEndDt", "pageNo", "numOfRows"].map((key) => [key, request.url.searchParams.get(key)])), { type: "json", inqryDiv: "1", inqryBgnDt: window.start, inqryEndDt: window.end, pageNo: "1", numOfRows: "1" });
  assert.equal(request.init.redirect, "error");
  assert.equal(JSON.stringify(result.items).includes("synthetic-key"), false);
  assert.equal(/a@b|010-1234/.test(JSON.stringify(result.items)), false);
  await assert.rejects(fetchLivePage({ operationId: "tender-foreign", serviceKey: "synthetic", window, pageNo: 2, rows: 1, budget, fetchImpl: async () => { throw new Error("no fetch"); } }), { code: "REQUEST_BUDGET_EXCEEDED" });
  let calls = 0;
  await assert.rejects(fetchLivePage({ operationId: "unknown", serviceKey: "synthetic", window, pageNo: 1, rows: 1, budget: createRequestBudget(1), fetchImpl: async () => { calls += 1; } }), { code: "OPERATION_NOT_ALLOWED" });
  assert.equal(calls, 0);
});

test("foreign precision and five legacy canonical identities are fixed", () => {
  const at = "2026-09-07T00:00:00.000Z";
  const foreign = (value, fallback = "") => normalizeLiveItem(item(1, { presmptPrce: value, asignBdgtAmt: fallback, bdgtAmt: "999", asignAmt: "88", asignAmtCrncy: "USD" }), { operationId: "tender-foreign", fetchedAt: at }).amount;
  assert.deepEqual([foreign(""), foreign("0"), foreign("001,001.20"), foreign(1.25), foreign("1.25"), foreign("1.001"), foreign("-1"), foreign(true), foreign("1e3"), foreign("9007199254740990.12"), foreign("bad", "2.50")], [null, 0, 1001.2, 1.25, 1.25, null, null, null, null, null, 2.5]);
  const raw = { bidNtceNo: "D-1", bidNtceOrd: "1", bidNtceNm: "Domestic", rgstDt: "2026-09-07 01:00:00", presmptPrce: "1,000" };
  const expected = { "tender-service": ["73986624d76fc2c279417095cb4a86026e9d7fba008f87c8741ad075c0648642", "tender", "service", "D-1"], "tender-goods": ["65d8ecf5f66fb89cd4d20d250956fd2dcf5fccffbc7db1bce164ff1acbccc7fe", "tender", "goods", "D-1"], "tender-construction": ["e87092a557573ff2e051887dffc7cea3a92c11e1df2b18b8cd2673ec9ae3a7b9", "tender", "construction", "D-1"], "award-service": ["a7b2275529afa11842bf518fd495ecdbb2040ca62134d77d74fe990af6275452", "award", "service", "D-1:1:UNKNOWN:UNKNOWN"] };
  for (const [operationId, [id, kind, businessType, naturalKey]] of Object.entries(expected)) {
    assert.deepEqual(normalizeLiveItem(raw, { operationId, fetchedAt: at }), { id, kind, source: "DATA_GO_KR", operationId, businessType, naturalKey, noticeNo: "D-1", noticeOrd: "1", revisionTime: "2026-09-06T16:00:00.000Z", payloadHash: "3b09eb1f8d0deb3c517b690a1d98d3169820519fcb62bf0d49e1b3fdcf5b546f", sourceAsOf: "2026-09-06T16:00:00.000Z", collectedAt: at, title: "Domestic", agency: null, amount: 1000, publishedAt: null, deadline: null, sourceUrl: null, eligibility: "UNKNOWN", raw });
  }
  const contractRaw = { ...raw, untyCntrctNo: "C-1" };
  assert.deepEqual(normalizeLiveItem(contractRaw, { operationId: "contract-service", fetchedAt: at }), { id: "40a8cef18817512e9d76d67062093d4360405dac8da0d2996d17032dc93b83bd", kind: "contract", source: "DATA_GO_KR", operationId: "contract-service", businessType: "service", naturalKey: "C-1", noticeNo: "D-1", noticeOrd: "1", revisionTime: "2026-09-06T16:00:00.000Z", payloadHash: "351856acc60c35b7df1d6b5080af97bfba5390cc8c736c89b34ae0d39e574bdf", sourceAsOf: "2026-09-06T16:00:00.000Z", collectedAt: at, title: "Domestic", agency: null, amount: 1000, publishedAt: null, deadline: null, sourceUrl: null, eligibility: "UNKNOWN", raw: contractRaw });
});

test("seven-file upgrade preserves old state and adds idempotent foreign constraints", { skip: !configured }, async () => {
  const db = await database(true);
  try {
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW',last_attempt_at=$1 WHERE operation_id='tender-service'", [now()]);
    await db.pool.query("INSERT INTO ingestion_scheduler_policy(singleton,day,enabled,services,updated_at) VALUES(true,'2026-09-07',false,$1,$2)", [schedulerPolicy().services, now()]);
    await db.pool.query("INSERT INTO ingestion_daily_usage(service,day,used,budget_limit,updated_at) VALUES('tender','2026-09-07',1,20,$1)", [now()]);
    await db.pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES('10000000-0000-4000-8000-000000000003','tender-service','incremental','202609070000','202609070001','legacy','PENDING',$1)", [now()]);
    const domestic = await syncPostgres({ pool: db.pool, operationId: "tender-goods", serviceKey: "synthetic", window, rows: 1, maxRequests: 1, dailyLimit: 20, fetchImpl: async () => page([{ ...item("legacy"), bidNtceNo: "LEGACY-1" }], 1, 1), retryDelayMs: 0, now });
    assert.equal(domestic.status, "SUCCEEDED");
    const before = await upgradeSnapshot(db.pool);
    await db.repository.migrate();
    await db.repository.migrate();
    assert.deepEqual(await upgradeSnapshot(db.pool), before);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_scheduler_operation WHERE operation_id='tender-foreign'")).rows[0].count, 1);
    await assert.rejects(db.pool.query("INSERT INTO ingestion_run(id,operation_id,window_start,window_end,status,started_at,heartbeat_at,completed_at) VALUES('10000000-0000-4000-8000-000000000001','bad','202609070000','202609070001','SUCCEEDED',now(),now(),now())"), { code: "23514" });
    await assert.rejects(db.pool.query("INSERT INTO ingestion_scheduler_operation(operation_id) VALUES('bad')"), { code: "23514" });
  } finally { await db.repository.close(); }
});

test("two pages revise two records and a later 503 keeps promotion and checkpoint", { skip: !configured }, async () => {
  const db = await database();
  try {
    const first = await sync(db, async (url) => Number(url.searchParams.get("pageNo")) === 1 ? page([item(1)], 2, 1) : page([item(2)], 2, 2));
    assert.deepEqual([first.status, first.inserted, first.revisionsAdded], ["SUCCEEDED", 2, 2]);
    const repeat = await sync(db, async (url) => page([item(url.searchParams.get("pageNo"))], 2, Number(url.searchParams.get("pageNo"))));
    assert.deepEqual([repeat.inserted, repeat.revisionsAdded], [0, 0]);
    const revised = await sync(db, async (url) => page([item(url.searchParams.get("pageNo"), { bidNtceOrd: "2", chgDt: "2026-09-07 02:00:00" })], 2, Number(url.searchParams.get("pageNo"))));
    assert.equal(revised.revisionsAdded, 2);
    const before = await db.repository.readState();
    const usageBefore = (await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-07'")).rows[0].used;
    let calls = 0;
    const failed = await sync(db, async (url) => { calls += 1; return Number(url.searchParams.get("pageNo")) === 1 ? page([item(3)], 2, 1) : page([], 0, 2, 1, 503); }, { window: { start: "202609070101", end: "202609070200" } });
    assert.equal(failed.status, "FAILED");
    assert.equal(failed.code, "REQUEST_BUDGET_EXCEEDED");
    assert.equal(calls, 2);
    const after = await db.repository.readState();
    assert.deepEqual(after.current, before.current);
    assert.deepEqual(after.checkpoints, before.checkpoints);
    assert.deepEqual(after.revisions, before.revisions);
    assert.equal(after.sourceRecords.length, before.sourceRecords.length + 1);
    assert.equal(after.fetches.at(-1).status, "FAILED");
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-07'")).rows[0].used - usageBefore, 2);
    assert.deepEqual((await db.pool.query("SELECT status,code,requests FROM ingestion_run WHERE window_start='202609070101' ORDER BY id LIMIT 1")).rows[0], { status: "FAILED", code: "REQUEST_BUDGET_EXCEEDED", requests: 2 });
    assert.deepEqual((await db.pool.query("SELECT count(*)::int AS current_count,max(record->>'noticeOrd') AS max_order FROM tender WHERE business_type='foreign'")).rows[0], { current_count: 2, max_order: "2" });
  } finally { await db.repository.close(); }
});

test("workspace list/get needs membership and rejects canonical corruption", { skip: !configured }, async () => {
  const db = await database();
  const organizationId = "10000000-0000-4000-8000-000000000010";
  const actorId = "10000000-0000-4000-8000-000000000011";
  try {
    await sync(db, async () => page([item(1)], 1, 1));
    await db.pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'foreign','Foreign')", [organizationId]);
    await db.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Viewer',true)", [organizationId, actorId]);
    const repository = createPostgresWorkspaceRepository({ pool: db.pool });
    const principal = { organizationId, actorId };
    const listed = await repository.list({ principal });
    const tender = listed.items[0];
    assert.deepEqual([tender.official.category, tender.official.amount, tender.derived.eligibility, tender.derived.score], ["외자", 1.25, "UNKNOWN", null]);
    assert.ok((await repository.get({ principal, tenderId: tender.id })).tender.source.revisionId);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM workflow_record")).rows[0].count, 0);
    await assert.rejects(repository.get({ principal: { organizationId, actorId: "10000000-0000-4000-8000-000000000012" }, tenderId: tender.id }), { code: "NOT_FOUND" });
    await assert.rejects(repository.list({ principal: { organizationId: "10000000-0000-4000-8000-000000000013", actorId } }), { code: "NOT_FOUND" });
    await db.pool.query("UPDATE workflow_member SET active=false WHERE actor_id=$1", [actorId]);
    await assert.rejects(repository.get({ principal, tenderId: tender.id }), { code: "NOT_FOUND" });
    await db.pool.query("UPDATE workflow_member SET active=true WHERE actor_id=$1", [actorId]);
    await db.pool.query("UPDATE tender SET record=jsonb_set(record,'{title}','\"corrupt\"') WHERE id=$1", [tender.id]);
    await assert.rejects(repository.get({ principal, tenderId: tender.id }), { code: "STATE_INVALID" });
  } finally { await db.repository.close(); }
});

test("actual scheduler runs foreign on second tick and exposes twelve operations", { skip: !configured }, async () => {
  const db = await database();
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: schedulerPolicy(), now });
    const paths = [];
    const fetchImpl = async (url) => { paths.push(url.pathname); return page([], 0, Number(url.searchParams.get("pageNo")), 100); };
    const first = await runIngestionTick({ pool: db.pool, serviceKey: "synthetic", now, fetchImpl });
    const second = await runIngestionTick({ pool: db.pool, serviceKey: "synthetic", now, fetchImpl });
    assert.ok(first.jobs.length <= 5 && first.requests <= 20);
    assert.equal(second.jobs.some((job) => job.operationId === "tender-foreign"), true);
    assert.ok(["SUCCEEDED", "PARTIAL"].includes(second.status));
    const foreignJob = second.jobs.find((job) => job.operationId === "tender-foreign");
    assert.equal(foreignJob.status, "SUCCEEDED");
    assert.equal(paths.some((value) => value.endsWith("Frgcpt")), true);
    const status = await readSchedulerStatus({ pool: db.pool, now });
    assert.equal(status.operations.length, 12);
    assert.deepEqual((await db.pool.query("SELECT window_end FROM ingestion_checkpoint WHERE operation_id='tender-foreign'")).rows[0], { window_end: foreignJob.window.end });
    const tenderCalls = paths.filter((value) => value.includes("/1230000/ad/")).length;
    assert.equal(status.quota.find((row) => row.service === "tender").used, tenderCalls);
  } finally { await db.repository.close(); }
});

test("foreign consumes the tender quota and cannot fetch after domestic exhaustion", { skip: !configured }, async () => {
  const db = await database();
  try {
    const domestic = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "synthetic", window, rows: 1, maxRequests: 1, dailyLimit: 1, fetchImpl: async () => page([], 0, 1), retryDelayMs: 0, now });
    assert.equal(domestic.status, "SUCCEEDED");
    let foreignFetches = 0;
    const foreign = await sync(db, async () => { foreignFetches += 1; return page([], 0, 1); }, { dailyLimit: 1, maxRequests: 1 });
    assert.deepEqual([foreign.status, foreign.code, foreignFetches], ["FAILED", "DAILY_BUDGET_EXCEEDED", 0]);
  } finally { await db.repository.close(); }
});

test("permanent tender error pauses foreign and a later tick does not fetch it", { skip: !configured }, async () => {
  const db = await database();
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: schedulerPolicy(), now });
    const paths = [];
    const first = await runIngestionTick({ pool: db.pool, serviceKey: "synthetic", now, fetchImpl: async (url) => {
      paths.push(url.pathname);
      return url.pathname.endsWith("Servc") ? page([], 0, 1, 100, 403) : page([], 0, 1, 100);
    } });
    assert.equal(first.jobs.some((job) => job.operationId === "tender-service" && job.code === "PERMANENT_UPSTREAM"), true);
    assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-foreign'")).rows[0].paused_reason, "PERMANENT_UPSTREAM");
    const before = paths.filter((value) => value.endsWith("Frgcpt")).length;
    await runIngestionTick({ pool: db.pool, serviceKey: "synthetic", now, fetchImpl: async (url) => { paths.push(url.pathname); return page([], 0, 1, 100); } });
    assert.equal(paths.filter((value) => value.endsWith("Frgcpt")).length, before);
  } finally { await db.repository.close(); }
});
