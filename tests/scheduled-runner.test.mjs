import {awaitRunnerEntry,releaseHolderAndClose,teardownRunner} from './helpers/scheduler-test-lifecycle.mjs';
import {createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { runIngestionTick, setSchedulerPolicy } from "../src/server/ingestion/scheduled-runner.mjs";

const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const configured = ["PGTEST_HOST", "PGTEST_PORT", "PGSCHEDULE_TEST_DATABASE"].every((key) => process.env[key]);
const pg = configured ? await import("pg") : null;
const now = () => new Date("2026-09-07T03:00:00.000Z");
const policy = (overrides = {}) => ({ version: 1, day: "2026-09-07", enabled: true, services: { tender: { limit: 20, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } }, ...overrides });
function assertTarget() { if (process.env.PGTEST_HOST !== target.host || process.env.PGTEST_PORT !== target.port || process.env.PGSCHEDULE_TEST_DATABASE !== target.database) throw new Error("PGSCHEDULE target must be the approved QA socket, port, and database"); }
async function database() {
  assertTarget();
  const anchor=new pg.Pool({host:target.host,port:+target.port,database:target.database});
  let owned,pool;
  const close=async()=>{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}};
  try{
    owned=await createDisposableQaDatabase(anchor);
    pool=new pg.Pool({host:target.host,port:+target.port,database:owned.name});
    const repository=createPostgresLiveRepository({pool});await repository.migrate();
    return {pool,name:owned.name,repository:{...repository,close}};
  }catch(error){await close();throw error;}
}
function page(totalCount = 0, pageNo = 1, rows = 100) { return { ok: true, status: 200, json: async () => ({ response: { header: { resultCode: "00" }, body: { totalCount, pageNo, numOfRows: rows, items: { item: Array.from({ length: Math.min(rows, Math.max(0, totalCount - (pageNo - 1) * rows)) }, (_, index) => ({ bidNtceNo: `N-${pageNo}-${index}`, bidNtceOrd: "1", bidNtceNm: `item-${pageNo}-${index}` })) } } } }) }; }
function portal(code) { return { ok: true, status: 200, json: async () => ({ response: { header: { resultCode: code }, body: {} } }) }; }
async function job(pool, operationId, mode, start, end, status = "PENDING", notBefore = now().toISOString()) { const id = crypto.randomUUID(); await pool.query("INSERT INTO ingestion_job(id,operation_id,mode,window_start,window_end,generation,status,not_before) VALUES($1,$2,$3,$4,$5,'once',$6,$7)", [id, operationId, mode, start, end, status, notBefore]); return id; }
function injectedPool(realPool, mode) {
  const releases = []; const queries = []; let adds = 0; let removes = 0;
  return { releases, queries, get adds() { return adds; }, get removes() { return removes; }, connect: async () => { const client = await realPool.connect(); return { on: (...args) => { adds += 1; return client.on(...args); }, removeListener: (...args) => { removes += 1; return client.removeListener(...args); }, query: async (sql, values) => {
    queries.push({ sql, values });
    if (mode === "unlock-throw" && sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103200) throw new Error("private unlock");
    if (mode === "unlock-false" && sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103200) return { rows: [{ released: false }] };
    if (mode === "operation-unlock-throw" && sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103101) throw new Error("private operation unlock");
    if (mode === "operation-unlock-false" && sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103101) return { rows: [{ released: false }] };
    if (mode === "rollback" && sql === "ROLLBACK") throw new Error("private rollback");
    if (mode === "rollback" && sql.startsWith("UPDATE ingestion_tick SET status='INTERRUPTED'")) throw new Error("private query");
    if (mode === "rollback-success" && sql.startsWith("UPDATE ingestion_tick SET status='INTERRUPTED'")) throw new Error("private query");
    if (mode === "finish" && sql.startsWith("UPDATE ingestion_job SET status='SUCCEEDED'")) throw new Error("private job finish");
    return client.query(sql, values);
  }, release: (reason) => { releases.push(reason); client.release(reason); } }; } };
}

test("runner rejects invalid input before a connection or request", async () => {
  let connected = 0; let requested = 0;
  for (const invalid of [null, [], 1, "input"]) assert.deepEqual(await runIngestionTick(invalid), { status: "FAILED", code: "INVALID_INPUT", tickId: null, requests: 0, jobs: [] });
  for (const invalid of [null, [], 1, "input"]) await assert.rejects(setSchedulerPolicy(invalid), { code: "INVALID_INPUT" });
  const result = await runIngestionTick({ pool: { connect: async () => { connected += 1; } }, serviceKey: "mock", maxRequests: 21, fetchImpl: async () => { requested += 1; } });
  assert.deepEqual(result, { status: "FAILED", code: "INVALID_INPUT", tickId: null, requests: 0, jobs: [] });
  assert.equal(connected, 0); assert.equal(requested, 0);
});

test("runner policy validates exact shape without opening a pool", async () => {
  let connected = 0; const pool = { connect: async () => { connected += 1; } };
  const inheritedService = Object.create({ tender: { limit: 20, externalUsed: 0 } }); inheritedService.award = { limit: 20, externalUsed: 0 }; inheritedService.contract = { limit: 20, externalUsed: 0 };
  const inheritedEntry = Object.create({ externalUsed: 0 }); inheritedEntry.limit = 20;
  for (const invalid of [{ ...policy(), unexpected: true }, policy({ services: { ...policy().services, unexpectedCredential: "mock-private-value" } }), policy({ services: { tender: { limit: 20, externalUsed: 0, unexpectedCredential: "mock-private-value" }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), policy({ services: { tender: { limit: 20, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 } } }), policy({ services: { tender: { limit: 20 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), policy({ services: { tender: new Date(), award: new Map(), contract: inheritedEntry } }), policy({ services: new Map() }), policy({ services: new Date() }), policy({ services: inheritedService }), Object.create(policy())]) await assert.rejects(setSchedulerPolicy({ pool, policy: invalid, now }), { code: "INVALID_INPUT" });
  assert.equal(connected, 0);
});

test("runner persists policy, observes disabled policy, and executes one bounded bootstrap job", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    assert.deepEqual(await setSchedulerPolicy({ pool: db.pool, policy: policy({ enabled: false }), now }), { status: "CONFIGURED", day: "2026-09-07", enabled: false });
    const disabled = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } });
    assert.equal(disabled.code, "PAUSED"); assert.equal(calls, 0);
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now });
    const run = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } });
    assert.ok(["SUCCEEDED", "PARTIAL"].includes(run.status)); assert.ok(run.requests <= 20); assert.equal(calls, 8);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_tick")).rows[0].count, 1);
  } finally { await db.repository.close(); }
});

test("T02 T14 dual backfill preserves insufficient one-request allowance for normal work", { skip: !configured }, async () => {
  const db = await database(); let backfillCalls = 0; let normalCalls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ services: { tender: { limit: 10, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now });
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'");
    await db.pool.query("UPDATE ingestion_daily_usage SET used=5 WHERE service='tender' AND day='2026-09-07'");
    const backfillJob = await job(db.pool, "tender-service", "backfill", "202609010000", "202609010005");
    const result = await runIngestionTick({ pool: db.pool, serviceKey: "mock", mode: "backfill", rows: 1, from: "202609010000", to: "202609010005", now, fetchImpl: async (url) => { backfillCalls += 1; return page(6, +url.searchParams.get("pageNo"), 1); } });
    assert.equal(backfillCalls, 0); assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-07'")).rows[0].used, 5);
    const retained = (await db.pool.query("SELECT status,code,not_before FROM ingestion_job WHERE id=$1", [backfillJob])).rows[0]; assert.equal(retained.status, "RETRY"); assert.equal(retained.code, "QUOTA_EXHAUSTED"); assert.equal(+retained.not_before, +new Date("2026-09-07T15:00:00.000Z")); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_job WHERE status='SPLIT'")).rows[0].count, 0);
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id='tender-goods'"); await job(db.pool, "tender-goods", "incremental", "202609020000", "202609020005");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => { normalCalls += 1; return page(5, +url.searchParams.get("pageNo"), 1); } }); assert.equal(normalCalls, 5);
  } finally { await db.repository.close(); }
});

test("T02 normal allowance ten used five executes five then waits for KST day", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ services: { tender: { limit: 10, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await db.pool.query("UPDATE ingestion_daily_usage SET used=5 WHERE service='tender' AND day='2026-09-07'"); const id = await job(db.pool, "tender-service", "incremental", "202609010000", "202609010005");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => { calls += 1; return page(6, +url.searchParams.get("pageNo"), 1); } }); const row = (await db.pool.query("SELECT status,not_before FROM ingestion_job WHERE id=$1", [id])).rows[0]; assert.equal(calls, 5); assert.equal(row.status, "RETRY"); assert.equal(+row.not_before, +new Date("2026-09-07T15:00:00.000Z")); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_job WHERE status='SPLIT'")).rows[0].count, 0);
  } finally { await db.repository.close(); }
});

test("runner splits only a full effective budget and runs split children in head order", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ services: { tender: { limit: 6, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now });
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'");
    const parent = await job(db.pool, "tender-service", "incremental", "202609010000", "202609010006");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => { calls += 1; return page(7, +url.searchParams.get("pageNo"), 1); } });
    assert.equal(calls, 6); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [parent])).rows[0].status, "SPLIT");
    const children = (await db.pool.query("SELECT id,window_start,window_end FROM ingestion_job WHERE parent_id=$1 ORDER BY window_start", [parent])).rows;
    assert.deepEqual(children.map(({ window_start, window_end }) => ({ start: window_start, end: window_end })), [{ start: "202609010000", end: "202609010002" }, { start: "202609010003", end: "202609010006" }]);
    await db.pool.query("UPDATE ingestion_job SET status='RETRY',not_before=$2 WHERE id=$1", [children[0].id, now().toISOString()]);
    await db.pool.query("UPDATE ingestion_daily_usage SET used=0 WHERE service='tender' AND day='2026-09-07'");
    let secondCalls = 0;
    const checkpointBeforeFailure = await db.pool.query("SELECT window_end,completed_at FROM ingestion_checkpoint WHERE operation_id='tender-service'"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { secondCalls += 1; return { ok: false, status: 503 }; } });
    assert.equal(secondCalls, 3); assert.deepEqual((await db.pool.query("SELECT window_end,completed_at FROM ingestion_checkpoint WHERE operation_id='tender-service'")).rows, checkpointBeforeFailure.rows); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [children[1].id])).rows[0].status, "PENDING");
    let clock = new Date("2026-09-07T03:02:00.000Z");
    const firstChild = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now: () => clock, fetchImpl: async () => page() });
    assert.equal(firstChild.code, "WAITING"); assert.deepEqual((await db.pool.query("SELECT status,code FROM ingestion_tick WHERE id=$1", [firstChild.tickId])).rows[0], { status: "PARTIAL", code: "WAITING" }); assert.equal(firstChild.jobs[0].code, null); assert.deepEqual((await db.pool.query("SELECT status,code FROM ingestion_job WHERE id=$1", [children[0].id])).rows[0], { status: "SUCCEEDED", code: null });
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now: () => clock });
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now: () => clock, fetchImpl: async () => page() });
    assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [children[1].id])).rows[0].status, "SUCCEEDED");
  } finally { await db.repository.close(); }
});

test("runner pauses a permanent service, resumes only named operations, and backs off transient failures", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001");
    const failed = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return { ok: false, status: 403 }; } });
    assert.equal(failed.jobs[0].code, "PERMANENT_UPSTREAM"); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%' AND paused_reason='PERMANENT_UPSTREAM'")).rows[0].count, 4);
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(calls, 1);
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ resumeOperations: ["tender-service"] }), now });
    assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-service'")).rows[0].paused_reason, null);
    assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-foreign'")).rows[0].paused_reason, "PERMANENT_UPSTREAM");
    const retried = await db.pool.query("SELECT status FROM ingestion_job WHERE operation_id='tender-service' ORDER BY window_start LIMIT 1"); assert.equal(retried.rows[0].status, "RETRY");
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id IN ('tender-service','award-service')"); await job(db.pool, "award-service", "incremental", "202609010000", "202609010001");
    const transient = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => ({ ok: false, status: 503 }) });
    assert.equal(transient.jobs.at(-1).code, "HTTP_ERROR"); const waiting = (await db.pool.query("SELECT not_before FROM ingestion_job WHERE operation_id='award-service'")).rows[0].not_before;
    assert.ok(+waiting >= +now() + 60000);
  } finally { await db.repository.close(); }
});

test("runner enforces expired and rollover policy boundaries before further HTTP", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_policy SET day='2026-09-06'");
    const expired = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(expired.code, "POLICY_EXPIRED"); assert.equal(calls, 0);
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001");
    let value = new Date("2026-09-07T14:59:00.000Z");
    const rollover = await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now: () => value, fetchImpl: async () => { calls += 1; value = new Date("2026-09-07T15:01:00.000Z"); return page(2, 1, 1); } });
    assert.ok(["FAILED", "PARTIAL"].includes(rollover.status)); assert.equal(calls, 1);
  } finally { await db.repository.close(); }
});

test("T06 portal30 pauses service siblings and named resume preserves usage", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id NOT IN ('tender-service','tender-goods')"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); await job(db.pool, "tender-goods", "incremental", "202609010000", "202609010001");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return portal("30"); } }); assert.equal(calls, 1); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_scheduler_operation WHERE operation_id LIKE 'tender-%' AND paused_reason='PERMANENT_UPSTREAM'")).rows[0].count, 4); const used = (await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used;
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ resumeOperations: ["tender-service"] }), now }); assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-goods'")).rows[0].paused_reason, "PERMANENT_UPSTREAM"); assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-foreign'")).rows[0].paused_reason, "PERMANENT_UPSTREAM"); assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, used);
  } finally { await db.repository.close(); }
});

test("T07 portal01 and 503 charge retries with default deterministic jitter and wait before retry", { skip: !configured }, async (t) => {
  const db = await database(); const sleeps = []; let calls = 0;
  try {
    t.mock.method(Math, "random", () => .5);
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'award-service'"); const id = await job(db.pool, "award-service", "incremental", "202609010000", "202609010001"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, sleep: async (ms) => sleeps.push(ms), fetchImpl: async () => { calls += 1; return portal("01"); } }); assert.equal(calls, 3); assert.equal(sleeps.length, 2); assert.ok(sleeps.every((ms) => ms >= 0 && ms <= 500)); const retry = (await db.pool.query("SELECT not_before FROM ingestion_job WHERE id=$1", [id])).rows[0].not_before; assert.equal(+retry, +new Date("2026-09-07T03:01:00.000Z")); const before = calls; await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(calls, before);
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id='contract-service'"); const http = await job(db.pool, "contract-service", "incremental", "202609020000", "202609020001"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, sleep: async (ms) => sleeps.push(ms), fetchImpl: async () => { calls += 1; return { ok: false, status: 503 }; } }); assert.equal(calls, 6); assert.deepEqual(sleeps, [125, 250, 125, 250]); assert.equal(+((await db.pool.query("SELECT not_before FROM ingestion_job WHERE id=$1", [http])).rows[0].not_before), +new Date("2026-09-07T03:01:00.000Z")); assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='award'")).rows[0].used, 3); assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='contract'")).rows[0].used, 3); const advanced = () => new Date("2026-09-07T03:01:00.000Z"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now: advanced, fetchImpl: async () => page() }); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [id])).rows[0].status, "SUCCEEDED"); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [http])).rows[0].status, "SUCCEEDED");
  } finally { await db.repository.close(); }
});

test("T08 missing policy makes zero HTTP calls", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try { const result = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(result.code, "POLICY_MISSING"); assert.equal(calls, 0); } finally { await db.repository.close(); }
});

test("H4 reports persisted quota only for selected mode and ignores wrong-mode work", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await db.pool.query("UPDATE ingestion_daily_usage SET used=20 WHERE service='tender' AND day='2026-09-07'"); const quota = await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); const exhausted = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(exhausted.status, "SKIPPED"); assert.equal(exhausted.code, "QUOTA_EXHAUSTED"); assert.equal(calls, 0); assert.equal((await db.pool.query("SELECT code FROM ingestion_job WHERE id=$1", [quota])).rows[0].code, "QUOTA_EXHAUSTED"); assert.deepEqual((await db.pool.query("SELECT status,code FROM ingestion_tick WHERE id=$1", [exhausted.tickId])).rows[0], { status: "PARTIAL", code: "QUOTA_EXHAUSTED" });
    await db.pool.query("UPDATE ingestion_job SET status='SUCCEEDED' WHERE id=$1", [quota]); await job(db.pool, "tender-service", "backfill", "202609020000", "202609020001"); const wrong = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.equal(wrong.status, "SKIPPED"); assert.equal(wrong.code, "NO_DUE_WORK"); assert.deepEqual((await db.pool.query("SELECT status,code FROM ingestion_tick WHERE id=$1", [wrong.tickId])).rows[0], { status: "PARTIAL", code: "NO_DUE_WORK" });
  } finally { await db.repository.close(); }
});

test("H4 ordered pending child with available quota is waiting, not exhausted", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001", "RETRY", new Date(+now() + 60000).toISOString()); await job(db.pool, "tender-service", "incremental", "202609010002", "202609010003");
    const result = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(result.status, "SKIPPED"); assert.equal(result.code, "WAITING"); assert.equal(calls, 0); assert.equal((await db.pool.query("SELECT status,code FROM ingestion_tick WHERE id=$1", [result.tickId])).rows[0].status, "PARTIAL");
  } finally { await db.repository.close(); }
});

test("C1 T05 one-minute dense work pauses atomically and stays silent", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy({ services: { tender: { limit: 2, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); const id = await job(db.pool, "tender-service", "incremental", "202609010000", "202609010000");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => { calls += 1; return page(3, +url.searchParams.get("pageNo"), 1); } });
    assert.equal(calls, 2); assert.equal((await db.pool.query("SELECT status,code FROM ingestion_job WHERE id=$1", [id])).rows[0].status, "PAUSED"); assert.equal((await db.pool.query("SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id='tender-service'")).rows[0].paused_reason, "DENSE_WINDOW");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } }); assert.equal(calls, 2);
  } finally { await db.repository.close(); }
});

test("H1 H2 H4 refreshes heads, separates tick wait, and persists skipped tick", { skip: !configured }, async () => {
  const db = await database(); let tenderCalls = 0; let goodsCalls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id NOT IN ('tender-service','tender-goods')"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); await job(db.pool, "tender-goods", "incremental", "202609010000", "202609010001");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async (url) => { if (url.pathname.includes("Servc")) { tenderCalls += 1; return { ok: false, status: 403 }; } goodsCalls += 1; return page(); } }); assert.equal(tenderCalls, 1); assert.equal(goodsCalls, 0);
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id='award-service'"); const delayed = await job(db.pool, "award-service", "incremental", "202609020000", "202609020001", "PENDING", new Date(+now() + 60000).toISOString());
    const skipped = await runIngestionTick({ pool: db.pool, serviceKey: "mock", maxRequests: 1, now, fetchImpl: async () => page() }); assert.equal(skipped.status, "SKIPPED"); assert.equal(skipped.code, "WAITING"); assert.equal((await db.pool.query("SELECT status,code FROM ingestion_tick WHERE id=$1", [skipped.tickId])).rows[0].status, "PARTIAL"); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [delayed])).rows[0].status, "PENDING");
  } finally { await db.repository.close(); }
});

test("T03 tick-only waits one minute and both limits prefer next KST day", { skip: !configured }, async () => {
  const db = await database();
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id NOT IN ('tender-service','award-service')"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); const tickOnly = await job(db.pool, "award-service", "incremental", "202609010000", "202609010001");
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", maxRequests: 2, now, fetchImpl: async () => page() }); assert.equal(+((await db.pool.query("SELECT not_before FROM ingestion_job WHERE id=$1", [tickOnly])).rows[0].not_before), +new Date("2026-09-07T03:01:00.000Z"));
    const advanced = () => new Date("2026-09-07T03:01:00.000Z"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now: advanced, fetchImpl: async () => page() }); await db.pool.query("UPDATE ingestion_daily_usage SET used=20 WHERE service='award' AND day='2026-09-07'"); const both = await job(db.pool, "award-service", "incremental", "202609020000", "202609020001"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", maxRequests: 1, now: advanced, fetchImpl: async () => page() }); assert.equal(+((await db.pool.query("SELECT not_before FROM ingestion_job WHERE id=$1", [both])).rows[0].not_before), +new Date("2026-09-07T15:00:00.000Z"));
  } finally { await db.repository.close(); }
});

test("generic failures ignore allocation flags while sync busy waits one minute", { skip: !configured }, async () => {
  const db = await database(); let holder;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await db.pool.query("UPDATE ingestion_daily_usage SET used=1 WHERE service='tender' AND day='2026-09-07'"); const transient = await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); let calls = 0;
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, sleep: async () => undefined, fetchImpl: async () => { calls += 1; return { ok: false, status: 503 }; } }); assert.equal(calls, 3); assert.deepEqual((await db.pool.query("SELECT status,code,not_before FROM ingestion_job WHERE id=$1", [transient])).rows[0], { status: "RETRY", code: "RETRY_SCHEDULED", not_before: new Date("2026-09-07T03:01:00.000Z") }); assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, 4); const advanced = () => new Date("2026-09-07T03:01:00.000Z"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now: advanced, fetchImpl: async () => page() }); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE id=$1", [transient])).rows[0].status, "SUCCEEDED");
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'award-service'"); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason=NULL WHERE operation_id='award-service'"); await db.pool.query("UPDATE ingestion_daily_usage SET used=1 WHERE service='award' AND day='2026-09-07'"); const busy = await job(db.pool, "award-service", "incremental", "202609020000", "202609020001"); holder = await db.pool.connect(); await holder.query("SELECT pg_advisory_lock($1)", [73103104]); const synced = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.equal(synced.requests, 0); assert.deepEqual((await db.pool.query("SELECT status,code,not_before FROM ingestion_job WHERE id=$1", [busy])).rows[0], { status: "RETRY", code: "RETRY_SCHEDULED", not_before: new Date("2026-09-07T03:01:00.000Z") });
  } finally { await releaseHolderAndClose(holder,()=>db.repository.close()); }
});

test("generic transient retains exponential wait despite prior tick consumption", { skip: !configured }, async () => {
  const db = await database();
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id NOT IN ('tender-service','award-service')"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010000"); const transient = await job(db.pool, "award-service", "incremental", "202609010001", "202609010002"); await db.pool.query("UPDATE ingestion_job SET attempts=2 WHERE id=$1", [transient]); let calls = 0;
    await runIngestionTick({ pool: db.pool, serviceKey: "mock", maxRequests: 5, now, sleep: async () => undefined, fetchImpl: async (url) => { calls += 1; return url.pathname.includes("BidPublic") ? page() : { ok: false, status: 503 }; } }); assert.equal(calls, 5); assert.equal(+((await db.pool.query("SELECT not_before FROM ingestion_job WHERE id=$1", [transient])).rows[0].not_before), +new Date("2026-09-07T03:04:00.000Z"));
  } finally { await db.repository.close(); }
});

test("H3 P3 preserves planning failure terminal state and injected retry sleep", { skip: !configured }, async () => {
  const db = await database(); let sleeps = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); const coverage = await runIngestionTick({ pool: db.pool, serviceKey: "mock", mode: "backfill", from: "202609010000", to: "202609010001", now, fetchImpl: async () => page() }); assert.equal(coverage.code, "COVERAGE_NOT_ESTABLISHED"); const failedTick = (await db.pool.query("SELECT status,code,completed_at FROM ingestion_tick WHERE id=$1", [coverage.tickId])).rows[0]; assert.equal(failedTick.status, "FAILED"); assert.equal(failedTick.code, "COVERAGE_NOT_ESTABLISHED"); assert.ok(failedTick.completed_at);
    await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'award-service'"); await job(db.pool, "award-service", "incremental", "202609010000", "202609010001"); await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, sleep: async () => { sleeps += 1; }, fetchImpl: async () => ({ ok: false, status: 503 }) }); assert.ok(sleeps >= 2);
  } finally { await db.repository.close(); }
});

test("T09 reserves exactly twenty requests across five operations including retries", { skip: !configured }, async () => {
  const db = await database(); let calls = 0;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); for (const [index, operation] of ["tender-service", "tender-goods", "tender-construction", "award-service", "contract-service"].entries()) await job(db.pool, operation, "incremental", `2026090${index + 1}0000`, `2026090${index + 1}0001`);
    let retries = 0; const totals = new Map([["Thng", 5], ["Cnstwk", 4], ["Sttus", 4], ["Cntrct", 4]]);
    const tick = await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, sleep: async () => undefined, fetchImpl: async (url) => { calls += 1; if (url.pathname.includes("ListInfoServc")) { retries += 1; return retries < 3 ? { ok: false, status: 503 } : page(); } const total = [...totals].find(([name]) => url.pathname.includes(name))?.[1]; return page(total, +url.searchParams.get("pageNo"), 1); } }); assert.equal(retries, 3); assert.equal(calls, 20); assert.equal(tick.requests, 20); assert.equal((await db.pool.query("SELECT requests FROM ingestion_tick WHERE id=$1", [tick.tickId])).rows[0].requests, 20);
  } finally { await db.repository.close(); }
});

test("T10 runner rejects overlapping second real-pool owner without HTTP", { skip: !configured }, async () => {
  const db = await database(); const controller=new AbortController(); const firstPool = new pg.Pool({ host: target.host, port: +target.port, database: db.name }); const other = new pg.Pool({ host: target.host, port: +target.port, database: db.name }); let unblock; const gate = new Promise((resolve) => { unblock = resolve; }); let entered; const enteredFetch = new Promise((resolve) => { entered = resolve; }); let secondCalls = 0; let first;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'");
    await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001");
    first = runIngestionTick({ pool: firstPool, signal:controller.signal, serviceKey: "mock", now, fetchImpl: async () => { entered(); await gate; return page(); } }); await awaitRunnerEntry(enteredFetch,first);
    const second = await runIngestionTick({ pool: other, serviceKey: "mock", now, fetchImpl: async () => { secondCalls += 1; return page(); } }); assert.equal(second.code, "COORDINATOR_BUSY"); assert.equal(secondCalls, 0);
    unblock(); assert.equal((await first).status, "SUCCEEDED");
  } finally { await teardownRunner({controller,unblock,runner:first,cleanup:[()=>firstPool.end(),()=>other.end(),()=>db.repository.close()]}); }
});

test("policy preserves usage across pool reopen and rolls back a reduced allowance conflict", { skip: !configured }, async () => {
  const db = await database(); let reopened;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_daily_usage SET used=5 WHERE service='tender' AND day='2026-09-07'");
    reopened = new pg.Pool({ host: target.host, port: +target.port, database: db.name }); await setSchedulerPolicy({ pool: reopened, policy: policy({ services: { tender: { limit: 20, externalUsed: 1 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now }); assert.equal((await reopened.query("SELECT used,budget_limit FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-07'")).rows[0].used, 5);
    const before = await reopened.query("SELECT service,used,budget_limit FROM ingestion_daily_usage ORDER BY service"); const policyBefore = await reopened.query("SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy");
    await assert.rejects(setSchedulerPolicy({ pool: reopened, policy: policy({ services: { tender: { limit: 4, externalUsed: 0 }, award: { limit: 20, externalUsed: 0 }, contract: { limit: 20, externalUsed: 0 } } }), now }), { code: "POLICY_CONFLICT" });
    assert.equal((await reopened.query("SELECT used FROM ingestion_daily_usage WHERE service='tender' AND day='2026-09-07'")).rows[0].used, 5);
    assert.deepEqual((await reopened.query("SELECT service,used,budget_limit FROM ingestion_daily_usage ORDER BY service")).rows, before.rows); assert.deepEqual((await reopened.query("SELECT day::text AS day,enabled,services FROM ingestion_scheduler_policy")).rows, policyBefore.rows);
  } finally { await reopened?.end(); await db.repository.close(); }
});

test("T12 source commit survives job-finalization failure and reruns idempotently", { skip: !configured }, async () => {
  const db = await database(); const wrapped = injectedPool(db.pool, "finish");
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001");
    const failed = await runIngestionTick({ pool: wrapped, serviceKey: "mock", now, fetchImpl: async () => page(1) }); assert.equal(failed.status, "FAILED"); const before = { raw: (await db.pool.query("SELECT id,operation_id,raw FROM source_record ORDER BY id")).rows, current: (await db.pool.query("SELECT id,current_revision_id,record FROM tender ORDER BY id")).rows, revisions: (await db.pool.query("SELECT id,entity_id,payload_hash,disposition,record FROM tender_revision ORDER BY id")).rows, checkpoint: (await db.pool.query("SELECT operation_id,window_end FROM ingestion_checkpoint ORDER BY operation_id")).rows }; assert.equal(before.raw.length, 1); assert.equal(before.current.length, 1); assert.equal(before.revisions.length, 1); assert.equal(before.checkpoint.length, 1);
    const recovered = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => page(1) }); assert.equal(recovered.status, "SUCCEEDED"); assert.deepEqual({ raw: (await db.pool.query("SELECT id,operation_id,raw FROM source_record ORDER BY id")).rows, current: (await db.pool.query("SELECT id,current_revision_id,record FROM tender ORDER BY id")).rows, revisions: (await db.pool.query("SELECT id,entity_id,payload_hash,disposition,record FROM tender_revision ORDER BY id")).rows, checkpoint: (await db.pool.query("SELECT operation_id,window_end FROM ingestion_checkpoint ORDER BY operation_id")).rows }, before);
  } finally { await db.repository.close(); }
});

test("T11 pg_terminate_backend leaves recoverable work and preserves staged usage", { skip: !configured }, async () => {
  const db = await database(); const controller=new AbortController(); const worker = new pg.Pool({ host: target.host, port: +target.port, database: db.name, max: 1, application_name: "b2b-scheduler-terminate" }); worker.on("error", () => undefined); let entered; let unblock; const enteredSecond = new Promise((resolve) => { entered = resolve; }); const gate = new Promise((resolve) => { unblock = resolve; }); let running;
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); let calls = 0;
    running = runIngestionTick({ pool: worker, signal:controller.signal, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => { calls += 1; if (calls === 2) { entered(); await gate; } return page(2, +url.searchParams.get("pageNo"), 1); } }); await awaitRunnerEntry(enteredSecond,running);
    const pid = (await db.pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='b2b-scheduler-terminate'")).rows[0].pid; await db.pool.query("SELECT pg_terminate_backend($1)", [pid]); unblock(); assert.equal((await running).code, "DB_UNAVAILABLE");
    const raw = (await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count; const used = (await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used; assert.equal(raw, 1); assert.equal(used, 2);
    const recovered = await runIngestionTick({ pool: db.pool, serviceKey: "mock", rows: 1, now, fetchImpl: async (url) => page(2, +url.searchParams.get("pageNo"), 1) }); assert.equal(recovered.status, "SUCCEEDED"); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_tick WHERE status='INTERRUPTED'")).rows[0].count, 1); assert.equal((await db.pool.query("SELECT status FROM ingestion_job WHERE operation_id='tender-service' ORDER BY window_start LIMIT 1")).rows[0].status, "SUCCEEDED"); assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_run WHERE status='INTERRUPTED'")).rows[0].count, 1); assert.ok((await db.pool.query("SELECT count(*)::int AS count FROM source_fetch WHERE record->>'code'='RUN_INTERRUPTED'")).rows[0].count >= 1);
  } finally { await teardownRunner({controller,unblock,runner:running,cleanup:[()=>worker.end(),()=>db.repository.close()]}); }
});

test("T15 operation unlock poison discards once without outer unlock and a fresh owner recovers", { skip: !configured }, async () => {
  for (const mode of ["operation-unlock-false", "operation-unlock-throw"]) {
    const db = await database(); const wrapped = injectedPool(db.pool, mode);
    try {
      await setSchedulerPolicy({ pool: db.pool, policy: policy(), now });
      await db.pool.query("UPDATE ingestion_scheduler_operation SET paused_reason='DENSE_WINDOW' WHERE operation_id <> 'tender-service'"); await job(db.pool, "tender-service", "incremental", "202609010000", "202609010001"); let calls = 0;
      const result = await runIngestionTick({ pool: wrapped, serviceKey: "mock", now, fetchImpl: async () => { calls += 1; return page(); } });
      assert.equal(result.status, "FAILED"); assert.equal(result.code, "DB_UNAVAILABLE"); assert.equal(calls, 2); assert.equal(wrapped.releases.length, 1); assert.ok(wrapped.releases.at(-1) instanceof Error); const operationUnlock = wrapped.queries.findIndex(({ sql, values }) => sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103101); assert.ok(operationUnlock >= 0); assert.equal(wrapped.queries.slice(operationUnlock + 1).length, 0); assert.equal(wrapped.queries.filter(({ sql, values }) => sql.startsWith("SELECT pg_advisory_unlock") && values?.[0] === 73103200).length, 0); assert.equal(wrapped.adds, wrapped.removes); const fresh = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.equal(fresh.status, "SUCCEEDED");
    } finally { await db.repository.close(); }
  }
});

test("T15 coordinator unlock false or throw discards once and a fresh owner proceeds", { skip: !configured }, async () => {
  for (const mode of ["unlock-false", "unlock-throw"]) {
    const db = await database(); const wrapped = injectedPool(db.pool, mode);
    try {
      await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); const result = await runIngestionTick({ pool: wrapped, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.equal(result.status, "FAILED"); assert.equal(result.code, "DB_UNAVAILABLE"); assert.equal(wrapped.releases.length, 1); assert.ok(wrapped.releases[0] instanceof Error); const fresh = await runIngestionTick({ pool: db.pool, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.notEqual(fresh.code, "COORDINATOR_BUSY");
    } finally { await db.repository.close(); }
  }
});

test("runner poisons the coordinator client when rollback fails", { skip: !configured }, async () => {
  const db = await database(); const wrapped = injectedPool(db.pool, "rollback");
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now });
    const result = await runIngestionTick({ pool: wrapped, serviceKey: "mock", now, fetchImpl: async () => page() });
    assert.equal(result.status, "FAILED"); assert.equal(result.code, "DB_UNAVAILABLE"); assert.ok(wrapped.releases.at(-1) instanceof Error);
  } finally { await db.repository.close(); }
});

test("T15 rollback success after a transaction query failure returns the client cleanly", { skip: !configured }, async () => {
  const db = await database(); const wrapped = injectedPool(db.pool, "rollback-success");
  try {
    await setSchedulerPolicy({ pool: db.pool, policy: policy(), now }); const result = await runIngestionTick({ pool: wrapped, serviceKey: "mock", now, fetchImpl: async () => page() }); assert.equal(result.status, "FAILED"); assert.equal(result.code, "DB_UNAVAILABLE"); assert.equal(wrapped.releases.length, 1); assert.equal(wrapped.releases[0], undefined); assert.ok(wrapped.queries.some(({ sql }) => sql === "ROLLBACK"));
  } finally { await db.repository.close(); }
});

test("T16 runner CLI closes semantic input and configuration with exit two", async () => {
  const run = (args, env = {}) => spawnSync(process.execPath, ["scripts/ingestion-run.mjs", ...args], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: "", DATA_GO_KR_SERVICE_KEY: "", ...env }, encoding: "utf8" });
  const invalid = run(["run", "--max-requests", "21"]); assert.equal(invalid.status, 2); assert.equal(invalid.stdout, ""); assert.deepEqual(JSON.parse(invalid.stderr), { error: { code: "INVALID_INPUT" } });
  const duplicate = run(["run", "--mode", "incremental", "--mode", "incremental"]); assert.equal(duplicate.status, 2); assert.equal(duplicate.stdout, ""); assert.deepEqual(JSON.parse(duplicate.stderr), { error: { code: "INVALID_INPUT" } });
  const missing = run(["run"]); assert.equal(missing.status, 2); assert.equal(missing.stdout, ""); assert.deepEqual(JSON.parse(missing.stderr), { error: { code: "DB_CONFIG_MISSING" } });
  const missingKey = run(["run"], { DATABASE_URL: "postgres://invalid-host/never", DATA_GO_KR_SERVICE_KEY: "" }); assert.equal(missingKey.status, 2); assert.equal(missingKey.stdout, ""); assert.deepEqual(JSON.parse(missingKey.stderr).error, { code: "KEY_MISSING" });
  const placeholder = run(["run"], { DATABASE_URL: "postgres://invalid-host/never", DATA_GO_KR_SERVICE_KEY: "REPLACE_ME" }); assert.equal(placeholder.status, 2); assert.deepEqual(JSON.parse(placeholder.stderr).error, { code: "KEY_MISSING" });
  const directory = await mkdtemp(path.join(os.tmpdir(), "b2b-cli-")); const malformed = path.join(directory, "policy.json"); const oversized = path.join(directory, "oversized.json"); await writeFile(malformed, "{"); await writeFile(oversized, "x".repeat(16 * 1024 + 1)); const closedPolicy = (file) => { const result = run(["configure", "--policy-file", file], { DATABASE_URL: "postgres://invalid-host/never" }); assert.equal(result.status, 2); assert.equal(result.stdout, ""); assert.deepEqual(JSON.parse(result.stderr).error, { code: "INVALID_INPUT" }); };
  closedPolicy(path.join(directory, "missing.json")); closedPolicy(directory); closedPolicy(oversized); closedPolicy(malformed); await writeFile(malformed, JSON.stringify({ services: { tender: { limit: 20, externalUsed: 0, private: "never" } } })); closedPolicy(malformed);
  if (configured) { const db = await database(); try { const disabled = path.join(directory, "disabled.json"); const kst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()); const part = (type) => kst.find((value) => value.type === type).value; await writeFile(disabled, JSON.stringify(policy({ enabled: false, day: `${part("year")}-${part("month")}-${part("day")}` }))); const dsn = `postgresql:///${db.name}?host=${target.host}&port=${target.port}`; const configuredRun = run(["configure", "--policy-file", disabled], { DATABASE_URL: dsn }); assert.equal(configuredRun.status, 0); const skipped = run(["run"], { DATABASE_URL: dsn, DATA_GO_KR_SERVICE_KEY: "mock" }); assert.equal(skipped.status, 0); assert.equal(skipped.stderr, ""); assert.deepEqual(JSON.parse(skipped.stdout), { status: "SKIPPED", code: "PAUSED", tickId: null, requests: 0, jobs: [] }); } finally { await db.repository.close(); } }
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", "import './scripts/ingestion-run.mjs'"], { cwd: process.cwd(), encoding: "utf8" }); assert.equal(imported.status, 0); assert.equal(imported.stdout, "");
});
