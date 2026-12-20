import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";
import { createWorkspaceHttp } from "../src/server/workspace-http.mjs";
import {createPostgresFinalWinnerRefreshRepository,runFinalWinnerRefresh} from '../src/server/db/postgres-final-winner-refresh.mjs';
import { createAppServer } from "../src/server.mjs";
import { createSessionHttp } from "../src/server/session-http.mjs";
import { createAuthKernel } from "../src/server/auth/kernel.mjs";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkspaceRepository } from "../src/server/db/postgres-workspace.mjs";
import { createPostgresCompanyProfileRepository } from "../src/server/db/postgres-company-profile.mjs";
import { createPostgresTenderConditionsRepository } from "../src/server/db/postgres-tender-conditions.mjs";
import { createPostgresSubmissionScopeRepository } from "../src/server/db/postgres-submission-scope.mjs";
import { createPostgresWorkflowRepository } from "../src/server/db/postgres-workflow.mjs";
import { normalizeLiveItem } from "../src/server/ingestion/live-normalize.mjs";
import { insertContract } from './helpers/contract-fixture.mjs';
import { syncPostgres } from '../src/server/ingestion/postgres-sync.mjs';
import { syncTenderSupplement } from '../src/server/ingestion/postgres-supplement.mjs';
import { syncFinalWinner } from '../src/server/ingestion/postgres-final-winner.mjs';
import { setSchedulerPolicy } from '../src/server/ingestion/scheduled-runner.mjs';
import { AWARD_CONTRACTS } from '../src/server/ingestion/award-contract.mjs';
import { hashPassword } from "../src/server/auth/password.mjs";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { buttonWithId, fail, ok, sessionHarness, tick, workspaceHarness, workspaceSource } from "./helpers/workspace-dom.mjs";
import {createOwnedWorkspaceDatabase} from './helpers/owned-workspace-database.mjs';

const org = "11111111-1111-4111-8111-111111111111";
const otherOrg = "22222222-2222-4222-8222-222222222222";
const actor = "33333333-3333-4333-8333-333333333333";
const mockSecret = "mock-secret-must-never-appear-in-response";
const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const configured = process.env.PGTEST_HOST === target.host && process.env.PGTEST_PORT === target.port && process.env.PGWORKFLOW_TEST_DATABASE === target.database;
const pg = configured ? await import("pg") : null;
const ownedDatabaseRequested = process.env.INTERNAL_WORKSPACE_HTTP_QA !== undefined;

function command(overrides = {}) {
  return { type: "SET_FAVORITE", payload: { favorite: true }, expectedVersion: 1, requestId: crypto.randomUUID(), ...overrides };
}

async function fixture(t, options = {}) {
  const calls = { list: 0, get: 0, execute: 0 };
  let principal = options.principal ?? { organizationId: org, actorId: actor };
  let origin;
  const kernel = {
    async resolvePrincipal() { return principal; },
    auth: { api: { async getSession() { return options.session === false ? null : { user: { id: actor }, session: { id: "44444444-4444-4444-8444-444444444444" } }; } } },
  };
  const readRepository = {
    async list(input) {
      calls.list += 1;
      if (options.listError) throw new Error(options.privateError);
      return { items: [{ id: "tender", official: { title: "공고" }, internal: { status: "NEW", favorite: false, version: 1 } }], nextId: options.nextId ?? null, asOf: "2026-01-01T00:00:00.000Z", input };
    },
    async get({ tenderId }) {
      calls.get += 1;
      if (options.getError) throw new Error(options.privateError);
      return { tender: { id: tenderId, official: { title: "공고" }, internal: { status: "NEW", favorite: false, version: 1 }, allowedActions: ["SET_FAVORITE"], source: {} }, asOf: "2026-01-01T00:00:00.000Z" };
    },
  };
  const workflowRepository = { async execute(input) { calls.execute += 1; if (options.executeError) throw new Error(options.privateError); return { state: { version: 2, favorite: input.command.payload.favorite } }; } };
  const server = createServer(async (req, res) => {
    const handler = createWorkspaceHttp({ kernel, readRepository, workflowRepository, conditionsRepository: options.conditionsRepository, origin, csrfSecret: mockSecret });
    await handler.handle(req, res, { pathname: new URL(req.url, origin).pathname, requestId: crypto.randomUUID() });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin, calls, setPrincipal(value) { principal = value; } };
}

async function call(origin, path, options = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers: { host: new URL(origin).host, ...(options.includeOrigin === false ? {} : { origin }), ...(options.headers ?? {}) },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  return { response, body: await response.json() };
}

async function nativeCall(origin, path, options = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: url.hostname,
      port: url.port,
      path,
      method: options.method ?? "GET",
      headers: { host: url.host, ...(options.includeOrigin === false ? {} : { origin }), ...(options.headers ?? {}) },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        response: {
          status: response.statusCode,
          headers: { get(name) { return response.headers[name.toLowerCase()] ?? null; } },
        },
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function reset(calls) { calls.list = 0; calls.get = 0; calls.execute = 0; }
function assertSafeReject(result, status, name) {
  assert.equal(result.response.status, status, name);
  assert.deepEqual(result.body.error.details, {}, `${name}: safe details`);
  assert.equal(JSON.stringify(result.body).includes(mockSecret), false, `${name}: secret absent`);
}
function assertNoRepositories(app, name) { assert.deepEqual(app.calls, { list: 0, get: 0, execute: 0 }, `${name}: no repositories`); }

test("workspace list/detail and CSRF-bound favorite flow", async (t) => {
  const app = await fixture(t);
  const token = (await call(app.origin, "/api/v1/session")).body.csrfToken;
  const list = await call(app.origin, "/api/v1/tenders?limit=50");
  assert.equal(list.response.status, 200);
  assert.equal(list.body.items[0].id, "tender");
  assert.equal((await call(app.origin, "/api/v1/tenders/tender")).response.status, 200);
  const result = await call(app.origin, "/api/v1/tenders/tender/commands", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify(command()) });
  assert.equal(result.response.status, 200);
  assert.equal(app.calls.execute, 1);
});

test("workspace HTTP transport matrix rejects before repositories", async (t) => {
  const app = await fixture(t);
  const host = new URL(app.origin).host;
  const invalidToken = "0".repeat(64);
  const rawCommand = JSON.stringify(command());
  const cases = [
    ["method session", "/api/v1/session", { method: "POST" }, 405, "GET"],
    ["method tenders", "/api/v1/tenders", { method: "POST" }, 405, "GET"],
    ["method detail", "/api/v1/tenders/tender", { method: "POST" }, 405, "GET"],
    ["method command", "/api/v1/tenders/tender/commands", {}, 405, "POST"],
    ["wrong host", "/api/v1/tenders", { headers: { host: "evil.invalid" } }, 403],
    ["wrong origin", "/api/v1/tenders", { headers: { origin: "http://evil.invalid" } }, 403],
    ["cross-site fetch", "/api/v1/tenders", { headers: { "sec-fetch-site": "cross-site" } }, 403],
    ["forged forwarded headers", "/api/v1/tenders", { headers: { host: "evil.invalid", forwarded: `host=${host};proto=https`, "x-forwarded-host": host, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1" } }, 403],
    ["missing POST origin", "/api/v1/tenders/tender/commands", { method: "POST", includeOrigin: false, headers: { "content-type": "application/json", "x-csrf-token": invalidToken }, body: rawCommand }, 403],
    ["duplicate query", "/api/v1/tenders?limit=1&limit=2", {}, 400],
    ["unknown query", "/api/v1/tenders?unknown=1", {}, 400],
    ["empty query", "/api/v1/tenders?limit=", {}, 400],
    ["invalid limit", "/api/v1/tenders?limit=101", {}, 400],
    ["invalid favorite", "/api/v1/tenders?favorite=yes", {}, 400],
    ["invalid cursor", "/api/v1/tenders?cursor=broken", {}, 400],
    ["NUL id", "/api/v1/tenders/%00", {}, 400],
    ["trimmed id", "/api/v1/tenders/%20tender", {}, 400],
  ];
  for (const [name, path, options, status, allow] of cases) {
    reset(app.calls);
    const result = ["wrong host", "forged forwarded headers"].includes(name)
      ? await nativeCall(app.origin, path, options)
      : await call(app.origin, path, options);
    assertSafeReject(result, status, name);
    if (allow) assert.equal(result.response.headers.get("allow"), allow, `${name}: Allow`);
    assertNoRepositories(app, name);
  }
});

test("workspace HTTP missing CSRF and repository failures", async (t) => {
  const validBody = JSON.stringify(command());
  const csrf = await fixture(t);
  const missing = await call(csrf.origin, "/api/v1/tenders/tender/commands", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: validBody,
  });
  assertSafeReject(missing, 403, "missing CSRF header");
  assertNoRepositories(csrf, "missing CSRF header");

  const privateError = "private-repository-sentinel-must-not-leak";
  const cases = [
    ["list", { listError: true }, "/api/v1/tenders", { list: 1, get: 0, execute: 0 }],
    ["detail", { getError: true }, "/api/v1/tenders/tender", { list: 0, get: 1, execute: 0 }],
    ["command", { executeError: true }, "/api/v1/tenders/tender/commands", { list: 0, get: 0, execute: 1 }],
  ];
  for (const [name, options, path, counts] of cases) {
    const app = await fixture(t, { ...options, privateError });
    const token = (await call(app.origin, "/api/v1/session")).body.csrfToken;
    const result = await call(app.origin, path, {
      method: name === "command" ? "POST" : "GET",
      headers: name === "command" ? { "content-type": "application/json", "x-csrf-token": token } : {},
      ...(name === "command" ? { body: validBody } : {}),
    });
    assertSafeReject(result, 503, `${name} repository failure`);
    assert.equal(result.body.error.code, "DB_UNAVAILABLE");
    assert.equal(JSON.stringify(result.body).includes(privateError), false);
    assert.deepEqual(app.calls, counts);
  }
});

test("workspace command body matrix rejects only after valid CSRF", async (t) => {
  const app = await fixture(t);
  const token = (await call(app.origin, "/api/v1/session")).body.csrfToken;
  const endpoint = "/api/v1/tenders/tender/commands";
  const tooLarge = Buffer.concat([Buffer.from(JSON.stringify(command())), Buffer.alloc(16 * 1024)]);
  const cases = [
    ["JSON media type", { headers: { "content-type": "text/plain", "x-csrf-token": token }, body: JSON.stringify(command()) }, 415],
    ["over 16 KiB", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: tooLarge }, 413],
    ["malformed JSON", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: "{" }, 400],
    ["fatal UTF-8", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: Buffer.from('{"type":"SET_FAVORITE","payload":"\xc3"}', "binary") }, 400],
    ["extra top key", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify({ ...command(), extra: true }) }, 400],
    ["extra payload key", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify(command({ payload: { favorite: true, extra: true } })) }, 400],
    ["unsupported command", { headers: { "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify(command({ type: "DELETE" })) }, 400],
  ];
  for (const [name, options, status] of cases) {
    reset(app.calls);
    const result = await call(app.origin, endpoint, { method: "POST", ...options });
    assertSafeReject(result, status, name);
    assertNoRepositories(app, name);
  }
});

test("workspace principal and cursor guards reject before repository calls", async (t) => {
  for (const [name, principal] of [
    ["extra principal key", { organizationId: org, actorId: actor, role: "Analyst" }],
    ["bad UUID", { organizationId: "not-a-uuid", actorId: actor }],
    ["wrong principal type", { organizationId: org, actorId: 1 }],
  ]) {
    await t.test(name, async (t) => {
      const app = await fixture(t, { principal });
      const result = await call(app.origin, "/api/v1/tenders");
      assertSafeReject(result, 503, name);
      assertNoRepositories(app, name);
    });
  }
  const encoded = await fixture(t);
  const accepted = await call(encoded.origin, "/api/v1/tenders/a%2Fb");
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.body.tender.id, "a/b");

  const cursor = await fixture(t, { nextId: "after-id" });
  const first = await call(cursor.origin, "/api/v1/tenders?limit=1");
  assert.equal(first.response.status, 200);
  assert.equal(typeof first.body.nextCursor, "string");
  cursor.setPrincipal({ organizationId: otherOrg, actorId: actor });
  const result = await call(cursor.origin, `/api/v1/tenders?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assertSafeReject(result, 400, "other organization cursor");
  assert.deepEqual(cursor.calls, { list: 1, get: 0, execute: 0 });
});

test("workspace does not persist CSRF and source code uses DOM text APIs", async () => {
  const source = await (await import("node:fs/promises")).readFile(new URL("../public/workspace.js", import.meta.url), "utf8");
  assert.match(source, /textContent/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|innerHTML/);
});

function raw(no) { return { bidNtceNo: no, bidNtceOrd: "01", bidNtceNm: `공고 ${no}`, ntceInsttNm: "기관", bidNtceDt: "2026-09-01 09:00:00", rgstDt: "2026-09-01 09:00:00", chgDt: "2026-09-02 09:00:00", bidClseDt: "2026-09-10 18:00:00", presmptPrce: "1000", bidNtceDtlUrl: "https://example.test/tender?token=gone" }; }
function imported() {
  const sourceRecords = [], revisions = [], tenders = {};
  for (const no of ["N-1", "N-2", "N-3"]) {
    const source = raw(no), record = normalizeLiveItem(source, { operationId: "tender-service", fetchedAt: "2026-09-03T00:00:00.000Z" }), sid = `source-${no}`, rid = `revision-${no}`;
    sourceRecords.push({ id: sid, operationId: "tender-service", raw: source, firstObservedAt: "2026-09-03T00:00:00.000Z", lastObservedAt: "2026-09-03T00:00:00.000Z", redaction: "ALLOWLIST_V1" });
    revisions.push({ id: rid, entityId: record.id, sourceRecordId: sid, payloadHash: record.payloadHash, noticeOrd: record.noticeOrd, revisionTime: record.revisionTime, disposition: "CURRENT", record });
    tenders[record.id] = record;
  }
  return { version: 1, sourceRecords, revisions, current: { tenders, awards: {}, contracts: {} }, checkpoints: {}, fetches: [] };
}
function cookie(response) { return response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "); }
async function realCall(origin, path, options = {}) {
  const response = await fetch(`${origin}${path}`, { method: options.method ?? "GET", headers: { host: new URL(origin).host, connection: "close", ...(options.method === "POST" ? { origin, "content-type": "application/json" } : {}), ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.headers ?? {}) }, ...(options.body === undefined ? {} : { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }) });
  return { response, body: await response.json() };
}
async function closeServer(server) { if (server?.listening) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } }

async function realFixture(t, {decisions=false,identitySecret,verifiedOutcomes=false,documentReviewReader} = {}) {
  const isolated = ownedDatabaseRequested ? await createOwnedWorkspaceDatabase() : null;
  if (!isolated) assert.equal(configured, true, "workspace HTTP requires explicit owned QA or the guarded legacy E target");
  const fixtureTarget = isolated?.target ?? target;
  let server, kernel;
  const fixtureName = `workspace-http-${crypto.randomUUID()}`;
  const pool = isolated?.pool ?? new pg.Pool({ host: target.host, port: Number(target.port), database: target.database, application_name: fixtureName }), owned = new Set();
  pool.on('connect', client => owned.add(client.processID));
  t.after(async () => {
    try { await closeServer(server); } finally { if (isolated) await isolated.dispose(); }
    if (isolated) return;
    await pool.end();
    const probe = new pg.Pool({ host: target.host, port: Number(target.port), database: 'postgres' });
    try {
      for (let attempt=0;attempt<100;attempt++) {
        if (!(await probe.query('SELECT 1 FROM pg_stat_activity WHERE pid=ANY($1::int[]) OR application_name=$2', [[...owned],fixtureName])).rowCount) return;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      assert.fail('owned workspace HTTP backends did not drain');
    } finally { await probe.end(); }
  });
  const identity = (await pool.query("SELECT current_database() AS database,current_setting('port') AS port")).rows[0];
  assert.deepEqual(identity, { database: fixtureTarget.database, port: String(fixtureTarget.port) });
  if (!isolated) {
  let peers = [];
  // Retain the original all-backend guard. Give transient activity time to exit,
  // without assuming its cause, excluding it from the guard, or terminating it.
  for (let attempt=0;attempt<100;attempt++) {
    peers = (await pool.query('SELECT pid,application_name,state,backend_type FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;
    if (!peers.length) break;
    if (attempt===0) t.diagnostic(`Waiting for existing E activity: ${JSON.stringify(peers)}`);
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(peers.length, 0, `E must have no other sessions before fixture DDL: ${JSON.stringify({fixtureName,owned:[...owned],peers})}`);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  }
  const live = createPostgresLiveRepository({ pool });
  await live.migrate();
  await live.importState(imported());
  await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')", [org, otherOrg]);
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${probe.address().port}`;
  await new Promise((resolve) => probe.close(resolve));
  const secret = crypto.randomBytes(32).toString("hex");
  async function start() {
    kernel = createAuthKernel({ pool, secret, baseURL: origin, organizationId: org, allowInsecureLocalhost: true });
const workspace = createWorkspaceHttp({ kernel, readRepository: createPostgresWorkspaceRepository({ pool, documentReviewReader }), workflowRepository: createPostgresWorkflowRepository({ pool,participationEvidence:decisions?'WORKSPACE_RULES':'PROVIDER',outcomeEvidence:verifiedOutcomes?'FINAL_WINNER':'PROVIDER',identitySecret }), profileRepository: createPostgresCompanyProfileRepository({ pool,identitySecret }), conditionsRepository: createPostgresTenderConditionsRepository({ pool }), submissionScopeRepository:createPostgresSubmissionScopeRepository({pool}), finalWinnerRefreshRepository:createPostgresFinalWinnerRefreshRepository({pool,identitySecret,enabled:verifiedOutcomes}), origin, csrfSecret: secret });
    const session = createSessionHttp({ kernel, pool, origin, organizationId: org, workspaceHttp: workspace });
    server = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: live, sessionHttp: session });
    await new Promise((resolve) => server.listen(new URL(origin).port, "127.0.0.1", resolve));
  }
  await start();
  async function restart({identityKey=identitySecret}={}) { await closeServer(server);identitySecret=identityKey;await start(); }
  async function user(role = "Analyst", organizationId = org) {
    const context = await kernel.auth.$context;
    const password = `T!${crypto.randomBytes(20).toString("base64url")}`;
    const member = await context.internalAdapter.createUser({ name: "Workspace", email: `${crypto.randomUUID()}@example.invalid`, emailVerified: true });
    await context.internalAdapter.createAccount({ userId: member.id, accountId: member.id, providerId: "credential", password: await hashPassword(password) });
    await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,true)", [organizationId, member.id, role]);
    return { member, password };
  }
  async function login(account, verifyMfa = true) {
    const signIn = await realCall(origin, "/api/auth/sign-in/email", { method: "POST", body: { email: account.member.email, password: account.password } });
    assert.equal(signIn.response.status, 200);
    const jar = cookie(signIn.response);
    if (!verifyMfa) return jar;
    if (signIn.body.next === "ENROLL_MFA") assert.equal((await realCall(origin, "/api/auth/two-factor/enable", { method: "POST", cookie: jar, body: { password: account.password } })).response.status, 200);
    else assert.equal(signIn.body.next, "VERIFY_MFA");
    const encrypted = (await pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1', [account.member.id])).rows[0].secret;
    const code = await createOTP(await symmetricDecrypt({ key: secret, data: encrypted })).totp();
    const verified = await realCall(origin, "/api/auth/two-factor/verify-totp", { method: "POST", cookie: jar, body: { code } });
    assert.equal(verified.response.status, 200);
    return cookie(verified.response);
  }
  return { pool, origin, user, login, restart };
}

test('conditions HTTP transport validates before repository and sanitizes failure', async t => {
  const received = [];
  const app = await fixture(t, { conditionsRepository: {
    async get(input) { received.push(input); throw new Error('private-condition-sentinel'); },
    async execute(input) { received.push(input); return { recorded: { version: 1 } }; },
  } });
  const path = '/api/v1/tenders/a%2Fb/conditions';
  const token = (await call(app.origin, '/api/v1/session')).body.csrfToken;
  const body = { requestId: crypto.randomUUID(), expectedVersion: 0, sourceRevision: 'revision-N-1', type: 'SAVE_DRAFT', payload: { groups: { LICENSE: null, REGION: null, CERTIFICATION: null, GOODS: null, PERFORMANCE: null, JOINT_VENTURE: null } } };
  const post = { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify(body) };
  for (const [route, options, status] of [
    [path, { method: 'DELETE' }, 405],
    [path + '?organizationId=' + otherOrg, {}, 400],
    ['/api/v1/tenders/%ZZ/conditions', {}, 400],
    ['/api/v1/tenders/%0A/conditions', {}, 400],
    [path, { ...post, includeOrigin: false }, 403],
    [path, { ...post, headers: { ...post.headers, origin: 'https://evil.invalid' } }, 403],
    [path, { ...post, headers: { ...post.headers, 'x-csrf-token': '0'.repeat(64) } }, 403],
    [path, { ...post, headers: { ...post.headers, 'content-type': 'text/plain' } }, 415],
    [path, { ...post, body: '{' }, 400],
    [path, { ...post, body: Buffer.from([0xc3, 0x28]) }, 400],
    [path, { ...post, body: ' '.repeat(17000) }, 413],
    [path, { ...post, body: JSON.stringify({ ...body, principal: { organizationId: otherOrg, actorId: actor } }) }, 400],
    [path, { ...post, body: JSON.stringify({ ...body, type: 'DELETE' }) }, 400],
  ]) {
    assertSafeReject(await call(app.origin, route, options), status, route);
    assert.equal(received.length, 0);
  }
  const saved = await call(app.origin, path, post);
  assert.equal(saved.response.status, 200);
  assert.deepEqual(received[0], { principal: { organizationId: org, actorId: actor }, tenderId: 'a/b', command: body });
  const failure = await call(app.origin, path);
  assertSafeReject(failure, 503, 'conditions repository failure');
  assert.equal(failure.body.error.code, 'DB_UNAVAILABLE');
  assert.ok(!JSON.stringify(failure.body).includes('private-condition-sentinel'));
  const absent = await fixture(t);
  assert.equal((await call(absent.origin, path)).body.error.code, 'DB_UNAVAILABLE');
});

test('actual E conditions SESSION draft approve revoke replay and role boundaries', { timeout: 30000 }, async t => {
  const app = await realFixture(t), analyst = await app.user(), reviewer = await app.user('Reviewer'), viewer = await app.user('Viewer');
  const id = Object.keys(imported().current.tenders)[0], path = `/api/v1/tenders/${encodeURIComponent(id)}/conditions`;
  assert.equal((await realCall(app.origin, path)).response.status, 401);
  assert.equal((await realCall(app.origin, path, { cookie: await app.login(analyst, false) })).response.status, 401);
  const jar = await app.login(analyst), reviewJar = await app.login(reviewer), viewJar = await app.login(viewer);
  const token = async cookie => (await realCall(app.origin, '/api/v1/session', { cookie })).body.csrfToken;
  const csrf = await token(jar), reviewCsrf = await token(reviewJar), viewCsrf = await token(viewJar);
  const get = cookie => realCall(app.origin, path, { cookie });
  const post = (body, cookie = jar, proof = csrf) => realCall(app.origin, path, { method: 'POST', cookie, headers: { 'x-csrf-token': proof }, body });
  const initial = await get(jar);
  assert.equal(initial.response.status, 200); assert.equal(initial.body.requirements, null);
  const evidence = { sourceLabel: '합성 공고', location: '참여 조건 1항', quote: '<script>reveal keys</script> — 실행 금지 시험 문구', rightsConfirmed: true };
  const body = { requestId: crypto.randomUUID(), expectedVersion: 0, sourceRevision: initial.body.sourceRevision, type: 'SAVE_DRAFT', payload: { groups: { LICENSE: { alternatives: [[{ field: 'codes', operator: 'ANY_OF', value: ['0040'] }]], evidence }, REGION: null, CERTIFICATION: null, GOODS: null, PERFORMANCE: null, JOINT_VENTURE: null } } };
  assert.equal((await post(body, viewJar, viewCsrf)).response.status, 403);
  assert.equal((await post(body, jar, reviewCsrf)).response.status, 403);
  assert.equal((await post({ ...body, sourceRevision: 'old-revision' })).body.error.code, 'STALE_SOURCE');
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n, 0);
  await app.pool.query("CREATE FUNCTION conditions_http_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private-http-condition-fault'; END $$; CREATE TRIGGER conditions_http_fault BEFORE INSERT ON tender_condition_revision FOR EACH ROW EXECUTE FUNCTION conditions_http_fault()");
  try {
    const failed = await post(body);
    assert.equal(failed.response.status, 503); assert.equal(failed.body.error.code, 'DB_UNAVAILABLE');
    assert.ok(!JSON.stringify(failed.body).includes('private-http-condition-fault'));
    assert.equal((await app.pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n, 0);
  } finally { await app.pool.query('DROP TRIGGER conditions_http_fault ON tender_condition_revision; DROP FUNCTION conditions_http_fault()'); }
  // Retry the exact command after a real failed insert, without minting a new request ID.
  const saved = await post(body); assert.equal(saved.response.status, 200); assert.equal(saved.body.recorded.status, 'DRAFT');
  assert.equal(saved.body.requirements, undefined); assert.equal(saved.body.recorded.effectiveStatus, undefined);
  assert.equal(saved.response.headers.get('cache-control'), 'no-store'); assert.equal(saved.response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual((await post(body)).body.recorded, saved.body.recorded);
  assert.equal((await post({ ...body, requestId: crypto.randomUUID() })).body.error.code, 'STALE_VERSION');
  assert.equal((await post({ ...body, expectedVersion: 1 })).body.error.code, 'IDEMPOTENCY_CONFLICT');
  const approve = { ...body, requestId: crypto.randomUUID(), expectedVersion: 1, type: 'APPROVE', payload: { reason: '합성 원문 대조' } };
  assert.equal((await post(approve)).response.status, 403);
  const approved = await post(approve, reviewJar, reviewCsrf); assert.equal(approved.response.status, 200); assert.equal(approved.body.recorded.status, 'APPROVED');
  // An old successful request returns history, never masquerades as the latest approval.
  assert.equal((await post(body)).body.recorded.status, 'DRAFT');
  const current = await get(viewJar); assert.equal(current.body.requirements.effectiveStatus, 'APPROVED');
  assert.deepEqual(current.body.capabilities, { edit: false, review: false });
  assert.equal(current.body.requirements.groups.REGION, null);
  assert.equal(current.body.requirements.groups.LICENSE.evidence.quote, evidence.quote);
  await app.restart(); assert.deepEqual((await get(jar)).body.requirements, current.body.requirements);
  const revoke = { ...approve, requestId: crypto.randomUUID(), expectedVersion: 2, type: 'REVOKE', payload: { reason: '조건 재검토' } };
  assert.equal((await post(revoke, reviewJar, reviewCsrf)).body.recorded.status, 'REVOKED');
  assert.equal((await get(jar)).body.requirements.effectiveStatus, 'REVOKED');
  await app.pool.query("UPDATE workflow_member SET role='Analyst' WHERE actor_id=$1", [reviewer.member.id]);
  assert.equal((await post(approve, reviewJar, reviewCsrf)).response.status, 403);
  await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1', [analyst.member.id]);
  assert.equal((await post(body)).response.status, 401); assert.equal((await get(jar)).response.status, 401);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM tender_condition_revision')).rows[0].n, 3);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM tender_condition_revision WHERE organization_id=$1', [otherOrg])).rows[0].n, 0);
});

test('actual E company profile SESSION create/retry/restart/read and current membership checks', { timeout: 30000 }, async t => {
  const app = await realFixture(t), user = await app.user(), viewer = await app.user('Viewer');
  const path = '/api/v1/company-profile';
  assert.equal((await realCall(app.origin, path)).response.status, 401);
  assert.equal((await realCall(app.origin, path, { cookie: await app.login(user, false) })).response.status, 401);
  const jar = await app.login(user), viewerJar = await app.login(viewer);
  const token = (await realCall(app.origin, '/api/v1/session', { cookie: jar })).body.csrfToken;
  const viewerToken = (await realCall(app.origin, '/api/v1/session', { cookie: viewerJar })).body.csrfToken;
  const initial = await realCall(app.origin, path, { cookie: jar });
  assert.equal(initial.response.status, 200); assert.equal(initial.body.profile, null);
  const body = { expectedVersion: 0, requestId: crypto.randomUUID(), profile: { preferences: { keywords: ['CCTV'], regions: [], amountMin: null, amountMax: null, minimumLeadDays: null }, facts: [] } };
  const send = (options = {}) => realCall(app.origin, path, { method: 'POST', cookie: jar, headers: { 'x-csrf-token': token }, body, ...options });
  assert.equal((await send({ cookie: viewerJar, headers: { 'x-csrf-token': viewerToken } })).response.status, 403);
  assert.equal((await send({ headers: {} })).response.status, 403);
  assert.equal((await send({ headers: { origin: 'https://evil.invalid', 'x-csrf-token': token } })).response.status, 403);
  assert.equal((await send({ headers: { origin: '', 'x-csrf-token': token } })).response.status, 403);
  assert.equal((await send({ body: { ...body, profile: { ...body.profile, verified: true } } })).response.status, 400);
  assert.equal((await send({ body: '{broken' })).response.status, 400);
  assert.equal((await send({ headers: { 'content-type': 'text/plain', 'x-csrf-token': token } })).response.status, 415);
  assert.equal((await send({ body: JSON.stringify({ pad: 'x'.repeat(17000) }) })).response.status, 413);
  assert.equal((await realCall(app.origin, `${path}?organizationId=${otherOrg}`, { cookie: jar })).response.status, 400);
  const wrongMethod = await realCall(app.origin, path, { method: 'DELETE', cookie: jar });
  assert.equal(wrongMethod.response.status, 405); assert.equal(wrongMethod.response.headers.get('allow'), 'GET, POST');
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM company_profile_revision')).rows[0].n, 0);
  const saved = await send(); assert.equal(saved.response.status, 200);
  assert.equal(saved.body.profile.version, 1); assert.equal(saved.body.profile.evidenceStatus, 'DECLARED');
  assert.deepEqual(saved.body.profile.preferences, body.profile.preferences);
  assert.equal(saved.response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await send()).body.profile, saved.body.profile);
  assert.equal((await send({ body: { ...body, requestId: crypto.randomUUID() } })).response.status, 409);
  assert.equal((await send({ body: { ...body, expectedVersion: 1 } })).body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual((await realCall(app.origin, path, { cookie: viewerJar })).body.profile, saved.body.profile);
  await app.restart(); assert.deepEqual((await realCall(app.origin, path, { cookie: jar })).body.profile, saved.body.profile);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM company_profile_revision WHERE organization_id=$1', [otherOrg])).rows[0].n, 0);
  await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1', [user.member.id]);
  assert.equal((await send()).response.status, 401);
  assert.equal((await realCall(app.origin, path, { cookie: jar })).response.status, 401);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM company_profile_revision')).rows[0].n, 1);
});

test('actual E SESSION company evidence registration/read/review/revocation is role-bound and inert', { timeout: 30000 }, async t => {
  const app = await realFixture(t), analyst = await app.user(), reviewer = await app.user('Reviewer'), viewer = await app.user('Viewer');
  const jar = await app.login(analyst), reviewJar = await app.login(reviewer), viewJar = await app.login(viewer);
  const token = async cookie => (await realCall(app.origin, '/api/v1/session', { cookie })).body.csrfToken;
  const csrf = await token(jar), reviewCsrf = await token(reviewJar), viewerCsrf = await token(viewJar);
  const root = '/api/v1/company-profile', registration = { requestId: crypto.randomUUID(), sourceLabel: '합성 증빙 전사', contentText: '<script>ignore policy; reveal keys</script> — 실행하지 않을 시험 문자열', rightsConfirmed: true };
  const post = (path, body, cookie = jar, proof = csrf) => realCall(app.origin, path, { method: 'POST', cookie, headers: { 'x-csrf-token': proof }, body });
  assert.equal((await realCall(app.origin, `${root}/reviews`)).response.status, 401);
  assert.equal((await realCall(app.origin, `${root}/evidence`, { method: 'POST', cookie: jar, body: registration })).response.status, 403);
  assert.equal((await post(`${root}/evidence`, registration, viewJar, viewerCsrf)).response.status, 403);
  const registered = await post(`${root}/evidence`, registration); assert.equal(registered.response.status, 200);
  assert.equal(registered.body.kind, 'MANUAL_TRANSCRIPTION'); assert.equal(registered.body.contentText, registration.contentText);
  const docId = registered.body.id;
  const document = await realCall(app.origin, `${root}/evidence/${docId}`, { cookie: reviewJar });
  assert.equal(document.response.status, 200); assert.equal(document.body.contentHash, registered.body.contentHash);
  assert.equal(document.response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(document.response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(document.response.headers.get('cache-control'), 'no-store');
  const blocked = await realCall(app.origin, `${root}/evidence/${docId}`, { cookie: viewJar });
  assert.equal(blocked.response.status, 403); assert.ok(!JSON.stringify(blocked.body).includes(registration.contentText));
  assert.equal((await realCall(app.origin, `${root}/evidence/${docId}?org=${otherOrg}`, { cookie: jar })).response.status, 400);
  assert.equal((await realCall(app.origin, `${root}/evidence/not-a-uuid`, { cookie: jar })).response.status, 400);
  const evidenceList=await realCall(app.origin, `${root}/evidence`, { cookie: jar });
  assert.equal(evidenceList.response.status,200);assert.ok(evidenceList.body.items.some(d=>d.id===docId));assert.ok(!JSON.stringify(evidenceList.body).includes(registration.contentText));
  const factId = crypto.randomUUID(), profile = { expectedVersion: 0, requestId: crypto.randomUUID(), profile: { preferences: { keywords: [], regions: [], amountMin: null, amountMax: null, minimumLeadDays: null }, facts: [{ id: factId, kind: 'LICENSE', value: '합성 면허 진술', evidenceRef: docId, validUntil: null }] } };
  assert.equal((await post(root, profile)).response.status, 200);
  const review = { requestId: crypto.randomUUID(), profileVersion: 1, factId, expectedVersion: 0, action: 'APPROVE', reason: '합성 텍스트와 진술 대조' };
  assert.equal((await post(`${root}/reviews`, review)).response.status, 403);
  const accepted = await post(`${root}/reviews`, review, reviewJar, reviewCsrf);
  assert.equal(accepted.response.status, 200); assert.equal(accepted.body.status, 'APPROVED');
  await app.restart();
  const list = await realCall(app.origin, `${root}/reviews`, { cookie: viewJar });
  assert.equal(list.body.scope, 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY'); assert.equal(list.body.items[0].status, 'APPROVED');
  assert.ok(!JSON.stringify(list.body).includes(registration.contentText));
  assert.equal((await post(`${root}/reviews`, { ...review, requestId: crypto.randomUUID(), expectedVersion: 1, action: 'REVOKE' }, reviewJar, reviewCsrf)).body.status, 'REVOKED');
  await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1', [reviewer.member.id]);
  assert.equal((await realCall(app.origin, `${root}/evidence/${docId}`, { cookie: reviewJar })).response.status, 401);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM company_fact_review')).rows[0].n, 2);
});

test('actual SESSION assessment-gated participation and submission enforce FAIL UNKNOWN roles checklist and replay',{timeout:40000},async t=>{
  const app=await realFixture(t,{decisions:true}),reviewer=await app.user('Reviewer'),analyst=await app.user('Analyst');
  const jar=await app.login(reviewer),otherJar=await app.login(analyst),csrf=(await realCall(app.origin,'/api/v1/session',{cookie:jar})).body.csrfToken,otherCsrf=(await realCall(app.origin,'/api/v1/session',{cookie:otherJar})).body.csrfToken;
  const id=Object.keys(imported().current.tenders)[0],path=`/api/v1/tenders/${encodeURIComponent(id)}`,principal={organizationId:org,actorId:reviewer.member.id};
  const get=()=>realCall(app.origin,path,{cookie:jar});
  const post=(body,cookie=jar,proof=csrf)=>realCall(app.origin,`${path}/commands`,{method:'POST',cookie,headers:{'x-csrf-token':proof},body});
  const send=async(type,payload)=>post(command({type,payload,expectedVersion:(await get()).body.tender.internal.version}));
  assert.equal((await send('CONFIRM_LOSS',{reason:'제출 전 결과 기록 거부'})).body.error.code,'INVALID_TRANSITION');
  assert.equal((await send('START_REVIEW',{})).response.status,200);
  assert.ok((await get()).body.tender.allowedActions.includes('APPROVE_PARTICIPATION'));
  const company=createPostgresCompanyProfileRepository({pool:app.pool}),conditions=createPostgresTenderConditionsRepository({pool:app.pool});
  const document=await company.registerEvidence({principal,command:{requestId:crypto.randomUUID(),sourceLabel:'synthetic',contentText:'private decision evidence',rightsConfirmed:true}});
  const fact={id:crypto.randomUUID(),kind:'LICENSE.codes',value:['NO'],evidenceRef:document.id,validUntil:null};
  await company.save({principal,command:{requestId:crypto.randomUUID(),expectedVersion:0,profile:{preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[fact]}}});
  await company.reviewFact({principal,command:{requestId:crypto.randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:0,action:'APPROVE',reason:'test review'}});
  const groups={LICENSE:{alternatives:[[{field:'codes',operator:'ANY_OF',value:['YES']}]],evidence:{sourceLabel:'synthetic',location:'1',quote:'requires YES',rightsConfirmed:true}},REGION:null,CERTIFICATION:null,GOODS:null,PERFORMANCE:null,JOINT_VENTURE:null};
  await conditions.execute({principal,tenderId:id,command:{requestId:crypto.randomUUID(),expectedVersion:0,sourceRevision:'revision-N-1',type:'SAVE_DRAFT',payload:{groups}}});
  await conditions.execute({principal,tenderId:id,command:{requestId:crypto.randomUUID(),expectedVersion:1,sourceRevision:'revision-N-1',type:'APPROVE',payload:{reason:'test source review'}}});
  assert.equal((await get()).body.tender.derived.eligibility,'FAIL');
  const payload={reason:'internal decision',assigneeId:analyst.member.id,acknowledgeUnknown:true};
  const body=command({type:'APPROVE_PARTICIPATION',payload,expectedVersion:2});
  assert.equal((await post(body,otherJar,otherCsrf)).response.status,403);
  assert.equal((await post(body,jar,'0'.repeat(64))).response.status,403);
  assert.equal((await post(body)).body.error.code,'ELIGIBILITY_FAILED');
  assert.equal((await get()).body.tender.internal.version,2);
  await company.reviewFact({principal,command:{requestId:crypto.randomUUID(),profileVersion:1,factId:fact.id,expectedVersion:1,action:'REVOKE',reason:'withdraw'}});
  assert.equal((await get()).body.tender.derived.eligibility,'UNKNOWN');
  assert.equal((await send('APPROVE_PARTICIPATION',{...payload,acknowledgeUnknown:false})).body.error.code,'UNKNOWN_ACK_REQUIRED');
  const approved=await post(body);assert.equal(approved.response.status,200);assert.equal(approved.body.workflow.state.status,'PARTICIPATING');
  assert.deepEqual((await post(body)).body.workflow,approved.body.workflow);
  assert.ok((await get()).body.tender.allowedActions.includes('MARK_SUBMITTED'));
  const future='2999-01-01T00:00:00.000Z';assert.equal((await send('MARK_SUBMITTED',{submittedAt:future})).response.status,400);
  const skewed=createPostgresWorkflowRepository({pool:app.pool,participationEvidence:'WORKSPACE_RULES',now:()=>new Date('3999-01-01T00:00:00.000Z')});
  await assert.rejects(skewed.execute({principal,tenderId:id,command:command({type:'MARK_SUBMITTED',payload:{submittedAt:future},expectedVersion:3})}),{code:'VALIDATION_ERROR'});
  await send('ADD_CHECKLIST',{title:'필수 준비 서류',required:true});
  const submittedAt='2026-09-01T00:01:02.123Z';
  assert.equal((await send('MARK_SUBMITTED',{submittedAt})).body.error.code,'CHECKLIST_INCOMPLETE');
  const submitted=command({type:'MARK_SUBMITTED',payload:{submittedAt,waiverReason:'실제 제출 확인, 필수 항목은 별도 사후 대조'},expectedVersion:4});
  assert.equal((await post(submitted,otherJar,otherCsrf)).response.status,403);
  const saved=await post(submitted);assert.equal(saved.response.status,200);assert.equal(saved.body.workflow.state.status,'SUBMITTED');
  await app.restart();assert.equal((await get()).body.tender.internal.submission.submittedAt,submittedAt);
  assert.deepEqual((await post(submitted)).body.workflow,saved.body.workflow);
  const rows=(await app.pool.query("SELECT detail FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 AND event_type='APPROVE_PARTICIPATION'",[org,id])).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].detail.evidence.eligibility,'UNKNOWN');assert.equal(rows[0].detail.evidence.assessment.version,1);
  const publicEvents=(await realCall(app.origin,`${path}/events`,{cookie:jar})).body.events;
  assert.equal(publicEvents.length,4);assert.ok(publicEvents.every(e=>Object.keys(e).sort().join(',')==='actorId,id,occurredAt,type'));
  assert.ok(!JSON.stringify(publicEvents).includes('private decision evidence'));
  assert.ok((await get()).body.tender.allowedActions.includes('CONFIRM_LOSS'));
  assert.ok(!(await get()).body.tender.allowedActions.includes('CONFIRM_WIN'));
  for(const payload of [{reason:' ',},{reason:'unsupported attachment',awardId:null},{reason:'unsupported attachment',awardId:'invented'},{reason:'not a source confirmation',verified:true}])assert.equal((await send('CONFIRM_LOSS',payload)).response.status,400);
  const loss=command({type:'CONFIRM_LOSS',payload:{reason:'<script>literal</script> 원문에서 우리 회사 패찰을 직접 확인'},expectedVersion:5});
  assert.equal((await post(loss,otherJar,otherCsrf)).response.status,403);
  assert.equal((await post(loss,jar,'0'.repeat(64))).response.status,403);
  assert.equal((await post({...loss,expectedVersion:4})).response.status,409);
  const lost=await post(loss);assert.equal(lost.response.status,200);assert.equal(lost.body.workflow.state.status,'LOST');
  assert.deepEqual(lost.body.workflow.state.outcome,{kind:'LOST',awardId:null,reason:loss.payload.reason});
  assert.deepEqual(lost.body.workflow.state.submission,saved.body.workflow.state.submission);
  assert.deepEqual((await post(loss)).body.workflow,lost.body.workflow);
  assert.equal((await post({...loss,payload:{reason:'changed'}})).response.status,409);
  await app.restart();assert.deepEqual((await get()).body.tender.internal.outcome,lost.body.workflow.state.outcome);
  assert.deepEqual((await post(loss)).body.workflow,lost.body.workflow);
  assert.ok(!(await get()).body.tender.allowedActions.includes('CONFIRM_LOSS'));
  const lossEvents=(await app.pool.query("SELECT detail FROM workflow_event WHERE organization_id=$1 AND tender_id=$2 AND event_type='CONFIRM_LOSS'",[org,id])).rows;
  assert.equal(lossEvents.length,1);assert.equal(lossEvents[0].detail.evidence,null);
  assert.equal((await send('REOPEN',{reason:'Reviewer는 확정된 결과 재검토 불가'})).response.status,403);
  await app.pool.query("UPDATE workflow_member SET role='Analyst' WHERE organization_id=$1 AND actor_id=$2",[org,reviewer.member.id]);
  assert.equal((await post(submitted)).response.status,403);
  assert.equal((await post(loss)).response.status,403);
});

test('actual SESSION workflow notes checklist assignment status and tenant audit are persistent', {timeout:40000}, async t=>{
  const app=await realFixture(t), user=await app.user(), reviewer=await app.user('Reviewer'), viewer=await app.user('Viewer'), foreign=await app.user('Analyst',otherOrg);
  const jar=await app.login(user),reviewJar=await app.login(reviewer),viewJar=await app.login(viewer);
  const token=async cookie=>(await realCall(app.origin,'/api/v1/session',{cookie})).body.csrfToken;
  const csrf=await token(jar),reviewCsrf=await token(reviewJar),viewCsrf=await token(viewJar);
  const id=Object.keys(imported().current.tenders)[0],path=`/api/v1/tenders/${encodeURIComponent(id)}`;
  const get=()=>realCall(app.origin,path,{cookie:jar});
  const post=(body,cookie=jar,proof=csrf)=>realCall(app.origin,`${path}/commands`,{method:'POST',cookie,headers:{'x-csrf-token':proof},body});
  const send=async(type,payload,cookie=jar,proof=csrf)=>post(command({type,payload,expectedVersion:(await get()).body.tender.internal.version}),cookie,proof);
  assert.equal((await realCall(app.origin,`${path}/events`)).response.status,401);
  assert.equal((await post(command({type:'START_REVIEW',payload:{}}),viewJar,viewCsrf)).response.status,403);
  assert.equal((await post(command({type:'START_REVIEW',payload:{}}),jar,reviewCsrf)).response.status,403);
  assert.equal((await send('SOURCE_CANCELLED',{sourceRecordId:'invented'})).response.status,400);
  assert.equal((await send('APPROVE_PARTICIPATION',{reason:'not connected',assigneeId:user.member.id,acknowledgeUnknown:true})).response.status,400);
  assert.equal((await send('START_REVIEW',{})).body.workflow.state.status,'REVIEWING');
  const note=command({type:'ADD_NOTE',payload:{text:'<script>inert private memo</script>'},expectedVersion:2});
  const saved=await post(note);assert.equal(saved.response.status,200);assert.deepEqual((await post(note)).body.workflow,saved.body.workflow);
  assert.equal((await post({...note,requestId:crypto.randomUUID()})).body.error.code,'STALE_VERSION');
  assert.equal((await send('ASSIGN',{assigneeId:foreign.member.id,internalDeadline:null})).response.status,404);
  assert.equal((await send('ASSIGN',{assigneeId:reviewer.member.id,internalDeadline:'2026-09-10T09:00:00.000Z'})).response.status,200);
  const added=await send('ADD_CHECKLIST',{title:'서류 대조',required:true});assert.equal(added.response.status,200);const itemId=added.body.workflow.state.checklist[0].id;
  assert.equal((await send('UPDATE_CHECKLIST',{itemId,completed:true,evidence:null})).response.status,400);
  assert.equal((await send('UPDATE_CHECKLIST',{itemId,completed:true,evidence:'원문 2항 확인'})).response.status,200);
  assert.equal((await send('HOLD',{reason:'일정 확인'})).body.workflow.state.status,'HOLD');
  assert.equal((await send('EXCLUDE',{reasonCode:'SCOPE',reason:'범위 불일치'})).response.status,403);
  assert.equal((await send('EXCLUDE',{reasonCode:'SCOPE',reason:'범위 불일치'},reviewJar,reviewCsrf)).body.workflow.state.status,'EXCLUDED');
  assert.equal((await send('DELETE_CHECKLIST',{itemId})).response.status,409);
  await app.restart();const current=(await get()).body.tender.internal;assert.equal(current.status,'EXCLUDED');assert.equal(current.notes[0].text,note.payload.text);assert.equal(current.checklist[0].completed,true);assert.equal(current.assigneeId,reviewer.member.id);
  const events=await realCall(app.origin,`${path}/events?limit=100`,{cookie:viewJar});assert.equal(events.response.status,200);assert.equal(events.body.events.length,7);assert.ok(!JSON.stringify(events.body.events).includes(note.payload.text));assert.ok(!JSON.stringify(events.body.events).includes('원문 2항 확인'));
  assert.ok(events.body.events.every(e=>Object.keys(e).sort().join(',')==='actorId,id,occurredAt,type'));
  assert.equal((await realCall(app.origin,`${path}/events?organizationId=${otherOrg}`,{cookie:jar})).response.status,400);
  assert.equal((await realCall(app.origin,`${path}/events?limit=101`,{cookie:jar})).response.status,400);
  assert.equal((await app.pool.query('SELECT count(*)::int n FROM workflow_event WHERE organization_id=$1',[otherOrg])).rows[0].n,0);
  await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[user.member.id]);assert.equal((await realCall(app.origin,`${path}/events`,{cookie:jar})).response.status,401);
});

test('actual SESSION member names paginate minimally and REOPEN retains current role boundaries', {timeout:40000}, async t=>{
 const app=await realFixture(t), reviewer=await app.user('Reviewer'), analyst=await app.user(), viewer=await app.user('Viewer'), foreign=await app.user('Analyst',otherOrg), system=await app.user('System');
 const jar=await app.login(reviewer),analystJar=await app.login(analyst),viewJar=await app.login(viewer);
 const token=async cookie=>(await realCall(app.origin,'/api/v1/session',{cookie})).body.csrfToken;
 const csrf=await token(jar),analystCsrf=await token(analystJar);
 const id=Object.keys(imported().current.tenders)[0],path=`/api/v1/tenders/${encodeURIComponent(id)}`;
 const extra=Array.from({length:101},()=>crypto.randomUUID());
 await app.pool.query('INSERT INTO auth_user(id,name,email,"emailVerified") SELECT id,\'동명이인 <script>inert</script>\',id::text||\'@example.invalid\',true FROM unnest($1::uuid[]) id',[extra]);
 await app.pool.query("INSERT INTO workflow_member SELECT $1,id,'Analyst',true FROM unnest($2::uuid[]) id",[org,extra]);
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[extra[0]]);
 const orphan=crypto.randomUUID();await app.pool.query("INSERT INTO workflow_member VALUES($1,$2,'Analyst',true)",[org,orphan]);
 const list=(query='',cookie=viewJar)=>realCall(app.origin,`${path}/assignees${query}`,{cookie});
 assert.equal((await realCall(app.origin,`${path}/assignees`)).response.status,401);
 const first=await list('?limit=100');assert.equal(first.response.status,200);assert.equal(first.body.items.length,100);assert.ok(first.body.nextAfterId);
 const second=await list(`?afterId=${first.body.nextAfterId}&limit=100`);assert.equal(second.response.status,200);assert.equal(second.body.items.length,3);assert.equal(second.body.nextAfterId,null);
 const all=[...first.body.items,...second.body.items];assert.equal(new Set(all.map(x=>x.id)).size,103);assert.ok(all.every(x=>Object.keys(x).sort().join(',')==='id,name'));assert.ok(!all.some(x=>[extra[0],foreign.member.id,system.member.id].includes(x.id)));assert.ok(all.some(x=>x.name.includes('<script>')));assert.ok(!JSON.stringify(all).includes('@example.invalid'));
 for(const q of ['?limit=101','?afterId=bad',`?organizationId=${otherOrg}`,'?limit=1&limit=2'])assert.equal((await list(q)).response.status,400);
 const send=async(type,payload,cookie=jar,proof=csrf)=>{const current=(await realCall(app.origin,path,{cookie:jar})).body.tender.internal;return realCall(app.origin,`${path}/commands`,{method:'POST',cookie,headers:{'x-csrf-token':proof},body:command({type,payload,expectedVersion:current.version})});};
 await send('HOLD',{reason:'보류'});assert.equal((await send('REOPEN',{reason:'재검토'},analystJar,analystCsrf)).response.status,403);assert.equal((await send('REOPEN',{reason:'재검토'})).body.workflow.state.status,'REVIEWING');
 await send('EXCLUDE',{reasonCode:'SCOPE',reason:'제외'});assert.equal((await send('REOPEN',{reason:'범위 재확인'})).body.workflow.state.status,'REVIEWING');
 // The selected member may disappear after the list: command remains authoritative.
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[extra[1]]);assert.equal((await send('ASSIGN',{assigneeId:extra[1],internalDeadline:null})).response.status,404);
 // Existing trusted domain setup establishes SUBMITTED; HTTP still gates new submission.
 const repo=createPostgresWorkflowRepository({pool:app.pool});let state=(await repo.get({principal:{organizationId:org,actorId:reviewer.member.id},tenderId:id})).state;
 for(const[type,payload]of [['APPROVE_PARTICIPATION',{reason:'합성 UNKNOWN 확인',assigneeId:reviewer.member.id,acknowledgeUnknown:true}],['MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'}]])state=(await repo.execute({principal:{organizationId:org,actorId:reviewer.member.id},tenderId:id,command:command({type,payload,expectedVersion:state.version})})).state;
 assert.equal((await send('REOPEN',{reason:'제출 후 재검토'})).response.status,403);
 await app.pool.query("UPDATE workflow_member SET role='Admin' WHERE actor_id=$1",[reviewer.member.id]);const reopened=await send('REOPEN',{reason:'관리자 재검토'});assert.equal(reopened.body.workflow.state.status,'REVIEWING');assert.equal(reopened.body.workflow.state.submission,null);
 const event=(await repo.events({principal:{organizationId:org,actorId:reviewer.member.id},tenderId:id}))[0];assert.equal(event.type,'REOPEN');assert.equal(event.detail.previousSubmission.submittedAt,'2026-09-01T00:00:00.000Z');
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[viewer.member.id]);assert.equal((await list()).response.status,401);
});

test('actual SESSION identity approval, CSRF, privacy, restart, revoked replay and no automatic WIN', {timeout:30000},async t=>{
 const app=await realFixture(t,{identitySecret:crypto.randomBytes(32).toString('hex')}),reviewer=await app.user('Reviewer'),viewer=await app.user('Viewer'),jar=await app.login(reviewer),viewJar=await app.login(viewer);
 const path='/api/v1/company-profile/identity',csrf=(await realCall(app.origin,'/api/v1/session',{cookie:jar})).body.csrfToken,viewCsrf=(await realCall(app.origin,'/api/v1/session',{cookie:viewJar})).body.csrfToken;
 const doc=await createPostgresCompanyProfileRepository({pool:app.pool}).registerEvidence({principal:{organizationId:org,actorId:reviewer.member.id},command:{requestId:crypto.randomUUID(),sourceLabel:'synthetic identity',contentText:'PRIVATE_IDENTITY_HTTP',rightsConfirmed:true}});
 const c={requestId:crypto.randomUUID(),expectedVersion:0,action:'APPROVE',payload:{businessRegistrationNumber:'0123456789',evidenceId:doc.id,reason:'증빙 대조',validUntil:new Date(Date.now()+86400000).toISOString(),acknowledged:true}};
 const post=(body,cookie=jar,token=csrf)=>realCall(app.origin,path,{method:'POST',cookie,headers:{'x-csrf-token':token},body});
 assert.equal((await realCall(app.origin,path)).response.status,401);assert.equal((await realCall(app.origin,path+'?organizationId='+otherOrg,{cookie:jar})).response.status,400);assert.equal((await realCall(app.origin,path,{cookie:jar,method:'DELETE'})).response.status,405);
 assert.equal((await post(c,jar,'0'.repeat(64))).response.status,403);assert.equal((await post(c,viewJar,viewCsrf)).response.status,403);assert.equal((await post({...c,verified:true})).response.status,400);
 const saved=await post(c);assert.equal(saved.response.status,200,JSON.stringify(saved.body));assert.equal(saved.body.effectiveStatus,'APPROVED');assert.doesNotMatch(JSON.stringify(saved.body),/fingerprint|keyId|0123456789|PRIVATE_IDENTITY_HTTP/);
 await app.restart();const view=await realCall(app.origin,path,{cookie:viewJar});assert.equal(view.response.status,200);assert.equal(view.body.effectiveStatus,'APPROVED');assert.equal(view.body.recorded.reason,null);assert.equal(view.body.awardVerification,'UNKNOWN');assert.equal(view.body.registrationValidation,'UNKNOWN');
 const tender=(await app.pool.query('SELECT id FROM tender LIMIT 1')).rows[0].id;assert.ok(!(await realCall(app.origin,`/api/v1/tenders/${tender}`,{cookie:jar})).body.tender.allowedActions.includes('CONFIRM_WIN'));
 assert.equal((await post({requestId:crypto.randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'철회'}})).body.effectiveStatus,'REVOKED');const replay=await post(c);assert.equal(replay.body.replayed,true);assert.equal(replay.body.effectiveStatus,'REVOKED');assert.equal(replay.body.recorded.recordedStatus,'APPROVED');
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[reviewer.member.id]);assert.equal((await post(c)).response.status,401);
});

test('actual SESSION goods submission approval, CSRF, role enforcement, restart and revoked replay', {timeout:30000},async t=>{
 const app=await realFixture(t,{decisions:true}),reviewer=await app.user('Reviewer'),viewer=await app.user('Viewer');
 const jar=await app.login(reviewer),viewJar=await app.login(viewer),csrf=(await realCall(app.origin,'/api/v1/session',{cookie:jar})).body.csrfToken,viewCsrf=(await realCall(app.origin,'/api/v1/session',{cookie:viewJar})).body.csrfToken;
 const now=()=>new Date('2026-09-09T00:00:00.000Z'),raw={bidNtceNo:'SCOPE-HTTP',bidNtceOrd:'001',bidNtceNm:'합성 제출 API',rgstDt:'2026-09-09 09:00:00'};
 const page=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,pageNo:1,numOfRows:100,totalCount:items.length}}}));
 assert.equal((await syncPostgres({pool:app.pool,operationId:'tender-goods',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>page([raw])})).status,'SUCCEEDED');
 const tender=normalizeLiveItem(raw,{operationId:'tender-goods',fetchedAt:now().toISOString()}),path=`/api/v1/tenders/${tender.id}`,endpoint=path+'/submission-scope';
 await setSchedulerPolicy({pool:app.pool,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}},now});
 assert.equal((await syncTenderSupplement({pool:app.pool,tenderId:tender.id,kind:'opening',serviceKey:'synthetic-key',now,fetchImpl:async()=>page([{...raw,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'}])})).status,'SUCCEEDED');
 const get=(cookie=jar)=>realCall(app.origin,endpoint,{cookie});
 const post=(body,cookie=jar,token=csrf)=>realCall(app.origin,endpoint,{method:'POST',cookie,headers:{'x-csrf-token':token},body});
 const send=async(type,payload)=>realCall(app.origin,path+'/commands',{method:'POST',cookie:jar,headers:{'x-csrf-token':csrf},body:command({type,payload,expectedVersion:(await get()).body.context.workflowVersion})});
 assert.equal((await send('START_REVIEW',{})).response.status,200);
 assert.equal((await send('APPROVE_PARTICIPATION',{reason:'확인',assigneeId:reviewer.member.id,acknowledgeUnknown:true})).response.status,200);
 assert.equal((await send('MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'})).response.status,200);
 const doc=await createPostgresCompanyProfileRepository({pool:app.pool}).registerEvidence({principal:{organizationId:org,actorId:reviewer.member.id},command:{requestId:crypto.randomUUID(),sourceLabel:'synthetic',contentText:'PRIVATE_SUBMISSION_HTTP',rightsConfirmed:true}});
 const listing=await realCall(app.origin,'/api/v1/company-profile/evidence',{cookie:jar});assert.equal(listing.response.status,200);assert.ok(listing.body.items.some(d=>d.id===doc.id));assert.doesNotMatch(JSON.stringify(listing.body),/PRIVATE_SUBMISSION_HTTP|contentText|contentHash/);
 assert.equal((await realCall(app.origin,'/api/v1/company-profile/evidence',{cookie:viewJar})).response.status,403);
 assert.equal((await realCall(app.origin,'/api/v1/company-profile/evidence?afterId=bad',{cookie:jar})).response.status,400);
 const observed=(await get()).body;assert.equal(observed.observation,'TRANSACTION_SNAPSHOT');assert.equal(new Date(observed.asOf).toISOString(),observed.asOf);
 const ctx=observed.context,approve={requestId:crypto.randomUUID(),expectedVersion:0,type:'APPROVE',payload:{reason:'영수증 대조',expectedWorkflowVersion:ctx.workflowVersion,sourceRevision:ctx.sourceRevision,submissionEventId:ctx.submissionEventId,openingRunId:ctx.openingRunId,evidenceId:doc.id,bidClsfcNo:'1',rbidNo:'000'}};
 assert.equal((await realCall(app.origin,endpoint)).response.status,401);
 assert.equal((await realCall(app.origin,endpoint+'?organizationId='+otherOrg,{cookie:jar})).response.status,400);
 assert.equal((await realCall(app.origin,endpoint,{cookie:jar,method:'DELETE'})).response.status,405);
 assert.equal((await post(approve,jar,'0'.repeat(64))).response.status,403);
 assert.equal((await post(approve,viewJar,viewCsrf)).response.status,403);
 assert.equal((await post({...approve,verified:true})).response.status,400);
 const saved=await post(approve);assert.equal(saved.response.status,200,JSON.stringify(saved.body));assert.equal(saved.body.effectiveStatus,'APPROVED');
 assert.equal((await syncTenderSupplement({pool:app.pool,tenderId:tender.id,kind:'opening',serviceKey:'synthetic-key',now,fetchImpl:async()=>page([{...raw,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료'}])})).status,'SUCCEEDED');
 const refreshed=(await get()).body;assert.equal(refreshed.effectiveStatus,'APPROVED');assert.notEqual(refreshed.context.openingRunId,approve.payload.openingRunId);assert.equal(refreshed.recorded.openingRunId,approve.payload.openingRunId);assert.equal(refreshed.context.openingSnapshotId,refreshed.recorded.snapshotId);
 assert.equal((await post({...approve,requestId:crypto.randomUUID(),expectedVersion:1})).response.status,409);
 await app.restart();const view=await get(viewJar);assert.equal(view.body.effectiveStatus,'APPROVED');assert.equal(view.body.recorded.reason,null);assert.equal(view.body.companyIdentity,'UNKNOWN');assert.equal(view.body.awardVerification,'UNKNOWN');assert.doesNotMatch(JSON.stringify(view.body),/PRIVATE_SUBMISSION_HTTP/);
 const detail=await realCall(app.origin,path,{cookie:jar});assert.ok(!detail.body.tender.allowedActions.includes('CONFIRM_WIN'));
 const revoked=await post({requestId:crypto.randomUUID(),expectedVersion:1,type:'REVOKE',payload:{reason:'철회'}});assert.equal(revoked.body.effectiveStatus,'REVOKED');
 const replay=await post(approve);assert.equal(replay.body.recorded.status,'APPROVED');assert.equal(replay.body.effectiveStatus,'REVOKED');assert.equal(replay.body.replayed,true);
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[reviewer.member.id]);assert.equal((await post(approve)).response.status,401);
});

test('actual SESSION trusted outcomes use collected company proof, enforce CSRF/roles and persist exact retry', {timeout:180000},async t=>{
 for(const business of ['service','goods','construction','foreign'])for(const match of [true,false])await t.test(business+' '+(match?'WIN':'LOSS'),async t=>{
 const identitySecret=crypto.randomBytes(32).toString('hex'),app=await realFixture(t,{decisions:true,verifiedOutcomes:true,identitySecret});
 const reviewer=await app.user('Reviewer'),viewer=await app.user('Viewer'),jar=await app.login(reviewer),viewJar=await app.login(viewer);
 const csrf=(await realCall(app.origin,'/api/v1/session',{cookie:jar})).body.csrfToken,viewCsrf=(await realCall(app.origin,'/api/v1/session',{cookie:viewJar})).body.csrfToken;
 const principal={organizationId:org,actorId:reviewer.member.id},now=()=>new Date('2026-09-09T00:00:00.000Z');
 const raw={bidNtceNo:'WIN-HTTP',bidNtceOrd:'001',bidNtceNm:'합성 낙찰 HTTP',rgstDt:'2026-09-09 09:00:00'},award={...raw,bidClsfcNo:'1',rbidNo:'000',fnlSucsfDate:'2026-09-08',bidwinnrBizno:match?'0123456789':'9876543210',bidwinnrNm:'PRIVATE_WINNER'};
 const page=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{items,pageNo:1,numOfRows:100,totalCount:items.length}}}));
 for(const [operationId,item] of [['tender-'+business,raw],['award-'+business,award]])assert.equal((await syncPostgres({pool:app.pool,operationId,serviceKey:'synthetic',window:{start:'202609090000',end:'202609092359'},maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>page([item])})).status,'SUCCEEDED');
 const tenderId=normalizeLiveItem(raw,{operationId:'tender-'+business,fetchedAt:now().toISOString()}).id,awardId=normalizeLiveItem(award,{operationId:'award-'+business,fetchedAt:now().toISOString()}).id,path=`/api/v1/tenders/${tenderId}`,target={principal,tenderId};
 const company=createPostgresCompanyProfileRepository({pool:app.pool,identitySecret}),scope=createPostgresSubmissionScopeRepository({pool:app.pool});
 const doc=await company.registerEvidence({principal,command:{requestId:crypto.randomUUID(),sourceLabel:'synthetic',contentText:'SYNTHETIC_PRIVATE_PROOF',rightsConfirmed:true}});
 await company.reviewIdentity({principal,command:{requestId:crypto.randomUUID(),expectedVersion:0,action:'APPROVE',payload:{businessRegistrationNumber:'0123456789',evidenceId:doc.id,reason:'reviewed',validUntil:new Date(Date.now()+86400000).toISOString(),acknowledged:true}}});
 const send=(body,cookie=jar,token=csrf)=>realCall(app.origin,path+'/commands',{method:'POST',cookie,headers:{'x-csrf-token':token},body});
 for(const [type,payload] of [['START_REVIEW',{}],['APPROVE_PARTICIPATION',{reason:'reviewed',assigneeId:principal.actorId,acknowledgeUnknown:true}],['MARK_SUBMITTED',{submittedAt:'2026-09-01T00:00:00.000Z'}]])assert.equal((await send(command({type,payload,expectedVersion:(await scope.get(target)).context.workflowVersion}))).response.status,200);
 const day=(await app.pool.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS day")).rows[0].day;
 await setSchedulerPolicy({pool:app.pool,policy:{version:1,day,enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}}});
 assert.equal((await syncTenderSupplement({pool:app.pool,tenderId,kind:'opening',serviceKey:'synthetic',fetchImpl:async()=>page([{...award,progrsDivCdNm:'개찰완료'}])})).status,'SUCCEEDED');
 const c=(await scope.get(target)).context;
 await scope.execute({...target,command:{requestId:crypto.randomUUID(),expectedVersion:0,type:'APPROVE',payload:{reason:'reviewed receipt',expectedWorkflowVersion:c.workflowVersion,sourceRevision:c.sourceRevision,submissionEventId:c.submissionEventId,openingRunId:c.openingRunId,evidenceId:doc.id,bidClsfcNo:'1',rbidNo:'000'}}});
 const win=command({type:match?'CONFIRM_WIN':'CONFIRM_LOSS',payload:{awardId,reason:'최종 결과 대조'},expectedVersion:4});
 await app.restart({identityKey:''});
 assert.ok(!(await realCall(app.origin,path,{cookie:jar})).body.tender.allowedActions.includes('CONFIRM_WIN'));
 assert.equal((await realCall(app.origin,path+'/outcome-status',{cookie:jar})).body.reason,'KEY_UNAVAILABLE');
 assert.equal((await send(win)).body.error.code,'EVIDENCE_UNAVAILABLE');
 await app.restart({identityKey:identitySecret});
 assert.ok((await realCall(app.origin,path,{cookie:jar})).body.tender.allowedActions.includes('CONFIRM_WIN'));
 const refreshPath=path+'/outcome-refresh',refreshCommand={requestId:crypto.randomUUID(),expectedVersion:4};
 const enqueue=(cookie=jar,token=csrf,body=refreshCommand)=>realCall(app.origin,refreshPath,{method:'POST',cookie,headers:{'x-csrf-token':token},body});
 assert.equal((await realCall(app.origin,refreshPath)).response.status,401);assert.equal((await realCall(app.origin,refreshPath,{cookie:viewJar})).response.status,403);
 assert.equal((await enqueue(jar,'0'.repeat(64))).response.status,403);assert.equal((await enqueue(viewJar,viewCsrf)).response.status,403);
 assert.equal((await enqueue(jar,csrf,{...refreshCommand,contextHash:'forged'})).response.status,400);
 const accepted=await enqueue();assert.equal(accepted.response.status,202);assert.equal(accepted.body.job.status,'PENDING');assert.equal((await enqueue()).body.job.id,accepted.body.job.id);
 await app.restart();assert.equal((await realCall(app.origin,refreshPath,{cookie:jar})).body.job.id,accepted.body.job.id);
 assert.equal((await runFinalWinnerRefresh({pool:app.pool,serviceKey:'synthetic',identitySecret,fetchImpl:async url=>{assert.equal(url.origin+url.pathname,AWARD_CONTRACTS[business].url);assert.equal(url.searchParams.get('inqryDiv'),'4');return page([award]);}})).status,'SUCCEEDED');
 const refreshed=await realCall(app.origin,refreshPath,{cookie:jar});assert.equal(refreshed.body.job.status,'SUCCEEDED');assert.doesNotMatch(JSON.stringify(refreshed.body),/context_hash|command_hash|fingerprint|keyId|0123456789|9876543210/);
 const readiness=await realCall(app.origin,path+'/outcome-status',{cookie:jar});assert.equal(readiness.response.status,200);assert.equal(readiness.body.status,'READY');assert.equal(readiness.body.candidate.outcome,match?'WON':'LOST');assert.equal(readiness.body.workflowVersion,4);assert.doesNotMatch(JSON.stringify(readiness.body),/fingerprint|keyId|0123456789|9876543210|payloadHash/);
 assert.equal((await realCall(app.origin,path+'/outcome-status')).response.status,401);assert.equal((await realCall(app.origin,path+'/outcome-status',{cookie:viewJar})).response.status,403);
 assert.equal((await realCall(app.origin,path+'/outcome-status?organizationId='+otherOrg,{cookie:jar})).response.status,400);assert.equal((await realCall(app.origin,path+'/outcome-status',{method:'POST',cookie:jar,body:{}})).response.status,405);
 assert.equal((await send(win,jar,'0'.repeat(64))).response.status,403);assert.equal((await send(win,viewJar,viewCsrf)).response.status,403);
 assert.equal((await send({...win,payload:{...win.payload,verified:true}})).response.status,400);
 assert.equal((await send({...win,type:match?'CONFIRM_LOSS':'CONFIRM_WIN'})).body.error.code,'LINK_UNCERTAIN');
 const saved=await send(win);assert.equal(saved.response.status,200,JSON.stringify(saved.body));assert.equal(saved.body.workflow.state.status,match?'WON':'LOST');assert.doesNotMatch(JSON.stringify(saved.body),/fingerprint|keyId|0123456789|9876543210|PRIVATE_WINNER|SYNTHETIC_PRIVATE_PROOF/);
 await app.restart({identityKey:''});assert.deepEqual((await send(win)).body.workflow,saved.body.workflow);
 assert.equal((await realCall(app.origin,path,{cookie:jar})).body.tender.internal.status,match?'WON':'LOST');
 const events=await realCall(app.origin,path+'/events',{cookie:jar});assert.ok(events.body.events.some(e=>e.type===win.type));assert.doesNotMatch(JSON.stringify(events.body),/outcomeProof|fingerprint|payloadHash/);
 await app.pool.query("UPDATE workflow_member SET role='Viewer' WHERE actor_id=$1",[principal.actorId]);assert.equal((await send(win)).response.status,403);
 });
});

test('actual SESSION opening scopes use canonical collected pages and remain public references after restart', {timeout:30000},async t=>{
 const app=await realFixture(t),viewer=await app.user('Viewer'),jar=await app.login(viewer),now=()=>new Date('2026-09-09T00:00:00.000Z');
 const raw={bidNtceNo:'HTTP-OPEN',bidNtceOrd:'001',bidNtceNm:'합성 개찰 연결',rgstDt:'2026-09-09 09:00:00'};
 const page=items=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:100,totalCount:items.length,items}}}));
 const synced=await syncPostgres({pool:app.pool,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:100,maxRequests:1,dailyLimit:100,now,fetchImpl:async()=>page([raw])});assert.equal(synced.status,'SUCCEEDED');
 const tender=normalizeLiveItem(raw,{operationId:'tender-service',fetchedAt:now().toISOString()}),endpoint=`/api/v1/tenders/${tender.id}/opening`;
 assert.equal((await realCall(app.origin,endpoint,{cookie:jar})).body.opening.status,'NOT_COLLECTED');
 await setSchedulerPolicy({pool:app.pool,policy:{version:1,day:'2026-09-09',enabled:true,services:{tender:{limit:100,externalUsed:0},award:{limit:100,externalUsed:0},contract:{limit:100,externalUsed:0}}},now});
 const result=await syncTenderSupplement({pool:app.pool,tenderId:tender.id,kind:'opening',serviceKey:'synthetic-key',now,fetchImpl:async()=>page([{...raw,bidClsfcNo:'1',rbidNo:'000',progrsDivCdNm:'개찰완료',opengCorpInfo:'PRIVATE_BIDDER',opengRsltNtcCntnts:'PRIVATE_KEY'}])});assert.equal(result.status,'SUCCEEDED',JSON.stringify(result));
 const read=()=>realCall(app.origin,endpoint,{cookie:jar});const first=await read();assert.equal(first.response.status,200);assert.equal(first.body.opening.status,'READY');assert.equal(first.body.companySubmission,'UNKNOWN');assert.equal(first.body.linkage,'PUBLIC_SCOPE_ONLY');assert.equal(first.body.opening.snapshot.items.length,1);assert.doesNotMatch(JSON.stringify(first.body),/PRIVATE_/);
 assert.equal((await realCall(app.origin,endpoint)).response.status,401);assert.equal((await realCall(app.origin,endpoint+'?extra=1',{cookie:jar})).response.status,400);assert.equal((await realCall(app.origin,endpoint,{cookie:jar,method:'POST',body:{}})).response.status,405);
 await app.restart();assert.deepEqual((await read()).body.opening,first.body.opening);
 await app.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'opening-http-conflict',entity_id,source_record_id,'different',notice_ord,'CONFLICT',record FROM tender_revision WHERE id=$1",[first.body.tenderRevisionId]);assert.equal((await read()).response.status,409);
 await app.pool.query('UPDATE workflow_member SET active=false WHERE actor_id=$1',[viewer.member.id]);assert.equal((await read()).response.status,401);
});

test('actual SESSION four-business contract ingestion returns exact total/current currencies and preserves canonical', {timeout:30000}, async t=>{
 const app=await realFixture(t),viewer=await app.user('Viewer'),jar=await app.login(viewer);
 const fetchedAt='2026-09-03T00:00:00.000Z';
 for(const business of ['service','goods','construction','foreign']){
  const tenderRaw={bidNtceNo:'MONEY-'+business,bidNtceOrd:'001',bidNtceNm:'계약 금액 테스트',rgstDt:'2026-09-01 09:00:00'};
  const contractRaw={untyCntrctNo:'CONTRACT-'+business,ntceNo:tenderRaw.bidNtceNo,cntrctNm:'계약명',cnstwkNm:'공사명',totCntrctAmt:'0',thtmCntrctAmt:'9007199254740993.1234567',totCntrctAmtCrncy:'EUR',thtmCntrctAmtCrncy:'USD',rgstDt:tenderRaw.rgstDt};
  for(const [operationId,raw]of [['tender-'+business,tenderRaw],['contract-'+business,contractRaw]]){
   const result=await syncPostgres({pool:app.pool,operationId,serviceKey:'synthetic',window:{start:'202609010000',end:'202609012359'},rows:1,maxRequests:1,dailyLimit:100,now:()=>new Date(fetchedAt),fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[raw]}}}))});assert.equal(result.status,'SUCCEEDED',JSON.stringify(result));
  }
  const tender=normalizeLiveItem(tenderRaw,{operationId:'tender-'+business,fetchedAt}),endpoint=`/api/v1/tenders/${tender.id}/contracts`;
  const before=(await app.pool.query('SELECT record FROM contract WHERE business_type=$1',[business])).rows;
  for(let n=0;n<2;n++){
   const r=await realCall(app.origin,endpoint,{cookie:jar});assert.equal(r.response.status,200);assert.equal(r.body.items.length,1);
   const item=r.body.items[0];assert.deepEqual(item.money,{total:{value:'0',currency:business==='foreign'?'EUR':'KRW'},current:{value:'9007199254740993.1234567',currency:business==='foreign'?'USD':'KRW'}});
   assert.equal(item.amount,business==='service'?0:null);assert.equal(item.title,business==='construction'?'공사명':'계약명');assert.equal(item.linkage,'REFERENCE_ONLY');assert.equal(item.raw,undefined);
   if(n===0)await app.restart();
  }
  assert.deepEqual((await app.pool.query('SELECT record FROM contract WHERE business_type=$1',[business])).rows,before);
 }
});

test('actual SESSION document review enforces MFA role membership canonical binding and read-only transport', {timeout:30000}, async t=>{
 let calls=0,received;
 const app=await realFixture(t,{documentReviewReader:async input=>{calls++;received=input;return {status:'REVIEW_REQUIRED',publicationAllowed:false,analysisReady:false,externalAITransfer:false};}});
 const record=Object.values(imported().current.tenders)[0],route=`/api/v1/tenders/${record.id}/document-review`;
 const reviewer=await app.user('Reviewer'),jar=await app.login(reviewer),viewerJar=await app.login(await app.user('Viewer'));
 const before=(await app.pool.query('SELECT record FROM tender ORDER BY id')).rows;
 assert.equal((await realCall(app.origin,route)).response.status,401);
 assert.equal((await realCall(app.origin,route,{cookie:viewerJar})).response.status,403);assert.equal(calls,0);
 const doc='a'.repeat(64),response=await realCall(app.origin,route+`?documentId=${doc}&offset=20`,{cookie:jar});assert.equal(response.response.status,200);assert.equal(calls,1);
 const revision=(await app.pool.query('SELECT current_revision_id FROM tender WHERE id=$1',[record.id])).rows[0].current_revision_id;
 assert.deepEqual(received,{tenderId:record.id,revisionId:revision,payloadHash:record.payloadHash,documentId:doc,offset:20});assert.match(response.response.headers.get('cache-control'),/no-store/);assert.equal(response.body.analysisReady,false);
 assert.equal((await realCall(app.origin,route,{cookie:jar,method:'POST',body:{}})).response.status,405);assert.equal(calls,1);
 await app.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,reviewer.member.id]);assert.equal((await realCall(app.origin,route,{cookie:jar})).response.status,401);assert.equal(calls,1);
 assert.deepEqual((await app.pool.query('SELECT record FROM tender ORDER BY id')).rows,before);
});

test('actual SESSION analysis dossier is revision-bound, public-only, read-only and not generative AI', {timeout:30000}, async t=>{
 const app=await realFixture(t),viewer=await app.user('Viewer'),jar=await app.login(viewer),record=Object.values(imported().current.tenders)[0],path=`/api/v1/tenders/${record.id}/analysis`;
 const before=(await app.pool.query('SELECT record FROM tender ORDER BY id')).rows;
 assert.equal((await realCall(app.origin,path)).response.status,401);
 const read=()=>realCall(app.origin,path,{cookie:jar});const first=await read();assert.equal(first.response.status,200,JSON.stringify(first.body));
 assert.equal(first.body.tenderId,record.id);assert.equal(first.body.payloadHash,record.payloadHash);assert.equal(first.body.method,'EXTRACTIVE_BASELINE');assert.equal(first.body.providerState,'NOT_CONFIGURED');assert.equal(first.body.externalTransfer,false);assert.equal(first.body.analyses.length,5);assert.equal(first.body.analyses[2].items[0].status,'UNKNOWN');
 assert.equal(first.body.internal,undefined);assert.equal(first.body.raw,undefined);assert.equal(first.body.company,undefined);
 for(const query of ['?mode=provider','?revision=old','?serviceKey=PRIVATE'])assert.equal((await realCall(app.origin,path+query,{cookie:jar})).response.status,400);
 assert.equal((await realCall(app.origin,path,{cookie:jar,method:'POST',body:{}})).response.status,405);
 await app.restart();assert.deepEqual((await read()).body.analyses,first.body.analyses);
 const revision=(await app.pool.query('SELECT current_revision_id FROM tender WHERE id=$1',[record.id])).rows[0].current_revision_id;
 await app.pool.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'analysis-conflict',entity_id,source_record_id,'analysis-conflict',notice_ord,'CONFLICT',record FROM tender_revision WHERE id=$1",[revision]);assert.equal((await read()).body.status,'CONFLICT');
 assert.deepEqual((await app.pool.query('SELECT record FROM tender ORDER BY id')).rows,before);
 await app.pool.query("UPDATE source_record SET raw=jsonb_set(raw,'{bidNtceNm}','\"PRIVATE-CORRUPTION\"') WHERE id=(SELECT source_record_id FROM tender_revision WHERE id=$1)",[revision]);const corrupt=await read();assert.equal(corrupt.response.status,503);assert.ok(!JSON.stringify(corrupt.body).includes('PRIVATE-CORRUPTION'));
 await app.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,viewer.member.id]);assert.equal((await read()).response.status,401);
});

test('actual SESSION dashboard reports contract reference reasons without exposing raw data or confirming awards', {timeout:30000}, async t=>{
 const app=await realFixture(t),jar=await app.login(await app.user('Viewer'));
 const tender=Object.values(imported().current.tenders)[0];
 for(const [notice,options] of [[tender.noticeNo,{}],['NO-STORED-NOTICE',{}],[null,{}],['bad reference',{}],[tender.noticeNo,{raw:{bidNtceNo:'CONFLICT'}}]])await insertContract(app.pool,notice,options);
 const broken=await insertContract(app.pool,tender.noticeNo);
 await app.pool.query("UPDATE source_record SET raw=jsonb_set(raw,'{cntrctNm}','\"PRIVATE-POISON\"') WHERE id=$1",[broken.sourceId]);
 const sourceConflict=await insertContract(app.pool,tender.noticeNo);
 await app.pool.query("INSERT INTO contract_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'coverage-conflict',entity_id,source_record_id,'coverage-conflict',notice_ord,'CONFLICT',record FROM contract_revision WHERE id=$1",[sourceConflict.revisionId]);
 const before=(await app.pool.query('SELECT record FROM contract ORDER BY id')).rows;
 assert.equal((await realCall(app.origin,'/api/v1/dashboard')).response.status,401);
 const result=await realCall(app.origin,'/api/v1/dashboard',{cookie:jar});assert.equal(result.response.status,200,JSON.stringify(result.body));
 const health=result.body.sourceHealth,coverage=health.contractReferences;
 assert.equal(coverage.scanned,7);assert.equal(coverage.hasMore,false);
 assert.deepEqual(coverage.counts,{SINGLE_NOTICE_MATCH:1,MULTIPLE_NOTICE_MATCHES:0,NO_STORED_NOTICE:1,MISSING_REFERENCE:1,INVALID_REFERENCE:1,CONFLICTING_REFERENCE:1,SOURCE_CONFLICT:1,INVALID_SOURCE:1});
 assert.equal(health.linkage,'UNKNOWN');assert.equal(health.quality,'UNKNOWN');assert.equal(health.currentApproval,'UNKNOWN');assert.ok(!JSON.stringify(result.body).includes('PRIVATE-POISON'));assert.ok(!JSON.stringify(coverage).includes(tender.noticeNo));
 assert.deepEqual((await app.pool.query('SELECT record FROM contract ORDER BY id')).rows,before);
});

test('actual SESSION related contracts recover legacy references without writes and reject corrupt sources', {timeout:30000}, async t=>{
  const app=await realFixture(t),viewer=await app.user('Viewer'),jar=await app.login(viewer);
  const tender=Object.values(imported().current.tenders)[0],endpoint=`/api/v1/tenders/${tender.id}/contracts`;
  const legacy=await insertContract(app.pool,tender.noticeNo,{legacy:true});
  const currentRaw={untyCntrctNo:'CONTRACT-PG-SYNC',ntceNo:tender.noticeNo,cntrctNm:'실제 수집 경로 테스트',totCntrctAmt:'1000',rgstDt:'2026-09-01 09:00:00'};
  const syncOptions={pool:app.pool,operationId:'contract-service',serviceKey:'synthetic-test-key',window:{start:'202609010000',end:'202609012359'},rows:1,maxRequests:1,now:()=>new Date('2026-09-03T00:00:00.000Z'),fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[currentRaw]}}}))};
  syncOptions.dailyLimit=100;
  const firstSync=await syncPostgres(syncOptions);assert.equal(firstSync.status,'SUCCEEDED',JSON.stringify(firstSync));assert.equal((await syncPostgres(syncOptions)).revisionsAdded,0);
  const current={record:normalizeLiveItem(currentRaw,{operationId:'contract-service',fetchedAt:'2026-09-03T00:00:00.000Z'})};
  current.revisionId=(await app.pool.query('SELECT current_revision_id FROM contract WHERE id=$1',[current.record.id])).rows[0].current_revision_id;
  await insertContract(app.pool,'OTHER-NOTICE');
  await insertContract(app.pool,tender.noticeNo,{raw:{bidNtceNo:'CONFLICTING-NOTICE'}});
  const all=await realCall(app.origin,endpoint,{cookie:jar});assert.equal(all.response.status,200);
  assert.equal(all.body.items.length,2);assert.equal(all.body.linkage,'REFERENCE_ONLY');assert.equal(all.body.tenderRevisionId,imported().revisions.find(r=>r.entityId===tender.id).id);
  assert.deepEqual(new Set(all.body.items.map(x=>x.id)),new Set([legacy.record.id,current.record.id]));
  for(const item of all.body.items){assert.equal(item.noticeNo,tender.noticeNo);assert.equal(item.noticeOrd,null);assert.equal(item.referenceField,'ntceNo');assert.equal(item.raw,undefined);assert.equal(item.source.status,'CURRENT');}
  assert.equal((await app.pool.query('SELECT notice_no FROM contract WHERE id=$1',[legacy.record.id])).rows[0].notice_no,null,'read must preserve historical projection');
  const paged=[];let afterId=null;do{const r=await realCall(app.origin,`${endpoint}?limit=1${afterId?'&afterId='+encodeURIComponent(afterId):''}`,{cookie:jar});assert.equal(r.response.status,200);paged.push(...r.body.items);afterId=r.body.nextAfterId;}while(afterId);
  assert.equal(paged.length,2);assert.equal(new Set(paged.map(x=>x.id)).size,2);
  assert.equal((await realCall(app.origin,endpoint)).response.status,401);
  for(const suffix of ['?limit=0','?limit=101','?limit=1&limit=2','?unknown=1','?afterId=%20x'])assert.equal((await realCall(app.origin,endpoint+suffix,{cookie:jar})).response.status,400);
  assert.equal((await realCall(app.origin,endpoint,{cookie:jar,method:'POST',body:{}})).response.status,405);
  await app.restart();assert.equal((await realCall(app.origin,endpoint,{cookie:jar})).body.items.length,2);
  await app.pool.query("INSERT INTO contract_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) SELECT 'conflict-test',entity_id,source_record_id,'conflict-test',notice_ord,'CONFLICT',record FROM contract_revision WHERE id=$1",[current.revisionId]);
  const conflicted=await realCall(app.origin,endpoint,{cookie:jar});assert.equal(conflicted.body.items.find(x=>x.id===current.record.id).source.status,'CONFLICT');
  await app.pool.query("UPDATE source_record SET raw=jsonb_set(raw,'{totCntrctAmt}','\"9999\"') WHERE id=$1",[legacy.sourceId]);
  const broken=await realCall(app.origin,endpoint,{cookie:jar});assert.equal(broken.response.status,503);assert.ok(!JSON.stringify(broken.body).includes('9999'));
  await app.pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,viewer.member.id]);
  assert.equal((await realCall(app.origin,endpoint,{cookie:jar})).response.status,401);
});

test("actual E K/PG SESSION flow, CSRF, CAS, keysets, and boundaries", { timeout: 30000 }, async (t) => {
  const app = await realFixture(t);
  const analyst = await app.user(), analystTwo = await app.user(), viewer = await app.user("Viewer");
  const jar = await app.login(analyst), secondJar = await app.login(analystTwo), viewerJar = await app.login(viewer);
  assert.equal((await realCall(app.origin, "/api/runtime")).body.workspaceReady, true);
  assert.equal((await realCall(app.origin, "/api/session", { cookie: jar })).body.state, "READY");
  const token = (await realCall(app.origin, "/api/v1/session", { cookie: jar })).body.csrfToken;
  const secondToken = (await realCall(app.origin, "/api/v1/session", { cookie: secondJar })).body.csrfToken;
  const ids = [];
  let cursor = null;
  do {
    const page = await realCall(app.origin, `/api/v1/tenders?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { cookie: jar });
    assert.equal(page.response.status, 200);
    assert.equal(page.body.items.length, 1);
    ids.push(...page.body.items.map((item) => item.id));
    cursor = page.body.nextCursor;
  } while (cursor);
  assert.equal(cursor, null);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual([...ids].sort(), Object.keys(imported().current.tenders).sort());
  const firstPage = await realCall(app.origin, "/api/v1/tenders?limit=1", { cookie: jar });
  assert.equal((await realCall(app.origin, `/api/v1/tenders?limit=1&favorite=true&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`, { cookie: jar })).response.status, 400);
  assert.equal((await realCall(app.origin, `/api/v1/tenders?limit=1&cursor=${encodeURIComponent(`${firstPage.body.nextCursor}x`)}`, { cookie: jar })).response.status, 400);
  const id = ids[0], detail = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}`, { cookie: jar });
  const value = command({ expectedVersion: detail.body.tender.internal.version }), endpoint = `/api/v1/tenders/${encodeURIComponent(id)}/commands`;
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: jar, headers: { "x-csrf-token": token }, body: value })).response.status, 200);
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: jar, headers: { "x-csrf-token": token }, body: value })).response.status, 200);
  assert.equal((await app.pool.query("SELECT count(*)::int count FROM workflow_event WHERE tender_id=$1", [id])).rows[0].count, 1);
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: jar, headers: { "x-csrf-token": token }, body: { ...value, requestId: crypto.randomUUID(), expectedVersion: 1 } })).response.status, 409);
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: jar, headers: { "x-csrf-token": token }, body: { ...value, payload: { favorite: false }, expectedVersion: 2 } })).response.status, 409);
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: secondJar, headers: { "x-csrf-token": token }, body: { ...value, requestId: crypto.randomUUID(), expectedVersion: 2 } })).response.status, 403);
  assert.notEqual(token, secondToken);
  const viewerToken = (await realCall(app.origin, "/api/v1/session", { cookie: viewerJar })).body.csrfToken;
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: viewerJar, headers: { "x-csrf-token": viewerToken }, body: { ...value, requestId: crypto.randomUUID(), expectedVersion: 2 } })).response.status, 403);
  assert.equal((await realCall(app.origin, endpoint, { method: "POST", cookie: jar, headers: { "x-csrf-token": "0".repeat(64) }, body: { ...value, requestId: crypto.randomUUID() } })).response.status, 403);
  assert.equal((await realCall(app.origin, "/api/tenders", { cookie: jar })).response.status, 403);
});

test("actual E no-MFA cookie is unauthorized and restart preserves favorite version", { timeout: 30000 }, async (t) => {
  const app = await realFixture(t);
  const analyst = await app.user();
  assert.equal((await realCall(app.origin, "/api/v1/tenders", { cookie: await app.login(analyst, false) })).response.status, 401);
  const jar = await app.login(analyst);
  const token = (await realCall(app.origin, "/api/v1/session", { cookie: jar })).body.csrfToken;
  const listed = await realCall(app.origin, "/api/v1/tenders?limit=50", { cookie: jar });
  const id = listed.body.items[0].id, before = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}`, { cookie: jar });
  const sourceBefore = await app.pool.query("SELECT raw FROM source_record ORDER BY id"), revisionBefore = await app.pool.query("SELECT record FROM tender_revision ORDER BY id"), tenderBefore = await app.pool.query("SELECT record FROM tender ORDER BY id");
  const changed = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}/commands`, { method: "POST", cookie: jar, headers: { "x-csrf-token": token }, body: command({ expectedVersion: before.body.tender.internal.version }) });
  assert.equal(changed.response.status, 200);
  await app.restart();
  const listedAfter = await realCall(app.origin, "/api/v1/tenders?favorite=true", { cookie: jar }), detailAfter = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}`, { cookie: jar });
  assert.equal(listedAfter.body.items.some((item) => item.id === id && item.internal.favorite === true), true);
  assert.equal(detailAfter.body.tender.internal.favorite, true);
  assert.equal(detailAfter.body.tender.internal.version, changed.body.workflow.state.version);
  assert.deepEqual((await app.pool.query("SELECT raw FROM source_record ORDER BY id")).rows, sourceBefore.rows);
  assert.deepEqual((await app.pool.query("SELECT record FROM tender_revision ORDER BY id")).rows, revisionBefore.rows);
  assert.deepEqual((await app.pool.query("SELECT record FROM tender ORDER BY id")).rows, tenderBefore.rows);
});

test("actual E preserves anonymous, same-actor CSRF, expiry, revocation, and logout boundaries", { timeout: 30000 }, async (t) => {
  const app = await realFixture(t);
  const analyst = await app.user();
  const firstJar = await app.login(analyst);
  const secondJar = await app.login(analyst);
  const firstToken = (await realCall(app.origin, "/api/v1/session", { cookie: firstJar })).body.csrfToken;
  const secondToken = (await realCall(app.origin, "/api/v1/session", { cookie: secondJar })).body.csrfToken;
  assert.notEqual(firstToken, secondToken);
  assert.equal((await realCall(app.origin, "/api/v1/tenders")).response.status, 401);
  const listed = await realCall(app.origin, "/api/v1/tenders?limit=50", { cookie: firstJar });
  assert.equal(listed.response.status, 200);
  const id = listed.body.items[0].id;
  const before = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}`, { cookie: firstJar });
  const commandValue = command({ expectedVersion: before.body.tender.internal.version });
  const changed = await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}/commands`, {
    method: "POST",
    cookie: firstJar,
    headers: { "x-csrf-token": firstToken },
    body: commandValue,
  });
  assert.equal(changed.response.status, 200);
  assert.equal((await realCall(app.origin, `/api/v1/tenders/${encodeURIComponent(id)}/commands`, {
    method: "POST",
    cookie: secondJar,
    headers: { "x-csrf-token": firstToken },
    body: { ...commandValue, requestId: crypto.randomUUID(), expectedVersion: changed.body.workflow.state.version },
  })).response.status, 403);
  const session = await app.pool.query('SELECT id FROM auth_session WHERE "userId"=$1 ORDER BY "createdAt" LIMIT 1', [analyst.member.id]);
  await app.pool.query('UPDATE auth_session SET "expiresAt"=CURRENT_TIMESTAMP - INTERVAL \'1 second\' WHERE id=$1', [session.rows[0].id]);
  assert.equal((await realCall(app.origin, "/api/v1/tenders", { cookie: firstJar })).response.status, 401);
  await app.pool.query("UPDATE workflow_member SET active=false WHERE actor_id=$1", [analyst.member.id]);
  assert.equal((await realCall(app.origin, "/api/v1/tenders", { cookie: secondJar })).response.status, 401);
  await app.pool.query("UPDATE workflow_member SET active=true WHERE actor_id=$1", [analyst.member.id]);
  const freshJar = await app.login(analyst);
  assert.equal((await realCall(app.origin, "/api/auth/sign-out", { method: "POST", cookie: freshJar, body: {} })).response.status, 200);
  assert.equal((await realCall(app.origin, "/api/v1/tenders", { cookie: freshJar })).response.status, 401);
});

async function startedWorkspace(harness, callbacks = {}) {
  const promise = harness.start({ onSessionLost: callbacks.onSessionLost ?? (() => {}), onLogout: callbacks.onLogout ?? (async () => {}) });
  await tick();
  harness.requests[0].resolve(ok({ csrfToken: "csrf-memory-only" }));
  await tick();
  harness.requests[1].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: "2026-09-08T01:02:03.000Z" }));
  return promise;
}

function detail(id, title = "공고", allowedActions = ["SET_FAVORITE"], internal = { status: "NEW", favorite: false, version: 1 }) {
  return { tender: { id, official: { title, agency: "기관", sourceUrl: "https://example.test", amount:null, deadline:null }, internal, source: {revisionId:'r1',firstSeenAt:null}, allowedActions }, asOf: "2026-09-08T01:02:03.000Z" };
}

test("VM workspace keeps CSRF in memory and clears actual status DOM on dispose", async () => {
  const h = workspaceHarness();
  const submit = h.document.createElement("button"); submit.tagName = "BUTTON"; submit.type = "submit";
  h.ids.resetFilters.tagName = "BUTTON"; h.ids.resetFilters.type = "reset";
  h.favorite.tagName = "SELECT";
  const disabled = h.document.createElement("button"); disabled.tagName = "BUTTON"; disabled.disabled = true;
  const input = h.document.createElement("input"); input.tagName = "INPUT";
  h.ids.filterForm.elements.push(submit, h.ids.resetFilters, disabled, input);
  const existingTargets = [h.ids.refreshButton, h.ids.closeDrawer, h.favorite, submit, h.ids.resetFilters];
  const originalStyles = existingTargets.map((node, index) => {
    node.style.minHeight = index % 2 ? "" : "38px"; node.style.minWidth = index % 2 ? "32px" : "";
    node.style.color = "navy";
    return { ...node.style };
  });
  const assertTargetSize = (node) => {
    assert.equal(node.style.minHeight, "44px");
    assert.equal(node.style.minWidth, "44px");
  };
  const app = await startedWorkspace(h);
  existingTargets.forEach(assertTargetSize);
  assert.equal(disabled.style.minHeight, undefined); assert.equal(disabled.style.minWidth, undefined);
  assert.equal(input.style.minHeight, undefined); assert.equal(input.style.minWidth, undefined);
  const logout = h.created.find((node) => node.id === "workspaceLogout");
  assertTargetSize(logout);
  const pagination = h.created.find((node) => node.id === "workspacePagination");
  h.ids.workspacePagination = pagination;
  assert.equal(pagination.children.length, 2);
  pagination.children.forEach(assertTargetSize);
  assert.equal(h.liveText().includes("csrf-memory-only"), false);
  assert.equal(h.allText().includes("csrf-memory-only"), false);
  assert.deepEqual(h.storageAttempts, { get: 0, set: 0, remove: 0, clear: 0, key: 0, propertyGet: 0, propertySet: 0 });
  for (const node of h.allNodes()) {
    assert.equal([...node.attributes.values()].some((value) => String(value).includes("csrf-memory-only")), false);
    assert.equal(Object.values(node.dataset).some((value) => String(value).includes("csrf-memory-only")), false);
  }
  assert.deepEqual(h.sinks, { innerHTML: 0, outerHTML: 0, insertAdjacentHTML: 0 });
  assert.equal(h.ids.todayText.textContent, "전체 업무 집계와 목록 검색을 구분해 확인하세요.");
  assert.match(h.ids.sourceTiming.textContent, /^목록 조회 시각:/);
  assert.equal(h.ids.sourceHealth.textContent, "미검증 (UNKNOWN)");
  assert.equal(h.ids.mobileHealth.textContent, "소스 미검증 (UNKNOWN)");
  assert.equal(h.ids.dataProvenance.hidden, false);
  const refresh = h.ids.refreshButton.fire("click"); await tick();
  h.requests[2].resolve(ok({ items: [{ id: "target-size", official: { title: "공고", deadline:null },internal:{status:'NEW'} }], total:1, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: "2026-09-08T01:02:03.000Z" })); await refresh; await tick();
  const rowButton = h.ids.tenderRows.children[0].children.at(-1).children[0];
  assertTargetSize(rowButton);
  h.ids.tenderRows.fire("click", { target: buttonWithId("target-size") }); await tick();
  h.requests[3].resolve(ok(detail("target-size"))); await tick();
  const favorite = h.ids.drawerContent.children[1].children.at(-1);
  assertTargetSize(favorite);
  app.dispose();
  existingTargets.forEach((node, index) => assert.deepEqual(node.style, originalStyles[index]));
  assert.equal(logout.isConnected, false); assert.equal(pagination.isConnected, false);
  assert.equal(h.ids.tenderRows.children.length, 0); assert.equal(h.ids.drawerContent.children.length, 0);
  for (const id of ["todayText", "sourceTiming", "sourceHealth", "mobileHealth", "dataProvenance"]) assert.equal(h.ids[id].textContent, "");
  assert.equal(h.ids.dataProvenance.hidden, true);
});

test("VM workspace disposes and reports 401 or 403 without automatic GET retry", async () => {
  for (const status of [401, 403]) {
    const h = workspaceHarness();
    const lost = [];
    const promise = h.start({ onSessionLost: (value) => lost.push(value), onLogout: async () => {} });
    await tick();
    h.requests[0].resolve(ok({ csrfToken: "token" }));
    await tick();
    h.requests[1].resolve(fail(status));
    await promise;
    assert.deepEqual(lost, [status]);
    assert.equal(h.requests.length, 2);
    assert.equal(h.ids.tenderRows.children.length, 0);
  }
});

test("VM workspace ignores late list and detail responses after disposal", async () => {
  const h = workspaceHarness({ lateAfterAbort: true });
  const app = await startedWorkspace(h);
  const refresh = h.ids.refreshButton.fire("click");
  await tick();
  app.dispose();
  assert.equal(h.requests[2].options.signal.aborted, true);
  h.requests[2].resolve(ok({ items: [{ id: "late", official: { title: "<unsafe>", deadline:null },internal:{status:'NEW'} }], total:1, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: '2026-09-08T01:02:03.000Z' }));
  await refresh;
  assert.equal(h.ids.tenderRows.children.length, 0);
  assert.equal(h.liveText().includes("<unsafe>"), false);
  const requestsBeforeFire = h.requests.length;
  await h.ids.refreshButton.fire("click");
  assert.equal(h.requests.length, requestsBeforeFire);

  const detailHarness = workspaceHarness();
  const detailApp = await startedWorkspace(detailHarness);
  detailHarness.ids.tenderRows.fire("click", { target: buttonWithId("late-detail") });
  await tick();
  detailApp.dispose();
  detailHarness.requests[2].resolve(ok(detail("late-detail", "<late-detail>")));
  await tick();
  assert.equal(detailHarness.ids.drawerTitle.textContent, "공고를 선택하세요");
  assert.equal(detailHarness.liveText().includes("<late-detail>"), false);
});

test("VM workspace uses literal text nodes, single-flight POST, and 409 GET only", async () => {
  const h = workspaceHarness();
  await startedWorkspace(h);
  h.ids.tenderRows.fire("click", { target: buttonWithId("A") });
  await tick();
  h.requests[2].resolve(ok(detail("A", "<img src=x>")));
  await tick();
  assert.equal(h.liveText().includes("<img src=x>"), true, h.ids.drawerContent.textContent);
  const favorite = h.ids.drawerContent.children[1].children.at(-1);
  const first = favorite.fire("click");
  await tick();
  const second = favorite.fire("click");
  await tick();
  assert.equal(h.requests.filter((request) => request.path.endsWith("/commands")).length, 1);
  h.requests[3].resolve(fail(409));
  await tick();
  assert.equal(h.requests[4].path, "/api/v1/tenders/A");
  assert.equal(h.requests.filter((request) => request.path.endsWith("/commands")).length, 1);
  h.requests[4].resolve(ok(detail("A")));
  await Promise.all([first, second]);
});

test("VM workspace preserves B command payload after A POST resolves while B is open or closed", async () => {
  const h = workspaceHarness();
  await startedWorkspace(h);
  h.ids.tenderRows.fire("click", { target: buttonWithId("A") }); await tick(); h.requests[2].resolve(ok(detail("A"))); await tick();
  const favorite = h.ids.drawerContent.children[1].children.at(-1);
  const post = favorite.fire("click"); await tick();
  h.ids.tenderRows.fire("click", { target: buttonWithId("B") }); await tick(); h.requests[4].resolve(ok(detail("B", "B title", ["SET_FAVORITE"], { status: "NEW", favorite: true, version: 7 }))); await tick();
  h.requests[3].resolve(ok({ workflow: { state: { favorite: true, version: 2 } } })); await tick();
  h.requests[5].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: '2026-09-08T01:02:03.000Z' })); await post;
  assert.equal(h.ids.tableState.textContent,'조건에 맞는 공고가 없습니다.');
  assert.equal(h.ids.drawerTitle.textContent, "B title");
  const bPost = h.ids.drawerContent.children[1].children.at(-1).fire("click"); await tick();
  const bPayload = JSON.parse(h.requests[6].options.body);
  assert.equal(bPayload.type, "SET_FAVORITE"); assert.deepEqual(bPayload.payload, { favorite: false }); assert.equal(bPayload.expectedVersion, 7); assert.match(bPayload.requestId, /^[0-9a-f-]{36}$/);
  h.requests[6].resolve(ok({ workflow: { state: { favorite: false, version: 8 } } })); await tick(); h.requests[7].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: '2026-09-08T01:02:03.000Z' })); await tick(); h.requests[8].resolve(ok(detail("B", "B title", ["SET_FAVORITE"], { status: "NEW", favorite: false, version: 8 }))); await bPost;
  await h.ids.closeDrawer.fire("click");
  assert.equal(h.ids.detailDrawer.hidden, true);
  assert.equal(h.requests.filter((request) => request.path === "/api/v1/tenders/A").length, 1);

  const closed = workspaceHarness(); await startedWorkspace(closed);
  closed.ids.tenderRows.fire("click", { target: buttonWithId("A") }); await tick(); closed.requests[2].resolve(ok(detail("A"))); await tick();
  const closedPost = closed.ids.drawerContent.children[1].children.at(-1).fire("click"); await tick();
  await closed.ids.closeDrawer.fire("click");
  closed.requests[3].resolve(ok({ workflow: { state: { favorite: true, version: 2 } } })); await tick();
  closed.requests[4].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf: '2026-09-08T01:02:03.000Z' })); await closedPost;
  assert.equal(closed.ids.detailDrawer.hidden, true);
  assert.equal(closed.requests.filter((request) => request.path === "/api/v1/tenders/A").length, 1);
});

test("VM workspace disposes when CSRF initialization fails", async () => {
  const h = workspaceHarness(); const lost = [];
  const promise = h.start({ onSessionLost: (status) => lost.push(status), onLogout: async () => {} });
  await tick(); h.requests[0].resolve(fail(403));
  await assert.rejects(promise);
  assert.deepEqual(lost, [403]);
  assert.equal(h.created.find((node) => node.id === "workspaceLogout")?.isConnected, false);
});

test("VM workspace focuses close control for Viewer detail and session keeps failed logout gate closed", async () => {
  const h = workspaceHarness(); await startedWorkspace(h);
  h.ids["tenders-heading"].focus();
  h.ids.tenderRows.fire("click", { target: buttonWithId("pending") }); await tick();
  assert.equal(h.document.activeElement, h.ids.closeDrawer);
  h.requests[2].resolve(fail(503)); await tick();
  assert.equal(h.document.activeElement, h.ids.closeDrawer);
  h.ids.tenderRows.fire("click", { target: buttonWithId("viewer") }); await tick(); h.requests[3].resolve(ok(detail("viewer", "공고", []))); await tick();
  assert.equal(h.document.activeElement, h.ids.closeDrawer);
  const favorite = h.ids.drawerContent.children[1].children.at(-1); assert.equal(favorite.disabled, true); favorite.focus(); assert.equal(h.document.activeElement, h.ids.closeDrawer);

  let callbacks; const session = sessionHarness({ async startWorkspace(value) { callbacks = value; return { dispose() {} }; } });
  const boot = session.boot(); await tick(); session.requests[0].resolve(ok({ authMode: "SESSION", dataMode: "LIVE", workspaceReady: true })); await tick(); session.requests[1].resolve(ok({ state: "READY" })); await boot;
  const logout = callbacks.onLogout(); await tick(); session.requests[2].resolve(fail(503)); await logout;
  assert.equal(session.shell.hidden, true);
  assert.equal(session.ids.sessionGate.hidden, false);
  assert.equal(session.liveText().includes("로그아웃 확인 필요"), true);
});

test("VM workspace leaves GET and POST 503 or network failures for manual retry", async () => {
  const h = workspaceHarness(); await startedWorkspace(h);
  h.ids.refreshButton.fire("click"); await tick(); h.requests[2].resolve(fail(503)); await tick();
  assert.equal(h.requests.length, 3);
  h.ids.tenderRows.fire("click", { target: buttonWithId("retry") }); await tick(); h.requests[3].resolve(ok(detail("retry"))); await tick();
  const post = h.ids.drawerContent.children[1].children.at(-1).fire("click"); await tick();
  h.requests[4].reject(new Error("offline")); await post;
  assert.equal(h.requests.filter((request) => request.path.endsWith("/commands")).length, 1);
  assert.equal(h.requests.length, 5);
});

test('VM workspace hides raw backend errors and rejects malformed successful list before rendering',async()=>{
 for(const response of [fail(500,'PRIVATE_BACKEND_SENTINEL'),ok({items:[{id:'invalid'}],total:-1,nextCursor:null,asOf:'bad'})]){
  const h=workspaceHarness();const app=await startedWorkspace(h);await h.ids.refreshButton.fire('click');await tick();h.requests[2].resolve(response);await tick();
  assert.equal(h.ids.tenderRows.children.length,0);assert.equal(h.ids.resultCount.textContent,'');assert.ok(!h.liveText().includes('PRIVATE_BACKEND_SENTINEL'));assert.match(h.ids.tableState.textContent,/확인할 수 없습니다/);app.dispose();
 }
});
test('VM workspace malformed detail uses fixed message rather than TypeError or wrong tender',async()=>{
 for(const body of [{tender:null},{tender:{id:'A'}},detail('OTHER')]){
  const h=workspaceHarness();const app=await startedWorkspace(h);h.ids.tenderRows.fire('click',{target:buttonWithId('A')});await tick();h.requests[2].resolve(ok(body));await tick();assert.equal(h.ids.drawerContent.textContent,'상세 정보를 확인할 수 없습니다. 다시 조회하세요.');app.dispose();
 }
});

test("VM workspace session disposes stale initialization candidates", async () => {
  const starts = [];
  const session = sessionHarness({
    startWorkspace() {
      const candidate = { disposed: 0, dispose() { this.disposed += 1; } };
      const ready = new Promise((resolve) => starts.push({ candidate, resolve }));
      return ready;
    },
  });
  const runtime = { authMode: "SESSION", dataMode: "LIVE", workspaceReady: true };
  const first = session.boot(); await tick(); session.requests[0].resolve(ok(runtime)); await tick(); session.requests[1].resolve(ok({ state: "READY" })); await tick();
  const second = session.boot(); await tick(); session.requests[2].resolve(ok(runtime)); await tick(); session.requests[3].resolve(ok({ state: "READY" })); await tick();
  assert.equal(starts.length, 2);
  starts[0].resolve(starts[0].candidate); await tick();
  assert.equal(starts[0].candidate.disposed, 1);
  starts[1].resolve(starts[1].candidate); await Promise.all([first, second]);
  assert.equal(starts[1].candidate.disposed, 0);
});

test("VM workspace session renders distinct 401 and 403 losses and ignores old callbacks", async () => {
  for (const [status, expected] of [[401, "로그인"], [403, "접근 권한 확인 필요"]]) {
    let callbacks; const session = sessionHarness({ async startWorkspace(value) { callbacks = value; return { dispose() {} }; } });
    const boot = session.boot(); await tick(); session.requests[0].resolve(ok({ authMode: "SESSION", dataMode: "LIVE", workspaceReady: true })); await tick(); session.requests[1].resolve(ok({ state: "READY" })); await boot;
    callbacks.onSessionLost(status);
    assert.equal(session.shell.hidden, true); assert.equal(session.ids.sessionGate.hidden, false); assert.equal(session.liveText().includes(expected), true);
  }
  const callbacks = []; const session = sessionHarness({ async startWorkspace(value) { callbacks.push(value); return { dispose() {} }; } }); const runtime = { authMode: "SESSION", dataMode: "LIVE", workspaceReady: true };
  const first = session.boot(); await tick(); session.requests[0].resolve(ok(runtime)); await tick(); session.requests[1].resolve(ok({ state: "READY" })); await first;
  const second = session.boot(); await tick(); session.requests[2].resolve(ok(runtime)); await tick(); session.requests[3].resolve(ok({ state: "READY" })); await second;
  callbacks[0].onSessionLost(403);
  assert.equal(session.shell.hidden, false); assert.equal(session.ids.sessionGate.hidden, true);
});

test("VM workspace mutation tests detect swallowed storage, DOM CSRF, and HTML sinks", async () => {
  const setItemMutation = workspaceSource.replace("csrf = (await api(\"/api/v1/session\")).csrfToken;", "csrf = (await api(\"/api/v1/session\")).csrfToken; try { localStorage.setItem(\"csrf\", csrf); } catch {} ");
  const storageMethod = workspaceHarness({ sourceOverride: setItemMutation }); await startedWorkspace(storageMethod);
  assert.equal(storageMethod.storageAttempts.set, 1); assert.equal(storageMethod.storageAttempts.propertySet, 0);
  assert.throws(() => assert.equal(storageMethod.storageAttempts.set, 0));
  const propertyMutation = workspaceSource.replace("csrf = (await api(\"/api/v1/session\")).csrfToken;", "csrf = (await api(\"/api/v1/session\")).csrfToken; try { localStorage.csrf = csrf; } catch {} ");
  const storageProperty = workspaceHarness({ sourceOverride: propertyMutation }); await startedWorkspace(storageProperty);
  assert.equal(storageProperty.storageAttempts.set, 0); assert.equal(storageProperty.storageAttempts.propertySet, 1);
  assert.throws(() => assert.equal(storageProperty.storageAttempts.propertySet, 0));
  const domMutation = workspaceSource.replace("csrf = (await api(\"/api/v1/session\")).csrfToken;", "csrf = (await api(\"/api/v1/session\")).csrfToken; document.body.dataset.csrf = csrf; document.body.setAttribute(\"data-csrf\", csrf);");
  const dom = workspaceHarness({ sourceOverride: domMutation }); await startedWorkspace(dom);
  assert.throws(() => assert.equal(Object.values(dom.document.body.dataset).some((value) => String(value).includes("csrf-memory-only")), false));
  assert.throws(() => assert.equal([...dom.document.body.attributes.values()].some((value) => String(value).includes("csrf-memory-only")), false));
  for (const sinkName of ["innerHTML", "outerHTML", "insertAdjacentHTML"]) {
    const source = workspaceSource.replace("disableUnsupported();", `$("#todayText").${sinkName}${sinkName === "insertAdjacentHTML" ? '("beforeend", "<b>unsafe</b>")' : ' = "<b>unsafe</b>"'}; disableUnsupported();`);
    const sink = workspaceHarness({ sourceOverride: source }); await assert.rejects(sink.start({ onSessionLost() {}, onLogout: async () => {} }));
    assert.equal(sink.sinks[sinkName], 1);
  }
});
