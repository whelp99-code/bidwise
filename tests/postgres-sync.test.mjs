import assert from "node:assert/strict";
import {QA_TARGET,createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import crypto from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { syncPostgres } from "../src/server/ingestion/postgres-sync.mjs";
import { readLiveState, syncLive } from "../src/server/ingestion/live-sync.mjs";

const configured = ["PGTEST_HOST", "PGTEST_PORT", "PGSYNC_TEST_DATABASE"].every((key) => process.env[key]);
const target = QA_TARGET;
const pg = configured ? await import("pg") : null;
const window = { start: "202609070000", end: "202609070100" };

function assertTarget() {
  if (process.env.PGTEST_HOST !== target.host || process.env.PGTEST_PORT !== target.port || process.env.PGSYNC_TEST_DATABASE !== target.database) throw new Error("PGSYNC target must be the approved QA socket, port, and database");
}

async function database() {
  assertTarget();
  const anchor=new pg.Pool({host:target.host,port:Number(target.port),database:target.database});
  const db={pool:null,name:null};let owned;
  const close=async()=>{try{if(db.pool&&!db.pool.ended)await db.pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}};
  try{
    owned=await createDisposableQaDatabase(anchor);db.name=owned.name;
    db.pool=new pg.Pool({host:target.host,port:Number(target.port),database:db.name});
    const repository=createPostgresLiveRepository({pool:db.pool});await repository.migrate();
    db.repository={...repository,close};return db;
  }catch(error){await close();throw error;}
}

function item(number, overrides = {}) {
  return { bidNtceNo: "N-1", bidNtceOrd: String(number), bidNtceNm: `공고 ${number}`, rgstDt: `2026-09-07 0${number}:00:00`, bidClseDt: "2026-09-08 12:00:00", ...overrides };
}

function page(items, totalCount, pageNo, rows = 1) {
  return { ok: true, json: async () => ({ response: { header: { resultCode: "00" }, body: { totalCount, pageNo, numOfRows: rows, items: { item: items } } } }) };
}

function portal(code) {
  return { ok: true, json: async () => ({ response: { header: { resultCode: code }, body: {} } }) };
}

function injectedPool(realPool, { unlock = null, rollback = false } = {}) {
  const releases = [];
  const clients = [];
  const listenerBaselines = new Map();
  return {
    releases,
    clients,
    async connect() {
      const client = await realPool.connect();
      clients.push(client);
      listenerBaselines.set(client, client.listenerCount("error"));
      return {
        on: client.on.bind(client),
        removeListener: client.removeListener.bind(client),
        async query(sql, values) {
          if (rollback && sql === "ROLLBACK") throw new Error("injected rollback failure");
          if (unlock && sql.startsWith("SELECT pg_advisory_unlock")) {
            if (unlock === "throw") throw new Error("injected unlock failure");
            return { rows: [{ released: false }] };
          }
          return client.query(sql, values);
        },
        release(reason) { releases.push(reason); client.release(reason); },
      };
    },
    listenerBaselines,
  };
}

test("syncPostgres rejects invalid input before pool or network access", async () => {
  let connections = 0;
  let requests = 0;
  const result = await syncPostgres({ pool: { connect: async () => { connections += 1; } }, operationId: "__proto__", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => { requests += 1; } });
  assert.equal(result.code, "OPERATION_NOT_ALLOWED");
  assert.equal(connections, 0);
  assert.equal(requests, 0);
});

test("syncPostgres never reports success when operation unlock is false or throws", { skip: !configured }, async () => {
  for (const unlock of ["false", "throw"]) {
    const db = await database();
    const wrapped = injectedPool(db.pool, { unlock });
    try {
      const failed = await syncPostgres({ pool: wrapped, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
      assert.equal(failed.status, "FAILED");
      assert.equal(failed.code, "DB_UNAVAILABLE");
      assert.ok(wrapped.releases.at(-1) instanceof Error);
      const nextOwner = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
      assert.equal(nextOwner.status, "SUCCEEDED");
    } finally { await db.repository.close(); }
  }
});

test("syncPostgres poisons a client when rollback itself fails", { skip: !configured }, async () => {
  const db = await database();
  const wrapped = injectedPool(db.pool, { rollback: true });
  try {
    await db.pool.query("ALTER TABLE tender ADD CONSTRAINT test_force_rollback CHECK (title <> 'force-rollback')");
    const failed = await syncPostgres({ pool: wrapped, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => page([item(1, { bidNtceNm: "force-rollback" })], 1, 1), retryDelayMs: 0 });
    assert.equal(failed.status, "FAILED");
    assert.equal(failed.code, "DB_UNAVAILABLE");
    assert.ok(wrapped.releases.at(-1) instanceof Error);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_fetch")).rows[0].count, 0);
  } finally { await db.repository.close(); }
});

test("syncPostgres removes its owned error listener after repeated success and busy checkouts", { skip: !configured }, async () => {
  const db = await database();
  const wrapped = injectedPool(db.pool);
  try {
    let baseline;
    for (let index = 0; index < 20; index += 1) {
      const completed = await syncPostgres({ pool: wrapped, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 1000, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
      assert.equal(completed.status, "SUCCEEDED");
      baseline ??= wrapped.clients[0].listenerCount("error");
    }
    const holder = await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [73103101]);
      const busy = await syncPostgres({ pool: wrapped, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 1000, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
      assert.equal(busy.code, "SYNC_BUSY");
    } finally { await holder.query("SELECT pg_advisory_unlock($1)", [73103101]); holder.release(); }
    assert.ok(wrapped.clients.every((client) => client.listenerCount("error") === baseline));
    assert.equal(baseline, wrapped.listenerBaselines.get(wrapped.clients[0]) + 1);
  } finally { await db.repository.close(); }
});

test("syncPostgres stages pages, atomically creates current data, and repeats without duplicate revisions", { skip: !configured }, async () => {
  const db = await database();
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    return url.searchParams.get("pageNo") === "1" ? page([item(1)], 2, 1) : page([item(2)], 2, 2);
  };
  try {
    const first = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl, retryDelayMs: 0 });
    assert.equal(first.status, "SUCCEEDED");
    assert.equal(first.requests, 2);
    assert.equal(first.received, 2);
    const second = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl, retryDelayMs: 0 });
    assert.equal(second.status, "SUCCEEDED");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM tender_revision")).rows[0].count, 2);
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, 4);
    assert.equal(calls, 4);
  } finally { await db.repository.close(); }
});

test("syncPostgres charges attempted retries but does not retry 403 or portal 30", { skip: !configured }, async () => {
  const db = await database();
  try {
    let forbiddenCalls = 0;
    const forbidden = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => { forbiddenCalls += 1; return { ok: false, status: 403 }; }, retryDelayMs: 0 });
    assert.equal(forbidden.code, "HTTP_ERROR");
    assert.equal(forbiddenCalls, 1);
    let portalCalls = 0;
    const rejected = await syncPostgres({ pool: db.pool, operationId: "award-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => { portalCalls += 1; return portal("30"); }, retryDelayMs: 0 });
    assert.equal(rejected.code, "PORTAL_ERROR");
    assert.equal(portalCalls, 1);
    let retryCalls = 0;
    const retried = await syncPostgres({ pool: db.pool, operationId: "contract-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => { retryCalls += 1; return retryCalls < 3 ? { ok: false, status: 429 } : page([], 0, 1, 100); }, retryDelayMs: 0 });
    assert.equal(retried.status, "SUCCEEDED");
    assert.equal(retryCalls, 3);
    assert.equal(retried.requests, 3);
  } finally { await db.repository.close(); }
});

test("syncPostgres keeps staged sources and quota after a later page failure", { skip: !configured }, async () => {
  const db = await database();
  let calls = 0;
  try {
    const failed = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => { calls += 1; return calls === 1 ? page([item(1)], 2, 1) : { ok: false, status: 403 }; }, retryDelayMs: 0 });
    assert.equal(failed.status, "FAILED");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM tender")).rows[0].count, 0);
    assert.equal((await db.pool.query("SELECT requests FROM ingestion_run WHERE id=$1", [failed.runId])).rows[0].requests, 2);
  } finally { await db.repository.close(); }
});

test("syncPostgres gives one operation owner and concurrent tender operations share one quota", { skip: !configured }, async () => {
  const db = await database();
  const otherPool = new pg.Pool({ host: target.host, port: Number(target.port), database: db.name });
  let releaseFirst;
  let enteredFetch;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const entered = new Promise((resolve) => { enteredFetch = resolve; });
  let firstFetches = 0;
  let competingFetches = 0;
  try {
    const first = syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => { firstFetches += 1; enteredFetch(); await gate; return page([], 0, 1, 100); }, retryDelayMs: 0 });
    await entered;
    const busy = await syncPostgres({ pool: otherPool, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
    assert.equal(busy.code, "SYNC_BUSY");
    const competing = syncPostgres({ pool: otherPool, operationId: "tender-goods", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => { competingFetches += 1; return page([], 0, 1, 100); }, retryDelayMs: 0 });
    releaseFirst();
    assert.equal((await first).status, "SUCCEEDED");
    const quota = await competing;
    assert.equal(quota.code, "DAILY_BUDGET_EXCEEDED");
    assert.equal(firstFetches + competingFetches, 1);
  } finally { await otherPool.end(); await db.repository.close(); }
});

test("syncPostgres applies equal numeric notice orders by time but keeps incomparable orders conflicted", { skip: !configured }, async () => {
  const db = await database();
  const run = (row, nextWindow = window) => syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window: nextWindow, rows: 1, dailyLimit: 20, fetchImpl: async () => page([row], 1, 1), retryDelayMs: 0 });
  try {
    await run(item(1, { bidNtceOrd: "1", chgDt: "2026-09-07 01:00:00", bidNtceNm: "first" }));
    const equalNumericNewer = await run(item(1, { bidNtceOrd: "01", chgDt: "2026-09-07 02:00:00", bidNtceNm: "newer" }));
    const missingOrder = await run(item(1, { bidNtceOrd: "", chgDt: "2026-09-07 03:00:00", bidNtceNm: "incomparable" }), { start: "202609060000", end: "202609060100" });
    const state = await db.repository.readState();
    assert.equal(equalNumericNewer.status, "SUCCEEDED");
    assert.equal(missingOrder.status, "SUCCEEDED");
    assert.equal(Object.values(state.current.tenders)[0].title, "newer");
    assert.equal(state.revisions.filter((row) => row.disposition === "CURRENT").length, 1);
    assert.ok(state.revisions.some((row) => row.disposition === "CONFLICT"));
    assert.equal(state.checkpoints["tender-service"].windowEnd, window.end);
  } finally { await db.repository.close(); }
});

test("syncPostgres retains staged raw when total changes or normalization fails", { skip: !configured }, async () => {
  const db = await database();
  try {
    let calls = 0;
    const changed = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => { calls += 1; return calls === 1 ? page([item(1)], 2, 1) : page([item(2)], 3, 2); }, retryDelayMs: 0 });
    assert.equal(changed.code, "PAGINATION_INCONSISTENT");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count, 1);
    const invalid = await syncPostgres({ pool: db.pool, operationId: "award-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => page([{ bidNtceNm: "no identity" }], 1, 1), retryDelayMs: 0 });
    assert.equal(invalid.code, "NORMALIZATION_FAILED");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count, 2);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM award")).rows[0].count, 0);
  } finally { await db.repository.close(); }
});

test("syncPostgres rolls back final current, revision, cursor, run, and fetch writes at commit", { skip: !configured }, async () => {
  const db = await database();
  const run = (row) => syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => page([row], 1, 1), retryDelayMs: 0 });
  try {
    await run(item(1, { bidNtceOrd: "1", bidNtceNm: "stable" }));
    const before = await db.repository.readState();
    await db.pool.query(`
      CREATE OR REPLACE FUNCTION test_reject_final_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status = 'SUCCEEDED' THEN RAISE EXCEPTION 'test final commit failure'; END IF;
        RETURN NEW;
      END;
      $$;
      CREATE CONSTRAINT TRIGGER test_reject_final_commit
      AFTER UPDATE ON ingestion_run DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION test_reject_final_commit()
    `);
    const failed = await run(item(1, { bidNtceOrd: "2", bidNtceNm: "reject-final" }));
    const after = await db.repository.readState();
    assert.equal(failed.code, "DB_UNAVAILABLE");
    assert.deepEqual(after.current, before.current);
    assert.deepEqual(after.revisions, before.revisions);
    assert.deepEqual(after.checkpoints, before.checkpoints);
    assert.equal(after.sourceRecords.length, before.sourceRecords.length + 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_fetch WHERE status='SUCCEEDED'")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT status FROM ingestion_run WHERE id=$1", [failed.runId])).rows[0].status, "FAILED");
    assert.equal((await db.pool.query("SELECT used FROM ingestion_daily_usage WHERE service='tender'")).rows[0].used, 2);
  } finally { await db.repository.close(); }
});

test("syncPostgres retains daily usage after pool reopen and separates KST days", { skip: !configured }, async () => {
  const db = await database();
  const beforeMidnight = () => new Date("2026-09-07T14:59:00.000Z");
  const afterMidnight = () => new Date("2026-09-07T15:01:00.000Z");
  try {
    const first = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0, now: beforeMidnight });
    assert.equal(first.status, "SUCCEEDED");
    await db.pool.end();
    const reopened = new pg.Pool({ host: target.host, port: Number(target.port), database: db.name });
    db.pool = reopened;
    const blocked = await syncPostgres({ pool: reopened, operationId: "tender-goods", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0, now: beforeMidnight });
    const nextDay = await syncPostgres({ pool: reopened, operationId: "tender-goods", serviceKey: "mock", window, dailyLimit: 1, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0, now: afterMidnight });
    assert.equal(blocked.code, "DAILY_BUDGET_EXCEEDED");
    assert.equal(nextDay.status, "SUCCEEDED");
    assert.equal((await reopened.query("SELECT count(*)::int AS count FROM ingestion_daily_usage WHERE service='tender'")).rows[0].count, 2);
  } finally { await db.repository.close(); }
});

test("syncPostgres recovers after backend termination with page one staged and page two suspended", { skip: !configured }, async () => {
  const db = await database();
  const workerPool = new pg.Pool({ host: target.host, port: Number(target.port), database: db.name, max: 1, application_name: "live03b-termination-test" });
  workerPool.on("error", () => undefined);
  let entered;
  let release;
  let inFlight;
  const enteredFetch = new Promise((resolve) => { entered = resolve; });
  const releaseFetch = new Promise((resolve) => { release = resolve; });
  try {
    let calls = 0;
    inFlight = syncPostgres({ pool: workerPool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return page([item(1)], 2, 1);
      entered();
      await releaseFetch;
      return page([item(2)], 2, 2);
    }, retryDelayMs: 0 });
    await enteredFetch;
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT requests,received FROM ingestion_run WHERE status='RUNNING'")).rows[0].requests, 2);
    assert.equal(Number((await db.pool.query("SELECT received FROM ingestion_run WHERE status='RUNNING'")).rows[0].received), 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM tender")).rows[0].count, 0);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_checkpoint")).rows[0].count, 0);
    const backend = await db.pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='live03b-termination-test'");
    assert.ok(backend.rows[0]?.pid);
    await db.pool.query("SELECT pg_terminate_backend($1)", [backend.rows[0].pid]);
    release();
    assert.equal((await inFlight).code, "DB_UNAVAILABLE");
    const recovered = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window, rows: 1, dailyLimit: 20, fetchImpl: async (url) => new URL(url).searchParams.get("pageNo") === "1" ? page([item(1)], 2, 1) : page([item(2)], 2, 2), retryDelayMs: 0 });
    assert.equal(recovered.status, "SUCCEEDED");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_run WHERE status='INTERRUPTED'")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM tender_revision")).rows[0].count, 2);
  } finally {
    release?.();
    await inFlight?.catch(() => undefined);
    await workerPool.end();
    await db.repository.close();
  }
});

test("syncPostgres preserves LIVE01 revision identity across bootstrap then adds a changed revision", { skip: !configured }, async () => {
  const db = await database();
  const statePath = path.join(await mkdtemp(path.join(os.tmpdir(), "live03b-bridge-")), "state.json");
  const liveWindow = { start: "202609070000", end: "202609070100" };
  const liveFetch = async () => page([item(1, { bidNtceOrd: "1", bidNtceDt: "202609070100" })], 1, 1);
  try {
    await syncLive({ statePath, operationId: "tender-service", serviceKey: "mock", window: liveWindow, rows: 1, fetchImpl: liveFetch, now: () => new Date("2026-09-07T00:00:00.000Z") });
    const initial = await readLiveState(statePath);
    await db.repository.importState(initial);
    const before = await db.repository.readState();
    const unchanged = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window: liveWindow, rows: 1, dailyLimit: 20, fetchImpl: liveFetch, retryDelayMs: 0, now: () => new Date("2026-09-07T00:00:00.000Z") });
    const afterUnchanged = await db.repository.readState();
    assert.equal(unchanged.status, "SUCCEEDED");
    assert.equal(unchanged.revisionsAdded, 0);
    assert.deepEqual(afterUnchanged.current, before.current);
    assert.deepEqual(afterUnchanged.revisions, before.revisions);
    const changed = await syncPostgres({ pool: db.pool, operationId: "tender-service", serviceKey: "mock", window: liveWindow, rows: 1, dailyLimit: 20, fetchImpl: async () => page([item(1, { bidNtceOrd: "2", bidNtceDt: "202609070200" })], 1, 1), retryDelayMs: 0, now: () => new Date("2026-09-07T00:00:00.000Z") });
    assert.equal(changed.status, "SUCCEEDED");
    assert.equal(changed.revisionsAdded, 1);
  } finally { await db.repository.close(); }
});

test("syncPostgres recovers a persisted RUNNING run before safely rerunning", { skip: !configured }, async () => {
  const db = await database();
  try {
    await db.pool.query("INSERT INTO ingestion_run(id,operation_id,window_start,window_end,status,started_at,heartbeat_at,requests,received) VALUES($1,'award-service',$2,$3,'RUNNING',now(),now(),2,3)", [crypto.randomUUID(), window.start, window.end]);
    const rerun = await syncPostgres({ pool: db.pool, operationId: "award-service", serviceKey: "mock", window, dailyLimit: 20, fetchImpl: async () => page([], 0, 1, 100), retryDelayMs: 0 });
    assert.equal(rerun.status, "SUCCEEDED");
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_run WHERE operation_id='award-service' AND status='INTERRUPTED'")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_fetch WHERE record->>'code'='RUN_INTERRUPTED'")).rows[0].count, 1);
  } finally { await db.repository.close(); }
});
