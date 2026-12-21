const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES = ["Viewer", "Analyst", "Reviewer", "Admin"];
const MAX_BODY = 16 * 1024;
const TOO_LARGE = Symbol("TOO_LARGE");
const ROUTES = new Map([
  ["/api/auth/sign-in/email", { method: "POST", keys: ["email", "password", "rememberMe"] }],
  ["/api/auth/two-factor/enable", { method: "POST", keys: ["password"] }],
  ["/api/auth/two-factor/verify-totp", { method: "POST", keys: ["code"] }],
  ["/api/auth/two-factor/verify-backup-code", { method: "POST", keys: ["code"] }],
  ["/api/auth/sign-out", { method: "POST", keys: [] }],
  ["/api/session", { method: "GET" }],
]);
const MESSAGES = Object.freeze({ AUTH_INVALID_INPUT: "요청 정보를 확인해 주세요.", AUTH_INVALID_CREDENTIALS: "이메일 또는 비밀번호를 확인해 주세요.", AUTH_FORBIDDEN: "접근 권한이 없습니다.", AUTH_RATE_LIMITED: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.", AUTH_UNAVAILABLE: "인증 서비스를 사용할 수 없습니다.", LEGACY_API_DISABLED: "기존 업무 API는 사용할 수 없습니다.", WORKSPACE_NOT_READY: "업무 데이터 연결을 준비 중입니다.", NOT_FOUND: "요청한 경로를 찾을 수 없습니다.", METHOD_NOT_ALLOWED: "허용되지 않은 요청 방식입니다.", PAYLOAD_TOO_LARGE: "요청 본문이 너무 큽니다.", UNSUPPORTED_MEDIA_TYPE: "JSON 요청만 허용됩니다." });

function canonicalOrigin(value) {
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && local)) ? url.origin : null;
  } catch { return null; }
}
function send(res, status, requestId, code, extra = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(JSON.stringify({ error: { code, message: MESSAGES[code] ?? MESSAGES.AUTH_UNAVAILABLE, requestId, details: {} } }));
}
function cookies(response) { return typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : []; }
function jsonType(value) { return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value ?? ""); }
function validObject(value, keys) {
  if (!value || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some((key) => !keys.includes(key) || key === "__proto__" || key === "constructor" || key === "prototype")) return false;
  return true;
}
function validInput(pathname, body) {
  if (pathname === "/api/auth/sign-in/email") return typeof body.email === "string" && body.email.trim().length >= 1 && body.email.trim().length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) && typeof body.password === "string" && body.password.length >= 1 && body.password.length <= 128 && (body.rememberMe === undefined || typeof body.rememberMe === "boolean");
  if (pathname === "/api/auth/two-factor/enable") return typeof body.password === "string" && body.password.length >= 12 && body.password.length <= 128;
  if (pathname === "/api/auth/two-factor/verify-totp") return typeof body.code === "string" && /^[0-9]{6}$/.test(body.code);
  if (pathname === "/api/auth/two-factor/verify-backup-code") return typeof body.code === "string" && body.code.length >= 1 && body.code.length <= 128;
  return true;
}
async function body(req) {
  const chunks = []; let size = 0; let tooLarge = false;
  try {
    const source = req.iterator?.({ destroyOnReturn: false }) ?? req;
    for await (const chunk of source) {
      size += chunk.length;
      if (size > MAX_BODY) tooLarge = true;
      else if (!tooLarge) chunks.push(chunk);
    }
  } catch { return null; }
  if (tooLarge) return TOO_LARGE;
  let parsed;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); } catch { return null; }
  return parsed;
}
function upstreamCode(status) { return ({ 400: "AUTH_INVALID_INPUT", 401: "AUTH_INVALID_CREDENTIALS", 403: "AUTH_FORBIDDEN", 429: "AUTH_RATE_LIMITED" })[status] ?? "AUTH_UNAVAILABLE"; }
function sessionHeaders(cookie) { return new Headers(cookie ? { cookie } : {}); }
function safeEnrollment(value) {
  if (!value || typeof value !== "object" || typeof value.totpURI !== "string" || value.totpURI.length > 4096 || !Array.isArray(value.backupCodes) || value.backupCodes.length < 1 || value.backupCodes.length > 20 || !value.backupCodes.every((item) => typeof item === "string" && item.length >= 1 && item.length <= 128)) return null;
  try { const uri = new URL(value.totpURI); return uri.protocol === "otpauth:" && uri.hostname === "totp" && (uri.searchParams.get("secret")?.length ?? 0) <= 1024 && (uri.searchParams.get("secret")?.length ?? 0) > 0 ? { totpURI: value.totpURI, backupCodes: value.backupCodes } : null; } catch { return null; }
}
function safeAuthSuccess(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    typeof value.token === "string" && value.token.length > 0 &&
    value.user && typeof value.user === "object" && !Array.isArray(value.user);
}

export function createSessionHttp({ kernel, pool, origin, organizationId, workspaceHttp, mfaRequired = true } = {}) {
  const expectedOrigin = canonicalOrigin(origin);
  if (typeof kernel?.auth?.handler !== "function" || typeof kernel?.auth?.api?.getSession !== "function" || typeof kernel?.resolvePrincipal !== "function" || typeof pool?.query !== "function" || !UUID.test(organizationId ?? "") || !expectedOrigin || (workspaceHttp !== undefined && (typeof workspaceHttp?.handle !== "function" || workspaceHttp.origin !== expectedOrigin))) throw new TypeError("SESSION_CONFIG_INVALID");
  if (typeof mfaRequired !== "boolean") throw new TypeError("SESSION_CONFIG_INVALID");
  const expectedHost = new URL(expectedOrigin).host;
  async function membership(userId) {
    const result = await pool.query("SELECT 1 FROM auth_user u JOIN workflow_member m ON m.actor_id=u.id WHERE u.id=$1 AND m.organization_id=$2 AND m.active=true AND m.role=ANY($3::text[]) AND u.\"emailVerified\"=true", [userId, organizationId.toLowerCase(), ROLES]);
    return result.rowCount === 1;
  }
  async function current(cookie) {
    if (!cookie) return { state: "SIGN_IN" };
    const found = await kernel.auth.api.getSession({ headers: sessionHeaders(cookie) });
    if (!found?.user?.id) return { state: "SIGN_IN" };
    if (!await membership(found.user.id)) return { forbidden: true };
    if (mfaRequired && found.user.twoFactorEnabled !== true) return { state: "ENROLL_MFA" };
    const principal = await kernel.resolvePrincipal({ headers: sessionHeaders(cookie) });
    return principal?.actorId === found.user.id && principal.organizationId.toLowerCase() === organizationId.toLowerCase() ? { state: "READY" } : { state: "SIGN_IN" };
  }
  async function forward(req, pathname, normalized, requestId) {
    const headers = new Headers({ "content-type": "application/json", origin: expectedOrigin });
    if (req.headers.cookie) headers.set("cookie", req.headers.cookie);
    const response = await kernel.auth.handler(new Request(`${expectedOrigin}${pathname}`, { method: "POST", headers, body: JSON.stringify(normalized) }));
    if (response.status !== 200) {
      const status = response.status in { 400: 1, 401: 1, 403: 1, 429: 1 } ? response.status : 503;
      send(req.res, status, requestId, upstreamCode(response.status));
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) { send(req.res, 503, requestId, "AUTH_UNAVAILABLE"); return; }
    let raw;
    try { raw = await response.json(); } catch { send(req.res, 503, requestId, "AUTH_UNAVAILABLE"); return; }
    let result;
    if (pathname === "/api/auth/sign-in/email") result = raw?.twoFactorRedirect === true ? { next: "VERIFY_MFA" } : safeAuthSuccess(raw) ? { next: mfaRequired ? "ENROLL_MFA" : "CHECK_SESSION" } : null;
    else if (pathname === "/api/auth/two-factor/enable") { const setup = safeEnrollment(raw); result = setup && { next: "VERIFY_MFA", ...setup }; }
    else if (pathname === "/api/auth/sign-out") result = raw?.success === true ? { next: "SIGN_IN" } : null;
    else result = safeAuthSuccess(raw) ? { next: "CHECK_SESSION" } : null;
    if (!result) { send(req.res, 503, requestId, "AUTH_UNAVAILABLE"); return; }
    req.res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(cookies(response).length ? { "set-cookie": cookies(response) } : {}) });
    req.res.end(JSON.stringify(result));
  }
  return { origin: expectedOrigin, async handle(req, res, { pathname, requestId }) {
    if (!pathname.startsWith("/api/")) return false;
    if (req.headers.host !== expectedHost || (req.headers.origin && req.headers.origin !== expectedOrigin)) { send(res, 403, requestId, "AUTH_FORBIDDEN"); return true; }
    if (pathname.startsWith("/api/v1/") && workspaceHttp) {
      try { return await workspaceHttp.handle(req, res, { pathname, requestId }); }
      catch { send(res, 503, requestId, "AUTH_UNAVAILABLE"); return true; }
    }
    if (req.url.includes("?")) { send(res, 400, requestId, "AUTH_INVALID_INPUT"); return true; }
    if (pathname === "/api/runtime") { if (req.method !== "GET") { send(res, 405, requestId, "METHOD_NOT_ALLOWED", { allow: "GET" }); return true; } res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(JSON.stringify({ authMode: "SESSION", dataMode: "LIVE", workspaceReady: Boolean(workspaceHttp) })); return true; }
    const route = ROUTES.get(pathname);
    if (!route) { if (pathname.startsWith("/api/auth/")) send(res, 404, requestId, "NOT_FOUND"); else if (pathname.startsWith("/api/v1/")) send(res, 503, requestId, "WORKSPACE_NOT_READY"); else send(res, 403, requestId, "LEGACY_API_DISABLED"); return true; }
    if (req.method !== route.method) { send(res, 405, requestId, "METHOD_NOT_ALLOWED", { allow: route.method }); return true; }
    if (route.method === "GET") { try { const value = await current(req.headers.cookie); if (value.forbidden) send(res, 403, requestId, "AUTH_FORBIDDEN"); else { res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(JSON.stringify({ state: value.state, workspaceReady: Boolean(workspaceHttp) })); } } catch { send(res, 503, requestId, "AUTH_UNAVAILABLE"); } return true; }
    if (!req.headers.origin || !jsonType(req.headers["content-type"]) || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) { send(res, !jsonType(req.headers["content-type"]) ? 415 : 403, requestId, !jsonType(req.headers["content-type"]) ? "UNSUPPORTED_MEDIA_TYPE" : "AUTH_FORBIDDEN"); return true; }
    const parsed = await body(req); if (parsed === TOO_LARGE) { send(res, 413, requestId, "PAYLOAD_TOO_LARGE"); return true; }
    if (!validObject(parsed, route.keys) || !validInput(pathname, parsed)) { send(res, 400, requestId, "AUTH_INVALID_INPUT"); return true; }
    try {
      if (pathname === "/api/auth/two-factor/enable") { const value = await current(req.headers.cookie); if (value.forbidden || value.state === "READY") { send(res, 403, requestId, "AUTH_FORBIDDEN"); return true; } if (value.state !== "ENROLL_MFA") { send(res, 401, requestId, "AUTH_INVALID_CREDENTIALS"); return true; } parsed.method = "totp"; }
      await forward({ headers: req.headers, res }, pathname, pathname === "/api/auth/sign-in/email" ? { email: parsed.email.trim(), password: parsed.password, rememberMe: parsed.rememberMe ?? false } : parsed, requestId);
    } catch { send(res, 503, requestId, "AUTH_UNAVAILABLE"); }
    return true;
  } };
}
