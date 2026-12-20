import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkflowRepository } from "../src/server/db/postgres-workflow.mjs";
import { createPostgresWorkspaceRepository } from "../src/server/db/postgres-workspace.mjs";
import { initialWorkflow } from "../src/domain/workflow.mjs";
import { normalizeLiveItem } from "../src/server/ingestion/live-normalize.mjs";

const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const ids = {
  org: "11111111-1111-4111-8111-111111111111", other: "22222222-2222-4222-8222-222222222222",
  analyst: "33333333-3333-4333-8333-333333333333", viewer: "66666666-6666-4666-8666-666666666666",
  inactive: "88888888-8888-4888-8888-888888888888", system: "77777777-7777-4777-8777-777777777777"
};
const principal = (actorId = ids.analyst, organizationId = ids.org) => ({ organizationId, actorId });
const pg=await import("pg");
function guard() {
  assert.equal(process.env.PGTEST_HOST, target.host);
  assert.equal(process.env.PGTEST_PORT, target.port);
  assert.equal(process.env.PGWORKFLOW_TEST_DATABASE, target.database);
}
async function pool() {
  guard();
  const p = new pg.Pool({ host: target.host, port: +target.port, database: target.database });
  assert.equal((await p.query("SELECT current_database() AS name")).rows[0].name, target.database);
  return p;
}
function raw(no, extra = {}) {
  return {
    bidNtceNo: no, bidNtceOrd: "01", bidNtceNm: `공고 ${no}`, ntceInsttNm: "기관",
    bidNtceDt: "2026-09-01 09:00:00", rgstDt: "2026-09-01 09:00:00", chgDt: "2026-09-02 09:00:00",
    bidClseDt: "2026-09-10 18:00:00", presmptPrce: "1000",
    bidNtceDtlUrl: "https://example.test/tender?serviceKey=gone&token=gone&x=1", ...extra
  };
}
function item(no, observed = "2026-09-03T00:00:00.000Z", extra = {}) {
  const source = raw(no, extra);
  return { source, record: normalizeLiveItem(source, { operationId: "tender-service", fetchedAt: observed }), observed };
}
function state(items) {
  const sourceRecords = [], revisions = [], tenders = {};
  for (const [n, x] of items.entries()) {
    const s = `source-${n}`, r = `revision-${n}`;
    sourceRecords.push({ id: s, operationId: "tender-service", raw: x.source, firstObservedAt: x.observed, lastObservedAt: x.observed, redaction: "ALLOWLIST_V1" });
    revisions.push({ id: r, entityId: x.record.id, sourceRecordId: s, payloadHash: x.record.payloadHash, noticeOrd: x.record.noticeOrd, revisionTime: x.record.revisionTime, disposition: "CURRENT", record: x.record });
    tenders[x.record.id] = x.record;
  }
  return { version: 1, sourceRecords, current: { tenders, awards: {}, contracts: {} }, revisions, checkpoints: {}, fetches: [] };
}
async function setup(count = 3) {
  const p = await pool();
  await p.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const live = createPostgresLiveRepository({ pool: p });
  await live.migrate();
  const rows = Array.from({ length: count }, (_, n) => item(`N-${n + 1}`, `2026-09-0${n + 3}T00:00:00.000Z`));
  await live.importState(state(rows));
  await p.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')", [ids.org, ids.other]);
  for (const [o, a, role, active] of [[ids.org, ids.analyst, "Analyst", true], [ids.org, ids.viewer, "Viewer", true], [ids.org, ids.inactive, "Analyst", false], [ids.org, ids.system, "System", true], [ids.other, ids.analyst, "Analyst", true]])
    await p.query("INSERT INTO workflow_member VALUES($1,$2,$3,$4)", [o, a, role, active]);
  return { p, rows, repo: createPostgresWorkspaceRepository({ pool: p }), workflow: createPostgresWorkflowRepository({ pool: p }) };
}
const close = async (f) => f.p.end();

test("workspace returns canonical organization-scoped state, actions, first-seen, and recreated reads", async () => {
  const f = await setup();
  try {
    const id = f.rows[0].record.id;
    const before = await f.repo.get({ principal: principal(ids.viewer), tenderId: id });
    assert.equal(before.tender.internal.status, "NEW");
    assert.equal(before.tender.allowedActions.includes("SET_FAVORITE"), false);
    assert.equal(before.tender.source.firstSeenAt, "2026-09-03T00:00:00.000Z");
    assert.equal(before.tender.official.sourceUrl, "https://example.test/tender?x=1");
    assert.equal(JSON.stringify(before).includes("serviceKey"), false);
    assert.equal((await f.p.query("SELECT count(*)::int count FROM workflow_record")).rows[0].count, 0);
    const command = { type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID() };
    await f.workflow.execute({ principal: principal(), tenderId: id, command });
    const other = await f.workflow.execute({ principal: principal(ids.analyst, ids.other), tenderId: id, command: { ...command, requestId: crypto.randomUUID() } });
    assert.equal(other.state.favorite, true);
    const saved = await f.repo.get({ principal: principal(), tenderId: id });
    assert.equal(saved.tender.internal.favorite, true);
    assert.equal((await createPostgresWorkspaceRepository({ pool: f.p }).get({ principal: principal(), tenderId: id })).tender.internal.version, 2);
    await assert.rejects(f.repo.get({ principal: principal(ids.inactive), tenderId: id }), { code: "NOT_FOUND" });
    await assert.rejects(f.repo.get({ principal: principal(ids.system), tenderId: id }), { code: "NOT_FOUND" });
  } finally {
    await close(f);
  }
});

test("workspace keysets complete pages, filter guarded favorites, and rejects invalid input before connect", async () => {
  const f = await setup();
  try {
    let after = null;
    const got = [];
    for (;;) {
      const page = await f.repo.list({ principal: principal(), afterId: after, limit: 1, favorite: null });
      got.push(...page.items.map((item) => item.id));
      if (!page.nextId) {
        assert.equal(page.nextId, null);
        break;
      }
      after = page.nextId;
    }
    const expected = f.rows.map((row) => row.record.id).sort();
    assert.equal(got.length, 3);
    assert.equal(new Set(got).size, 3);
    assert.deepEqual(got, expected);
    const id = f.rows[0].record.id;
    await f.workflow.execute({ principal: principal(), tenderId: id, command: {
      type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID(),
    } });
    assert.deepEqual((await f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: true })).items.map((item) => item.id), [id]);
    assert.equal((await f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: false })).items.length, 2);
    await f.p.query("UPDATE workflow_record SET state=jsonb_set(state,'{favorite}','\"bad\"'::jsonb) WHERE organization_id=$1 AND tender_id=$2", [ids.org, id]);
    await assert.rejects(f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: true }), { code: "STATE_INVALID" });
    let connects = 0;
    const bad = createPostgresWorkspaceRepository({ pool: { connect() { connects += 1; throw new Error("no"); } } });
    for (const input of [
      { principal: principal(), afterId: null, limit: 0, favorite: null },
      { principal: principal(), afterId: " x", limit: 1, favorite: null },
      { principal: principal(), afterId: "x\0", limit: 1, favorite: null },
      { principal: principal(), afterId: null, limit: 1, favorite: null, extra: true },
    ]) await assert.rejects(bad.list(input), { code: "VALIDATION_ERROR" });
    assert.equal(connects, 0);
  } finally { await close(f); }
});

test("workspace fails closed for raw, record, column, and date coherence tampering", async () => {
  const f = await setup(1);
  try {
    const id = f.rows[0].record.id;
    await f.p.query("UPDATE tender SET title='tampered',amount=99,record=jsonb_set(record,'{title}','\"tampered\"') WHERE id=$1", [id]);
    await f.p.query("UPDATE tender_revision SET record=jsonb_set(record,'{title}','\"tampered\"') WHERE entity_id=$1", [id]);
    await assert.rejects(f.repo.get({ principal: principal(), tenderId: id }), { code: "STATE_INVALID" });
  } finally {
    await close(f);
  }
});

test("workspace pins a repeatable-read snapshot across a concurrent workflow update", async () => {
  const f = await setup(1);
  let releaseGate;
  let pending;
  try {
    const tenderId = f.rows[0].record.id;
    let reached;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const reachedMembership = new Promise((resolve) => { reached = resolve; });
    const connect = f.p.connect.bind(f.p);
    const held = {
      async connect() {
        const client = await connect();
        const originalQuery = client.query.bind(client);
        const originalRelease = client.release.bind(client);
        client.query = async (sql, ...args) => {
          const result = await originalQuery(sql, ...args);
          if (sql.startsWith("SELECT role FROM workflow_member")) {
            reached();
            await gate;
          }
          return result;
        };
        client.release = (...args) => {
          client.query = originalQuery;
          client.release = originalRelease;
          return originalRelease(...args);
        };
        return client;
      },
    };
    const repo = createPostgresWorkspaceRepository({ pool: held });
    pending = repo.get({ principal: principal(), tenderId });
    await reachedMembership;
    await f.workflow.execute({ principal: principal(), tenderId, command: {
      type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID(),
    } });
    releaseGate();
    assert.equal((await pending).tender.internal.favorite, false);
    assert.equal((await f.repo.get({ principal: principal(), tenderId })).tender.internal.favorite, true);
  } finally {
    releaseGate?.();
    if (pending) await pending.catch(() => undefined);
    await close(f);
  }
});

test("workspace normalizes query, event, acquire rejection, and late acquire cleanup failures", async () => {
  let releases = 0;
  let late;
  const hanging = createPostgresWorkspaceRepository({ pool: { connect() {
    return new Promise(resolve => {
      late = () => resolve({ on() {}, removeListener() {}, release(error) { releases += error instanceof Error ? 1 : 100; } });
    });
  } } });
  const result = await Promise.race([
    hanging.list({ principal: principal(), afterId: null, limit: 1, favorite: null }).then(() => "bad", e => e.code),
    new Promise(r => setTimeout(() => r("late"), 5100))
  ]);
  assert.equal(result, "DB_UNAVAILABLE");
  late();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(releases, 1);
  const rejected = createPostgresWorkspaceRepository({ pool: { connect() { return Promise.reject(new Error("down")); } } });
  await assert.rejects(rejected.list({ principal: principal(), afterId: null, limit: 1, favorite: null }), { code: "DB_UNAVAILABLE" });
});

test("workspace keeps organization workflow notes private and uses list defaults", async () => {
  const f = await setup(1);
  try {
    const tenderId = f.rows[0].record.id;
    const write = (organizationId, type, payload, expectedVersion) => f.workflow.execute({
      principal: principal(ids.analyst, organizationId), tenderId,
      command: { type, payload, expectedVersion, requestId: crypto.randomUUID() },
    });
    let a = await write(ids.org, "SET_FAVORITE", { favorite: true }, 1);
    a = await write(ids.org, "ADD_NOTE", { text: "noteA" }, a.state.version);
    let b = await write(ids.other, "SET_FAVORITE", { favorite: false }, 1);
    b = await write(ids.other, "ADD_NOTE", { text: "noteB" }, b.state.version);
    const aRead = await f.repo.get({ principal: principal(), tenderId });
    const bRead = await f.repo.get({ principal: principal(ids.analyst, ids.other), tenderId });
    assert.equal((await f.repo.list({ principal: principal() })).items.length, 1);
    assert.equal(aRead.tender.internal.favorite, true);
    assert.equal(bRead.tender.internal.favorite, false);
    assert.deepEqual(aRead.tender.internal.notes.map((n) => n.text), ["noteA"]);
    assert.deepEqual(bRead.tender.internal.notes.map((n) => n.text), ["noteB"]);
    assert.equal(JSON.stringify(aRead).includes("noteB"), false);
    assert.equal(JSON.stringify(bRead).includes("noteA"), false);
    assert.equal(JSON.stringify(await f.repo.list({ principal: principal() })).includes("noteB"), false);
    assert.equal(JSON.stringify(await f.repo.list({ principal: principal(ids.analyst, ids.other) })).includes("noteA"), false);
    await assert.rejects(f.repo.list({ principal: principal(ids.system) }), { code: "NOT_FOUND" });
    await assert.rejects(f.repo.list({ principal: principal("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") }), { code: "NOT_FOUND" });
  } finally { await close(f); }
});

test("workspace validates malformed principals and validates the extra page row", async () => {
  let connects = 0;
  const repo = createPostgresWorkspaceRepository({ pool: { connect() { connects += 1; throw new Error("must not connect"); } } });
  for (const value of [
    { principal: "x" },
    { principal: { organizationId: ids.org, actorId: ids.analyst, extra: true } },
    { principal: { organizationId: ids.org, actorId: 3 } },
    { principal: principal(), afterId: null, limit: "1" },
    { principal: principal(), afterId: null, limit: 101 },
  ]) await assert.rejects(repo.list(value), { code: "VALIDATION_ERROR" });
  assert.equal(connects, 0);
  const f = await setup(2);
  try {
    const ordered = f.rows.map((row) => row.record.id).sort();
    const page = await f.repo.list({ principal: principal(), afterId: null, limit: 1, favorite: null });
    assert.equal(page.items[0].id, ordered[0]);
    assert.equal(page.nextId, page.items[0].id);
    await f.p.query("UPDATE tender_revision SET record=jsonb_set(record,'{title}',$1::jsonb) WHERE entity_id=$2", [JSON.stringify("extra-corrupt"), ordered[1]]);
    await assert.rejects(f.repo.list({ principal: principal(), afterId: null, limit: 1, favorite: null }), { code: "STATE_INVALID" });
  } finally { await close(f); }
});

test("workspace preserves earliest source observation across a corrected revision", async () => {
  const f = await setup(1);
  try {
    const current = f.rows[0];
    const source = raw("N-1", { bidNtceDt: "2026-08-01 09:00:00" });
    const record = normalizeLiveItem(source, { operationId: "tender-service", fetchedAt: "2026-08-02T00:00:00.000Z" });
    await f.p.query("INSERT INTO source_record VALUES($1,$2,$3,$4,$5,'ALLOWLIST_V1')", ["old-source", "tender-service", source, "2026-08-02T00:00:00.000Z", "2026-08-02T00:00:00.000Z"]);
    await f.p.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) VALUES($1,$2,$3,$4,$5,$6,'OLDER',$7)", ["old-revision", current.record.id, "old-source", record.payloadHash, record.noticeOrd, record.revisionTime, record]);
    const result = await f.repo.get({ principal: principal(), tenderId: current.record.id });
    assert.equal(result.tender.source.revisionId, "revision-0");
    assert.equal(result.tender.source.firstSeenAt, "2026-08-02T00:00:00.000Z");
    assert.notEqual(result.tender.official.publishedAt, result.tender.source.firstSeenAt);
  } finally { await close(f); }
});

function noDbRow(agency = "기관") {
  const source = raw("NO-DB", { ntceInsttNm: agency });
  const record = normalizeLiveItem(source, { operationId: "tender-service", fetchedAt: "2026-09-03T00:00:00.000Z" });
  const date = (value) => value === null ? null : new Date(value);
  return {
    id: record.id, source: record.source, business_type: record.businessType, natural_key: record.naturalKey,
    notice_no: record.noticeNo, title: record.title, amount: record.amount, deadline: date(record.deadline),
    source_as_of: date(record.sourceAsOf), collected_at: date(record.collectedAt), record,
    revision_id: "revision", revision_entity_id: record.id, source_record_id: "source",
    payload_hash: record.payloadHash, notice_ord: record.noticeOrd, revision_time: date(record.revisionTime),
    disposition: "CURRENT", revision_record: structuredClone(record), source_operation_id: record.operationId,
    source_raw: source, redaction: "ALLOWLIST_V1", version: null, state: null,
    first_seen: new Date("2026-09-03T00:00:00.000Z"),
  };
}

function noDbPool(rows = []) {
  const client = new EventEmitter();
  let connections = 0;
  client.query = async (sql) => ({
    rows: sql.includes("transaction_timestamp") ? [{ as_of: new Date("2026-09-08T00:00:00.000Z") }] :
      sql.startsWith("SELECT role") ? [{ role: "Viewer" }] :
        sql.startsWith("SELECT t.id") ? rows : [],
  });
  client.release = () => undefined;
  return { pool: { async connect() { connections += 1; return client; } }, connections: () => connections };
}

test("regression: constructor rejects non-callable connect immediately", () => {
  assert.throws(() => createPostgresWorkspaceRepository({ pool: { connect: true } }), TypeError);
});

test("regression: explicit null limit is invalid before connecting", async () => {
  const mock = noDbPool();
  await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).list({ principal: principal(), limit: null }), { code: "VALIDATION_ERROR" });
  assert.equal(mock.connections(), 0);
});

test("regression: non-string canonical agency fails closed", async () => {
  const row = noDbRow({ unexpected: "nested value" });
  const mock = noDbPool([row]);
  await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).get({ principal: principal(), tenderId: row.id }), { code: "STATE_INVALID" });
});

function lifecycleMock({ rows = [], fail = {}, asOf = new Date("2026-09-08T00:00:00.000Z"), emitCommitError = false } = {}) {
  const client = new EventEmitter();
  const calls = [];
  const queryClients = [];
  let connects = 0;
  const originalQuery = async function (sql) {
    calls.push(sql);
    queryClients.push(this);
    if (fail[sql]) throw new Error(fail[sql]);
    if (sql.startsWith("COMMIT") && emitCommitError) client.emit("error", new Error("commit socket error"));
    if (sql.includes("transaction_timestamp")) return { rows: asOf === "missing" ? [] : [{ as_of: asOf }] };
    if (sql.startsWith("SELECT role")) return { rows: [{ role: "Viewer" }] };
    if (sql.startsWith("SELECT t.id")) return { rows };
    return { rows: [] };
  };
  let releases = 0, releasedError = null;
  client.query = originalQuery;
  client.release = (error) => { releases += 1; releasedError = error ?? null; };
  return { client, calls, queryClients, originalQuery,
    pool: { async connect() { connects += 1; return client; } }, connections: () => connects,
    released: () => ({ releases, releasedError }) };
}

const lifecycleInput = () => ({ principal: principal(), afterId: null, limit: 1, favorite: null });

test("lifecycle: successful read uses one client and one ordered read-only transaction", async () => {
  const row = noDbRow();
  const timestamp = new Date("2026-09-08T00:00:00.000Z");
  const mock = lifecycleMock({ rows: [row], asOf: timestamp });
  const result = await createPostgresWorkspaceRepository({ pool: mock.pool }).list(lifecycleInput());
  assert.equal(mock.connections(), 1);
  assert.equal(mock.calls.length, 7);
  assert.deepEqual(mock.calls.slice(0, 4), [
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SET LOCAL statement_timeout='5s'",
    "SELECT transaction_timestamp() AS as_of",
    "SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true",
  ]);
  assert.match(mock.calls[4], /^SELECT \* FROM company_profile_revision/);
  assert.match(mock.calls[5], /^SELECT t\.id/);
  assert.equal(mock.calls[6], "COMMIT");
  assert.equal(mock.calls.filter((query) => query.includes("transaction_timestamp")).length, 1);
  assert.equal(mock.queryClients.length, mock.calls.length);
  for (const client of mock.queryClients) assert.equal(client, mock.client);
  assert.equal(result.asOf, timestamp.toISOString());
  assert.equal(result.items[0].id, row.id);
  assert.deepEqual(mock.released(), { releases: 1, releasedError: null });
  assert.equal(mock.client.query, mock.originalQuery);
  assert.equal(mock.client.listenerCount("error"), 0);
});

test("lifecycle: query failures roll back, normalize, and release once", async () => {
  for (const sql of ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "SELECT transaction_timestamp() AS as_of", "COMMIT"]) {
    const mock = lifecycleMock({ fail: { [sql]: "injected" } });
    await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
    assert.equal(mock.calls.filter((query) => query === "ROLLBACK").length, sql.startsWith("BEGIN") ? 0 : 1);
    if (!sql.startsWith("BEGIN")) assert.equal(mock.calls.at(-1), "ROLLBACK");
    assert.equal(mock.released().releases, 1);
    assert.equal(mock.client.listenerCount("error"), 0);
    assert.equal(mock.client.query, mock.originalQuery);
    assert.equal(mock.calls.some((query) => query.startsWith("INSERT") || query.startsWith("UPDATE") || query.startsWith("DELETE")), false);
  }
});

test("lifecycle: poisoned query failure still attempts original rollback and rollback failure is unavailable", async () => {
  const mock = lifecycleMock({ fail: { "SELECT transaction_timestamp() AS as_of": "select injected", ROLLBACK: "rollback injected" } });
  await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
  assert.equal(mock.calls.includes("ROLLBACK"), true);
  assert.equal(mock.released().releases, 1);
  assert.equal(mock.released().releasedError instanceof Error, true);
});

test("lifecycle: transaction timestamp failures are unavailable on one read-only client", async () => {
  for (const asOf of ["missing", "invalid", new Date("invalid")]) {
    const mock = lifecycleMock({ asOf });
    await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
    assert.equal(mock.calls.filter((query) => query.includes("transaction_timestamp")).length, 1);
    assert.equal(mock.calls[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    assert.equal(mock.calls.includes("SET LOCAL statement_timeout='5s'"), true);
    assert.equal(mock.released().releases, 1);
  }
});

test("lifecycle: poison, rollback rejection, and client listener cleanup discard the client", async () => {
  const commit = lifecycleMock({ emitCommitError: true });
  await assert.rejects(createPostgresWorkspaceRepository({ pool: commit.pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
  assert.equal(commit.released().releasedError instanceof Error, true);
  assert.equal(commit.client.listenerCount("error"), 0);
  const badRow = noDbRow();
  badRow.revision_record.title = "different";
  const rollback = lifecycleMock({ rows: [badRow], fail: { ROLLBACK: "rollback injected" } });
  await assert.rejects(createPostgresWorkspaceRepository({ pool: rollback.pool }).get({ principal: principal(), tenderId: badRow.id }), { code: "DB_UNAVAILABLE" });
  assert.equal(rollback.calls.includes("ROLLBACK"), true);
  assert.equal(rollback.released().releases, 1);
  assert.equal(rollback.released().releasedError instanceof Error, true);
  const preserved = lifecycleMock({ rows: [badRow] });
  await assert.rejects(createPostgresWorkspaceRepository({ pool: preserved.pool }).get({ principal: principal(), tenderId: badRow.id }), { code: "STATE_INVALID" });
  assert.equal(preserved.calls.includes("ROLLBACK"), true);
});

test("lifecycle: acquire timeout rejects publicly before a late rejection without unhandled rejection", async () => {
  let rejectLate, unhandled = 0;
  const pool = { connect() { return new Promise((_, reject) => { rejectLate = reject; }); } };
  const onUnhandled = () => { unhandled += 1; };
  process.once("unhandledRejection", onUnhandled);
  const started = Date.now();
  await assert.rejects(createPostgresWorkspaceRepository({ pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
  assert.equal(Date.now() - started >= 4900, true);
  rejectLate(new Error("late reject"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.removeListener("unhandledRejection", onUnhandled);
  assert.equal(unhandled, 0);
});

test("lifecycle: late successful acquire release throw is consumed", async () => {
  let resolveLate, unhandled = 0;
  const pool = { connect() { return new Promise((resolve) => { resolveLate = resolve; }); } };
  const onUnhandled = () => { unhandled += 1; };
  process.once("unhandledRejection", onUnhandled);
  await assert.rejects(createPostgresWorkspaceRepository({ pool }).list(lifecycleInput()), { code: "DB_UNAVAILABLE" });
  resolveLate({ release() { throw new Error("late release throw"); } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.removeListener("unhandledRejection", onUnhandled);
  assert.equal(unhandled, 0);
});

async function matrix(label, mutate, call = "get") {
  const f = await setup(1);
  try {
    const tenderId = f.rows[0].record.id;
    await mutate(f, tenderId);
    const request = call === "list" ? f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: null }) :
      f.repo.get({ principal: principal(), tenderId });
    await assert.rejects(request, { code: "STATE_INVALID" }, label);
  } finally { await close(f); }
}

test("matrix: coherent negative amount in PostgreSQL fails the repository amount guard", async () => {
  await matrix("coherent negative amount", async (f, tenderId) => {
    const source = { ...f.rows[0].source, presmptPrce: "-1" };
    const record = normalizeLiveItem(source, {
      operationId: "tender-service", fetchedAt: f.rows[0].observed,
    });
    assert.equal(record.id, tenderId);
    assert.equal(record.amount, -1);
    await f.p.query("UPDATE source_record SET raw=$1 WHERE id='source-0'", [source]);
    await f.p.query("UPDATE tender SET record=$1,amount=$2 WHERE id=$3", [record, record.amount, tenderId]);
    await f.p.query("UPDATE tender_revision SET record=$1,payload_hash=$2 WHERE entity_id=$3",
      [record, record.payloadHash, tenderId]);
  });
});

test("matrix: invalid stored date string in PostgreSQL fails closed independently", async () => {
  await matrix("invalid stored date string", async (f, tenderId) => {
    const record = { ...f.rows[0].record, publishedAt: "invalid-date" };
    assert.equal(typeof record.publishedAt, "string");
    assert.equal(Number.isFinite(Date.parse(record.publishedAt)), false);
    await f.p.query("UPDATE tender SET record=$1 WHERE id=$2", [record, tenderId]);
    await f.p.query("UPDATE tender_revision SET record=$1 WHERE entity_id=$2", [record, tenderId]);
  });
});

test("matrix: workflow state corruption fails closed for both favorite filters", async () => {
  await matrix("malformed favorite true", async (f, tenderId) => {
    await f.workflow.execute({ principal: principal(), tenderId, command: { type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID() } });
    await f.p.query("UPDATE workflow_record SET state=jsonb_set(state,'{favorite}',$1::jsonb) WHERE organization_id=$2 AND tender_id=$3", [JSON.stringify("bad"), ids.org, tenderId]);
    await assert.rejects(f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: true }), { code: "STATE_INVALID" });
    await assert.rejects(f.repo.list({ principal: principal(), afterId: null, limit: 100, favorite: false }), { code: "STATE_INVALID" });
  });
  const nullState = noDbRow();
  nullState.version = 1;
  const mock = noDbPool([nullState]);
  await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).get({ principal: principal(), tenderId: nullState.id }), { code: "STATE_INVALID" });
});

test("matrix: source and revision linkage corruption fails independently", async () => {
  const mutations = [
    ["source operation", (f) => f.p.query("UPDATE source_record SET operation_id='award-service'")],
    ["source raw", (f) => f.p.query("UPDATE source_record SET raw=jsonb_set(raw,'{bidNtceNm}',$1::jsonb)", [JSON.stringify("other")])],
    ["revision hash", (f) => f.p.query("UPDATE tender_revision SET payload_hash='wrong'")],
    ["notice order", (f) => f.p.query("UPDATE tender_revision SET notice_ord='99'")],
    ["revision record", (f) => f.p.query("UPDATE tender_revision SET record=jsonb_set(record,'{title}',$1::jsonb)", [JSON.stringify("other")])],
  ];
  for (const [label, mutate] of mutations) await matrix(label, mutate);
});

test("matrix: coherent denormalized corruption still fails canonical recomputation", async () => {
  const cases = [
    ["title", "title", "changed"],
    ["amount", "amount", 99],
    ["source URL", "sourceUrl", "https://changed.test/x"],
  ];
  for (const [label, field, value] of cases) await matrix(label, async (f, tenderId) => {
    const column = field === "title" ? "title=$1," : field === "amount" ? "amount=$1," : "";
    const args = field === "sourceUrl" ? [JSON.stringify(value), tenderId] : [value, JSON.stringify(value), tenderId];
    const jsonIndex = field === "sourceUrl" ? 1 : 2;
    await f.p.query(`UPDATE tender SET ${column}record=jsonb_set(record,'{${field}}',$${jsonIndex}::jsonb) WHERE id=$${args.length}`, args);
    await f.p.query(`UPDATE tender_revision SET record=jsonb_set(record,'{${field}}',$1::jsonb)`, [JSON.stringify(value)]);
  });
});

test("matrix: normalizer URL policy and raw-only canary never enter official response", async () => {
  for (const [label, url, expected] of [
    ["credentials", "https://u:p@example.test/x", null],
    ["PII path", "https://example.test/010-1234-5678", null],
    ["PII query", "https://example.test/x?name=010-1234-5678", null],
    ["keys", "https://example.test/x?serviceKey=a&token=b&x=1", "https://example.test/x?x=1"],
  ]) assert.equal(normalizeLiveItem(raw(label, { bidNtceDtlUrl: url }), { operationId: "tender-service", fetchedAt: "2026-09-03T00:00:00.000Z" }).sourceUrl, expected);
  const f = await setup(1);
  try {
    const tenderId = f.rows[0].record.id;
    const source = { ...f.rows[0].source, ntceKindNm: "secretCanary" };
    const record = normalizeLiveItem(source, { operationId: "tender-service", fetchedAt: f.rows[0].observed });
    await f.p.query("UPDATE source_record SET raw=$1 WHERE id='source-0'", [source]);
    await f.p.query("UPDATE tender SET record=$1 WHERE id=$2", [record, tenderId]);
    await f.p.query("UPDATE tender_revision SET record=$1,payload_hash=$2 WHERE entity_id=$3", [record, record.payloadHash, tenderId]);
    const body = JSON.stringify(await f.repo.get({ principal: principal(), tenderId }));
    assert.equal(body.includes("secretCanary"), false);
  } finally { await close(f); }
});

test("matrix: constrained and unit-only malformed rows fail closed", async () => {
  const f = await setup(1);
  try {
    const tenderId = f.rows[0].record.id;
    await f.workflow.execute({ principal: principal(), tenderId, command: { type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID() } });
    await assert.rejects(f.p.query("UPDATE workflow_record SET version=3 WHERE organization_id=$1 AND tender_id=$2", [ids.org, tenderId]));
  } finally { await close(f); }
  const negativeSource = raw("NO-DB", { presmptPrce: "-1" });
  const negativeRecord = normalizeLiveItem(negativeSource, { operationId: "tender-service", fetchedAt: "2026-09-03T00:00:00.000Z" });
  const negative = noDbRow();
  negative.source_raw = negativeSource; negative.record = negativeRecord; negative.revision_record = structuredClone(negativeRecord);
  negative.id = negativeRecord.id; negative.revision_entity_id = negativeRecord.id; negative.payload_hash = negativeRecord.payloadHash;
  negative.notice_ord = negativeRecord.noticeOrd; negative.revision_time = new Date(negativeRecord.revisionTime);
  negative.record.amount = -1; negative.amount = -1;
  assert.equal(negative.notice_no, negativeRecord.noticeNo);
  assert.equal(negative.natural_key, negativeRecord.naturalKey);
  const versionMismatch = noDbRow();
  versionMismatch.state = initialWorkflow();
  versionMismatch.version = 2;
  for (const row of [negative, versionMismatch, { ...noDbRow(), source_as_of: new Date("invalid") }, { ...noDbRow(), revision_id: null }]) {
    const mock = noDbPool([row]);
    await assert.rejects(createPostgresWorkspaceRepository({ pool: mock.pool }).get({ principal: principal(), tenderId: row.id }), { code: "STATE_INVALID" });
  }
});
