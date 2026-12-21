import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServer } from "../src/server.mjs";
import { createSessionHttp } from "../src/server/session-http.mjs";
import { createAuthKernel } from "../src/server/auth/kernel.mjs";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { hashPassword } from "../src/server/auth/password.mjs";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";

const org = "11111111-1111-4111-8111-111111111111";
const actor = "33333333-3333-4333-8333-333333333333";
const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const configured = process.env.PGTEST_HOST === target.host && process.env.PGTEST_PORT === target.port && process.env.PGWORKFLOW_TEST_DATABASE === target.database;
const pg = configured ? await import("pg") : null;
async function port() { const server = createServer(); server.listen(0, "127.0.0.1"); await once(server, "listening"); const value = server.address().port; await new Promise((resolve) => server.close(resolve)); return value; }
async function start({ member = true, mfa = false, mfaRequired, upstream, dbError = false, onDownstream = () => {} } = {}) {
  const number = await port(); const origin = `http://127.0.0.1:${number}`; let enabled = mfa; let signedOut = false; let queries = 0;
  const pool = { async query(sql, args) { queries += 1; onDownstream("query"); if (dbError) throw new Error("DB"); assert.match(sql, /workflow_member/); assert.deepEqual(args.slice(1), [org, ["Viewer", "Analyst", "Reviewer", "Admin"]]); return { rowCount: member ? 1 : 0 }; } };
  const kernel = {
    auth: {
      api: { async getSession({ headers }) { onDownstream("getSession"); return headers.get("cookie") === "session=valid" && !signedOut ? { user: { id: actor, twoFactorEnabled: enabled } } : null; } },
      async handler(request) {
        onDownstream("authHandler");
        const input = await request.json(); const headers = { "set-cookie": "session=valid; HttpOnly; SameSite=Strict" };
        if (upstream) return upstream(input);
        if (request.url.endsWith("sign-in/email")) return input.password === "correct-password" ? Response.json({ token: "raw", user: {} }, { headers }) : Response.json({ error: "bad" }, { status: 401, headers });
        if (request.url.endsWith("two-factor/enable")) return Response.json({ totpURI: "otpauth://totp/Bidwise?secret=ABCDE", backupCodes: ["recovery"] }, { headers });
        if (request.url.endsWith("verify-totp")) { if (input.code !== "123456") return Response.json({ error: "bad" }, { status: 401, headers }); enabled = true; return Response.json({ token: "raw", user: {} }, { headers }); }
        if (request.url.endsWith("verify-backup-code")) { if (input.code !== "recovery") return Response.json({ error: "bad" }, { status: 401 }); enabled = true; return Response.json({ token: "raw", user: {} }, { headers }); }
        signedOut = true; return Response.json({ success: true }, { headers });
      },
    },
    async resolvePrincipal({ headers }) { onDownstream("resolvePrincipal"); return headers.get("cookie") === "session=valid" && (enabled || mfaRequired === false) && !signedOut ? { organizationId: org, actorId: actor } : null; },
  };
  const sessionHttp = createSessionHttp({ kernel, pool, origin, organizationId: org, ...(mfaRequired === undefined ? {} : { mfaRequired }) });
  const server = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: { readState() { throw new Error("must not read"); } }, sessionHttp, workflowRepository: {} });
  server.listen(number, "127.0.0.1"); await once(server, "listening");
  return { origin, server, queries: () => queries };
}
async function close(server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
async function call(origin, path, { method = "GET", body, cookie, headers = {} } = {}) {
  const response = await fetch(`${origin}${path}`, { method, headers: { host: new URL(origin).host, connection: "close", ...(method === "POST" ? { origin, "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
  return { response, body: await response.json() };
}
function cookie(response) {
  const latest = new Map();
  for (const value of response.headers.getSetCookie()) { const pair = value.split(";")[0]; latest.set(pair.split("=")[0], pair); }
  return [...latest.values()].join("; ");
}
async function real() {
  if (!configured) throw new Error("session HTTP test target must be E only");
  const pool = new pg.Pool({ host: target.host, port: Number(target.port), database: target.database });
  const identity = (await pool.query("SELECT current_database() AS database, current_setting('port') AS port")).rows[0];
  assert.deepEqual(identity, { database: target.database, port: target.port });
  const repo = createPostgresLiveRepository({ pool }); await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public"); await repo.migrate();
  const number = await port(); const origin = `http://127.0.0.1:${number}`; const secret = randomBytes(32).toString("hex");
  await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')", [org, "22222222-2222-4222-8222-222222222222"]);
  const kernel = createAuthKernel({ pool, secret, baseURL: origin, organizationId: org, allowInsecureLocalhost: true });
  async function user({ organizationId = org, verified = true } = {}) { const context = await kernel.auth.$context; const password = `T!${randomBytes(20).toString("base64url")}`; const member = await context.internalAdapter.createUser({ name: "Test User", email: `${randomUUID()}@example.invalid`, emailVerified: verified }); await context.internalAdapter.createAccount({ userId: member.id, accountId: member.id, providerId: "credential", password: await hashPassword(password) }); await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Viewer',true)", [organizationId, member.id]); return { member, password }; }
  const sessionHttp = createSessionHttp({ kernel, pool, origin, organizationId: org }); const server = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: repo, sessionHttp }); server.listen(number, "127.0.0.1"); await once(server, "listening");
  return { pool, server, origin, secret, kernel, user };
}

test("SESSION returns only safe login, enrollment, MFA, session, and logout states", async () => {
  const app = await start();
  try {
    assert.deepEqual((await call(app.origin, "/api/runtime")).body, { authMode: "SESSION", dataMode: "LIVE", workspaceReady: false });
    assert.deepEqual((await call(app.origin, "/api/session")).body, { state: "SIGN_IN", workspaceReady: false });
    const login = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: "member@example.invalid", password: "correct-password" } });
    assert.equal(login.response.status, 200); assert.deepEqual(login.body, { next: "ENROLL_MFA" }); assert.equal(login.response.headers.get("set-cookie").includes("HttpOnly"), true); assert.equal("token" in login.body, false);
    const setup = await call(app.origin, "/api/auth/two-factor/enable", { method: "POST", cookie: "session=valid", body: { password: "correct-password" } });
    assert.deepEqual(setup.body, { next: "VERIFY_MFA", totpURI: "otpauth://totp/Bidwise?secret=ABCDE", backupCodes: ["recovery"] });
    const verified = await call(app.origin, "/api/auth/two-factor/verify-totp", { method: "POST", cookie: "session=valid", body: { code: "123456" } }); assert.deepEqual(verified.body, { next: "CHECK_SESSION" });
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: "session=valid" })).body, { state: "READY", workspaceReady: false });
    assert.deepEqual((await call(app.origin, "/api/auth/sign-out", { method: "POST", cookie: "session=valid", body: {} })).body, { next: "SIGN_IN" });
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: "session=valid" })).body, { state: "SIGN_IN", workspaceReady: false });
  } finally { await close(app.server); }
});

test("SESSION without required MFA sends a password sign-in straight to a ready session", async () => {
  const kernel = { auth: { handler() {}, api: { getSession() {} } }, resolvePrincipal() {} };
  assert.throws(() => createSessionHttp({ kernel, pool: { query() {} }, origin: "http://127.0.0.1:4327", organizationId: org, mfaRequired: "false" }), /SESSION_CONFIG_INVALID/);
  const app = await start({ mfaRequired: false });
  try {
    const login = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: "member@example.invalid", password: "correct-password" } });
    assert.equal(login.response.status, 200); assert.deepEqual(login.body, { next: "CHECK_SESSION" });
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: "session=valid" })).body, { state: "READY", workspaceReady: false });
    assert.equal((await call(app.origin, "/api/auth/two-factor/enable", { method: "POST", cookie: "session=valid", body: { password: "correct-password" } })).response.status, 403);
    assert.deepEqual((await call(app.origin, "/api/auth/sign-out", { method: "POST", cookie: "session=valid", body: {} })).body, { next: "SIGN_IN" });
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: "session=valid" })).body, { state: "SIGN_IN", workspaceReady: false });
  } finally { await close(app.server); }
  const outsider = await start({ mfaRequired: false, member: false });
  try { assert.equal((await call(outsider.origin, "/api/session", { cookie: "session=valid" })).response.status, 403); } finally { await close(outsider.server); }
});

test("SESSION rejects malformed, forged, cross-origin, and legacy requests without downstream work", async () => {
  const app = await start({ member: false });
  try {
    for (const input of [
      ["/api/auth/sign-in/email", { method: "POST", body: { email: "a@example.invalid", password: "x", trustDevice: true } }, 400],
      ["/api/auth/sign-in/email?next=1", { method: "POST", body: { email: "a@example.invalid", password: "x" } }, 400],
      ["/api/auth/sign-in/email", { method: "POST", body: { email: "a@example.invalid", password: "x" }, headers: { "content-type": "text/plain" } }, 415],
      ["/api/auth/sign-in/email", { method: "POST", body: "{", headers: { "content-type": "application/json" } }, 400],
      ["/api/tenders", {}, 403], ["/api/v1/tenders", {}, 503], ["/api/auth/sign-up/email", {}, 404],
    ]) { const result = await call(app.origin, input[0], input[1]); assert.equal(result.response.status, input[2]); assert.equal(result.body.error.details && Object.keys(result.body.error.details).length, 0); }
    const forbidden = await call(app.origin, "/api/session", { cookie: "session=valid", headers: { "x-local-role": "Admin" } }); assert.equal(forbidden.response.status, 403);
    const origin = await call(app.origin, "/api/runtime", { headers: { origin: "https://evil.invalid" } }); assert.equal(origin.response.status, 403);
    assert.equal(app.queries(), 1);
  } finally { await close(app.server); }
});

test("SESSION configuration is fail-closed and LOCAL rejects a session handler", async () => {
  assert.throws(() => createSessionHttp(), /SESSION_CONFIG_INVALID/);
  await assert.rejects(createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: {} }), /SESSION_CONFIG_INVALID/);
  await assert.rejects(createAppServer({ sessionHttp: {} }), /SESSION_HTTP_LOCAL_FORBIDDEN/);
});

test("actual E PG transport verifies TOTP, backup, membership revocation, and logout", async () => {
  const app = await real();
  try {
    const first = await app.user();
    const login = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: first.member.email, password: first.password } }); const firstCookie = cookie(login.response);
    assert.deepEqual(login.body, { next: "ENROLL_MFA" });
    const setup = await call(app.origin, "/api/auth/two-factor/enable", { method: "POST", cookie: firstCookie, body: { password: first.password } }); assert.equal(setup.response.status, 200);
    const encrypted = (await app.pool.query("SELECT secret FROM auth_two_factor WHERE \"userId\"=$1", [first.member.id])).rows[0].secret;
    const code = await createOTP(await symmetricDecrypt({ key: app.secret, data: encrypted })).totp();
    const verified = await call(app.origin, "/api/auth/two-factor/verify-totp", { method: "POST", cookie: firstCookie, body: { code } }); const verifiedCookie = cookie(verified.response);
    assert.deepEqual(verified.body, { next: "CHECK_SESSION" }); assert.deepEqual((await call(app.origin, "/api/session", { cookie: verifiedCookie })).body, { state: "READY", workspaceReady: false });
    await app.pool.query("UPDATE workflow_member SET active=false WHERE actor_id=$1", [first.member.id]); assert.equal((await call(app.origin, "/api/session", { cookie: verifiedCookie })).response.status, 403);
    const out = await call(app.origin, "/api/auth/sign-out", { method: "POST", cookie: verifiedCookie, body: {} }); assert.deepEqual(out.body, { next: "SIGN_IN" });
    await app.pool.query("UPDATE workflow_member SET active=true WHERE actor_id=$1", [first.member.id]);
    const challenge = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: first.member.email, password: first.password } }); assert.deepEqual(challenge.body, { next: "VERIFY_MFA" });
    const backup = await call(app.origin, "/api/auth/two-factor/verify-backup-code", { method: "POST", cookie: cookie(challenge.response), body: { code: setup.body.backupCodes[0] } }); assert.deepEqual(backup.body, { next: "CHECK_SESSION" }); assert.deepEqual((await call(app.origin, "/api/session", { cookie: cookie(backup.response) })).body, { state: "READY", workspaceReady: false });
  } finally { await close(app.server); await app.pool.end(); }
});

test("LOCAL runtime starts before principal, store, and live refresh work", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "session-local-runtime-"));
  let app;
  try { app = await createAppServer({ dataMode: "SYNTHETIC", statePath: path.join(directory, "workflow.json"), ingestionStatePath: path.join(directory, "ingestion.json") }); app.listen(0, "127.0.0.1"); await once(app, "listening"); const origin = `http://127.0.0.1:${app.address().port}`; assert.deepEqual((await call(origin, "/api/runtime")).body, { authMode: "LOCAL_DEVELOPMENT", dataMode: "SYNTHETIC", workspaceReady: true }); } finally { if (app) await close(app); await rm(directory, { recursive: true, force: true }); }
});

test("session gate source keeps secret material out of browser persistence", async () => {
  const source = await readFile(new URL("../public/session.js", import.meta.url), "utf8");
  const index = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(source, /export async function bootSession/);
  assert.match(source, /textContent/);
  assert.match(source, /secret\.value = ""/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|console\.|innerHTML/);
  assert.match(index, /id="sessionGate" aria-live="polite"/);
  assert.match(index, /class="app-shell" hidden/);
});

test("SESSION maps non-200 upstream responses before media validation", async () => {
  const cases = [
    [429, "AUTH_RATE_LIMITED", new Response("rate limited", { status: 429, headers: { "set-cookie": "sid=blocked" } })],
    [400, "AUTH_INVALID_INPUT", new Response("bad", { status: 400, headers: { "set-cookie": "sid=blocked" } })],
    [401, "AUTH_INVALID_CREDENTIALS", new Response("denied", { status: 401, headers: { "set-cookie": "sid=blocked" } })],
    [403, "AUTH_FORBIDDEN", new Response("forbidden", { status: 403, headers: { "set-cookie": "sid=blocked" } })],
  ];

  for (const [status, code, upstream] of cases) {
    const app = await start({ upstream: async () => upstream });
    try {
      const result = await call(app.origin, "/api/auth/sign-in/email", {
        method: "POST",
        body: { email: "member@example.invalid", password: "correct-password" },
      });
      assert.equal(result.response.status, status);
      assert.equal(result.body.error.code, code);
      assert.equal(result.response.headers.get("set-cookie"), null);
    } finally { await close(app.server); }
  }

  const plain = await start({ upstream: async () => new Response(JSON.stringify({ token: "raw", user: {} }), { headers: { "content-type": "text/plain", "set-cookie": "sid=blocked" } }) });
  try {
    const result = await call(plain.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: "member@example.invalid", password: "correct-password" } });
    assert.equal(result.response.status, 503);
    assert.equal(result.body.error.code, "AUTH_UNAVAILABLE");
    assert.equal(result.response.headers.get("set-cookie"), null);
  } finally { await close(plain.server); }

  const headers = new Headers();
  headers.append("set-cookie", "sid=one; HttpOnly; SameSite=Strict; Secure");
  headers.append("set-cookie", "aux=two; HttpOnly; SameSite=Strict; Secure");
  const success = await start({ upstream: async () => Response.json({ token: "raw", user: {} }, { headers }) });
  try {
    const result = await call(success.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: "member@example.invalid", password: "correct-password" } });
    assert.equal(result.response.status, 200);
    assert.deepEqual(result.body, { next: "ENROLL_MFA" });
    assert.deepEqual(result.response.headers.getSetCookie(), ["sid=one; HttpOnly; SameSite=Strict; Secure", "aux=two; HttpOnly; SameSite=Strict; Secure"]);
  } finally { await close(success.server); }
});

test("M1 single-flight status lookup retries once after a pending 503", async () => {
  const { runInNewContext } = await import("node:vm");
  const matches = (node, predicate) => [node, ...(node.children ?? []).flatMap((child) => matches(child, predicate))].filter(predicate);
  const setConnected = (node, connected) => {
    node.isConnected = connected;
    for (const child of node.children ?? []) setConnected(child, connected);
  };
  class Node {
    constructor(tag = "div") {
      this.tag = tag;
      this.children = [];
      this.listeners = new Map();
      this.isConnected = false;
      this.disabled = false;
      this.value = "";
    }
    append(...children) {
      this.children.push(...children);
      for (const child of children) {
        setConnected(child, this.isConnected);
        if (this.tag === "form") {
          for (const input of matches(child, (item) => item.tag === "input" && item.name)) this[input.name] = input;
        }
      }
    }
    replaceChildren(...children) {
      for (const child of this.children) setConnected(child, false);
      this.children = [];
      this.append(...children);
    }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    querySelectorAll(selector) {
      if (selector === 'input[type="password"], input[name="code"]') {
        return matches(this, (item) => item.tag === "input" && (item.type === "password" || item.name === "code"));
      }
      return [];
    }
    focus() {}
  }
  const gate = new Node();
  const shell = new Node();
  const drawer = new Node();
  const backdrop = new Node();
  const provenance = new Node();
  for (const node of [gate, shell, drawer, backdrop, provenance]) setConnected(node, true);
  const ids = { sessionGate: gate, detailDrawer: drawer, drawerBackdrop: backdrop, dataProvenance: provenance };
  const document = {
    getElementById: (id) => ids[id],
    querySelector: (selector) => selector === ".app-shell" ? shell : null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => ({ textContent: text, children: [], isConnected: false }),
  };
  const requests = [];
  let releasePending;
  const pending = new Promise((resolve) => { releasePending = resolve; });
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetch = async (pathname, options = {}) => {
    requests.push([pathname, options.method ?? "GET"]);
    const sessions = requests.filter(([path]) => path === "/api/session").length;
    if (pathname === "/api/runtime") return response(200, { authMode: "SESSION", dataMode: "LIVE", workspaceReady: false });
    if (pathname === "/api/session") return sessions === 1 ? response(200, { state: "SIGN_IN" }) : sessions === 2 ? pending : response(200, { state: "READY" });
    if (pathname === "/api/auth/sign-in/email") return response(200, { next: "VERIFY_MFA" });
    if (pathname === "/api/auth/two-factor/verify-totp") return response(200, { next: "CHECK_SESSION" });
    throw new Error(`unexpected fetch ${pathname}`);
  };
  const source = (await readFile(new URL("../public/session.js", import.meta.url), "utf8")).replace("export async function bootSession", "async function bootSession");
  const context = { document, fetch, URL, Error, Promise, location: { reload() {} } };
  runInNewContext(`${source}; globalThis.bootSession = bootSession;`, context);
  await context.bootSession();

  const signIn = matches(gate, (node) => node.tag === "form")[0];
  signIn.email.value = "member@example.invalid";
  signIn.password.value = "correct-password";
  signIn.rememberMe.checked = false;
  await signIn.listeners.get("submit")({ preventDefault() {} });
  const verify = matches(gate, (node) => node.tag === "form")[0];
  verify.code.value = "123456";
  await verify.listeners.get("submit")({ preventDefault() {} });
  assert.equal(verify.code.value, "");

  const pendingButton = matches(gate, (node) => node.tag === "button" && node.textContent === "인증 상태 다시 확인")[0];
  const firstLookup = pendingButton.listeners.get("click")();
  const duplicateLookup = pendingButton.listeners.get("click")();
  assert.equal(pendingButton.disabled, true);
  assert.equal(requests.filter(([path]) => path === "/api/session").length, 2);
  releasePending(response(503, {}));
  await firstLookup;
  await duplicateLookup;
  await new Promise((resolve) => setTimeout(resolve));

  const retry = matches(gate, (node) => node.tag === "button" && node.textContent === "인증 상태 다시 확인")[0];
  assert.equal(retry.disabled, false);
  await retry.listeners.get("click")();
  assert.equal(requests.filter(([path]) => path === "/api/auth/two-factor/verify-totp").length, 1);
  assert.equal(requests.filter(([path]) => path === "/api/session").length, 3);
  assert.equal(matches(gate, (node) => node.textContent === "인증 완료 · 업무 데이터 연결 준비 중").length, 1);
});

test("H1 input guards reject before downstream work", async () => {
  const calls = [];
  const app = await start({ onDownstream: (name) => calls.push(name) });
  const native = (pathname, { method = "POST", headers = {}, chunks = [] } = {}) => new Promise((resolve, reject) => {
    const url = new URL(app.origin);
    const request = httpRequest({ host: url.hostname, port: url.port, path: pathname, method, headers }, (response) => {
      const body = [];
      response.on("data", (chunk) => body.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(body).toString("utf8")) }));
    });
    request.on("error", reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
  const post = { host: new URL(app.origin).host, origin: app.origin, "content-type": "application/json" };
  const expectError = async (name, pathname, options, status, code) => {
    calls.length = 0;
    const result = await native(pathname, options);
    assert.equal(result.status, status, name);
    assert.equal(result.body.error.code, code, name);
    assert.equal(result.headers["set-cookie"], undefined, name);
    assert.deepEqual(calls, [], name);
  };
  try {
    const cases = [
      ["badHostForwarded", "/api/auth/sign-in/email", { headers: { ...post, host: "evil.invalid", forwarded: `host=${post.host};proto=https`, "x-forwarded-host": post.host, "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1" }, chunks: [Buffer.from("{}") ] }, 403, "AUTH_FORBIDDEN"],
      ["missingOrigin", "/api/auth/sign-in/email", { headers: { host: post.host, "content-type": "application/json" }, chunks: [Buffer.from("{}") ] }, 403, "AUTH_FORBIDDEN"],
      ["crossSite", "/api/auth/sign-in/email", { headers: { ...post, "sec-fetch-site": "cross-site" }, chunks: [Buffer.from("{}") ] }, 403, "AUTH_FORBIDDEN"],
      ["legacyPOST", "/api/tenders", { headers: post, chunks: [Buffer.from("{}") ] }, 403, "LEGACY_API_DISABLED"],
      ["fatalUTF8", "/api/auth/sign-in/email", { headers: post, chunks: [Buffer.from('{"email":"a@b.\xc3","password":"correct-password"}', "binary")] }, 400, "AUTH_INVALID_INPUT"],
      ["prototype", "/api/auth/sign-out", { headers: post, chunks: [Buffer.from('{"__proto__":{}}')] }, 400, "AUTH_INVALID_INPUT"],
      ["constructor", "/api/auth/sign-out", { headers: post, chunks: [Buffer.from('{"constructor":{}}')] }, 400, "AUTH_INVALID_INPUT"],
      ["callbackURL", "/api/auth/sign-in/email", { headers: post, chunks: [Buffer.from('{"email":"a@b.cd","password":"x","callbackURL":"https://evil.invalid"}')] }, 400, "AUTH_INVALID_INPUT"],
      ["trustDevice", "/api/auth/sign-in/email", { headers: post, chunks: [Buffer.from('{"email":"a@b.cd","password":"x","trustDevice":true}')] }, 400, "AUTH_INVALID_INPUT"],
      ["tooLarge", "/api/auth/sign-in/email", { headers: post, chunks: [Buffer.from('{"tooLarge":true}')] }, 400, "AUTH_INVALID_INPUT"],
      ["wrongMethod", "/api/session", { headers: post, chunks: [Buffer.from("{}") ] }, 405, "METHOD_NOT_ALLOWED"],
      ["runtimeQuery", "/api/runtime?x=1", { headers: post, chunks: [Buffer.from("{}") ] }, 400, "AUTH_INVALID_INPUT"],
      ["wrongMedia", "/api/auth/sign-in/email", { headers: { ...post, "content-type": "text/plain" }, chunks: [Buffer.from("{}") ] }, 415, "UNSUPPORTED_MEDIA_TYPE"],
    ];
    for (const [name, pathname, options, status, code] of cases) await expectError(name, pathname, options, status, code);
    calls.length = 0;
    const forwarded = await native("/api/runtime", { method: "GET", headers: { host: post.host, forwarded: "host=evil.invalid;proto=https", "x-forwarded-host": "evil.invalid", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" } });
    assert.equal(forwarded.status, 200);
    assert.deepEqual(calls, []);
    const method = await native("/api/session", { headers: post, chunks: [Buffer.from("{}") ] });
    assert.equal(method.headers.allow, "GET");
    const exact = Buffer.concat([Buffer.from("{}"), Buffer.alloc(16382, 0x20)]);
    for (const [name, chunks, headers, status] of [
      ["fixed16KiB", [exact], { ...post, "content-length": "16384" }, 200],
      ["chunked16KiB", [exact.subarray(0, 9), exact.subarray(9)], post, 200],
      ["fixedOverflow", [Buffer.concat([exact, Buffer.from(" ")])], { ...post, "content-length": "16385" }, 413],
      ["chunkedOverflow", [exact, Buffer.from(" ")], post, 413],
    ]) {
      calls.length = 0;
      const result = await native("/api/auth/sign-out", { headers, chunks });
      assert.equal(result.status, status, name);
      assert.equal(result.headers["set-cookie"] === undefined, status === 413, name);
      assert.equal(calls.includes("authHandler"), status === 200, name);
      assert.equal(calls.some((value) => value !== "authHandler"), false, name);
    }
  } finally { await close(app.server); }
});

test("H1 upstream failures are cookie-free and SESSION static files are defended", async () => {
  const cases = [
    ["throw", async () => { throw new Error("upstream"); }],
    ["malformedJSON", async () => new Response("{", { headers: { "content-type": "application/json", "set-cookie": "sid=x" } })],
    ["array", async () => Response.json([], { headers: { "set-cookie": "sid=x" } })],
    ["badToken", async () => Response.json({ token: 1, user: {} }, { headers: { "set-cookie": "sid=x" } })],
    ["emptyToken", async () => Response.json({ token: "x", user: [] }, { headers: { "set-cookie": "sid=x" } })],
    ["signoutFalse", async () => Response.json({ success: false }, { headers: { "set-cookie": "sid=x" } })],
    ["redirect", async () => new Response(null, { status: 302, headers: { location: "/", "set-cookie": "sid=x" } })],
    ["upstream503", async () => Response.json({}, { status: 503, headers: { "set-cookie": "sid=x" } })],
  ];
  for (const [name, upstream] of cases) {
    const app = await start({ upstream });
    try {
      const result = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: "member@example.invalid", password: "correct-password" } });
      assert.equal(result.response.status, 503, name);
      assert.equal(result.body.error.code, "AUTH_UNAVAILABLE", name);
      assert.equal(result.response.headers.get("set-cookie"), null, name);
    } finally { await close(app.server); }
  }
  const db = await start({ dbError: true });
  try {
    const result = await call(db.origin, "/api/session", { cookie: "session=valid" });
    assert.equal(result.response.status, 503);
    assert.equal(result.response.headers.get("set-cookie"), null);
  } finally { await close(db.server); }
  const signout = await start({ upstream: async () => Response.json({ success: false }, { headers: { "set-cookie": "sid=x" } }) });
  try {
    const result = await call(signout.origin, "/api/auth/sign-out", { method: "POST", body: {} });
    assert.equal(result.response.status, 503);
    assert.equal(result.response.headers.get("set-cookie"), null);
  } finally { await close(signout.server); }
  const number = await port();
  const origin = `http://127.0.0.1:${number}`;
  const broken = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: { readState() {} }, sessionHttp: { origin, async handle() { throw new Error("broken"); } } });
  broken.listen(number, "127.0.0.1");
  await once(broken, "listening");
  try {
    const result = await call(origin, "/api/session");
    assert.equal(result.response.status, 503);
    assert.equal(result.body.error.code, "AUTH_UNAVAILABLE");
  } finally { await close(broken); }
  const staticApp = await start();
  try {
    for (const pathname of ["/", "/session.js"]) {
      const response = await fetch(`${staticApp.origin}${pathname}`);
      assert.equal(response.status, 200, pathname);
      assert.equal(response.headers.get("cache-control"), "no-store", pathname);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff", pathname);
    }
  } finally { await close(staticApp.server); }
});

test("SESSION configuration rejects non-canonical origins before startup", async () => {
  const repository = { readState() {} };
  for (const origin of ["https://user:pass@example.invalid", "https://example.invalid/path", "https://example.invalid?x=1", "https://example.invalid#hash"]) {
    await assert.rejects(createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: repository, sessionHttp: { origin, async handle() {} } }), /SESSION_CONFIG_INVALID/);
  }
});

test("H1 PG SESSION rate, membership, restart, expiry, and logout boundaries", { timeout: 30000 }, async () => {
  const app = await real();
  let restarted;
  try {
    const member = await app.user();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: member.member.email, password: "wrong-password" }, headers: { "x-forwarded-for": `203.0.113.${attempt}` } });
      assert.equal(result.response.status, 401);
      assert.equal(result.response.headers.get("set-cookie"), null);
    }
    const limited = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: member.member.email, password: "wrong-password" }, headers: { "x-forwarded-for": "198.51.100.9" } });
    assert.equal(limited.response.status, 429);
    assert.equal(limited.response.headers.get("set-cookie"), null);
    await app.pool.query('UPDATE auth_rate_limit SET "lastRequest"=$1', [Date.now() - 120000]);
    const other = await app.user({ organizationId: "22222222-2222-4222-8222-222222222222" });
    const unverified = await app.user({ verified: false });
    assert.equal((await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: other.member.email, password: other.password } })).response.status, 401);
    assert.equal((await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: unverified.member.email, password: unverified.password } })).response.status, 403);
    const otherKernel = createAuthKernel({ pool: app.pool, secret: app.secret, baseURL: app.origin, organizationId: "22222222-2222-4222-8222-222222222222", allowInsecureLocalhost: true });
    const foreignLogin = await otherKernel.auth.handler(new Request(`${app.origin}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: app.origin }, body: JSON.stringify({ email: other.member.email, password: other.password }) }));
    assert.equal(foreignLogin.status, 200);
    assert.equal((await call(app.origin, "/api/session", { cookie: cookie(foreignLogin) })).response.status, 403);
    await app.pool.query('UPDATE auth_rate_limit SET "lastRequest"=$1', [Date.now() - 120000]);
    const login = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: member.member.email, password: member.password } });
    assert.deepEqual(login.body, { next: "ENROLL_MFA" });
    assert.match(login.response.headers.get("set-cookie"), /HttpOnly;.*SameSite=Strict/i);
    assert.equal(login.response.headers.get("set-cookie").includes("Secure"), false);
    const firstCookie = cookie(login.response);
    const setup = await call(app.origin, "/api/auth/two-factor/enable", { method: "POST", cookie: firstCookie, body: { password: member.password } });
    const encrypted = (await app.pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1', [member.member.id])).rows[0].secret;
    const code = await createOTP(await symmetricDecrypt({ key: app.secret, data: encrypted })).totp();
    const verified = await call(app.origin, "/api/auth/two-factor/verify-totp", { method: "POST", cookie: firstCookie, body: { code } });
    const activeCookie = cookie(verified.response);
    assert.deepEqual(verified.body, { next: "CHECK_SESSION" });
    assert.doesNotMatch(JSON.stringify(verified.body), /token|user/i);
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: activeCookie })).body, { state: "READY", workspaceReady: false });
    const forgedCookie = activeCookie.replace(/=([^;]+)/, "=forged");
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: forgedCookie })).body, { state: "SIGN_IN", workspaceReady: false });
    await close(app.server);
    const restartedKernel = createAuthKernel({ pool: app.pool, secret: app.secret, baseURL: app.origin, organizationId: org, allowInsecureLocalhost: true });
    const sessionHttp = createSessionHttp({ kernel: restartedKernel, pool: app.pool, origin: app.origin, organizationId: org });
    restarted = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: createPostgresLiveRepository({ pool: app.pool }), sessionHttp });
    restarted.listen(new URL(app.origin).port, "127.0.0.1"); await once(restarted, "listening");
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: activeCookie })).body, { state: "READY", workspaceReady: false });
    const found = await app.kernel.auth.api.getSession({ headers: new Headers({ cookie: activeCookie }) });
    await app.pool.query('UPDATE auth_session SET "expiresAt"=CURRENT_TIMESTAMP - INTERVAL \'1 second\' WHERE id=$1', [found.session.id]);
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: activeCookie })).body, { state: "SIGN_IN", workspaceReady: false });
    await app.pool.query('UPDATE auth_rate_limit SET "lastRequest"=$1', [Date.now() - 120000]);
    const challenge = await call(app.origin, "/api/auth/sign-in/email", { method: "POST", body: { email: member.member.email, password: member.password } });
    const backup = await call(app.origin, "/api/auth/two-factor/verify-backup-code", { method: "POST", cookie: cookie(challenge.response), body: { code: setup.body.backupCodes[0] } });
    const freshCookie = cookie(backup.response);
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: freshCookie })).body, { state: "READY", workspaceReady: false });
    assert.deepEqual((await call(app.origin, "/api/auth/sign-out", { method: "POST", cookie: freshCookie, body: {} })).body, { next: "SIGN_IN" });
    assert.deepEqual((await call(app.origin, "/api/session", { cookie: freshCookie })).body, { state: "SIGN_IN", workspaceReady: false });
  } finally { if (app.server.listening) await close(app.server); if (restarted?.listening) await close(restarted); await app.pool.end(); }
});
