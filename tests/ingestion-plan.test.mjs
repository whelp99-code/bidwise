import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { planIngestion, readPlanningState } from "../src/server/ingestion/schedule-plan.mjs";

const now = "2026-09-07T03:00:00.000Z";
const checkpoint = { "tender-service": { windowEnd: "202609061100", completedAt: "2026-09-07T02:59:00.000Z" } };

test("planner is deterministic, immutable, and separates coverage catchup from collection age", () => {
  const input = { checkpoints: checkpoint, fetches: [], now, operations: ["tender-service"] };
  const before = JSON.stringify(input);
  const plan = planIngestion(input);
  assert.deepEqual(plan, planIngestion(input));
  assert.equal(JSON.stringify(input), before);
  assert.equal(plan.jobs[0].reason, "CATCHUP");
  assert.ok(plan.operations[0].coverageLagMinutes > plan.operations[0].collectionAgeMinutes);
  assert.equal(plan.operations[0].nextDueAt, "2026-09-06T03:00:00.000Z");
});

test("planner validates hostile input and preserves diagnostics when paused", () => {
  for (const operations of [["__proto__"], ["constructor"], ["tender-service", "tender-service"]]) assert.throws(() => planIngestion({ now, operations }), (error) => error.code === "INVALID_INPUT");
  assert.throws(() => planIngestion({ now, checkpoints: { "tender-service": { windowEnd: "202699999999", completedAt: now } } }), (error) => error.code === "INVALID_INPUT");
  const paused = planIngestion({ now, paused: true });
  assert.equal(paused.jobs.length, 0);
  assert.equal(paused.operations.every((row) => row.status === "PAUSED"), true);
  assert.throws(() => planIngestion({ now: "not-a-date" }), (error) => error.code === "INVALID_INPUT");
  for (const invalidNow of [null, 0, "2026-02-29T00:00:00Z", "2026-09-07T03:00:00"]) assert.throws(() => planIngestion({ now: invalidNow }), (error) => error.code === "INVALID_INPUT");
  assert.doesNotThrow(() => planIngestion({ now: new Date(now) }));
  assert.doesNotThrow(() => planIngestion({ now, mode: "backfill", from: "202402290000", to: "202402290001", checkpoints: { "tender-service": { windowEnd: "202609061100", completedAt: now } }, operations: ["tender-service"] }));
  assert.doesNotThrow(() => planIngestion({ now, mode: "backfill", from: "202601010000", to: "202601302359", checkpoints: { "tender-service": { windowEnd: "202601302359", completedAt: now } }, operations: ["tender-service"] }));
  assert.throws(() => planIngestion({ now, mode: "backfill", from: "202601010000", to: "202601310000", checkpoints: { "tender-service": { windowEnd: "202601310000", completedAt: now } }, operations: ["tender-service"] }), (error) => error.code === "INVALID_INPUT");
  assert.throws(() => planIngestion({ now, mode: "backfill", from: "202602290000", to: "202603010000" }), (error) => error.code === "INVALID_INPUT");
  assert.doesNotThrow(() => planIngestion({ now, checkpoints: { "award-service": { windowEnd: "202609060000", completedAt: now } }, operations: ["tender-service"] }));
  assert.throws(() => planIngestion({ now, checkpoints: { "unknown-operation": { windowEnd: "202609060000", completedAt: now } } }), (error) => error.code === "INVALID_INPUT");
  assert.throws(() => planIngestion({ now, checkpoints: Object.create({ "tender-service": { windowEnd: "202609060000", completedAt: now } }) }), (error) => error.code === "INVALID_INPUT");
  for (const input of [null, { now, checkpoints: [] }, { now, fetches: {} }]) assert.throws(() => planIngestion(input), (error) => error.code === "INVALID_INPUT");
  for (const fetches of [
    [null], [undefined], [1], ["malformed"], [true],
    [{ operationId: "tender-service", status: "UNKNOWN", window: { start: "202609060000", end: "202609060100" }, completedAt: now }],
    [{ operationId: "tender-service", status: "FAILED", window: { start: "202609060100", end: "202609060000" }, completedAt: now }],
    [{ operationId: "tender-service", status: "FAILED", window: null, completedAt: now }],
    [{ operationId: "tender-service", status: "FAILED", window: [], completedAt: now }],
    [{ operationId: "tender-service", status: "FAILED", window: { start: "202609060000", end: "202609060100" }, completedAt: "2099-01-01T00:00:00.000Z" }],
  ]) assert.throws(() => planIngestion({ now, fetches }), (error) => error.code === "INVALID_INPUT");
});

test("planner fairness favors least recently attempted operations and supports backfill coverage checks", () => {
  const checkpoints = Object.fromEntries(["tender-service", "tender-goods", "tender-construction"].map((id) => [id, { windowEnd: "202609060000", completedAt: "2026-09-06T00:00:00.000Z" }]));
  const plan = planIngestion({ now, checkpoints, fetches: [{ operationId: "tender-service", window: { start: "202609060000", end: "202609060100" }, status: "FAILED", completedAt: "2026-09-01T00:00:00.000Z" }], operations: Object.keys(checkpoints), maxJobs: 1 });
  assert.equal(plan.jobs[0].operationId, "tender-goods");
  assert.throws(() => planIngestion({ now, mode: "backfill", from: "202609010000", to: "202609012359", operations: ["tender-service"] }), (error) => error.code === "COVERAGE_NOT_ESTABLISHED");
});

test("planner keeps KST midnight chunks complete and excludes today-completed reconciliation", () => {
  const checkpoints = { "tender-service": { windowEnd: "202603010100", completedAt: "2026-03-01T00:01:00.000Z" } };
  const backfill = planIngestion({ now: "2026-03-01T00:01:00.000Z", mode: "backfill", from: "202602280000", to: "202603010001", operations: ["tender-service"], checkpoints });
  assert.deepEqual(backfill.jobs.map((job) => job.window), [{ start: "202602280000", end: "202602282359" }, { start: "202603010000", end: "202603010001" }]);
  const reconcile = planIngestion({ now: "2026-03-01T00:01:00.000Z", mode: "reconcile", operations: ["tender-service"], checkpoints, fetches: [{ operationId: "tender-service", status: "SUCCEEDED", window: { start: "202602280000", end: "202602282359" }, completedAt: "2026-03-01T00:00:30.000Z" }] });
  assert.equal(reconcile.jobs.some((job) => job.window.start === "202602280000"), false);
});

test("planner uses actual now for a current-minute completion and KST day boundaries before 09:00 UTC", () => {
  const midnightKstNow = "2026-08-31T15:01:30.000Z";
  const checkpointAtCurrentMinute = {
    "tender-service": { windowEnd: "202608312351", completedAt: "2026-08-31T15:01:20.000Z" },
  };
  const incremental = planIngestion({ now: midnightKstNow, checkpoints: checkpointAtCurrentMinute, operations: ["tender-service"] });
  assert.equal(incremental.operations[0].status, "NOT_DUE");
  const reconciled = planIngestion({
    now: midnightKstNow,
    mode: "reconcile",
    checkpoints: { "tender-service": { windowEnd: "202608312359", completedAt: "2026-08-31T15:00:00.000Z" } },
    operations: ["tender-service"],
    maxJobs: 35,
  });
  assert.equal(reconciled.jobs.length, 7);
  assert.equal(reconciled.jobs[0].window.start, "202608250000");
  assert.equal(reconciled.jobs.at(-1).window.end, "202608312359");
  const dueAtExactSecond = planIngestion({
    now: "2026-09-07T03:00:30.000Z",
    checkpoints: { "tender-service": { windowEnd: "202609071100", completedAt: "2026-09-07T02:00:30.000Z" } },
    operations: ["tender-service"],
  });
  assert.equal(dueAtExactSecond.operations[0].status, "DUE");
  assert.equal(dueAtExactSecond.jobs[0].reason, "CATCHUP");
  assert.equal(dueAtExactSecond.operations[0].collectionAgeMinutes, 60);
  const periodic = planIngestion({
    now,
    checkpoints: { "tender-service": { windowEnd: "202609071130", completedAt: "2026-09-07T00:00:00.000Z" } },
    operations: ["tender-service"],
  });
  assert.equal(periodic.operations[0].nextDueAt, "2026-09-07T01:00:00.000Z");
  assert.equal(periodic.operations[0].status, "DUE");
  assert.equal(periodic.jobs[0].reason, "PERIODIC");
});

test("planner fairness rotates bootstrap and historical windows without changing due diagnostics", () => {
  const operations = ["tender-service", "tender-goods", "tender-construction"];
  const initial = planIngestion({ now, operations, maxJobs: 1 });
  assert.equal(initial.jobs[0].operationId, "tender-service");
  const next = planIngestion({
    now: "2026-09-07T03:01:00.000Z",
    operations,
    maxJobs: 1,
    fetches: [{ operationId: "tender-service", status: "FAILED", window: initial.jobs[0].window, completedAt: now }],
  });
  assert.equal(next.jobs[0].operationId, "tender-goods");
  const historical = planIngestion({
    now,
    mode: "backfill",
    from: "202609010000",
    to: "202609022359",
    operations: ["tender-service"],
    maxJobs: 35,
    checkpoints: { "tender-service": { windowEnd: "202609022359", completedAt: now } },
    fetches: [{ operationId: "tender-service", status: "FAILED", window: { start: "202609010000", end: "202609012359" }, completedAt: "2026-09-01T00:00:00.000Z" }],
  });
  assert.equal(historical.jobs[0].window.start, "202609020000");
  assert.equal(historical.operations[0].status, "DUE");
  const completed = planIngestion({
    now,
    mode: "backfill",
    from: "202609010000",
    to: "202609012359",
    operations: ["tender-service"],
    checkpoints: { "tender-service": { windowEnd: "202609012359", completedAt: now } },
    fetches: [{ operationId: "tender-service", status: "SUCCEEDED", window: { start: "202609010000", end: "202609012359" }, completedAt: now }],
  });
  assert.equal(completed.jobs.length, 0);
});

test("CLI rejects invalid options before DB configuration and imports without execution", () => {
  const run = (args, env = {}) => spawnSync(process.execPath, ["scripts/ingestion-plan.mjs", ...args], { cwd: process.cwd(), env: { ...process.env, ...env }, encoding: "utf8", timeout: 3000 });
  const invalid = run(["--max-jobs", "0"]);
  assert.equal(invalid.status, 2); assert.equal(invalid.stdout, ""); assert.deepEqual(JSON.parse(invalid.stderr).error, { code: "INVALID_INPUT" });
  const missing = run([], { DATABASE_URL: "" });
  assert.equal(missing.status, 2); assert.equal(missing.stdout, ""); assert.deepEqual(JSON.parse(missing.stderr).error, { code: "DB_CONFIG_MISSING" });
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", "import './scripts/ingestion-plan.mjs'"], { cwd: process.cwd(), encoding: "utf8", timeout: 3000 });
  assert.equal(imported.status, 0); assert.equal(imported.stdout, "");
  for (const args of [["--mode", "backfill", "--from", "bad", "--to", "202609010000"], ["--mode", "backfill", "--from", "202609020000", "--to", "202609010000"], ["--mode", "backfill", "--from", "202601010000", "--to", "202601310000"], ["--mode", "backfill", "--from", "202601010000", "--to", "202602010001"], ["--max-jobs", "2", "--max-jobs", "3"]]) {
    const invalidDate = run(args, { DATABASE_URL: "postgres://invalid-host/never-connect" });
    assert.equal(invalidDate.status, 2);
    assert.equal(invalidDate.stdout, "");
    assert.deepEqual(JSON.parse(invalidDate.stderr).error, { code: "INVALID_INPUT" });
  }
});

test("readPlanningState uses only a repeatable read-only projection", async () => {
  const queries = [];
  let released; let connected = 0; let ended = 0;
  const pool = { connect: async () => { connected += 1; return { query: async (sql) => { queries.push(sql); if (sql.startsWith("SELECT operation_id,window_end")) return { rows: [{ operation_id: "tender-service", window_end: "202609070000", completed_at: new Date(now) }] }; if (sql.startsWith("SELECT operation_id,status")) return { rows: [] }; return { rows: [] }; }, release: (reason) => { released = reason; } }; }, end: async () => { ended += 1; } };
  const state = await readPlanningState(pool);
  assert.equal(state.checkpoints["tender-service"].windowEnd, "202609070000");
  assert.match(queries[0], /REPEATABLE READ READ ONLY/);
  assert.equal(queries.some((sql) => /source_record|raw|serviceKey|current/.test(sql)), false);
  assert.equal(connected, 1);
  assert.equal(released, undefined);
  assert.equal(ended, 0);
});

test("readPlanningState closes database errors without exposing causes", async () => {
  let released; const queries = [];
  const pool = { connect: async () => ({ query: async (sql) => { queries.push(sql); if (sql === "ROLLBACK") return { rows: [] }; throw new Error("private dsn"); }, release: (reason) => { released = reason; } }) };
  await assert.rejects(readPlanningState(pool), (error) => error.code === "DB_UNAVAILABLE" && error.message === "DB_UNAVAILABLE");
  assert.deepEqual(queries, ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "ROLLBACK"]);
  assert.equal(released, undefined);
  let rollbackReleased;
  const rollbackFailure = { connect: async () => ({ query: async () => { throw new Error("private dsn"); }, release: (reason) => { rollbackReleased = reason; } }) };
  await assert.rejects(readPlanningState(rollbackFailure), (error) => error.code === "DB_UNAVAILABLE" && error.message === "DB_UNAVAILABLE");
  assert.ok(rollbackReleased instanceof Error);
  const throwRelease = { connect: async () => ({ query: async () => ({ rows: [] }), release: () => { throw new Error("private dsn"); } }) };
  await assert.rejects(readPlanningState(throwRelease), (error) => error.code === "DB_UNAVAILABLE" && error.message === "DB_UNAVAILABLE");
  const malformedRelease = { connect: async () => ({ query: async () => ({ rows: [] }), release: null }) };
  await assert.rejects(readPlanningState(malformedRelease), (error) => error.code === "DB_UNAVAILABLE" && error.message === "DB_UNAVAILABLE");
});
