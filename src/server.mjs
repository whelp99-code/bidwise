import {createPostgresSavedFilterRepository} from './server/db/postgres-saved-filters.mjs';
import {createPostgresUserManagementRepository} from './server/db/postgres-user-management.mjs';
import {createPostgresInvitationRepository} from './server/db/postgres-invitations.mjs';
import {readInvitationConfig} from './server/invitation-keys.mjs';
import { createServer } from "node:http";
import {createPostgresContractLinkRepository} from './server/db/postgres-contract-links.mjs';
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { calculateRecommendation } from "./domain/recommendation.mjs";
import { analyzeTender } from "./server/ai-analysis.mjs";
import { WorkflowStore, StoreError } from "./store.mjs";
import { syncFixtures } from "./server/ingestion/sync.mjs";
import { LOCAL_DEVELOPMENT, authorize, localPrincipal } from "./server/authorization.mjs";
import { createTelemetry } from "./server/telemetry.mjs";
import { readLiveState, liveHealth } from "./server/ingestion/live-sync.mjs";
import { toLiveTender, liveProvenance } from "./server/live-view.mjs";
import { createWorkflowHttpHandler, sendWorkflowResponse } from "./server/workflow-http.mjs";
import { createSessionHttp } from "./server/session-http.mjs";
import { createWorkspaceHttp } from "./server/workspace-http.mjs";
import { createDocumentReviewReader } from './server/document-review.mjs';
import {createPostgresDocumentDecisionRepository} from './server/db/postgres-document-decisions.mjs';
import {createDocumentRedactionService} from './server/document-redaction-service.mjs';
import {createGenerativeBatchPlanService} from './server/generative-batch-plan-service.mjs';
import {createGenerativeReviewService} from './server/generative-review-service.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = Object.freeze({ ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" });
const SYNTHETIC = Object.freeze({ dataMode: "SYNTHETIC", provenance: { sourceClass: "SYNTHETIC_FIXTURE", isSynthetic: true, notice: "Synthetic local fixture; not a live procurement source." } });
function canonicalSessionOrigin(value) {
  try {
    const url = new URL(value); const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return typeof value === "string" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && local)) ? url.origin : null;
  } catch { return null; }
}

function response(res, status, body, authMode = LOCAL_DEVELOPMENT, metadata = SYNTHETIC) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-data-mode": metadata.dataMode });
  res.end(JSON.stringify({ ...body, ...metadata, authMode, localTrustedMode: authMode === LOCAL_DEVELOPMENT, dataMode: metadata.dataMode }));
}
function badRequest(message) { throw new StoreError(message, 400); }
function integer(value, name, min, max) {
  if (!/^\d+$/.test(value ?? "")) badRequest(`${name} must be an integer.`);
  const result = Number(value); if (result < min || result > max) badRequest(`${name} is out of range.`); return result;
}
function number(value, name) { const result = Number(value); if (!Number.isFinite(result)) badRequest(`${name} must be a finite number.`); return result; }
function date(value, name) { const result = new Date(value); if (Number.isNaN(result.getTime())) badRequest(`${name} must be a valid date.`); return result; }
function nowDate(now) { return new Date(typeof now === "function" ? now() : now ?? new Date()); }
function seoulDayKey(value) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw new StoreError("Request body too large.", 413); }
  if (!raw) return {};
  try { const parsed = JSON.parse(raw); if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") badRequest("JSON object required."); return parsed; }
  catch (error) { if (error instanceof StoreError) throw error; badRequest("Invalid JSON body."); }
}
function recommended(store, now) {
  const profile = store.getCompanyProfile();
  return store.list().map((tender) => ({ ...tender, recommendation: calculateRecommendation(profile, tender, { now: nowDate(now) }) }));
}
function filtered(tenders, query) {
  const value = (name) => query.get(name)?.trim() || null;
  const minAmount = value("minAmount") != null ? number(value("minAmount"), "minAmount") : null;
  const maxAmount = value("maxAmount") != null ? number(value("maxAmount"), "maxAmount") : null;
  if (minAmount != null && maxAmount != null && minAmount > maxAmount) badRequest("minAmount cannot exceed maxAmount.");
  const deadlineFrom = value("deadlineFrom") ? date(value("deadlineFrom"), "deadlineFrom") : null;
  const deadlineTo = value("deadlineTo") ? date(value("deadlineTo"), "deadlineTo") : null;
  if (deadlineFrom && deadlineTo && deadlineFrom > deadlineTo) badRequest("deadlineFrom cannot exceed deadlineTo.");
  const favoriteValue = value("favorite");
  const favorite = favoriteValue ? ({ true: true, false: false }[favoriteValue]) : undefined;
  if (favoriteValue && favorite === undefined) badRequest("favorite must be true or false.");
  const q = value("q")?.toLocaleLowerCase("ko-KR");
  const category = value("category");
  const region = value("region");
  const status = value("status");
  const matches = tenders.filter((tender) => {
    const searchable = [tender.title, tender.agency, tender.description, tender.category, tender.region].join(" ").toLocaleLowerCase("ko-KR");
    const deadlineMs = tender.deadline == null || tender.deadline === "" ? null : Date.parse(tender.deadline);
    const validDeadline = Number.isFinite(deadlineMs);
    return (!q || searchable.includes(q)) && (!category || tender.category === category) && (!region || tender.region === region) && (!status || tender.status === status) && (favorite === undefined || tender.favorite === favorite) && (minAmount == null || (tender.amount != null && tender.amount >= minAmount)) && (maxAmount == null || (tender.amount != null && tender.amount <= maxAmount)) && (!deadlineFrom || (validDeadline && deadlineMs >= +deadlineFrom)) && (!deadlineTo || (validDeadline && deadlineMs <= +deadlineTo));
  });
  const sort = query.get("sort") ?? "score"; if (!["score", "deadline", "amount"].includes(sort)) badRequest("sort must be score, deadline, or amount.");
  const direction = query.get("order") ?? "desc"; if (!["asc", "desc"].includes(direction)) badRequest("order must be asc or desc.");
  const compare = {
    score: (tender) => Number.isFinite(tender.recommendation.score) ? tender.recommendation.score : null,
    deadline: (tender) => Number.isFinite(new Date(tender.deadline).getTime()) ? new Date(tender.deadline).getTime() : null,
    amount: (tender) => Number.isFinite(tender.amount) ? tender.amount : null,
  }[sort];
  matches.sort((a, b) => {
    const left = compare(a); const right = compare(b);
    if (left == null && right == null) return a.id.localeCompare(b.id);
    if (left == null) return 1;
    if (right == null) return -1;
    return (left - right) * (direction === "asc" ? 1 : -1) || a.id.localeCompare(b.id);
  });
  const page = query.has("page") ? integer(query.get("page"), "page", 1, 10_000) : 1;
  const pageSize = query.has("pageSize") ? integer(query.get("pageSize"), "pageSize", 1, 100) : 20;
  return { items: matches.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, total: matches.length, totalPages: Math.ceil(matches.length / pageSize) } };
}
function dashboard(store, now, ingestionHealth) {
  const current = nowDate(now);
  const tenders = recommended(store, now);
  const urgentCutoff = current.getTime() + 72 * 60 * 60 * 1000;
  const todayKey = seoulDayKey(current);
  const isToday = (value) => seoulDayKey(value) === todayKey;
  const metrics = {
    todayNew: tenders.filter((tender) => isToday(tender.publishedAt)).length,
    urgentDeadlines: tenders.filter((tender) => { const deadline = new Date(tender.deadline).getTime(); return deadline >= current.getTime() && deadline <= urgentCutoff; }).length,
    undecided: tenders.filter((tender) => ["NEW", "REVIEW"].includes(tender.status)).length,
    interestedParticipating: tenders.filter((tender) => ["INTERESTED", "PARTICIPATING"].includes(tender.status)).length,
    excluded: tenders.filter((tender) => tender.status === "EXCLUDED" || tender.recommendation.priority === "EXCLUDED").length,
  };
  const prioritizedNotices = tenders.filter((tender) => tender.recommendation.rankable).sort((a, b) => b.recommendation.score - a.recommendation.score).slice(0, 3).map((tender) => ({ id: tender.id, title: tender.title, score: tender.recommendation.score, priority: tender.recommendation.priority, deadline: tender.deadline }));
  const freshness = ingestionHealth.freshness;
  return { metrics, dailyBrief: `합성 기준 ${prioritizedNotices.length}건을 우선 검토하세요. 제외 또는 미확인 조건은 원문으로 확인해야 합니다.`, prioritizedNotices, sourceHealth: "SYNTHETIC FIXTURE", sourceImpact: freshness, asOf: current.toISOString(), asOfTimeZone: "Asia/Seoul", todayLabel: current.toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric" }) };
}
async function staticFile(req, res, publicDir, pathname, dataMode, nosniff = false) {
  if (!["GET", "HEAD"].includes(req.method)) return false;
  const relative = pathname === "/" ? "/index.html" : pathname;
  const target = path.resolve(publicDir, `.${relative}`);
  if (!target.startsWith(`${publicDir}${path.sep}`)) return false;
  const type = MIME[path.extname(target).toLowerCase()]; if (!type) return false;
  try { if (!(await stat(target)).isFile()) return false; const body = await readFile(target); res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-data-mode": dataMode, ...(nosniff ? { "x-content-type-options": "nosniff" } : {}) }); if (req.method === "GET") res.end(body); else res.end(); return true; } catch { return false; }
}

export async function createAppServer({ fixturePath = path.join(ROOT, "..", "data", "fixtures", "tenders.json"), awardFixturePath = path.join(ROOT, "..", "data", "fixtures", "awards-contracts.json"), statePath = path.join(ROOT, "..", ".runtime", "workflow.json"), ingestionStatePath = path.join(path.dirname(statePath), "ingestion.json"), liveStatePath = path.join(ROOT, "..", ".runtime", "live", "ingestion.json"), liveRepository, workflowRepository, resolveWorkflowPrincipal, schedulerStatusProvider, dataMode = "SYNTHETIC", companyProfile = {}, now, authMode = LOCAL_DEVELOPMENT, sessionHttp } = {}) {
  if (![LOCAL_DEVELOPMENT, "SESSION"].includes(authMode)) throw new TypeError("AUTH_MODE_INVALID");
  if (authMode === LOCAL_DEVELOPMENT && sessionHttp !== undefined) throw new TypeError("SESSION_HTTP_LOCAL_FORBIDDEN");
  if (authMode === "SESSION") {
    const sessionOrigin = canonicalSessionOrigin(sessionHttp?.origin);
    if (dataMode !== "LIVE" || typeof liveRepository?.readState !== "function" || typeof sessionHttp?.handle !== "function" || !sessionOrigin) throw new TypeError("SESSION_CONFIG_INVALID");
    const origin = new URL(sessionOrigin);
    const telemetry = createTelemetry();
    const server = createServer(async (req, res) => {
      const requestId = crypto.randomUUID(); const started = performance.now(); let status = 500; let route = "INVALID_REQUEST";
      const writeHead = res.writeHead.bind(res); res.writeHead = (code, ...args) => { status = code; return writeHead(code, ...args); };
      try {
        const url = new URL(req.url, sessionOrigin); route = url.pathname;
        if (req.headers.host !== origin.host || (req.headers.origin && req.headers.origin !== sessionOrigin)) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ error: { code: "AUTH_FORBIDDEN", message: "접근 권한이 없습니다.", requestId, details: {} } })); return;
        }
        if (await sessionHttp.handle(req, res, { pathname: url.pathname, requestId })) return;
        if (await staticFile(req, res, path.resolve(ROOT, "..", "public"), url.pathname, "LIVE", true)) return;
        res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "요청한 경로를 찾을 수 없습니다.", requestId, details: {} } }));
      } catch {
        if (!res.writableEnded) {
          res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
          res.end(JSON.stringify({ error: { code: "AUTH_UNAVAILABLE", message: "인증 서비스를 사용할 수 없습니다.", requestId, details: {} } }));
        }
      } finally { telemetry.recordRequest({ requestId, route, method: req.method, status, durationMs: performance.now() - started }); }
    });
    server.store = null; server.telemetry = telemetry; return server;
  }
  if (!["SYNTHETIC", "LIVE"].includes(dataMode)) throw new StoreError("Invalid data mode.", 500);
  if (liveRepository && typeof liveRepository.readState !== "function") throw new StoreError("Invalid live repository.", 500);
  if (schedulerStatusProvider != null && typeof schedulerStatusProvider !== "function") throw new StoreError("Invalid scheduler status provider.", 500);
  if ((workflowRepository !== undefined && (dataMode !== "LIVE" || !liveRepository)) ||
      (resolveWorkflowPrincipal !== undefined && workflowRepository === undefined)) {
    throw new TypeError("Workflow HTTP requires LIVE mode and a live repository.");
  }
  const workflowHandler = workflowRepository === undefined ? null
    : createWorkflowHttpHandler({ workflowRepository, resolvePrincipal: resolveWorkflowPrincipal });
  const metadata = dataMode === "LIVE" ? { dataMode: "LIVE", provenance: liveProvenance() } : SYNTHETIC;
  const ingestion = dataMode === "LIVE" ? null : await syncFixtures({ tenderFixturePath: fixturePath, awardFixturePath, statePath: ingestionStatePath, now });
  const telemetry = createTelemetry();
  if (ingestion) telemetry.recordIngestion({ collected: ingestion.state.sourceRecords.length, processed: Object.keys(ingestion.state.tenders).length + Object.keys(ingestion.state.awards).length + Object.keys(ingestion.state.contracts).length });
  const initialTenders = ingestion ? Object.values(ingestion.state.tenders).map((item) => item.presentation) : [];
  const store = await new WorkflowStore({ fixturePath, statePath, tenders: initialTenders, dataMode, companyProfile, provenance: metadata.provenance, now }).init();
  const refreshLive = async () => {
    const state = liveRepository ? await liveRepository.readState() : await readLiveState(liveStatePath);
    store.replaceTenders(Object.values(state.current.tenders).map(toLiveTender));
    return state;
  };
  const liveSnapshotHealth = (state) => {
    const health = liveHealth(state, { now });
    const counts = Object.values(state.current).reduce((total, records) => total + Object.keys(records).length, 0);
    return health.status === "FAILED" ? health : counts === 0 ? { ...health, status: "EMPTY" } : health;
  };
  const liveRecommendation = () => ({ rulesetVersion: "live-unconfigured-v1", eligibility: { status: "UNKNOWN", rules: [] }, score: null, factors: [], rankable: false, priority: "ADDITIONAL_REVIEW", coverage: 0, reason: "회사 프로필 및 참여 자격 근거 미확인" });
  const server = createServer(async (req, res) => {
    const requestId = crypto.randomUUID(); const started = performance.now(); let responseStatus = 500; const originalWriteHead = res.writeHead.bind(res);
    res.writeHead = (status, ...args) => { responseStatus = status; return originalWriteHead(status, ...args); };
    let isV1 = req.url.startsWith("/api/v1/");
    let responseMetadata = metadata;
    const send = (res, status, body) => response(res, status, body, authMode, responseMetadata);
    const workflowOptions = {
      requestId, metadata,
      authMode: workflowHandler ? "VERIFIED_PRINCIPAL_ADAPTER" : "NOT_CONFIGURED",
      workflowBackend: workflowHandler ? "POSTGRESQL" : "NOT_CONFIGURED",
    };
    try {
      const url = new URL(req.url, "http://localhost");
      isV1 = url.pathname.startsWith("/api/v1/");
      if (dataMode === "LIVE" || isV1) {
        const port = server.address()?.port;
        const expected = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
        const origin = req.headers.origin;
        if (!expected.has(req.headers.host) || (origin && origin !== `http://${req.headers.host}`)) {
          return isV1 ? sendWorkflowResponse(res, 403, { error: { code: "FORBIDDEN" } }, workflowOptions)
            : send(res, 403, { error: "Access denied." });
        }
        if (!url.pathname.startsWith("/api/")) { if (await staticFile(req, res, path.resolve(ROOT, "..", "public"), url.pathname, dataMode)) return; return send(res, 404, { error: "Not found." }); }
      } else if (!url.pathname.startsWith("/api/")) { if (await staticFile(req, res, path.resolve(ROOT, "..", "public"), url.pathname, dataMode)) return; return send(res, 404, { error: "Not found." }); }
      if (isV1) {
        if (!workflowHandler) return sendWorkflowResponse(res, 503, { error: { code: "AUTH_NOT_CONFIGURED" } }, workflowOptions);
        await workflowHandler(req, res, { pathname: url.pathname, requestId, metadata });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/runtime") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(JSON.stringify({ authMode: LOCAL_DEVELOPMENT, dataMode, workspaceReady: true })); return;
      }
      if (workflowHandler && !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
          /^\/api\/tenders\/[^/]+\/(?:status|favorite|memos(?:\/[^/]+)?)$/.test(url.pathname)) {
        return send(res, 409, { error: "WORKFLOW_API_REQUIRED" });
      }
      responseMetadata = workflowHandler && req.method === "GET" &&
        (url.pathname === "/api/dashboard" || /^\/api\/tenders(?:\/[^/]+)?$/.test(url.pathname))
        ? { ...metadata, workflowBackend: "LEGACY_READ_ONLY" } : metadata;
      const principal = localPrincipal(req, authMode);
      let liveState;
      if (dataMode === "LIVE") {
        try { liveState = await refreshLive(); } catch { return send(res, 503, { error: "Live source unavailable." }); }
      }
      const memo = url.pathname.match(/^\/api\/tenders\/([^/]+)\/memos\/([^/]+)$/);
      const tender = url.pathname.match(/^\/api\/tenders\/([^/]+)$/);
      const analysis = url.pathname.match(/^\/api\/tenders\/([^/]+)\/ai-analysis$/);
      if (req.method === "GET" && url.pathname === "/api/health") {
        authorize(principal, "read");
        if (dataMode === "LIVE") {
          let scheduler = { status: "NOT_CONFIGURED" };
          if (schedulerStatusProvider) {
            try { scheduler = { status: "OBSERVED", snapshot: await schedulerStatusProvider() }; }
            catch { scheduler = { status: "UNAVAILABLE", code: "DB_UNAVAILABLE" }; }
          }
          return send(res, 200, { ok: true, ingestion: { ...liveSnapshotHealth(liveState), storageBackend: liveRepository ? "POSTGRESQL" : "LOCAL_JSON", counts: { tenders: Object.keys(liveState.current.tenders).length, awards: Object.keys(liveState.current.awards).length, contracts: Object.keys(liveState.current.contracts).length }, checkpoints: liveState.checkpoints, quality: "UNKNOWN", linkage: "UNKNOWN" }, scheduler, telemetry: telemetry.snapshot() });
        }
        return send(res, 200, { ok: true, ingestion: ingestion.health, scheduler: { status: "NOT_APPLICABLE" }, telemetry: telemetry.snapshot() });
      }
      if (req.method === "GET" && url.pathname === "/api/dashboard") { authorize(principal, "read"); if (dataMode === "LIVE") { const values = store.list(); const asOf = values.map((item) => Date.parse(item.sourceAsOf)).filter(Number.isFinite); const current = nowDate(now); const health = liveSnapshotHealth(liveState); return send(res, 200, { metrics: { todayNew: values.filter((item) => Number.isFinite(Date.parse(item.publishedAt)) && seoulDayKey(item.publishedAt) === seoulDayKey(current)).length, urgentDeadlines: values.filter((item) => Number.isFinite(Date.parse(item.deadline)) && Date.parse(item.deadline) >= +current && Date.parse(item.deadline) <= +current + 72 * 3600000).length, undecided: values.filter((item) => ["NEW", "REVIEW"].includes(item.status)).length, interestedParticipating: values.filter((item) => ["INTERESTED", "PARTICIPATING"].includes(item.status)).length, excluded: values.filter((item) => item.status === "EXCLUDED").length }, dailyBrief: `수집 공고 ${values.length}건. 참여 자격은 미확인입니다.`, prioritizedNotices: [], sourceHealth: health.status, sourceImpact: health, sourceAsOf: { oldest: asOf.length ? new Date(Math.min(...asOf)).toISOString() : null, newest: asOf.length ? new Date(Math.max(...asOf)).toISOString() : null, known: asOf.length, total: values.length }, asOf: current.toISOString(), asOfTimeZone: "Asia/Seoul", todayLabel: current.toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric" }) }); } return send(res, 200, dashboard(store, now, ingestion.health)); }
      if (req.method === "GET" && url.pathname === "/api/tenders") { authorize(principal, "read"); const items = dataMode === "LIVE" ? store.list().map((item) => ({ ...item, recommendation: liveRecommendation() })) : recommended(store, now); return send(res, 200, filtered(items, url.searchParams)); }
      if (req.method === "GET" && analysis) { authorize(principal, "read"); const item = store.get(decodeURIComponent(analysis[1])); if (!item) return send(res, 404, { error: "Tender not found." }); return send(res, 200, { tenderId: item.id, analysis: analyzeTender(item) }); }
      if (req.method === "GET" && tender) { authorize(principal, "read"); const item = store.get(decodeURIComponent(tender[1])); const recommendation = dataMode === "LIVE" ? liveRecommendation() : calculateRecommendation(store.getCompanyProfile(), item, { now: nowDate(now) }); return item ? send(res, 200, { tender: { ...item, recommendation, allowedTransitions: store.allowedTransitions(item.id) } }) : send(res, 404, { error: "Tender not found." }); }
      const status = url.pathname.match(/^\/api\/tenders\/([^/]+)\/status$/);
      if (req.method === "PATCH" && status) { const body = await readBody(req); authorize(principal, ["REVIEW", "HOLD"].includes(body.status) ? body.status.toLowerCase() : "approve"); return send(res, 200, { tender: await store.updateStatus(decodeURIComponent(status[1]), body.status, body.reason, body.expectedVersion) }); }
      const favorite = url.pathname.match(/^\/api\/tenders\/([^/]+)\/favorite$/);
      if (req.method === "PUT" && favorite) { const body = await readBody(req); authorize(principal, "favorite"); return send(res, 200, { tender: await store.setFavorite(decodeURIComponent(favorite[1]), body.favorite, body.expectedVersion) }); }
      const memos = url.pathname.match(/^\/api\/tenders\/([^/]+)\/memos$/);
      if (req.method === "POST" && memos) { const body = await readBody(req); authorize(principal, "memo"); return send(res, 201, { tender: await store.addMemo(decodeURIComponent(memos[1]), body.text, body.expectedVersion) }); }
      if (req.method === "DELETE" && memo) { const body = await readBody(req); authorize(principal, "memo"); return send(res, 200, { tender: await store.deleteMemo(decodeURIComponent(memo[1]), decodeURIComponent(memo[2]), body.expectedVersion) }); }
      return send(res, 404, { error: "Not found." });
    } catch (error) {
      if (isV1) return sendWorkflowResponse(res, 503, { error: { code: "DB_UNAVAILABLE" } }, workflowOptions);
      return send(res, error instanceof StoreError ? error.status : 500, { error: error instanceof StoreError ? error.message : "Internal server error." });
    } finally {
      telemetry.recordRequest({ requestId, route: new URL(req.url, "http://localhost").pathname, method: req.method, status: responseStatus, durationMs: performance.now() - started });
    }
  });
  server.store = store;
  server.telemetry = telemetry;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const authMode = process.env.AUTH_MODE ?? LOCAL_DEVELOPMENT;
  const dataMode = authMode === "SESSION" ? "LIVE" : process.env.DATA_MODE ?? "LIVE";
  if (!["LIVE", "SYNTHETIC"].includes(dataMode)) throw new StoreError("Invalid data mode.", 500);
  const statePath = dataMode === "LIVE"
    ? path.join(ROOT, "..", ".runtime", "live", "workflow.json")
    : path.join(ROOT, "..", ".runtime", "workflow.json");
  let liveRepository;
  let pool;
  let schedulerStatusProvider;
  let sessionHttp;
  if (authMode === "SESSION") {
    if (!process.env.DATABASE_URL || !process.env.SESSION_AUTH_SECRET || !process.env.SESSION_ORGANIZATION_ID || !process.env.SESSION_BASE_URL || ![undefined, "true"].includes(process.env.SESSION_ALLOW_INSECURE_LOCALHOST) || ![undefined, "false"].includes(process.env.SESSION_MFA_REQUIRED)) throw new TypeError("SESSION_CONFIG_INVALID");
    const mfaRequired = process.env.SESSION_MFA_REQUIRED !== "false";
    const { Pool } = await import("pg");
    const { createPostgresLiveRepository } = await import("./server/db/postgres-live.mjs");
    const { createPostgresWorkspaceRepository } = await import("./server/db/postgres-workspace.mjs");
    const { createPostgresCompanyProfileRepository } = await import("./server/db/postgres-company-profile.mjs");
    const { companyIdentitySecretFromEnvironment } = await import("./server/company-identity-codec.mjs");
    const identitySecret=companyIdentitySecretFromEnvironment(process.env);
    const {createPostgresFinalWinnerRefreshRepository,finalWinnerRefreshConfig}=await import('./server/db/postgres-final-winner-refresh.mjs');
    const refreshConfig=finalWinnerRefreshConfig(process.env);
    const { createPostgresTenderConditionsRepository } = await import("./server/db/postgres-tender-conditions.mjs");
    const { createPostgresSubmissionScopeRepository } = await import("./server/db/postgres-submission-scope.mjs");
    const { createPostgresWorkflowRepository } = await import("./server/db/postgres-workflow.mjs");
    const { createAuthKernel } = await import("./server/auth/kernel.mjs");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
    pool.on("error", () => console.error("PostgreSQL pool error."));
    const {databaseStatus}=await import('../scripts/database-status.mjs');
    try {
      const schema=await databaseStatus(pool);
      if(schema.status!=='CURRENT')throw new Error(schema.status==='DRIFT'?'SESSION_SCHEMA_DRIFT':'SESSION_SCHEMA_PENDING');
    } catch(error) {
      await pool.end().catch(()=>{});
      throw new Error(['SESSION_SCHEMA_DRIFT','SESSION_SCHEMA_PENDING'].includes(error?.message)?error.message:'SESSION_DB_UNAVAILABLE');
    }
    liveRepository = createPostgresLiveRepository({ pool });
    const kernel = createAuthKernel({ pool, secret: process.env.SESSION_AUTH_SECRET, baseURL: process.env.SESSION_BASE_URL, organizationId: process.env.SESSION_ORGANIZATION_ID, allowInsecureLocalhost: process.env.SESSION_ALLOW_INSECURE_LOCALHOST === "true", mfaRequired });
    let invitationConfig=readInvitationConfig({domains:process.env.INVITATION_ALLOWED_DOMAINS,keyring:process.env.INVITATION_KEYRING_JSON});
    if(invitationConfig&&process.env.BIDWISE_INTERNAL_QA_MODE==='1')invitationConfig={...invitationConfig,internalQa:true,organizationId:process.env.SESSION_ORGANIZATION_ID};
const documentReviewReader=createDocumentReviewReader({cwd:path.resolve(ROOT,".."),pool});
const documentRedactionService=createDocumentRedactionService({pool,documentReviewReader});
const workspaceHttp = createWorkspaceHttp({ kernel,invitationRepository:invitationConfig?createPostgresInvitationRepository({pool,...invitationConfig}):undefined,userManagementRepository:createPostgresUserManagementRepository({pool:pool,mfaRequired}),savedFilterRepository:createPostgresSavedFilterRepository({pool:pool}),contractLinkRepository:createPostgresContractLinkRepository({pool}),generativeReviewService:createGenerativeReviewService({pool,documentReviewReader}),documentRedactionService,generativeBatchPlanService:createGenerativeBatchPlanService({pool,documentReviewReader}),documentDecisionRepository:createPostgresDocumentDecisionRepository({pool,documentReviewReader}), readRepository: createPostgresWorkspaceRepository({ pool, documentReviewReader }), workflowRepository: createPostgresWorkflowRepository({ pool, participationEvidence: 'WORKSPACE_RULES', outcomeEvidence:'FINAL_WINNER', identitySecret }), profileRepository: createPostgresCompanyProfileRepository({ pool, identitySecret }), conditionsRepository: createPostgresTenderConditionsRepository({ pool }), submissionScopeRepository: createPostgresSubmissionScopeRepository({pool}), finalWinnerRefreshRepository:createPostgresFinalWinnerRefreshRepository({pool,identitySecret,enabled:refreshConfig!==null&&Boolean(process.env.DATA_GO_KR_SERVICE_KEY?.trim())}), origin: process.env.SESSION_BASE_URL, csrfSecret: process.env.SESSION_AUTH_SECRET });
    sessionHttp = createSessionHttp({ kernel, pool, origin: process.env.SESSION_BASE_URL, organizationId: process.env.SESSION_ORGANIZATION_ID, workspaceHttp, mfaRequired });
  } else if (dataMode === "LIVE" && process.env.DATABASE_URL) {
    const { Pool } = await import("pg");
    const { createPostgresLiveRepository } = await import("./server/db/postgres-live.mjs");
    const { readSchedulerStatus } = await import("./server/ingestion/ingestion-worker.mjs");
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    pool.on("error", () => console.error("PostgreSQL pool error."));
    liveRepository = createPostgresLiveRepository({ pool });
    schedulerStatusProvider = () => readSchedulerStatus({ pool });
  }
  const server = await createAppServer({
    dataMode,
    authMode,
    statePath,
    liveRepository,
    schedulerStatusProvider,
    sessionHttp,
  });
  server.on("close", () => {
    pool?.end().catch(() => console.error("PostgreSQL pool close failed."));
  });
  server.listen(process.env.PORT ?? 3000, "127.0.0.1", () => console.log(`${dataMode} procurement server listening on ${server.address().port}`));
}
