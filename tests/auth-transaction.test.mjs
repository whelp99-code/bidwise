import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { APIError } from "better-auth/api";
import { createAuthTransactions } from "../src/server/auth/transaction.mjs";

function fake({ fail = null, commit = "COMMIT" } = {}) {
  const calls = []; const releases = [];
  const client = new EventEmitter();
  client.query = async (text, values) => {
    calls.push([text, values]);
    if (fail === text) throw new Error("db");
    return { command: text === "COMMIT" ? commit : "OK", rows: [] };
  };
  client.release = (error) => releases.push(error ?? null);
  return { calls, releases, client, query: client.query, connect: async () => client, options: {} };
}
const sql = (source, text) => source.calls.filter(([query]) => query === text).length;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const fixedError = { code: "AUTH_UNAVAILABLE", message: "AUTH_UNAVAILABLE" };

async function bounded(work, milliseconds = 25000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("TEST_WATCHDOG_EXCEEDED")), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

test("transaction commits one facade-bound query and never owns pool end", async () => {
  const source = fake(); const tx = createAuthTransactions(source);
  await tx.run(() => tx.pool.query("SELECT $1", [1]));
  assert.deepEqual(source.calls.map(([text]) => text), ["BEGIN", "SET LOCAL statement_timeout='5s'", "SET LOCAL lock_timeout='2s'", "SET LOCAL idle_in_transaction_session_timeout='10s'", "SELECT $1", "COMMIT"]);
  await tx.pool.end(); assert.deepEqual(source.releases, [null]);
});

test("swallowed query failure and nested unknown failure roll back", async () => {
  const source = fake({ fail: "SELECT broken" }); const tx = createAuthTransactions(source);
  await assert.rejects(tx.run(async () => { await tx.pool.query("SELECT broken", []).catch(() => undefined); }), { code: "AUTH_UNAVAILABLE" });
  assert.equal(sql(source, "COMMIT"), 0); assert.equal(sql(source, "ROLLBACK"), 1);
  const nested = fake(); const nestedTx = createAuthTransactions(nested);
  await assert.rejects(nestedTx.run(async () => { await nestedTx.run(() => { throw new Error("unknown"); }).catch(() => undefined); }), { code: "AUTH_UNAVAILABLE" });
  assert.equal(sql(nested, "COMMIT"), 0);
});

test("control SQL and bad commit result fail closed", async () => {
  const source = fake(); const tx = createAuthTransactions(source);
  await assert.rejects(tx.run(() => tx.pool.query("COMMIT", [])), { code: "AUTH_UNAVAILABLE" });
  const mismatch = fake({ commit: "ROLLBACK" });
  await assert.rejects(createAuthTransactions(mismatch).run(() => ({ status: 200 })), { code: "AUTH_UNAVAILABLE" });
  assert.equal(sql(mismatch, "COMMIT"), 1);
});

test("nested 5xx poisons an outer catch while APIError 4xx commits then rethrows", async () => {
  const nested = fake(); const tx = createAuthTransactions(nested);
  await assert.rejects(tx.run(async () => { await tx.run(() => new Response(null, { status: 503 })).catch(() => undefined); return new Response(null, { status: 200 }); }), { code: "AUTH_UNAVAILABLE" });
  assert.equal(sql(nested, "COMMIT"), 0);
  const api = fake(); const denied = new APIError("UNAUTHORIZED", { message: "denied" });
  await assert.rejects(createAuthTransactions(api).run(() => { throw denied; }), (error) => error === denied);
  assert.equal(sql(api, "COMMIT"), 1); assert.equal(sql(api, "ROLLBACK"), 0); assert.deepEqual(api.releases, [null]);
});

test("facade rejects non-Promise SQL shapes and a release failure is normalized", async () => {
  const source = fake(); const tx = createAuthTransactions(source);
  await assert.rejects(tx.pool.query("SELECT 1"), { code: "AUTH_UNAVAILABLE" });
  await assert.rejects(tx.pool.query("SELECT 1; SELECT 2", []), { code: "AUTH_UNAVAILABLE" });
  await assert.rejects(tx.pool.query("SELECT $1", { value: 1 }), { code: "AUTH_UNAVAILABLE" });
  await assert.rejects(tx.run(() => tx.pool.query("SELECT $1", [], () => undefined)), { code: "AUTH_UNAVAILABLE" });
  const broken = fake(); broken.client.release = () => { throw new Error("release"); };
  await assert.rejects(createAuthTransactions(broken).run(() => ({ status: 200 })), { code: "AUTH_UNAVAILABLE" });
});

test("deadline is checked before COMMIT dispatch and a COMMIT-time error cannot succeed", async () => {
  const originalNow = Date.now; const clock = fake(); let now = originalNow(); Date.now = () => now;
  try {
    const output = { get status() { now += 30000; return 200; } };
    await assert.rejects(createAuthTransactions(clock).run(() => output), { code: "AUTH_UNAVAILABLE" });
    assert.equal(sql(clock, "COMMIT"), 0);
  } finally { Date.now = originalNow; }
  const event = fake(); const raw = event.client.query;
  event.client.query = async (text, values) => { if (text === "COMMIT") event.client.emit("error", new Error("fixture")); return raw(text, values); };
  await assert.rejects(createAuthTransactions(event).run(() => ({ status: 200 })), { code: "AUTH_UNAVAILABLE" });
  assert.equal(sql(event, "COMMIT"), 1); assert.equal(sql(event, "ROLLBACK"), 0); assert.ok(event.releases[0]);
});

test("pending drain, listener cleanup, late release, and concurrent scopes stay isolated", async () => {
  const pending = fake(); let finish;
  const raw = pending.client.query;
  pending.client.query = (text, values) => text === "SELECT wait" ? new Promise((resolve) => { pending.calls.push([text, values]); finish = resolve; }) : raw(text, values);
  const pendingTx = createAuthTransactions(pending);
  const running = pendingTx.run(() => { pendingTx.pool.query("SELECT wait", []).catch(() => undefined); return {}; });
  try {
    await tick(); assert.equal(sql(pending, "COMMIT"), 0);
    finish({ command: "OK" }); await bounded(running);
  } finally { finish?.({ command: "OK" }); await running.catch(() => undefined); }
  assert.equal(sql(pending, "COMMIT"), 1);
  const errored = fake();
  await assert.rejects(createAuthTransactions(errored).run(() => { errored.client.emit("error", new Error("db")); return {}; }), { code: "AUTH_UNAVAILABLE" });
  assert.equal(errored.client.listenerCount("error"), 0); assert.ok(errored.releases[0]);
  const late = fake(); let deliver;
  const timed = createAuthTransactions({ ...late, connect: () => new Promise((resolve) => { deliver = resolve; }) }).run(() => ({}));
  try { await assert.rejects(bounded(timed, 6500), fixedError); }
  finally { deliver(late.client); await timed.catch(() => undefined); await tick(); }
  assert.equal(late.releases.length, 1); assert.equal(late.calls.length, 0);
  const a = fake(); const b = fake(); let index = 0;
  const tx = createAuthTransactions({ options: {}, connect: async () => [a.client, b.client][index++], query: () => { throw new Error("outside"); } });
  await Promise.all([tx.run(() => tx.pool.query("SELECT $1", ["a"])), tx.run(() => tx.pool.query("SELECT $1", ["b"]))]);
  assert.deepEqual(a.calls.find(([text]) => text === "SELECT $1")[1], ["a"]); assert.deepEqual(b.calls.find(([text]) => text === "SELECT $1")[1], ["b"]);
});

test("real acquisition and whole-transaction deadlines discard each client once", async () => {
  const rejected = (work) => assert.rejects(work, { code: "AUTH_UNAVAILABLE" });
  const acquire = fake(); let deliver;
  const acquisition = createAuthTransactions({ ...acquire, connect: () => new Promise((resolve) => { deliver = resolve; }) }).run(() => ({}));
  const acquireFailure = (async () => {
    try { await rejected(bounded(acquisition, 6500)); }
    finally { deliver(acquire.client); await acquisition.catch(() => undefined); await tick(); }
    assert.equal(acquire.releases.length, 1); assert.equal(acquire.calls.length, 0);
  })();
  const stages = ["BEGIN", "COMMIT", "ROLLBACK", "SELECT hanging", "PENDING_DRAIN"];
  const deadlines = stages.map(async (stage) => {
    const source = fake(); const raw = source.client.query; let finish;
    const target = stage === "PENDING_DRAIN" ? "SELECT hanging" : stage;
    source.client.query = (text, values) => text === target ? new Promise((resolve) => {
      source.calls.push([text, values]); finish = () => resolve({ command: text === "COMMIT" ? "COMMIT" : "OK" });
    }) : raw(text, values);
    const tx = createAuthTransactions(source);
    const work = tx.run(() => {
      if (stage === "ROLLBACK") throw new Error("fixture");
      if (stage === "PENDING_DRAIN") { tx.pool.query("SELECT hanging", []).catch(() => undefined); return {}; }
      return stage === "SELECT hanging" ? tx.pool.query("SELECT hanging", []) : {};
    });
    try {
      await rejected(bounded(work));
      assert.equal(source.releases.length, 1); assert.ok(source.releases[0]);
    } finally { finish?.(); await work.catch(() => undefined); await tick(); }
    assert.equal(source.releases.length, 1);
    assert.equal(sql(source, "COMMIT"), stage === "COMMIT" ? 1 : 0);
  });
  const results = await Promise.allSettled([acquireFailure, ...deadlines]);
  for (const result of results) assert.equal(result.status, "fulfilled", result.reason?.stack);
});

test("outside-scope query normalizes synchronous and asynchronous errors without sentinel leakage", async () => {
  for (const synchronous of [true, false]) {
    const source = fake(); const sentinel = new Error("PRIVATE_PG_SENTINEL"); let calls = 0;
    sentinel.code = "PRIVATE_PG_CODE";
    source.query = () => {
      calls += 1;
      if (synchronous) throw sentinel;
      return Promise.reject(sentinel);
    };
    await assert.rejects(createAuthTransactions(source).pool.query("SELECT 1", []), (error) => {
      assert.equal(error.code, fixedError.code); assert.equal(error.message, fixedError.message);
      assert.notEqual(error, sentinel); assert.equal(error.cause, undefined);
      assert.equal(String(error.stack).includes("PRIVATE_PG"), false);
      return true;
    });
    assert.equal(calls, 1); assert.deepEqual(source.releases, []);
  }
});

test("closed-scope background query rejects before dispatch", async () => {
  const source = fake(); const tx = createAuthTransactions(source); let proceed; let task;
  const trigger = new Promise((resolve) => { proceed = resolve; });
  try {
    await tx.run(() => {
      task = trigger.then(() => tx.pool.query("SELECT late", []));
      task.catch(() => undefined); return {};
    });
    assert.equal(sql(source, "COMMIT"), 1); assert.deepEqual(source.releases, [null]);
    proceed(); await assert.rejects(task, fixedError);
    assert.equal(sql(source, "SELECT late"), 0); assert.equal(source.releases.length, 1);
  } finally { proceed(); await task?.catch(() => undefined); }
});

test("swallowed pending rejection during closing poisons the transaction", async () => {
  const source = fake(); const raw = source.client.query; let rejectQuery; let swallowed = 0;
  source.client.query = (text, values) => text === "SELECT pending" ? new Promise((_, reject) => {
    source.calls.push([text, values]); rejectQuery = reject;
  }) : raw(text, values);
  const tx = createAuthTransactions(source);
  const work = tx.run(() => {
    tx.pool.query("SELECT pending", []).catch(() => { swallowed += 1; }); return { status: 200 };
  });
  const failure = assert.rejects(bounded(work), fixedError);
  try {
    await tick(); assert.equal(sql(source, "SELECT pending"), 1);
    assert.equal(sql(source, "COMMIT"), 0); assert.equal(source.releases.length, 0);
  } finally { rejectQuery?.(new Error("PRIVATE_PENDING")); await failure; }
  assert.equal(swallowed, 1); assert.equal(sql(source, "COMMIT"), 0);
  assert.equal(sql(source, "ROLLBACK"), 1); assert.equal(source.releases.length, 1);
  assert.ok(source.releases[0]); assert.equal(source.client.listenerCount("error"), 0);
});

test("connect, BEGIN, COMMIT, and ROLLBACK rejected promises fail closed", async (t) => {
  for (const stage of ["connect", "BEGIN", "COMMIT", "ROLLBACK"]) {
    await t.test(stage, async () => {
      const source = fake(); const raw = source.client.query; let rejectedCalls = 0;
      const reject = () => { rejectedCalls += 1; return Promise.reject(new Error("PRIVATE_STAGE")); };
      if (stage === "connect") source.connect = reject;
      else source.client.query = (text, values) => {
        if (text !== stage) return raw(text, values);
        source.calls.push([text, values]); return reject();
      };
      await assert.rejects(bounded(createAuthTransactions(source).run(() => {
        if (stage === "ROLLBACK") throw new Error("rollback trigger");
        return { status: 200 };
      })), fixedError);
      assert.equal(rejectedCalls, 1);
      assert.equal(sql(source, "COMMIT"), stage === "COMMIT" ? 1 : 0);
      assert.equal(sql(source, "ROLLBACK"), stage === "connect" ? 0 : 1);
      assert.equal(source.releases.length, stage === "connect" ? 0 : 1);
      if (stage !== "connect") assert.ok(source.releases[0]);
      else assert.equal(source.calls.length, 0);
      assert.equal(source.client.listenerCount("error"), 0);
    });
  }
});

test("impostor 403 and nested status-wrapper 503 cannot commit", async () => {
  const impostor = fake();
  await assert.rejects(createAuthTransactions(impostor).run(() => {
    throw Object.assign(new Error("PRIVATE_IMPOSTOR"), { status: 403, statusCode: 403 });
  }), fixedError);
  assert.equal(sql(impostor, "COMMIT"), 0); assert.equal(sql(impostor, "ROLLBACK"), 1);
  const wrapper = fake(); const tx = createAuthTransactions(wrapper);
  await assert.rejects(tx.run(async () => {
    await tx.run(() => ({ response: {}, status: 503 })).catch(() => undefined);
    return { status: 200 };
  }), fixedError);
  assert.equal(sql(wrapper, "COMMIT"), 0); assert.equal(sql(wrapper, "ROLLBACK"), 1);
});
