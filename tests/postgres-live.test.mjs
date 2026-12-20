import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createAppServer } from "../src/server.mjs";

const configured = ["PGTEST_HOST", "PGTEST_PORT", "PGTEST_DATABASE"].every((key) => process.env[key]);
const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_live03_test" };
const pg = configured ? await import("pg") : null;
const empty = () => ({ version: 1, sourceRecords: [], current: { tenders: {}, awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [] });

function sample() {
  const record = { id: "entity-1", kind: "tender", source: "DATA_GO_KR", operationId: "tender-service", businessType: "service", naturalKey: "N-1", noticeNo: "N-1", noticeOrd: "1", revisionTime: "2026-09-07T00:00:00.000Z", payloadHash: "payload-1", sourceAsOf: "2026-09-07T00:00:00.000Z", collectedAt: "2026-09-07T00:01:00.000Z", title: "공고", agency: "기관", amount: null, publishedAt: null, deadline: null, sourceUrl: null, eligibility: "UNKNOWN", raw: { bidNtceNo: "N-1" } };
  return {
    version: 1,
    sourceRecords: [{ id: "source-1", operationId: "tender-service", raw: { bidNtceNo: "N-1" }, firstObservedAt: "2026-09-07T00:00:00.000Z", lastObservedAt: "2026-09-07T00:00:00.000Z", redaction: "ALLOWLIST_V1" }],
    current: { tenders: { "entity-1": record }, awards: {}, contracts: {} },
    revisions: [{ id: "revision-1", entityId: "entity-1", sourceRecordId: "source-1", noticeOrd: "1", revisionTime: "2026-09-07T00:00:00.000Z", payloadHash: "payload-1", disposition: "CURRENT", record: structuredClone(record) }],
    checkpoints: { "tender-service": { windowEnd: "202609070000", completedAt: "2026-09-07T00:01:00.000Z" } },
    fetches: [{ operationId: "tender-service", window: { start: "202609070000", end: "202609070100" }, startedAt: "2026-09-07T00:00:00.000Z", completedAt: "2026-09-07T00:01:00.000Z", status: "SUCCEEDED", code: null, requests: 1, received: 1 }],
  };
}

function assertTarget() {
  if (process.env.PGTEST_HOST !== target.host || process.env.PGTEST_PORT !== target.port || process.env.PGTEST_DATABASE !== target.database) throw new Error("PGTEST target must be the approved QA socket, port, and database");
}

function pool() {
  assertTarget();
  return new pg.Pool({ host: target.host, port: Number(target.port), database: target.database });
}

async function reset(databasePool) {
  assertTarget();
  const client = await databasePool.connect();
  try { await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public"); } finally { client.release(); }
}

async function repository({ resetSchema = false, databasePool = pool() } = {}) {
  if (resetSchema) await reset(databasePool);
  return { pool: databasePool, repo: createPostgresLiveRepository({ pool: databasePool }) };
}

async function close(...entries) {
  await Promise.all(entries.filter(Boolean).map((entry) => entry.repo.close()));
}

test("PostgreSQL migration and bootstrap import are idempotent and preserve nulls", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    await db.repo.migrate();
    assert.equal((await db.repo.importState(sample())).status, "IMPORTED");
    assert.equal((await db.repo.importState(sample())).status, "UNCHANGED");
    const state = await db.repo.readState();
    assert.equal(state.current.tenders["entity-1"].amount, null);
    assert.equal(state.current.tenders["entity-1"].deadline, null);
    assert.deepEqual(state.fetches, sample().fetches);
  } finally { await close(db); }
});

test("PostgreSQL validates LIVE coherence, cursor calendars, and request budgets before opening a pool", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    const mutations = [
      ["unknown current bucket", (value) => { value.current.extra = {}; }],
      ["current differs from revision", (value) => { value.current.tenders["entity-1"].title = "different"; }],
      ["revision entity differs", (value) => { value.revisions[0].entityId = "wrong"; }],
      ["revision hash differs", (value) => { value.revisions[0].payloadHash = "wrong"; }],
      ["revision notice differs", (value) => { value.revisions[0].noticeOrd = "2"; }],
      ["revision time differs", (value) => { value.revisions[0].revisionTime = "2026-09-08T00:00:00.000Z"; }],
      ["revision operation differs", (value) => { value.revisions[0].record.operationId = "wrong-operation"; }],
      ["revision raw differs", (value) => { value.revisions[0].record.raw.bidNtceNo = "different"; }],
      ["negative requests", (value) => { value.fetches[0].requests = -1; }],
      ["negative received", (value) => { value.fetches[0].received = -1; }],
      ["noninteger received", (value) => { value.fetches[0].received = 1.5; }],
      ["non-calendar fetch start", (value) => { value.fetches[0].window.start = "202602300000"; }],
      ["invalid fetch time", (value) => { value.fetches[0].window.end = "202609069999"; }],
      ["reversed fetch window", (value) => { value.fetches[0].window.start = "202609080000"; value.fetches[0].window.end = "202609070000"; }],
      ["non-window checkpoint", (value) => { value.checkpoints["tender-service"].windowEnd = "garbage"; }],
      ["non-calendar checkpoint", (value) => { value.checkpoints["tender-service"].windowEnd = "202602300000"; }],
    ];
    for (const [label, mutate] of mutations) {
      const invalid = sample();
      mutate(invalid);
      await assert.rejects(db.repo.importState(invalid), { code: "STATE_INVALID" }, label);
    }
    const validReceived = sample();
    validReceived.fetches[0].received = 33;
    assert.equal((await db.repo.importState(validReceived)).status, "IMPORTED");
  } finally { await close(db); }
});

test("PostgreSQL rejects a coherent changed bootstrap snapshot without writes", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    await db.repo.importState(sample());
    const changed = sample();
    changed.current.tenders["entity-1"].title = "changed";
    changed.revisions[0].record.title = "changed";
    await assert.rejects(db.repo.importState(changed), { code: "IMPORT_CONFLICT" });
    assert.equal((await db.repo.readState()).current.tenders["entity-1"].title, "공고");
  } finally { await close(db); }
});

test("PostgreSQL concurrent pools serialize one bootstrap import and reopened pools read exact state", { skip: !configured }, async () => {
  const first = await repository({ resetSchema: true });
  let second;
  let reopened;
  try {
    await first.repo.migrate();
    second = await repository();
    const results = await Promise.all([first.repo.importState(sample()), second.repo.importState(sample())]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["IMPORTED", "UNCHANGED"]);
    await second.repo.close();
    second = null;
    reopened = await repository();
    assert.deepEqual(await reopened.repo.readState(), sample());
  } finally { await close(first, second, reopened); }
});

test("PostgreSQL concurrent pools serialize every migration file", { skip: !configured }, async () => {
  const first = await repository({ resetSchema: true });
  let second;
  try {
    second = await repository();
    await Promise.all([first.repo.migrate(), second.repo.migrate()]);
    assert.deepEqual((await first.pool.query("SELECT version FROM schema_migration ORDER BY version")).rows, [
      { version: "001-foundation.sql" },
      { version: "002a-tenders.sql" },
      { version: "002b-outcomes.sql" },
      { version: "002c-ingestion-runs.sql" },
      { version: "002d-ingestion-scheduler.sql" },
      { version: "003-workflow.sql" },
      { version: "004-auth.sql" },
      { version: "005-foreign-tenders.sql" },
      { version: "006-tender-supplements.sql" },
      { version: "007-company-profile.sql" },
      { version: "008-company-evidence.sql" },
      { version: "009-tender-conditions.sql" },
      { version: "010-ingestion-query-divisions.sql" },
      { version: "011-opening-scopes.sql" },
      { version: "012-submission-scope.sql" },
      { version: "013-company-identity.sql" },
      { version: "014-final-winner-runs.sql" },
      { version: "015-final-winner-refresh.sql" }, { version: "016-award-operations.sql" }, { version: "017-contract-operations.sql" },
    ]);
  } finally { await close(first, second); }
});

test("PostgreSQL rolls back all bootstrap writes when a test-owned constraint fails", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    await db.pool.query("ALTER TABLE ingestion_import ADD CONSTRAINT test_reject_import_marker CHECK (NOT singleton)");
    await assert.rejects(db.repo.importState(sample()), { code: "DB_UNAVAILABLE" });
    assert.deepEqual(await db.repo.readState(), empty());
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_import")).rows[0].count, 0);
  } finally { await close(db); }
});

test("PostgreSQL checksum drift blocks DDL and a failed migration file rolls back its DDL and metadata", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    const tables = await db.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
    const checksum = await db.pool.query("SELECT checksum FROM schema_migration WHERE version = '001-foundation.sql'");
    await db.pool.query("UPDATE schema_migration SET checksum = 'drift' WHERE version = '001-foundation.sql'");
    await assert.rejects(db.repo.migrate(), { code: "MIGRATION_DRIFT" });
    assert.deepEqual((await db.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows, tables.rows);
    await db.pool.query("UPDATE schema_migration SET checksum = $1 WHERE version = '001-foundation.sql'", [checksum.rows[0].checksum]);
    await db.pool.query("INSERT INTO schema_migration(version, checksum) VALUES('unexpected.sql', 'test')");
    await assert.rejects(db.repo.migrate(), { code: "MIGRATION_DRIFT" });
    assert.deepEqual((await db.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows, tables.rows);
  } finally { await close(db); }

  const realPool = pool();
  await reset(realPool);
  let failMetadata = true;
  const failingPool = {
    async connect() {
      const client = await realPool.connect();
      return {
        query: async (sql, values) => {
          if (failMetadata && sql.startsWith("INSERT INTO schema_migration") && values?.[0] === "002a-tenders.sql") {
            failMetadata = false;
            throw new Error("injected migration metadata failure");
          }
          return client.query(sql, values);
        },
        release: () => client.release(),
      };
    },
    end: () => realPool.end(),
  };
  const failing = createPostgresLiveRepository({ pool: failingPool });
  try {
    await assert.rejects(failing.migrate(), { code: "DB_UNAVAILABLE" });
    assert.deepEqual((await realPool.query("SELECT version FROM schema_migration ORDER BY version")).rows, [{ version: "001-foundation.sql" }]);
    assert.equal((await realPool.query("SELECT to_regclass('source_fetch') AS name")).rows[0].name, null);
  } finally { await failing.close(); }
});

test("PostgreSQL refuses markerless import-owned rows instead of merging a bootstrap", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  try {
    await db.repo.migrate();
    await db.pool.query("INSERT INTO source_record(id, operation_id, raw, first_observed_at, last_observed_at, redaction) VALUES('existing', 'tender-service', '{}', now(), now(), 'ALLOWLIST_V1')");
    await assert.rejects(db.repo.importState(sample()), { code: "IMPORT_CONFLICT" });
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM source_record")).rows[0].count, 1);
    assert.equal((await db.pool.query("SELECT count(*)::int AS count FROM ingestion_import")).rows[0].count, 0);
  } finally { await close(db); }
});

test("PostgreSQL LIVE HTTP uses the repository despite missing files and returns 503 after close", { skip: !configured }, async () => {
  const db = await repository({ resetSchema: true });
  const runtime = await mkdtemp(path.join(os.tmpdir(), "live03-http-"));
  const missing = path.join(runtime, "missing.json");
  let server;
  let closedServer;
  try {
    await db.repo.migrate();
    await db.repo.importState(sample());
    server = await createAppServer({ dataMode: "LIVE", liveRepository: db.repo, fixturePath: missing, awardFixturePath: missing, liveStatePath: missing, statePath: path.join(runtime, "workflow.json") });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const tenders = await fetch(`http://127.0.0.1:${server.address().port}/api/tenders`);
    const health = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(tenders.status, 200);
    assert.equal((await tenders.json()).items[0].id, "entity-1");
    assert.equal((await health.json()).ingestion.storageBackend, "POSTGRESQL");
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = null;
    await db.repo.close();
    closedServer = await createAppServer({ dataMode: "LIVE", liveRepository: db.repo, fixturePath: missing, awardFixturePath: missing, liveStatePath: missing, statePath: path.join(runtime, "closed-workflow.json") });
    await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const unavailable = await fetch(`http://127.0.0.1:${closedServer.address().port}/api/tenders`);
    assert.equal(unavailable.status, 503);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (closedServer) await new Promise((resolve) => closedServer.close(resolve));
  }
});
