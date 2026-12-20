import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServer } from "../src/server.mjs";
import { createWorkflowHttpHandler, sendWorkflowResponse } from "../src/server/workflow-http.mjs";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkflowRepository } from "../src/server/db/postgres-workflow.mjs";
import { WorkflowError } from "../src/domain/workflow.mjs";

const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const configured = process.env.PGTEST_HOST === target.host && process.env.PGTEST_PORT === target.port &&
  process.env.PGWORKFLOW_TEST_DATABASE === target.database;
const pg = configured ? await import("pg") : null;
const ids = {
  org: "11111111-1111-4111-8111-111111111111", other: "22222222-2222-4222-8222-222222222222",
  analyst: "33333333-3333-4333-8333-333333333333", viewer: "44444444-4444-4444-8444-444444444444",
  absent: "55555555-5555-4555-8555-555555555555",
};
const principal = (actorId = ids.analyst, organizationId = ids.org) => ({ actorId, organizationId });
const command = (type, payload, expectedVersion = 1) => ({ type, payload, expectedVersion, requestId: crypto.randomUUID() });
const endpoint = (kind = "workflow", id = "tender") => `/api/v1/tenders/${id}/${kind}`;
const json = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body) });
const digest = async (file) => crypto.createHash("sha256").update(await readFile(file)).digest("hex");
const stop = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
const emptyLive = () => ({ version: 1, current: { tenders: {}, awards: {}, contracts: {} }, fetches: [], checkpoints: {} });
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

function request(server, pathname, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: server.address().port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw), raw }); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function envelope(result, status, code, backend = "POSTGRESQL") {
  assert.equal(result.status, status, result.raw);
  assert.match(result.body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(result.headers["x-request-id"], result.body.requestId);
  assert.equal(result.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(result.body.workflowBackend, backend);
  assert.equal(result.body.authMode, backend === "NOT_CONFIGURED" ? "NOT_CONFIGURED" : "VERIFIED_PRINCIPAL_ADAPTER");
  if (code) {
    assert.deepEqual(Object.keys(result.body.error).sort(), ["code", "details", "message", "requestId"]);
    assert.equal(result.body.error.code, code);
    assert.equal(result.body.error.requestId, result.body.requestId);
    assert.deepEqual(result.body.error.details, {});
    assert.match(result.body.error.message, /[가-힣]/);
  } else assert.equal(Object.hasOwn(result.body, "error"), false);
  assert.doesNotMatch(result.raw, /PRIVATE_SENTINEL|postgres:\/\/|stack|SQL_SECRET/);
}

async function start(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "workflow-http-"));
  const statePath = path.join(directory, "workflow.json");
  await writeFile(statePath, JSON.stringify({ version: 1, dataMode: options.dataMode ?? "LIVE", tenders: {}, auditEvents: [] }));
  const server = await createAppServer({
    dataMode: "LIVE", statePath, liveRepository: { readState: async () => emptyLive() }, ...options,
  });
  await listen(server);
  t.after(async () => { if (server.listening) await stop(server); await rm(directory, { recursive: true, force: true }); });
  return { server, statePath };
}

async function fixture(t) {
  if (!configured || process.env.PGTEST_HOST !== target.host || process.env.PGTEST_PORT !== target.port ||
      process.env.PGWORKFLOW_TEST_DATABASE !== target.database) throw new Error("Workflow HTTP test target must be E only.");
  const pool = new pg.Pool({ host: target.host, port: Number(target.port), database: target.database });
  t.after(() => pool.end());
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const live = createPostgresLiveRepository({ pool });
  await live.migrate();
  await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'http-one','HTTP One'),($2,'http-two','HTTP Two')", [ids.org, ids.other]);
  await pool.query("INSERT INTO source_record(id,operation_id,raw,first_observed_at,last_observed_at,redaction) VALUES('http-src','test','{}',now(),now(),'ALLOWLIST_V1')");
  const record = { id: "tender", businessType: "service", noticeNo: "N", title: "HTTP fixture", amount: 0, publishedAt: null, deadline: null, sourceAsOf: null };
  await pool.query("BEGIN");
  try {
    await pool.query("INSERT INTO tender(id,source,business_type,natural_key,notice_no,current_revision_id,title,record) VALUES('tender','S','service','K','N','http-rev','HTTP fixture',$1)", [record]);
    await pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) VALUES('http-rev','tender','http-src','h','01','CURRENT',$1)", [record]);
    await pool.query("COMMIT");
  } catch (error) { await pool.query("ROLLBACK"); throw error; }
  for (const member of [[ids.org, ids.analyst, "Analyst"], [ids.org, ids.viewer, "Viewer"], [ids.other, ids.analyst, "Analyst"]]) {
    await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,true)", member);
  }
  const repository = createPostgresWorkflowRepository({ pool });
  const calls = { get: 0, execute: 0, events: 0 };
  const wrapped = Object.fromEntries(Object.keys(calls).map((method) => [method, async (input) => {
    calls[method] += 1;
    return repository[method](input);
  }]));
  let identity = principal();
  let sourceCalls = 0;
  const app = await start(t, {
    workflowRepository: wrapped, resolveWorkflowPrincipal: async () => identity,
    liveRepository: { readState: async () => { sourceCalls += 1; return live.readState(); } },
  });
  return { ...app, pool, repository, wrapped, calls, setIdentity: (value) => { identity = value; }, sourceCalls: () => sourceCalls };
}

test("HTTP configuration rejects partial repositories and unsupported server combinations", async () => {
  for (const repository of [undefined, null, {}, { get() {}, execute() {} }]) {
    assert.throws(() => createWorkflowHttpHandler({ workflowRepository: repository }), TypeError);
  }
  const repository = { get() {}, execute() {}, events() {} };
  assert.throws(() => createWorkflowHttpHandler({ workflowRepository: repository, resolvePrincipal: "PRIVATE_SENTINEL" }), TypeError);
  for (const options of [
    { workflowRepository: repository },
    { dataMode: "LIVE", workflowRepository: repository },
    { dataMode: "LIVE", resolveWorkflowPrincipal: async () => principal() },
    { dataMode: "LIVE", liveRepository: { readState() {} }, workflowRepository: {} },
  ]) await assert.rejects(createAppServer(options), TypeError);
});

test("response sender limits metadata, fixes error text and preserves server authority", async (t) => {
  const trace = crypto.randomUUID();
  const server = createServer((req, res) => sendWorkflowResponse(res, 403, {
    error: { code: "FORBIDDEN", message: "PRIVATE_SENTINEL", details: { secret: true } },
    requestId: "forged", authMode: "body", workflowBackend: "body",
  }, {
    requestId: trace, metadata: { dataMode: "LIVE", provenance: { sourceClass: "QA" }, authMode: "metadata", workflowBackend: "metadata", private: "PRIVATE_SENTINEL", requestId: "metadata" },
    authMode: "VERIFIED_PRINCIPAL_ADAPTER", workflowBackend: "POSTGRESQL",
  }));
  await listen(server); t.after(() => stop(server));
  const result = await request(server, "/");
  envelope(result, 403, "FORBIDDEN");
  assert.equal(result.body.requestId, trace);
  assert.equal(result.body.dataMode, "LIVE");
  assert.deepEqual(result.body.provenance, { sourceClass: "QA" });
  assert.equal(Object.hasOwn(result.body, "private"), false);
  assert.throws(() => sendWorkflowResponse({}, 400, { error: "PRIVATE_SENTINEL" }, {}), TypeError);
});

test("unconfigured v1 closes before routing in LIVE and SYNTHETIC, after Host and Origin checks", async (t) => {
  for (const dataMode of ["LIVE", "SYNTHETIC"]) {
    const { server } = await start(t, { dataMode });
    for (const pathname of [endpoint(), "/api/v1/unknown", endpoint("commands")]) {
      envelope(await request(server, pathname, { method: "PUT" }), 503, "AUTH_NOT_CONFIGURED", "NOT_CONFIGURED");
    }
    for (const headers of [{ host: "foreign.test" }, { origin: "http://foreign.test" }]) {
      envelope(await request(server, endpoint("commands"), json(command("START_REVIEW", {}), headers)), 403, "FORBIDDEN", "NOT_CONFIGURED");
    }
  }
});

test("routing and resolver failures never call a repository or refresh legacy data", async (t) => {
  for (const [resolver, status, code] of [
    [undefined, 503, "AUTH_NOT_CONFIGURED"], [async () => null, 401, "UNAUTHORIZED"],
    [async () => { throw new Error("PRIVATE_SENTINEL"); }, 503, "AUTH_UNAVAILABLE"],
  ]) {
    let calls = 0, authCalls = 0, sourceCalls = 0;
    const unexpected = async () => { calls += 1; throw new Error("PRIVATE_SENTINEL"); };
    const { server } = await start(t, {
      workflowRepository: { get: unexpected, execute: unexpected, events: unexpected },
      resolveWorkflowPrincipal: resolver && (async (req) => { authCalls += 1; return resolver(req); }),
      liveRepository: { readState: async () => { sourceCalls += 1; throw new Error("PRIVATE_SENTINEL"); } },
    });
    envelope(await request(server, "/api/v1/unknown"), 404, "NOT_FOUND");
    const method = await request(server, endpoint(), { method: "POST" });
    envelope(method, 405, "METHOD_NOT_ALLOWED"); assert.equal(method.headers.allow, "GET");
    const commandsMethod = await request(server, endpoint("commands"));
    envelope(commandsMethod, 405, "METHOD_NOT_ALLOWED"); assert.equal(commandsMethod.headers.allow, "POST");
    assert.equal(authCalls, 0);
    envelope(await request(server, endpoint()), status, code);
    envelope(await request(server, endpoint("commands"), { method: "POST", body: "{" }), status, code);
    assert.equal(calls, 0); assert.equal(sourceCalls, 0);
  }
  const handler = createWorkflowHttpHandler({ workflowRepository: { get() {}, execute() {}, events() {} } });
  assert.equal(await handler({}, {}, { pathname: "/api/health" }), false);
});

test("real DB HTTP get is read-only; commands replay, persist and keep trace distinct", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  const baseline = await digest(f.statePath);
  f.setIdentity(principal(ids.viewer));
  const initial = await request(f.server, endpoint());
  envelope(initial, 200);
  assert.deepEqual(initial.body.workflow, await f.repository.get({ principal: principal(ids.viewer), tenderId: "tender" }));
  assert.equal((await f.pool.query("SELECT count(*)::int count FROM workflow_record")).rows[0].count, 0);
  assert.equal(f.calls.get, 1);
  f.setIdentity(principal());
  const firstCommand = command("START_REVIEW", {});
  const first = await request(f.server, endpoint("commands"), json(firstCommand, { "x-request-id": "forged" }));
  envelope(first, 200);
  assert.equal(first.body.workflow.state.status, "REVIEWING");
  assert.equal(first.body.workflow.state.version, 2);
  assert.notEqual(first.body.requestId, firstCommand.requestId);
  const replay = await request(f.server, endpoint("commands"), json(firstCommand));
  envelope(replay, 200); assert.deepEqual(replay.body.workflow, first.body.workflow);
  assert.notEqual(replay.body.requestId, first.body.requestId);
  assert.equal((await f.repository.events({ principal: principal(), tenderId: "tender" })).length, 1);
  const favorite = await request(f.server, endpoint("commands"), json(command("SET_FAVORITE", { favorite: true }, 2)));
  envelope(favorite, 200); assert.equal(favorite.body.workflow.state.version, 3);
  assert.equal((await request(f.server, endpoint())).body.workflow.state.favorite, true);
  const noteText = "PRIVATE_NOTE_BODY";
  const note = await request(f.server, endpoint("commands"), json(command("ADD_NOTE", { text: noteText }, 3)));
  envelope(note, 200);
  const events = await request(f.server, endpoint("events") + "?limit=100");
  envelope(events, 200);
  assert.equal(events.body.events.length, 3);
  assert.doesNotMatch(events.raw, /PRIVATE_NOTE_BODY/);
  assert.equal(f.calls.events, 1);
  assert.doesNotMatch(JSON.stringify(f.server.telemetry.snapshot()), /PRIVATE_NOTE_BODY|forged/);
  assert.equal(f.sourceCalls(), 0);
  assert.equal(await digest(f.statePath), baseline);
  await stop(f.server);
  const restarted = await start(t, { workflowRepository: f.repository, resolveWorkflowPrincipal: async () => principal() });
  const persisted = await request(restarted.server, endpoint());
  envelope(persisted, 200); assert.deepEqual(persisted.body.workflow.state, note.body.workflow.state);
  assert.equal(persisted.body.workflow.state.favorite, true);
  assert.equal((await f.pool.query("SELECT 1 AS alive")).rows[0].alive, 1);
});

test("real HTTP CAS chooses its actual winner and rejects conflicting replay without extra audit", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  const commands = [command("SET_FAVORITE", { favorite: true }), command("SET_FAVORITE", { favorite: false })];
  const results = await Promise.all(commands.map((c) => request(f.server, endpoint("commands"), json(c))));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  const winnerIndex = results.findIndex((r) => r.status === 200);
  envelope(results[1 - winnerIndex], 409, "STALE_VERSION");
  const winner = results[winnerIndex];
  const replay = await request(f.server, endpoint("commands"), json(commands[winnerIndex]));
  envelope(replay, 200); assert.deepEqual(replay.body.workflow, winner.body.workflow);
  const conflict = { ...commands[winnerIndex], payload: { favorite: !commands[winnerIndex].payload.favorite } };
  envelope(await request(f.server, endpoint("commands"), json(conflict)), 409, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual((await request(f.server, endpoint())).body.workflow.state, winner.body.workflow.state);
  assert.equal((await f.repository.events({ principal: principal(), tenderId: "tender" })).length, 1);
});

test("HTTP identity is resolver-only and DB membership isolates organizations", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  f.setIdentity(principal(ids.viewer));
  const forged = { "x-local-role": "Admin", "x-local-organization": ids.other, "x-local-actor": ids.analyst };
  envelope(await request(f.server, endpoint("commands"), json(command("START_REVIEW", {}), forged)), 403, "FORBIDDEN");
  for (const [key, value] of [["role", "Admin"], ["organizationId", ids.other], ["actorId", ids.analyst]]) {
    envelope(await request(f.server, endpoint("commands"), json({ ...command("START_REVIEW", {}), [key]: value })), 400, "VALIDATION_ERROR");
  }
  f.setIdentity(principal());
  const saved = await request(f.server, endpoint("commands"), json(command("SET_FAVORITE", { favorite: true })));
  envelope(saved, 200);
  f.setIdentity(principal(ids.analyst, ids.other));
  const other = await request(f.server, endpoint());
  envelope(other, 200); assert.equal(other.body.workflow.state.favorite, false); assert.equal(other.body.workflow.state.version, 1);
  assert.deepEqual((await request(f.server, endpoint("events"))).body.events, []);
  f.setIdentity(principal(ids.absent));
  envelope(await request(f.server, endpoint()), 404, "NOT_FOUND");
  f.setIdentity(principal());
  envelope(await request(f.server, endpoint("workflow", "missing")), 404, "NOT_FOUND");
  assert.equal((await f.repository.events({ principal: principal(), tenderId: "tender" })).length, 1);
});

test("HTTP input validation handles byte limits, JSON, media, ids and query keys", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  const before = await f.repository.get({ principal: principal(), tenderId: "tender" });
  const failures = [
    [endpoint("commands"), { method: "POST", body: "{}" }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    [endpoint("commands"), { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ...["", "{", "null", "[]"].map((body) => [endpoint("commands"), { method: "POST", headers: { "content-type": "application/json" }, body }, 400, "VALIDATION_ERROR"]),
    [endpoint("commands"), json(command("ADD_NOTE", { text: "가".repeat(23000) })), 413, "PAYLOAD_TOO_LARGE"],
    [endpoint("commands"), { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.from([0xff]) }, 400, "VALIDATION_ERROR"],
    [endpoint("workflow", "%ZZ"), {}, 400, "VALIDATION_ERROR"],
    [endpoint("workflow", ""), {}, 400, "VALIDATION_ERROR"],
    [endpoint("workflow", "x".repeat(201)), {}, 400, "VALIDATION_ERROR"],
    [endpoint() + "?role=Admin", {}, 400, "VALIDATION_ERROR"],
    [endpoint("commands") + "?actorId=" + ids.analyst, json(command("START_REVIEW", {})), 400, "VALIDATION_ERROR"],
    ...["0", "101", "1.5", "x", "", "1&limit=2"].map((limit) => [endpoint("events") + "?limit=" + limit, {}, 400, "VALIDATION_ERROR"]),
    [endpoint("events") + "?extra=1", {}, 400, "VALIDATION_ERROR"],
  ];
  for (const [pathname, options, status, code] of failures) envelope(await request(f.server, pathname, options), status, code);
  assert.deepEqual((await f.repository.get({ principal: principal(), tenderId: "tender" })).state, before.state);
  assert.equal((await f.repository.events({ principal: principal(), tenderId: "tender" })).length, 0);
});

test("Host and Origin failures precede auth and writes; legacy denial precedes headers, source and body", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  let authCalls = 0, sourceCalls = 0;
  const app = await start(t, {
    workflowRepository: f.wrapped,
    resolveWorkflowPrincipal: async () => { authCalls += 1; return principal(); },
    liveRepository: { readState: async () => { sourceCalls += 1; throw new Error("PRIVATE_SENTINEL"); } },
  });
  const baseline = await digest(app.statePath);
  for (const headers of [{ host: "foreign.test" }, { origin: "http://foreign.test" }]) {
    envelope(await request(app.server, endpoint("commands"), json(command("START_REVIEW", {}), headers)), 403, "FORBIDDEN");
  }
  assert.equal(authCalls, 0); assert.equal(f.calls.execute, 0);
  for (const [suffix, method] of [["status", "PATCH"], ["favorite", "PUT"], ["memos", "POST"], ["memos/note", "DELETE"]]) {
    const denied = await request(app.server, "/api/tenders/tender/" + suffix, { method, headers: { "x-local-role": "invalid", "x-local-organization": "foreign" }, body: "{" });
    assert.equal(denied.status, 409); assert.equal(denied.body.error, "WORKFLOW_API_REQUIRED");
  }
  assert.equal(sourceCalls, 0); assert.equal(authCalls, 0);
  assert.equal(await digest(app.statePath), baseline);
  assert.equal((await f.pool.query("SELECT count(*)::int count FROM workflow_event")).rows[0].count, 0);
  assert.equal((await f.pool.query("SELECT count(*)::int count FROM workflow_record")).rows[0].count, 0);
});

test("legacy read metadata declares its separate backend while v1 uses PostgreSQL", { skip: !configured }, async (t) => {
  const f = await fixture(t);
  envelope(await request(f.server, endpoint("commands"), json(command("SET_FAVORITE", { favorite: true }))), 200);
  for (const pathname of ["/api/dashboard", "/api/tenders", "/api/tenders/tender"]) {
    const result = await request(f.server, pathname);
    assert.equal(result.status, 200); assert.equal(result.body.workflowBackend, "LEGACY_READ_ONLY");
    assert.equal(result.body.authMode, "LOCAL_DEVELOPMENT");
    if (result.body.tender) assert.equal(result.body.tender.favorite, false);
  }
  envelope(await request(f.server, endpoint()), 200);
  assert.equal(f.sourceCalls(), 3);
});

test("unknown repository failures and closed domain errors emit no raw exception data", async (t) => {
  for (const error of [new Error("PRIVATE_SENTINEL postgres:// SQL_SECRET"), new WorkflowError("STATE_INVALID")]) {
    const fail = async () => { throw error; };
    const { server } = await start(t, { workflowRepository: { get: fail, execute: fail, events: fail }, resolveWorkflowPrincipal: async () => principal() });
    for (const [pathname, options] of [[endpoint(), {}], [endpoint("events"), {}], [endpoint("commands"), json(command("START_REVIEW", {}))]]) {
      envelope(await request(server, pathname, options), 503, error instanceof WorkflowError ? "STATE_INVALID" : "DB_UNAVAILABLE");
    }
  }
});
