import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import { PostgresDialect } from "kysely";
import { hashPassword, verifyPassword } from "./password.mjs";
import { createAuthTransactions } from "./transaction.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEMBER_ROLES = ["Viewer", "Analyst", "Reviewer", "Admin"];
const MFA_PATHS = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code"]);

function authError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function validSecret(secret) {
  return typeof secret === "string" && secret.length >= 32 && secret.length <= 128 && /^[\x21-\x7e]+$/.test(secret) && !/^(.)\1+$/.test(secret) && !/(change|replace|example|placeholder|secret)/i.test(secret);
}

function originFor(baseURL, allowInsecureLocalhost) {
  if (typeof baseURL !== "string") return null;
  let url;
  try { url = new URL(baseURL); } catch { return null; }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  if (url.protocol === "https:") return url.origin;
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname === "[::1]" ? "[::1]" : url.hostname);
  return allowInsecureLocalhost === true && url.protocol === "http:" && local ? url.origin : null;
}

function validConfig({ pool, secret, baseURL, organizationId, allowInsecureLocalhost }) {
  return typeof pool?.query === "function" && typeof pool?.connect === "function" && typeof organizationId === "string" && UUID.test(organizationId) && validSecret(secret) && originFor(baseURL, allowInsecureLocalhost);
}

function boundedExpiry(createdAt, expiresAt) {
  const created = new Date(createdAt);
  const candidate = new Date(expiresAt);
  const maximum = new Date(created.getTime() + 28800 * 1000);
  return candidate > maximum ? maximum : candidate;
}

export function createAuthKernel(input) {
  const { pool, secret, baseURL, organizationId: suppliedOrganizationId, allowInsecureLocalhost = false, mfaRequired = true } = input ?? {};
  const organizationId = typeof suppliedOrganizationId === "string" ? suppliedOrganizationId.toLowerCase() : suppliedOrganizationId;
  const origin = validConfig({ pool, secret, baseURL, organizationId, allowInsecureLocalhost });
  if (!origin || typeof mfaRequired !== "boolean") throw new TypeError("AUTH_CONFIG_INVALID");
  const transactions = createAuthTransactions(pool);

  const rawAuth = betterAuth({
    database: { dialect: new PostgresDialect({ pool: transactions.pool }), type: "postgres", transaction: false },
    secret,
    baseURL: origin,
    basePath: "/api/auth",
    trustedOrigins: [origin],
    user: { modelName: "auth_user" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    session: {
      modelName: "auth_session", expiresIn: 28800, disableSessionRefresh: true, cookieCache: { enabled: false },
      additionalFields: { mfaVerified: { type: "boolean", required: true, defaultValue: false, input: false, returned: false } },
    },
    emailAndPassword: {
      enabled: true, disableSignUp: true, autoSignIn: false, requireEmailVerification: true, minPasswordLength: 12, maxPasswordLength: 128,
      password: { hash: hashPassword, verify: verifyPassword },
      revokeSessionsOnPasswordReset: true,
    },
    advanced: {
      database: { generateId: "uuid" }, disableOriginCheck: false, disableCSRFCheck: false, trustedProxyHeaders: false,
      useSecureCookies: origin.startsWith("https:"), cookiePrefix: "bidwise",
      defaultCookieAttributes: { httpOnly: true, sameSite: "strict", path: "/", secure: origin.startsWith("https:") },
      crossSubDomainCookies: { enabled: false },
    },
    plugins: [twoFactor({ twoFactorTable: "auth_two_factor", issuer: "Bidwise", skipVerificationOnEnable: false, allowPasswordless: false, accountLockout: { enabled: true, maxFailedAttempts: 5, durationSeconds: 900 } })],
    rateLimit: { enabled: true, storage: "database", modelName: "auth_rate_limit", window: 60, max: 100, customRules: { "/sign-in/email": { window: 60, max: 5 } } },
    telemetry: { enabled: false }, logger: { disabled: true },
    databaseHooks: {
      session: {
        create: {
          before: async (data, context) => {
            if (!UUID.test(data.userId)) return false;
            try {
              const member = await transactions.pool.query(
                "SELECT 1 FROM auth_user u JOIN workflow_member m ON m.actor_id=u.id WHERE u.id=$1 AND u.\"emailVerified\"=true AND m.organization_id=$2 AND m.active=true AND m.role = ANY($3::text[]) FOR SHARE OF m",
                [data.userId, organizationId, MEMBER_ROLES],
              );
              if (member.rowCount !== 1) return false;
            } catch { throw authError("AUTH_UNAVAILABLE"); }
            const createdAt = data.createdAt instanceof Date ? data.createdAt : new Date(data.createdAt);
            const expiresAt = boundedExpiry(createdAt, data.expiresAt);
            if (Number.isNaN(createdAt.getTime()) || Number.isNaN(expiresAt.getTime())) return false;
            return { data: { expiresAt, ipAddress: null, userAgent: null, mfaVerified: MFA_PATHS.has(context?.path) } };
          },
        },
      },
    },
  });

  function unavailableResponse() {
    return Response.json({ code: "AUTH_UNAVAILABLE", message: "AUTH_UNAVAILABLE" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  // Better Auth normally starts this check from its HTTP router.  Do it before
  // entering our request transaction so initialization/schema failures cannot
  // be caught by an endpoint and turned into a partial success.
  let readiness;
  function ready() {
    if (!readiness) readiness = (async () => {
      try {
        const context = await rawAuth.$context;
        await context.checkSchema?.();
      } catch {
        readiness = undefined;
        throw authError("AUTH_UNAVAILABLE");
      }
    })();
    return readiness;
  }
  const apiWrappers = new WeakMap();
  function wrapApi(value) {
    if (typeof value !== "function") return value;
    const cached = apiWrappers.get(value);
    if (cached) return cached;
    const wrapped = async (...args) => {
      await ready();
      return transactions.run(() => value.apply(rawAuth.api, args));
    };
    // Endpoints carry route metadata as function own properties.  Preserve its
    // descriptors, rather than merely copying values, for server-side callers.
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor?.configurable) Object.defineProperty(wrapped, key, descriptor);
    }
    apiWrappers.set(value, wrapped);
    return wrapped;
  }
  const api = new Proxy(rawAuth.api, { get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver);
    return wrapApi(value);
  } });
  const entryWrappers = new Map();
  const auth = new Proxy(rawAuth, { get(target, key, receiver) {
    if (key === "api") return api;
    if (key === "handler" || key === "fetch") {
      if (!entryWrappers.has(key)) entryWrappers.set(key, async (...args) => {
        try { await ready(); return await transactions.run(() => target[key](...args)); } catch { return unavailableResponse(); }
      });
      return entryWrappers.get(key);
    }
    return Reflect.get(target, key, receiver);
  } });

  async function resolvePrincipal(req) {
    const cookie = req?.headers?.get?.("cookie") ?? req?.headers?.cookie;
    if (typeof cookie !== "string" || cookie.length === 0) return null;
    try {
      await ready();
      return await transactions.run(async () => {
        const session = await rawAuth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true, disableRefresh: true } });
        if (!session || !UUID.test(session.user?.id) || !UUID.test(session.session?.id) || !session.user.emailVerified || (mfaRequired && session.user.twoFactorEnabled !== true)) return null;
        const createdAt = new Date(session.session.createdAt);
        const expiresAt = new Date(session.session.expiresAt);
        if (Number.isNaN(createdAt.getTime()) || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now() || expiresAt.getTime() > createdAt.getTime() + 28800 * 1000) return null;
        const membership = await transactions.pool.query(
          "SELECT 1 FROM auth_session s JOIN auth_user u ON u.id=s.\"userId\" JOIN workflow_member m ON m.actor_id=u.id WHERE s.id=$1 AND s.\"userId\"=$2 AND ((s.\"mfaVerified\"=true AND u.\"twoFactorEnabled\"=true) OR ($5::boolean IS FALSE AND u.\"twoFactorEnabled\" IS NOT TRUE)) AND s.\"expiresAt\">CURRENT_TIMESTAMP AND u.\"emailVerified\"=true AND m.organization_id=$3 AND m.active=true AND m.role = ANY($4::text[])",
          [session.session.id, session.user.id, organizationId, MEMBER_ROLES, mfaRequired],
        );
        return membership.rowCount === 1 ? { organizationId, actorId: session.user.id } : null;
      });
    } catch { throw authError("AUTH_UNAVAILABLE"); }
  }

  return { auth, resolvePrincipal };
}
