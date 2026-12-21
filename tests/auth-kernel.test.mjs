import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { symmetricDecrypt } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { createOTP } from "@better-auth/utils/otp";
import { toNodeHandler } from "better-auth/node";
import { createRateLimitKey, getIP } from "@better-auth/core/utils/ip";
import { createAuthKernel } from "../src/server/auth/kernel.mjs";
import { hashPassword, verifyPassword } from "../src/server/auth/password.mjs";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";

const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const configured = process.env.PGTEST_HOST === target.host && process.env.PGTEST_PORT === target.port && process.env.PGWORKFLOW_TEST_DATABASE === target.database;
const pg = configured ? await import("pg") : null;
const organizationId = "11111111-1111-4111-8111-111111111111";
const otherOrganizationId = "22222222-2222-4222-8222-222222222222";
const secret = randomBytes(32).toString("hex");
const password = () => `T!${randomBytes(20).toString("base64url")}`;

function pool() {
  if (!configured) throw new Error("auth kernel test target must be E only");
  return new pg.Pool({ host: target.host, port: Number(target.port), database: target.database });
}

async function setup() {
  const database = pool();
  let fault = null; let faultHit = 0; let begins = 0;
  const connect = database.connect.bind(database);
  database.authPool = {
    options: database.options,
    query: database.query.bind(database),
    connect: async () => {
    const client = await connect();
    return new Proxy(client, { get(target, key, receiver) {
      if (key !== "query") return Reflect.get(target, key, receiver);
      return async (text, values) => {
        if (/^BEGIN$/i.test(text)) begins += 1;
        if (fault && fault(text, values)) { fault = null; faultHit += 1; throw new Error("test database failure"); }
        return target.query(text, values);
      };
    } });
    },
  };
  database.failOnce = (matcher) => { fault = matcher; };
  database.faultHits = () => faultHit;
  database.beginCount = () => begins;
  await database.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  const live = createPostgresLiveRepository({ pool: database });
  await live.migrate();
  await database.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')", [organizationId, otherOrganizationId]);
  await database.query("INSERT INTO source_record(id,operation_id,raw,first_observed_at,last_observed_at,redaction) VALUES('auth-source','auth','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'ALLOWLIST_V1')");
  await database.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,'33333333-3333-4333-8333-333333333333','Viewer',true)", [organizationId]);
  return database;
}

async function serverFor(createKernel) {
  let handler;
  const server = createServer((request, response) => handler(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const kernel = createKernel(origin);
  handler = toNodeHandler(kernel.auth);
  return { server, origin, kernel };
}

function cookie(response) { return response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "); }
function forgeCookie(value) { return value.replace(/^([^=]+)=([^;]+)/, "$1=forged"); }
async function post(origin, path, body, sessionCookie) {
  return fetch(`${origin}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin, ...(sessionCookie ? { cookie: sessionCookie } : {}) }, body: JSON.stringify(body) });
}
async function expireRateLimit(database) { await database.query("UPDATE auth_rate_limit SET \"lastRequest\"=$1", [Date.now() - 120000]); }
async function sessionFor(kernel, sessionCookie) { return kernel.auth.api.getSession({ headers: new Headers({ cookie: sessionCookie }) }); }
function hasSetCookie(response) { return response.headers.getSetCookie().length > 0; }
function sqlIs(operation, table) {
  return (text) => new RegExp(`^\\s*${operation}\\b`, "i").test(text) && new RegExp(`\\b${table}\\b`, "i").test(text.replaceAll('"', ""));
}

async function addUser(kernel, database, { member = true, active = true, role = "Viewer", verified = true, organization = organizationId } = {}) {
  const context = await kernel.auth.$context;
  const userPassword = password();
  const user = await context.internalAdapter.createUser({ name: "Test User", email: `${randomUUID()}@example.invalid`, emailVerified: verified });
  await context.internalAdapter.createAccount({ userId: user.id, accountId: user.id, providerId: "credential", password: await hashPassword(userPassword) });
  if (member) await database.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,$4)", [organization, user.id, role, active]);
  return { user, userPassword };
}

async function close(database, server) {
  if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  await database?.end();
}

async function startEnrollment(app, database) {
  await expireRateLimit(database);
  const account = await addUser(app.kernel, database);
  const first = await post(app.origin, "/sign-in/email", { email: account.user.email, password: account.userPassword });
  const active = await post(app.origin, "/sign-in/email", { email: account.user.email, password: account.userPassword });
  assert.equal(first.status, 200); assert.equal(active.status, 200);
  const activeCookie = cookie(active);
  const enable = await post(app.origin, "/two-factor/enable", { password: account.userPassword, method: "totp" }, activeCookie);
  assert.equal(enable.status, 200);
  const encrypted = (await database.query("SELECT secret FROM auth_two_factor WHERE \"userId\"=$1", [account.user.id])).rows[0].secret;
  const otp = createOTP(await symmetricDecrypt({ key: secret, data: encrypted }));
  const oldIds = (await database.query("SELECT id FROM auth_session WHERE \"userId\"=$1 ORDER BY id", [account.user.id])).rows.map(({ id }) => id);
  assert.equal(oldIds.length, 2);
  return { ...account, activeCookie, otp, oldIds };
}

async function assertEnrollmentUnchanged(database, userId, oldIds) {
  assert.equal((await database.query("SELECT \"twoFactorEnabled\" FROM auth_user WHERE id=$1", [userId])).rows[0].twoFactorEnabled, false);
  assert.equal((await database.query("SELECT verified FROM auth_two_factor WHERE \"userId\"=$1", [userId])).rows[0].verified, false);
  assert.deepEqual((await database.query("SELECT id FROM auth_session WHERE \"userId\"=$1 ORDER BY id", [userId])).rows.map(({ id }) => id), oldIds);
  assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1 AND \"mfaVerified\"=true", [userId])).rows[0].count, 0);
}

test("password helper uses fixed scrypt format, preserves unicode, rejects malformed input, and releases slots", async () => {
  const first = await hashPassword("유니코드 password 123!");
  const second = await hashPassword("유니코드 password 123!");
  assert.match(first, /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword({ hash: first, password: "유니코드 password 123!" }), true);
  assert.equal(await verifyPassword({ hash: first, password: "유니코드 password 124!" }), false);
  assert.equal(await verifyPassword({ hash: "scrypt-v2$00$00", password: "valid-password" }), false);
  assert.equal(await verifyPassword(null), false);
  assert.equal(await verifyPassword({ hash: first, password: "" }), false);
  await assert.rejects(hashPassword("x".repeat(129)), { code: "AUTH_PASSWORD_INVALID" });
  const work = [hashPassword(password()), hashPassword(password()), hashPassword(password())];
  const settled = await Promise.allSettled(work);
  assert.equal(settled.filter((result) => result.status === "rejected" && result.reason.code === "AUTH_BUSY").length, 1);
  await Promise.all(settled.filter((result) => result.status === "fulfilled").map((result) => verifyPassword({ hash: result.value, password: "wrong-password-123" })));
  assert.equal(await verifyPassword({ hash: await hashPassword(password()), password: password() }), false);
});

test("factory rejects invalid config before DB access", () => {
  let calls = 0;
  const database = { query() { calls += 1; }, connect() { calls += 1; } };
  assert.throws(() => createAuthKernel(), { message: "AUTH_CONFIG_INVALID" });
  assert.throws(() => createAuthKernel(null), { message: "AUTH_CONFIG_INVALID" });
  for (const bad of [
    { pool: null }, { secret: "x".repeat(32) }, { secret: "change-this-secret-which-is-long-enough!" },
    { baseURL: "http://example.invalid" }, { baseURL: "https://example.invalid/api" }, { organizationId: "not-a-uuid" }, { organizationId: { toString: () => organizationId } },
  ]) assert.throws(() => createAuthKernel({ pool: database, secret, baseURL: "https://example.invalid", organizationId, ...bad }), { message: "AUTH_CONFIG_INVALID" });
  assert.throws(() => createAuthKernel({ pool: database, secret, baseURL: "http://localhost:3000", organizationId }), { message: "AUTH_CONFIG_INVALID" });
  assert.doesNotThrow(() => createAuthKernel({ pool: database, secret, baseURL: "http://localhost:3000", organizationId, allowInsecureLocalhost: true }));
  assert.equal(calls, 0);
  let ended = 0;
  const owned = { query() {}, connect() {}, end() { ended += 1; } };
  createAuthKernel({ pool: owned, secret, baseURL: "https://example.invalid", organizationId });
  assert.equal(ended, 0);
});

test("API wrappers retain endpoint metadata", () => {
  const database = { options: {}, query() {}, connect() {} };
  const kernel = createAuthKernel({ pool: database, secret, baseURL: "https://example.invalid", organizationId });
  assert.equal(kernel.auth.api.getSession.path, "/get-session");
  assert.equal(kernel.auth.api.getSession.options.operationId, "getSession");
  assert.equal(kernel.auth.api.getSession, kernel.auth.api.getSession);
});

test("schema transport failure shares readiness and recovers on the same kernel", { skip: !configured, timeout: 10000 }, async () => {
  const database = await setup();
  const origin = "http://127.0.0.1:3000";
  const kernel = createAuthKernel({ pool: database.authPool, secret, baseURL: origin, organizationId, allowInsecureLocalhost: true });
  const context = await kernel.auth.$context;
  const checkSchema = context.checkSchema.bind(context);
  let schemaCalls = 0;
  const schemaBegins = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  context.checkSchema = async () => {
    schemaCalls += 1;
    schemaBegins.push(database.beginCount());
    await gate;
    return checkSchema();
  };
  const request = () => kernel.auth.handler(new Request(`${origin}/api/auth/ok`));
  try {
    database.failOnce((text) => /^\s*SELECT\s+pg_catalog\.current_schemas\(/i.test(text));
    const first = request();
    const concurrent = request();
    await Promise.resolve();
    assert.equal(schemaCalls, 1);
    assert.equal(database.beginCount(), 0);
    release();
    for (const response of await Promise.all([first, concurrent])) {
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: "AUTH_UNAVAILABLE", message: "AUTH_UNAVAILABLE" });
      assert.equal(hasSetCookie(response), false);
    }
    assert.equal(database.faultHits(), 1);
    assert.equal(schemaCalls, 1);
    assert.equal(database.beginCount(), 0);
    const recovered = await request();
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { ok: true });
    assert.equal(schemaCalls, 4); // Retried readiness, then router and endpoint checks.
    assert.deepEqual(schemaBegins, [0, 0, 1, 1]);
    assert.equal(database.beginCount(), 1);
    assert.equal((await request()).status, 200);
    assert.equal(schemaCalls, 6); // Only router and endpoint; readiness stays cached.
    assert.deepEqual(schemaBegins, [0, 0, 1, 1, 2, 2]);
    assert.equal(database.beginCount(), 2);
    assert.equal(database.faultHits(), 1);
  } finally { release(); context.checkSchema = checkSchema; await close(database); }
});

test("real PG faults rollback logout and MFA replacement without cookies", { skip: !configured }, async () => {
  const database = await setup(); let server;
  try {
    const app = await serverFor((baseURL) => createAuthKernel({ pool: database.authPool, secret, baseURL, organizationId, allowInsecureLocalhost: true })); server = app.server;
    const logoutEnrollment = await startEnrollment(app, database);
    const verified = await post(app.origin, "/two-factor/verify-totp", { code: await logoutEnrollment.otp.totp() }, logoutEnrollment.activeCookie);
    assert.equal(verified.status, 200);
    const activeCookie = cookie(verified); const active = await sessionFor(app.kernel, activeCookie); const activeId = active.session.id;
    for (const operation of ["select", "delete"]) {
      database.failOnce(sqlIs(operation, "auth_session"));
      const failed = await post(app.origin, "/sign-out", {}, activeCookie);
      assert.equal(database.faultHits(), operation === "select" ? 1 : 2);
      assert.equal(failed.status, 503); assert.equal((await failed.json()).code, "AUTH_UNAVAILABLE"); assert.equal(hasSetCookie(failed), false);
      assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE id=$1", [activeId])).rows[0].count, 1);
      assert.ok((await sessionFor(app.kernel, activeCookie))?.session?.id);
    }
    const signedOut = await post(app.origin, "/sign-out", {}, activeCookie);
    assert.equal(signedOut.status, 200); assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE id=$1", [activeId])).rows[0].count, 0);

    for (const [index, matcher] of [[0, sqlIs("insert\\s+into", "auth_session")], [1, sqlIs("update", "auth_two_factor")]]) {
      const enrollment = await startEnrollment(app, database);
      await assertEnrollmentUnchanged(database, enrollment.user.id, enrollment.oldIds);
      database.failOnce(matcher);
      const failed = await post(app.origin, "/two-factor/verify-totp", { code: await enrollment.otp.totp() }, enrollment.activeCookie);
      assert.equal(database.faultHits(), 3 + index); assert.equal(failed.status, 503); assert.equal((await failed.json()).code, "AUTH_UNAVAILABLE"); assert.equal(hasSetCookie(failed), false);
      await assertEnrollmentUnchanged(database, enrollment.user.id, enrollment.oldIds);
      const retried = await post(app.origin, "/two-factor/verify-totp", { code: await enrollment.otp.totp() }, enrollment.activeCookie);
      assert.equal(retried.status, 200);
      assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1 AND id=ANY($2::uuid[])", [enrollment.user.id, enrollment.oldIds])).rows[0].count, 0);
      assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1 AND \"mfaVerified\"=true", [enrollment.user.id])).rows[0].count, 1);
    }
    const locked = await startEnrollment(app, database);
    assert.equal((await post(app.origin, "/two-factor/verify-totp", { code: await locked.otp.totp() }, locked.activeCookie)).status, 200);
    await expireRateLimit(database);
    const challenge = await post(app.origin, "/sign-in/email", { email: locked.user.email, password: locked.userPassword });
    const wrongCode = (await locked.otp.totp()) === "000000" ? "000001" : "000000";
    assert.equal(await locked.otp.verify(wrongCode), false);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await post(app.origin, "/two-factor/verify-totp", { code: wrongCode }, cookie(challenge))).status, 401);
      await expireRateLimit(database);
    }
    const factor = (await database.query("SELECT \"failedVerificationCount\",\"lockedUntil\" FROM auth_two_factor WHERE \"userId\"=$1", [locked.user.id])).rows[0];
    assert.equal(factor.failedVerificationCount, 5); assert.ok(new Date(factor.lockedUntil).getTime() > Date.now());
    assert.equal((await post(app.origin, "/two-factor/verify-totp", { code: wrongCode }, cookie(challenge))).status, 429);
    await expireRateLimit(database);
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await post(app.origin, "/sign-in/email", { email: locked.user.email, password: locked.userPassword })).status, 200);
    assert.equal((await post(app.origin, "/sign-in/email", { email: locked.user.email, password: locked.userPassword })).status, 429);
    assert.ok((await database.query("SELECT count(*)::int AS count FROM auth_rate_limit WHERE \"count\">=5", [])).rows[0].count >= 1);
    const rateKey = createRateLimitKey(getIP(new Headers(), app.kernel.auth.options) ?? "no-trusted-ip", "/sign-in/email");
    const loginCount = async () => {
      const result = await database.query('SELECT "count" FROM auth_rate_limit WHERE "key"=$1', [rateKey]);
      assert.equal(result.rowCount, 1);
      return result.rows[0].count;
    };
    assert.equal(await loginCount(), 5);
    await expireRateLimit(database);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const denied = await post(app.origin, "/sign-in/email", { email: locked.user.email, password: "wrong-password-123" });
      assert.equal(denied.status, 401);
      assert.equal((await denied.json()).code, "INVALID_EMAIL_OR_PASSWORD");
      assert.equal(hasSetCookie(denied), false);
      assert.equal(await loginCount(), attempt);
    }
    assert.equal((await post(app.origin, "/sign-in/email", { email: locked.user.email, password: "wrong-password-123" })).status, 429);
    assert.equal(await loginCount(), 5);
  } finally { await close(database, server); }
});

test("auth kernel migrates idempotently and enforces membership, eight-hour sessions, and principal assurance", { skip: !configured }, async () => {
  const database = await setup();
  let server;
  try {
    await createPostgresLiveRepository({ pool: database }).migrate();
    const versions = await database.query("SELECT version FROM schema_migration ORDER BY version");
    assert.equal(versions.rows.at(-1).version, "028-invitation-acceptance.sql");
    assert.ok(versions.rows.some((row) => row.version === "004-auth.sql"));
    assert.ok(versions.rows.some((row) => row.version === "005-foreign-tenders.sql"));
    assert.equal((await database.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'auth_%'")).rows[0].count, 6);
    const app = await serverFor((baseURL) => createAuthKernel({ pool: database.authPool, secret, baseURL, organizationId: organizationId.toUpperCase(), allowInsecureLocalhost: true })); server = app.server;
    const migration = await getMigrations(app.kernel.auth.options);
    assert.equal(migration.toBeCreated.length, 0);
    assert.equal(migration.toBeAdded.length, 0);
    assert.equal(migration.toBeAddedIndexes.length, 0);
    assert.equal(migration.unsafeChanges.length, 0);
    assert.equal(migration.schemaProblems.length, 0);
    assert.equal(await migration.compileMigrations(), ";");
    const valid = await addUser(app.kernel, database);
    const missing = await addUser(app.kernel, database, { member: false });
    const inactive = await addUser(app.kernel, database, { active: false });
    const system = await addUser(app.kernel, database, { role: "System" });
    const cross = await addUser(app.kernel, database, { organization: otherOrganizationId });
    const unverified = await addUser(app.kernel, database, { verified: false });
    const wrong = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: "wrong-password-123" });
    assert.equal(wrong.status, 401);
    const login = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: valid.userPassword, rememberMe: false });
    assert.equal(login.status, 200);
    const firstCookie = cookie(login);
    const firstSession = (await database.query("SELECT id,\"createdAt\",\"expiresAt\",\"mfaVerified\" FROM auth_session WHERE \"userId\"=$1", [valid.user.id])).rows[0];
    assert.ok(new Date(firstSession.expiresAt) - new Date(firstSession.createdAt) <= 28800 * 1000);
    assert.equal(firstSession.mfaVerified, false);
    const secondLogin = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: valid.userPassword, rememberMe: true, mfaVerified: true });
    assert.equal(secondLogin.status, 200);
    const secondCookie = cookie(secondLogin);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1 AND \"mfaVerified\"=false", [valid.user.id])).rows[0].count, 2);
    const remembered = await addUser(app.kernel, database);
    const rememberedLogin = await post(app.origin, "/sign-in/email", { email: remembered.user.email, password: remembered.userPassword, rememberMe: true });
    assert.equal(rememberedLogin.status, 200);
    const rememberedSession = (await database.query("SELECT \"createdAt\",\"expiresAt\" FROM auth_session WHERE \"userId\"=$1", [remembered.user.id])).rows[0];
    assert.ok(new Date(rememberedSession.expiresAt) - new Date(rememberedSession.createdAt) <= 28800 * 1000);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: firstCookie, "x-actor-id": valid.user.id } })), null);
    const enable = await post(app.origin, "/two-factor/enable", { password: valid.userPassword, method: "totp" }, secondCookie);
    assert.equal(enable.status, 200);
    const encrypted = (await database.query("SELECT secret FROM auth_two_factor WHERE \"userId\"=$1", [valid.user.id])).rows[0].secret;
    const otp = createOTP(await symmetricDecrypt({ key: secret, data: encrypted }));
    const code = await otp.totp();
    const verify = await post(app.origin, "/two-factor/verify-totp", { code }, secondCookie);
    assert.equal(verify.status, 200);
    const replacementCookie = cookie(verify);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: firstCookie } })), null);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: secondCookie } })), null);
    const principal = await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: replacementCookie, authorization: "Bearer forged" } }));
    assert.deepEqual(principal, { organizationId, actorId: valid.user.id });
    const restarted = createAuthKernel({ pool: database.authPool, secret, baseURL: app.origin, organizationId: organizationId.toUpperCase(), allowInsecureLocalhost: true });
    assert.deepEqual(await restarted.resolvePrincipal(new Request(app.origin, { headers: { cookie: replacementCookie } })), { organizationId, actorId: valid.user.id });
    const replacement = (await database.query("SELECT id FROM auth_session WHERE \"userId\"=$1", [valid.user.id])).rows[0];
    await database.query("UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2", [organizationId, valid.user.id]);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: replacementCookie } })), null);
    await database.query("UPDATE workflow_member SET active=true,role='System' WHERE organization_id=$1 AND actor_id=$2", [organizationId, valid.user.id]);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: replacementCookie } })), null);
    await database.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2", [organizationId, valid.user.id]);
    const challenge = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: valid.userPassword });
    assert.equal(challenge.status, 200);
    assert.equal((await challenge.json()).twoFactorRedirect, true);
    const challengeCookie = cookie(challenge);
    const candidate = code === "000000" ? "000001" : "000000";
    assert.equal(await otp.verify(candidate), false);
    const wrongCode = await post(app.origin, "/two-factor/verify-totp", { code: candidate }, challengeCookie);
    assert.equal(wrongCode.status, 401);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: challengeCookie } })), null);
    const challengeCode = await otp.totp();
    const challengeVerify = await post(app.origin, "/two-factor/verify-totp", { code: challengeCode }, challengeCookie);
    assert.equal(challengeVerify.status, 200);
    const finalCookie = cookie(challengeVerify);
    assert.deepEqual(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: finalCookie } })), { organizationId, actorId: valid.user.id });
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: forgeCookie(finalCookie) } })), null);
    await database.query("DELETE FROM auth_session WHERE id=$1", [replacement.id]);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: replacementCookie } })), null);
    database.failOnce((text) => text.toLowerCase().includes('from "auth_session"'));
    const faulted = await Promise.allSettled([app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: finalCookie } }))]);
    assert.equal(database.faultHits(), 1);
    assert.equal(faulted[0].status, "rejected");
    assert.equal(faulted[0].reason.code, "AUTH_UNAVAILABLE");
    const finalSession = await sessionFor(app.kernel, finalCookie);
    assert.ok(finalSession?.session?.id);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE id=$1", [finalSession.session.id])).rows[0].count, 1);
    const logout = await post(app.origin, "/sign-out", {}, finalCookie);
    assert.equal(logout.status, 200);
    assert.equal(await sessionFor(app.kernel, finalCookie), null);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE id=$1", [finalSession.session.id])).rows[0].count, 0);
    await expireRateLimit(database);
    const expiryChallenge = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: valid.userPassword });
    const expiryCookie = cookie(expiryChallenge);
    const expiryVerify = await post(app.origin, "/two-factor/verify-totp", { code: await otp.totp() }, expiryCookie);
    assert.equal(expiryVerify.status, 200);
    const expiredCookie = cookie(expiryVerify);
    const expiringSession = await sessionFor(app.kernel, expiredCookie);
    assert.ok(expiringSession?.session?.id);
    await database.query("UPDATE auth_session SET \"expiresAt\"=CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id=$1", [expiringSession.session.id]);
    assert.equal(await sessionFor(app.kernel, expiredCookie), null);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE id=$1", [expiringSession.session.id])).rows[0].count, 0);
    assert.equal((await database.query("UPDATE auth_session SET \"expiresAt\"=CURRENT_TIMESTAMP + INTERVAL '1 hour' WHERE id=$1", [expiringSession.session.id])).rowCount, 0);
    await expireRateLimit(database);
    const triggerChallenge = await post(app.origin, "/sign-in/email", { email: valid.user.email, password: valid.userPassword });
    const triggerVerify = await post(app.origin, "/two-factor/verify-totp", { code: await otp.totp() }, cookie(triggerChallenge));
    assert.equal(triggerVerify.status, 200);
    const triggerCookie = cookie(triggerVerify);
    const triggerSession = await sessionFor(app.kernel, triggerCookie);
    assert.ok(triggerSession?.session?.id);
    assert.ok((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1", [valid.user.id])).rows[0].count > 0);
    await database.query("UPDATE auth_user SET \"twoFactorEnabled\"=false WHERE id=$1", [valid.user.id]);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1", [valid.user.id])).rows[0].count, 0);
    assert.equal(await app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: triggerCookie } })), null);
    for (const [blocked, status, code] of [[missing, 401, "FAILED_TO_CREATE_SESSION"], [inactive, 401, "FAILED_TO_CREATE_SESSION"], [system, 401, "FAILED_TO_CREATE_SESSION"], [cross, 401, "FAILED_TO_CREATE_SESSION"], [unverified, 403, "EMAIL_NOT_VERIFIED"]]) {
      await expireRateLimit(database);
      const response = await post(app.origin, "/sign-in/email", { email: blocked.user.email, password: blocked.userPassword });
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
      assert.equal((await database.query("SELECT count(*)::int AS count FROM auth_session WHERE \"userId\"=$1", [blocked.user.id])).rows[0].count, 0);
    }
    const signup = await post(app.origin, "/sign-up/email", { name: "No", email: `${randomUUID()}@example.invalid`, password: password() });
    assert.equal(signup.status, 400);
    assert.equal(replacement.id.length > 0, true);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM source_record WHERE id='auth-source'")).rows[0].count, 1);
    assert.equal((await database.query("SELECT count(*)::int AS count FROM workflow_member WHERE actor_id='33333333-3333-4333-8333-333333333333'")).rows[0].count, 1);
  } finally { await close(database, server); }
});

test("factory rejects a non-boolean MFA requirement before DB access", () => {
  const unused = { query() { throw new Error("DB must not be used"); }, connect() { throw new Error("DB must not be used"); } };
  assert.throws(() => createAuthKernel({ pool: unused, secret, baseURL: "https://bidwise.example.invalid", organizationId, mfaRequired: "false" }), /AUTH_CONFIG_INVALID/);
});

test("optional MFA admits a password session only while the member stays active", { skip: !configured }, async () => {
  const database = await setup();
  const servers = [];
  try {
    const appFor = async (mfaRequired) => { const app = await serverFor((baseURL) => createAuthKernel({ pool: database.authPool, secret, baseURL, organizationId, allowInsecureLocalhost: true, mfaRequired })); servers.push(app.server); return app; };
    const optional = await appFor(false);
    const required = await appFor(true);
    const account = await addUser(optional.kernel, database);
    const login = await post(optional.origin, "/sign-in/email", { email: account.user.email, password: account.userPassword });
    assert.equal(login.status, 200);
    const sessionCookie = cookie(login);
    const principal = (app) => app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: sessionCookie } }));
    assert.deepEqual(await principal(optional), { organizationId, actorId: account.user.id });
    assert.equal(await principal(required), null);
    await database.query("UPDATE workflow_member SET active=false WHERE actor_id=$1", [account.user.id]);
    assert.equal(await principal(optional), null);
  } finally {
    for (const server of servers) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    await database.end();
  }
});

test("optional MFA still requires TOTP from a member who enrolled it", { skip: !configured }, async () => {
  const database = await setup();
  let server;
  try {
    const app = await serverFor((baseURL) => createAuthKernel({ pool: database.authPool, secret, baseURL, organizationId, allowInsecureLocalhost: true, mfaRequired: false })); server = app.server;
    const context = await app.kernel.auth.$context;
    const passwordOnlyCookie = async (userId) => {
      const session = await context.internalAdapter.createSession(userId);
      const signature = createHmac("sha256", secret).update(session.token).digest("base64");
      return `bidwise.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
    };
    const principal = (sessionCookie) => app.kernel.resolvePrincipal(new Request(app.origin, { headers: { cookie: sessionCookie } }));
    const plain = await addUser(app.kernel, database);
    assert.deepEqual(await principal(await passwordOnlyCookie(plain.user.id)), { organizationId, actorId: plain.user.id });
    const account = await addUser(app.kernel, database);
    const first = await post(app.origin, "/sign-in/email", { email: account.user.email, password: account.userPassword });
    assert.equal(first.status, 200);
    const enable = await post(app.origin, "/two-factor/enable", { password: account.userPassword, method: "totp" }, cookie(first));
    assert.equal(enable.status, 200);
    const { backupCodes } = await enable.json();
    const encrypted = (await database.query("SELECT secret FROM auth_two_factor WHERE \"userId\"=$1", [account.user.id])).rows[0].secret;
    const otp = createOTP(await symmetricDecrypt({ key: secret, data: encrypted }));
    assert.equal((await post(app.origin, "/two-factor/verify-totp", { code: await otp.totp() }, cookie(first))).status, 200);
    assert.equal(await principal(await passwordOnlyCookie(account.user.id)), null);
    await expireRateLimit(database);
    const challenge = await post(app.origin, "/sign-in/email", { email: account.user.email, password: account.userPassword });
    assert.equal(challenge.status, 200);
    assert.equal(await principal(cookie(challenge)), null);
    const verified = await post(app.origin, "/two-factor/verify-backup-code", { code: backupCodes[0] }, cookie(challenge));
    assert.equal(verified.status, 200);
    assert.deepEqual(await principal(cookie(verified)), { organizationId, actorId: account.user.id });
  } finally { await close(database, server); }
});
