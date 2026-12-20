import {validateSavedFilterCommand} from './saved-filters.mjs';
import {validateUserManagementCommand} from './user-management.mjs';
import {validateInvitationCommand,validateInvitationAcceptance} from './invitations.mjs';
import crypto from "node:crypto";
import { validateSubmissionScopeCommand, validateSubmissionScopeTarget } from "../domain/submission-scope.mjs";
import {validateContractLinkCommand,validateContractLinkTarget} from '../domain/contract-link.mjs';
import { WorkflowError } from "../domain/workflow.mjs";
import { validateTenderConditionsCommand, validateTenderConditionsTarget } from "../domain/tender-conditions.mjs";
import { sendWorkflowResponse } from "./workflow-http.mjs";
import { normalizeWorkspaceFilters, validateContinuation, WORKSPACE_QUERY_FIELDS } from "./workspace-query.mjs";
import {REDACTION_HTTP_MAX_BYTES} from './document-redaction-service.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ID = (value) => typeof value === "string" && value === value.trim() && value.length >= 1 && value.length <= 200 && !value.includes("\0");
const MAX_BODY = 16 * 1024;
// Evidence-sensitive decisions remain gated until their production provider is connected.
const WORKSPACE_COMMANDS = new Set(['START_REVIEW','MARK_INTERESTED','HOLD','EXCLUDE','REOPEN','CONFIRM_LOSS','ASSIGN','SET_FAVORITE','ADD_NOTE','DELETE_NOTE','ADD_CHECKLIST','UPDATE_CHECKLIST','DELETE_CHECKLIST']);
const own = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function canonicalOrigin(value) {
  try {
    const url = new URL(value); const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return typeof value === "string" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && local)) ? url.origin : null;
  } catch { return null; }
}
function code(error) {
  if (error instanceof WorkflowError) return error.code;
  return "DB_UNAVAILABLE";
}
function parseId(raw) {
  try { const value = decodeURIComponent(raw); return ID(value) ? value : null; } catch { return null; }
}
function headers(cookie) { return new Headers(cookie ? { cookie } : {}); }
function equal(left, right) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function hmac(key, value) { return crypto.createHmac("sha256", key).update(value).digest(); }
function send(res, status, body, requestId) {
  res.setHeader("x-content-type-options", "nosniff");
  sendWorkflowResponse(res, status, body, { requestId, metadata: { dataMode: "LIVE" }, authMode: "SESSION", workflowBackend: "POSTGRESQL" });
}
async function readJson(req, maxBytes=MAX_BODY) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers["content-type"] ?? "")) return { error: "UNSUPPORTED_MEDIA_TYPE" };
  const chunks = []; let bytes = 0;
  try {
    const stream = req.iterator?.({ destroyOnReturn: false }) ?? req;
    for await (const chunk of stream) { bytes += chunk.length; if (bytes > maxBytes) { req.resume(); return { error: "PAYLOAD_TOO_LARGE" }; } chunks.push(chunk); }
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) };
  } catch { return { error: "VALIDATION_ERROR" }; }
}

export function createWorkspaceHttp({ kernel, readRepository, workflowRepository, profileRepository, conditionsRepository, submissionScopeRepository, contractLinkRepository, savedFilterRepository, userManagementRepository, invitationRepository, finalWinnerRefreshRepository, documentDecisionRepository, documentRedactionService, generativeBatchPlanService, generativeReviewService, origin, csrfSecret } = {}) {
  if(userManagementRepository!==undefined&&!['list','execute'].every(k=>typeof userManagementRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(userManagementRepository?.checkAccess!==undefined&&typeof userManagementRepository.checkAccess!=='function')throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(invitationRepository!==undefined&&!['list','execute'].every(k=>typeof invitationRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(savedFilterRepository!==undefined&&!['list','execute'].every(k=>typeof savedFilterRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(contractLinkRepository!==undefined&&!['get','execute'].every(k=>typeof contractLinkRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(generativeReviewService!==undefined&&!['list','get','checkAccess'].every(k=>typeof generativeReviewService?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(generativeBatchPlanService!==undefined&&typeof generativeBatchPlanService?.get!=='function')throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(documentRedactionService!==undefined&&!['get','execute'].every(k=>typeof documentRedactionService?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(documentDecisionRepository!==undefined&&!['get','execute'].every(k=>typeof documentDecisionRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if(finalWinnerRefreshRepository!==undefined&&!['get','enqueue'].every(k=>typeof finalWinnerRefreshRepository?.[k]==='function'))throw TypeError('WORKSPACE_CONFIG_INVALID');
  if (submissionScopeRepository !== undefined && !['get','execute'].every(key => typeof submissionScopeRepository?.[key] === 'function')) throw new TypeError('WORKSPACE_CONFIG_INVALID');
  const enabledCommands=new Set(WORKSPACE_COMMANDS);
  if(workflowRepository?.capabilities?.participationAssessment===true){enabledCommands.add('APPROVE_PARTICIPATION');enabledCommands.add('MARK_SUBMITTED');}
  if(workflowRepository?.capabilities?.verifiedOutcomes===true)enabledCommands.add('CONFIRM_WIN');
  if (profileRepository !== undefined && !['get', 'save'].every(key => typeof profileRepository?.[key] === 'function')) throw new TypeError('WORKSPACE_CONFIG_INVALID');
  if (conditionsRepository !== undefined && !['get', 'execute'].every(key => typeof conditionsRepository?.[key] === 'function')) throw new TypeError('WORKSPACE_CONFIG_INVALID');
  const expectedOrigin = canonicalOrigin(origin);
  if (!expectedOrigin || typeof csrfSecret !== "string" || csrfSecret.length < 32 || typeof kernel?.resolvePrincipal !== "function" ||
      typeof kernel?.auth?.api?.getSession !== "function" || typeof readRepository?.list !== "function" || typeof readRepository?.get !== "function" || typeof workflowRepository?.execute !== "function") throw new TypeError("WORKSPACE_CONFIG_INVALID");
  const expectedHost = new URL(expectedOrigin).host;
  const csrfKey = hmac(csrfSecret, "bidwise/workspace/csrf/v1");
  const cursorKey = hmac(csrfSecret, "bidwise/workspace/cursor/v1");
  const principal = async (req) => {
    let value;
    try { value = await kernel.resolvePrincipal(req); } catch { throw new WorkflowError("AUTH_UNAVAILABLE"); }
    if (value === null) throw new WorkflowError("UNAUTHORIZED");
    if (!own(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "organizationId") || !Object.hasOwn(value, "actorId") ||
        !UUID.test(value.organizationId) || !UUID.test(value.actorId) || value.organizationId !== value.organizationId.toLowerCase() || value.actorId !== value.actorId.toLowerCase()) throw new WorkflowError("AUTH_UNAVAILABLE");
    return value;
  };
  const session = async (req, value) => {
    let found;
    try { found = await kernel.auth.api.getSession({ headers: headers(req.headers.cookie), query: { disableCookieCache: true, disableRefresh: true } }); } catch { throw new WorkflowError("AUTH_UNAVAILABLE"); }
    if (!found?.user || found.user.id !== value.actorId || !UUID.test(found?.session?.id ?? "")) throw new WorkflowError("UNAUTHORIZED");
    return found.session.id;
  };
  const csrf = (sessionId, value) => hmac(csrfKey, JSON.stringify([sessionId, value.organizationId, value.actorId])).toString("hex");
  const cursor = (value, afterId, favorite) => {
    const encoded = Buffer.from(JSON.stringify({ v: 1, organizationId: value.organizationId, afterId, favorite })).toString("base64url");
    return `${encoded}.${hmac(cursorKey, encoded).toString("base64url")}`;
  };
  const decodeCursor = (raw, value, favorite) => {
    if (typeof raw !== "string" || raw.length > 4096 || raw.split(".").length !== 2) throw new WorkflowError("VALIDATION_ERROR");
    const [encoded, signature] = raw.split(".");
    let parsed;
    try { if (Buffer.from(encoded, "base64url").toString("base64url") !== encoded || Buffer.from(signature, "base64url").toString("base64url") !== signature) throw new Error(); parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { throw new WorkflowError("VALIDATION_ERROR"); }
    if (!own(parsed) || Object.keys(parsed).sort().join(",") !== "afterId,favorite,organizationId,v" || parsed.v !== 1 || parsed.organizationId !== value.organizationId || parsed.favorite !== favorite || !ID(parsed.afterId) || !equal(signature, hmac(cursorKey, encoded).toString("base64url"))) throw new WorkflowError("VALIDATION_ERROR");
    return parsed.afterId;
  };
  const query = (req, allowed) => {
    const url = new URL(req.url, expectedOrigin);
    for (const key of url.searchParams.keys()) if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1 || url.searchParams.get(key) === "") throw new WorkflowError("VALIDATION_ERROR");
    return url.searchParams;
  };
  const searchCursor = (value, filters, continuation) => {
    const encoded = Buffer.from(JSON.stringify({ v: 2, organizationId: value.organizationId, filters, continuation })).toString("base64url");
    return `${encoded}.${hmac(cursorKey, encoded).toString("base64url")}`;
  };
  const decodeSearchCursor = (raw, value, filters) => {
    if (typeof raw !== "string" || raw.length > 8192 || raw.split(".").length !== 2) throw new WorkflowError("VALIDATION_ERROR");
    const [encoded, signature] = raw.split("."); let parsed;
    try {
      if (Buffer.from(encoded, "base64url").toString("base64url") !== encoded || Buffer.from(signature, "base64url").toString("base64url") !== signature || !equal(signature, hmac(cursorKey, encoded).toString("base64url"))) throw new Error();
      parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch { throw new WorkflowError("VALIDATION_ERROR"); }
    if (!own(parsed) || Object.keys(parsed).sort().join(",") !== "continuation,filters,organizationId,v" || parsed.v !== 2 || parsed.organizationId !== value.organizationId || JSON.stringify(parsed.filters) !== JSON.stringify(filters)) throw new WorkflowError("VALIDATION_ERROR");
    return validateContinuation(parsed.continuation);
  };
  const search = async (req, res, requestId, dashboard = false) => {
    const params = query(req, dashboard ? [] : [...WORKSPACE_QUERY_FIELDS, "cursor"]);
    const filters = normalizeWorkspaceFilters(Object.fromEntries([...params].filter(([key]) => key !== "cursor")));
    const value = await principal(req);
    const continuation = params.has("cursor") ? decodeSearchCursor(params.get("cursor"), value, filters) : null;
    const result = dashboard && typeof readRepository.dashboard === "function" ? await readRepository.dashboard({ principal: value }) : await readRepository.search({ principal: value, filters, continuation });
    const sourceHealth = { status: "UNKNOWN", scope: dashboard ? "STORED_DATASET" : "FILTERED_STORED_DATASET", quality: "UNKNOWN", linkage: "UNKNOWN", ...(result.sourceHealth ?? {}), collectionAgeCounts: result.aggregate.freshnessCounts };
    if (dashboard) send(res, 200, { asOf: result.asOf, evaluationAt: result.evaluationAt, ...result.aggregate, trends: result.trends ?? { status: "NOT_AVAILABLE" }, sourceHealth }, requestId);
    else send(res, 200, { items: result.items, total: result.total, nextCursor: result.nextAnchor === null ? null : searchCursor(value, filters, { fingerprint: result.fingerprint, evaluationAt: result.evaluationAt, anchor: result.nextAnchor }), appliedFilters: filters, asOf: result.asOf, evaluationAt: result.evaluationAt, sourceHealth }, requestId);
  };
  return { origin: expectedOrigin, async handle(req, res, { pathname, requestId }) {
    if (!pathname.startsWith("/api/v1/")) return false;
    if (req.headers.host !== expectedHost || (req.headers.origin && req.headers.origin !== expectedOrigin) || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) { send(res, 403, { error: { code: "FORBIDDEN" } }, requestId); return true; }
    const method = (allowed) => { if (req.method === allowed) return true; res.setHeader("allow", allowed); send(res, 405, { error: { code: "METHOD_NOT_ALLOWED" } }, requestId); return false; };
    try {
      if(pathname==='/api/v1/invitations/accept'){
        if(!method('POST'))return true;
        query(req,[]);
        if(req.headers.origin!==expectedOrigin)throw new WorkflowError('FORBIDDEN');
        if(!invitationRepository||typeof invitationRepository.accept!=='function')throw new WorkflowError('INVITATIONS_NOT_CONFIGURED');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await invitationRepository.accept(validateInvitationAcceptance(parsed.value)),requestId);return true;
      }
      if(pathname==='/api/v1/invitations'){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        const params=query(req,req.method==='GET'?['afterId']:[]),value=await principal(req);
        const unavailable=async()=>{
          if(typeof userManagementRepository?.checkAccess!=='function')throw new WorkflowError('DB_UNAVAILABLE');
          const access=await userManagementRepository.checkAccess({principal:value,afterId:null});
          if(access?.organizationId!==value.organizationId||typeof access.asOf!=='string'||!Number.isFinite(Date.parse(access.asOf))||new Date(access.asOf).toISOString()!==access.asOf)throw new WorkflowError('DB_UNAVAILABLE');
          return {organizationId:value.organizationId,asOf:access.asOf,availability:'NOT_CONFIGURED',delivery:'NOT_CONFIGURED',accountProvisioning:'NOT_IMPLEMENTED'};
        };
        if(req.method==='GET'){
          if(params.has('afterId')&&!UUID.test(params.get('afterId')))throw new WorkflowError('VALIDATION_ERROR');
          send(res,200,invitationRepository?await invitationRepository.list({principal:value,afterId:params.get('afterId')}):await unavailable(),requestId);return true;
        }
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        const command=validateInvitationCommand(parsed.value);
        if(!invitationRepository){await unavailable();throw new WorkflowError('INVITATIONS_NOT_CONFIGURED');}
        send(res,200,await invitationRepository.execute({principal:value,command}),requestId);return true;
      }
      if(pathname==='/api/v1/users'){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        const params=query(req,req.method==='GET'?['afterId']:[]),value=await principal(req);if(!userManagementRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){send(res,200,await userManagementRepository.list({principal:value,afterId:params.get('afterId')}),requestId);return true;}
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await userManagementRepository.execute({principal:value,command:validateUserManagementCommand(parsed.value)}),requestId);return true;
      }
      if(pathname==='/api/v1/saved-filters'){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        query(req,[]);const value=await principal(req);if(!savedFilterRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){send(res,200,await savedFilterRepository.list({principal:value}),requestId);return true;}
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await savedFilterRepository.execute({principal:value,command:validateSavedFilterCommand(parsed.value)}),requestId);return true;
      }
      if (pathname === "/api/v1/session") {
        if (!method("GET")) return true; query(req, []); const value = await principal(req); const sessionId = await session(req, value); send(res, 200, { csrfToken: csrf(sessionId, value) }, requestId); return true;
      }
      const documentRoute = pathname.match(/^\/api\/v1\/company-profile\/evidence\/([^/]+)$/);
      if (documentRoute || pathname === '/api/v1/company-profile/evidence' || pathname === '/api/v1/company-profile/reviews' || pathname === '/api/v1/company-profile/identity') {
        const identity=pathname.endsWith('/identity'),listingReviews = pathname.endsWith('/reviews'), listingEvidence=pathname==='/api/v1/company-profile/evidence'&&req.method==='GET', allowed = documentRoute ? ['GET'] : ['GET','POST'];
        if (!allowed.includes(req.method)) { res.setHeader('allow', allowed.join(', ')); send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, requestId); return true; }
        const params=query(req,listingEvidence?['afterId']:[]); const value = await principal(req);
        const operation = identity ? req.method==='GET'?'getIdentity':'reviewIdentity' : documentRoute ? 'getEvidence' : listingReviews ? req.method === 'GET' ? 'reviews' : 'reviewFact' : listingEvidence?'listEvidence':'registerEvidence';
        if (typeof profileRepository?.[operation] !== 'function') throw new WorkflowError('DB_UNAVAILABLE');
        if (req.method === 'GET') {
          const input = { principal: value };
          if(listingEvidence)input.afterId=params.get('afterId');
          if (documentRoute) { input.evidenceId = parseId(documentRoute[1]); if (!input.evidenceId) throw new WorkflowError('VALIDATION_ERROR'); }
          send(res, 200, await profileRepository[operation](input), requestId); return true;
        }
        const sessionId = await session(req, value), token = req.headers['x-csrf-token'];
        if (!req.headers.origin || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || !equal(token, csrf(sessionId, value))) throw new WorkflowError('FORBIDDEN');
        const parsed = await readJson(req); if (parsed.error) throw new WorkflowError(parsed.error);
        send(res, 200, await profileRepository[operation]({ principal: value, command: parsed.value }), requestId); return true;
      }
      if (pathname === '/api/v1/company-profile') {
        if (!['GET', 'POST'].includes(req.method)) { res.setHeader('allow', 'GET, POST'); send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, requestId); return true; }
        query(req, []); const value = await principal(req);
        if (!profileRepository) throw new WorkflowError('DB_UNAVAILABLE');
        if (req.method === 'GET') { send(res, 200, await profileRepository.get({ principal: value }), requestId); return true; }
        const sessionId = await session(req, value), token = req.headers['x-csrf-token'];
        if (!req.headers.origin || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || !equal(token, csrf(sessionId, value))) throw new WorkflowError('FORBIDDEN');
        const parsed = await readJson(req); if (parsed.error) throw new WorkflowError(parsed.error);
        send(res, 200, await profileRepository.save({ principal: value, command: parsed.value }), requestId); return true;
      }
      if (pathname === "/api/v1/tenders") {
        if (typeof readRepository.search === "function") { if (method("GET")) await search(req, res, requestId); return true; }
        if (!method("GET")) return true; const params = query(req, ["cursor", "limit", "favorite"]); const value = await principal(req);
        const rawFavorite = params.get("favorite"); const favorite = rawFavorite === null ? null : rawFavorite === "true" ? true : rawFavorite === "false" ? false : (() => { throw new WorkflowError("VALIDATION_ERROR"); })();
        const rawLimit = params.get("limit") ?? "50"; if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) throw new WorkflowError("VALIDATION_ERROR");
        const afterId = params.has("cursor") ? decodeCursor(params.get("cursor"), value, favorite) : null;
        const result = await readRepository.list({ principal: value, afterId, limit: Number(rawLimit), favorite });
        send(res, 200, { items: result.items, nextCursor: result.nextId === null ? null : cursor(value, result.nextId, favorite), appliedFilters: { favorite, limit: Number(rawLimit) }, asOf: result.asOf, sourceHealth: { status: "UNKNOWN" } }, requestId); return true;
      }
      if (pathname === "/api/v1/dashboard") {
        if (!method("GET")) return true;
        if (typeof readRepository.search !== "function") throw new WorkflowError("DB_UNAVAILABLE");
        await search(req, res, requestId, true); return true;
      }
      const contractLink=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/contract-link$/);
      if(contractLink){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        const params=query(req,req.method==='GET'?['contractId','beforeVersion']:[]),value=await principal(req),target={principal:value,tenderId:parseId(contractLink[1])};
        validateContractLinkTarget(target);if(!contractLinkRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){
          if(params.has('contractId')){target.contractId=params.get('contractId');validateContractLinkTarget(target);}
          if(params.has('beforeVersion')){const v=params.get('beforeVersion');if(!/^[1-9][0-9]{0,9}$/.test(v)||Number(v)>2147483647)throw new WorkflowError('VALIDATION_ERROR');target.beforeVersion=Number(v);}
          send(res,200,await contractLinkRepository.get(target),requestId);return true;
        }
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await contractLinkRepository.execute({...target,command:validateContractLinkCommand(parsed.value)}),requestId);return true;
      }
      const submissionScope = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/submission-scope$/);
      if (submissionScope) {
        if (!['GET','POST'].includes(req.method)) { res.setHeader('allow','GET, POST'); send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId); return true; }
        query(req,[]);
        const value=await principal(req),target=validateSubmissionScopeTarget({principal:value,tenderId:parseId(submissionScope[1])});
        if(!submissionScopeRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){send(res,200,await submissionScopeRepository.get(target),requestId);return true;}
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await submissionScopeRepository.execute({...target,command:validateSubmissionScopeCommand(parsed.value)}),requestId);return true;
      }
      const conditions = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/conditions$/);
      if (conditions) {
        if (!['GET', 'POST'].includes(req.method)) { res.setHeader('allow', 'GET, POST'); send(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, requestId); return true; }
        query(req, []);
        const value = await principal(req);
        const target = validateTenderConditionsTarget({ principal: value, tenderId: parseId(conditions[1]) });
        if (!conditionsRepository) throw new WorkflowError('DB_UNAVAILABLE');
        if (req.method === 'GET') { send(res, 200, await conditionsRepository.get(target), requestId); return true; }
        const sessionId = await session(req, value), token = req.headers['x-csrf-token'];
        if (!req.headers.origin || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || !equal(token, csrf(sessionId, value))) throw new WorkflowError('FORBIDDEN');
        const parsed = await readJson(req); if (parsed.error) throw new WorkflowError(parsed.error);
        const command = validateTenderConditionsCommand(parsed.value);
        // Recorded history is deliberately not wrapped as current requirements.
        send(res, 200, await conditionsRepository.execute({ ...target, command }), requestId); return true;
      }
      const detail = pathname.match(/^\/api\/v1\/tenders\/([^/]+)$/);
      if (detail) {
        if (!method("GET")) return true; query(req, []); const tenderId = parseId(detail[1]); if (!tenderId) throw new WorkflowError("VALIDATION_ERROR"); const result = await readRepository.get({ principal: await principal(req), tenderId });
        // GET advertises new work, while POST routing must retain historical
        // exact retries even during a temporary missing-key configuration.
        const tender={...result.tender,allowedActions:result.tender.allowedActions.filter(type=>enabledCommands.has(type)&&(type!=='CONFIRM_WIN'||workflowRepository?.capabilities?.verifiedOutcomeKeyReady===true))};
        send(res, 200, { tender, asOf: result.asOf, sourceHealth: { status: "UNKNOWN" } }, requestId); return true;
      }
      const assignees = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/assignees$/);
      if (assignees) {
        if (!method('GET')) return true;
        const params=query(req,['afterId','limit']), afterId=params.get('afterId'), rawLimit=params.get('limit')??'100', tenderId=parseId(assignees[1]);
        if(!tenderId||(afterId!==null&&!UUID.test(afterId))||!/^\d+$/.test(rawLimit)||Number(rawLimit)<1||Number(rawLimit)>100)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);
        if(typeof workflowRepository.assignees!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await workflowRepository.assignees({principal:value,tenderId,afterId,limit:Number(rawLimit)}),requestId);return true;
      }
      const generatedReview=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/generated-jobs(?:\/([^/]+))?$/);
      if(generatedReview){
        if(!method('GET'))return true;
        const detail=generatedReview[2]!==undefined,params=query(req,detail?[]:['afterRequestId','limit']),tenderId=parseId(generatedReview[1]),jobRequestId=detail?parseId(generatedReview[2]):null,afterRequestId=params.get('afterRequestId'),limit=params.get('limit')??'20';
        if(!/^[a-f0-9]{64}$/.test(tenderId??'')||detail&&!UUID.test(jobRequestId??'')||afterRequestId!==null&&!UUID.test(afterRequestId)||! /^(?:[1-9]|[1-4][0-9]|50)$/.test(limit))throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);await session(req,value);if(!generativeReviewService)throw new WorkflowError('DB_UNAVAILABLE');
        const result=await generativeReviewService[detail?'get':'list']({principal:value,tenderId,...(detail?{jobRequestId}:{afterRequestId,limit:Number(limit)})});
        const after=await principal(req);if(after.organizationId!==value.organizationId||after.actorId!==value.actorId)throw new WorkflowError('UNAUTHORIZED');await session(req,value);
        const current=await generativeReviewService.checkAccess({principal:value,tenderId});
        if(current.sourceRevision!==result.sourceRevision||current.payloadHash!==result.payloadHash)throw new WorkflowError('STALE_SOURCE');
        // Session is checked again after the final role/source read; private
        // drafts must not be released when logout happened during that read.
        const final=await principal(req);if(final.organizationId!==value.organizationId||final.actorId!==value.actorId)throw new WorkflowError('UNAUTHORIZED');await session(req,value);
        if(detail&&(!Number.isFinite(Date.parse(result.displayExpiresAt))||Date.parse(result.displayExpiresAt)<=Date.now()))throw new WorkflowError('STALE_SOURCE');
        send(res,200,result,requestId);return true;
      }
      const analysisPlan=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/analysis-plan$/);
      if(analysisPlan){
        if(!method('GET'))return true;
        const params=new URL(req.url,expectedOrigin).searchParams,documentIds=params.getAll('documentId'),tenderId=parseId(analysisPlan[1]);
        if([...params.keys()].some(k=>k!=='documentId')||documentIds.length<1||documentIds.length>11||new Set(documentIds).size!==documentIds.length||![tenderId,...documentIds].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)))throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);await session(req,value);
        if(!generativeBatchPlanService)throw new WorkflowError('DB_UNAVAILABLE');
        const summary=await generativeBatchPlanService.get({principal:value,tenderId,documentIds});
        const after=await principal(req);if(after.organizationId!==value.organizationId||after.actorId!==value.actorId)throw new WorkflowError('UNAUTHORIZED');await session(req,value);
        send(res,200,summary,requestId);return true;
      }
      const original=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/document-redaction-originals$/);
      if(original){
        if(!method('GET'))return true;
        const params=query(req,['documentId','scopeHash','version','spanOffset']),documentId=params.get('documentId'),tenderId=parseId(original[1]),scopeHash=params.get('scopeHash'),version=params.get('version'),offset=params.get('spanOffset')??'0';
        if(![tenderId,documentId,scopeHash].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))||! /^(0|[1-9][0-9]{0,9})$/.test(version??'')||Number(version)>2147483647||! /^(0|[1-9][0-9]{0,4})$/.test(offset)||Number(offset)>32767)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);await session(req,value);
        if(typeof documentRedactionService?.readOriginals!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await documentRedactionService.readOriginals({principal:value,tenderId,documentId,scopeHash,version:Number(version),spanOffset:Number(offset)}),requestId);return true;
      }
      const redaction=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/document-redactions$/);
      if(redaction){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        const params=query(req,req.method==='GET'?['documentId','sourceOffset','scopeHash','version']:['documentId']),documentId=params.get('documentId'),tenderId=parseId(redaction[1]);
        if(!/^[a-f0-9]{64}$/.test(tenderId??'')||!/^[a-f0-9]{64}$/.test(documentId??''))throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req),sessionId=await session(req,value),target={principal:value,tenderId,documentId};
        if(!documentRedactionService)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){
          const offset=params.get('sourceOffset')??'0',version=params.get('version'),scopeHash=params.get('scopeHash');
          if(!/^(0|[1-9][0-9]{0,4})$/.test(offset)||Number(offset)>32767||(version!==null&&(!/^(0|[1-9][0-9]{0,9})$/.test(version)||Number(version)>2147483647))||(scopeHash!==null&&!/^[a-f0-9]{64}$/.test(scopeHash))||(version===null)!==(scopeHash===null)||Number(offset)>0&&scopeHash===null)throw new WorkflowError('VALIDATION_ERROR');
          send(res,200,await documentRedactionService.get({...target,sourceOffset:Number(offset),version:version===null?null:Number(version),scopeHash}),requestId);return true;
        }
        const token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req,REDACTION_HTTP_MAX_BYTES);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await documentRedactionService.execute({...target,command:parsed.value}),requestId);return true;
      }
      const documentDecision=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/document-decisions$/);
      if(documentDecision){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        const params=query(req,['documentId']),documentId=params.get('documentId'),tenderId=parseId(documentDecision[1]);
        if(!tenderId||!documentId||!/^[a-f0-9]{64}$/.test(documentId))throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req),target={principal:value,tenderId,documentId};if(!documentDecisionRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){send(res,200,await documentDecisionRepository.get(target),requestId);return true;}
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,200,await documentDecisionRepository.execute({...target,command:parsed.value}),requestId);return true;
      }
      const documentReview=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/document-review$/);
      if(documentReview){
        if(!method('GET'))return true;
        const params=query(req,['documentId','offset']),tenderId=parseId(documentReview[1]),documentId=params.get('documentId'),offset=params.get('offset')??'0';
        if(!tenderId||(documentId!==null&&!/^[a-f0-9]{64}$/.test(documentId))||! /^(0|[1-9][0-9]{0,2})$/.test(offset)||Number(offset)>127||(documentId===null&&offset!=='0'))throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);if(typeof readRepository.documentReview!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await readRepository.documentReview({principal:value,tenderId,documentId,offset:Number(offset)}),requestId);return true;
      }
      const analysis=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/analysis$/);
      if(analysis){
        if(!method('GET'))return true;query(req,[]);const tenderId=parseId(analysis[1]);if(!tenderId)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);if(typeof readRepository.analysis!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await readRepository.analysis({principal:value,tenderId}),requestId);return true;
      }
      const opening=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/opening$/);
      if(opening){
        if(!method('GET'))return true;query(req,[]);const tenderId=parseId(opening[1]);
        if(!tenderId)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);if(typeof readRepository.opening!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await readRepository.opening({principal:value,tenderId}),requestId);return true;
      }
      const contracts=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/contracts$/);
      if(contracts){
        if(!method('GET'))return true;
        const params=query(req,['afterId','limit']),tenderId=parseId(contracts[1]),afterId=params.get('afterId'),rawLimit=params.get('limit')??'20';
        if(!tenderId||(afterId!==null&&!ID(afterId))||!/^\d+$/.test(rawLimit)||Number(rawLimit)<1||Number(rawLimit)>100)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);
        if(typeof readRepository.contracts!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await readRepository.contracts({principal:value,tenderId,afterId,limit:Number(rawLimit)}),requestId);return true;
      }
      const refresh=pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/outcome-refresh$/);
      if(refresh){
        if(!['GET','POST'].includes(req.method)){res.setHeader('allow','GET, POST');send(res,405,{error:{code:'METHOD_NOT_ALLOWED'}},requestId);return true;}
        query(req,[]);const value=await principal(req),tenderId=parseId(refresh[1]);if(!tenderId)throw new WorkflowError('VALIDATION_ERROR');
        if(!finalWinnerRefreshRepository)throw new WorkflowError('DB_UNAVAILABLE');
        if(req.method==='GET'){send(res,200,await finalWinnerRefreshRepository.get({principal:value,tenderId}),requestId);return true;}
        const sessionId=await session(req,value),token=req.headers['x-csrf-token'];
        if(!req.headers.origin||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!equal(token,csrf(sessionId,value)))throw new WorkflowError('FORBIDDEN');
        const parsed=await readJson(req);if(parsed.error)throw new WorkflowError(parsed.error);
        send(res,202,await finalWinnerRefreshRepository.enqueue({principal:value,tenderId,command:parsed.value}),requestId);return true;
      }
      const outcome = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/outcome-status$/);
      if(outcome){
        if(!method('GET'))return true;query(req,[]);const tenderId=parseId(outcome[1]);if(!tenderId)throw new WorkflowError('VALIDATION_ERROR');
        const value=await principal(req);if(typeof workflowRepository.outcomeStatus!=='function')throw new WorkflowError('DB_UNAVAILABLE');
        send(res,200,await workflowRepository.outcomeStatus({principal:value,tenderId}),requestId);return true;
      }
      const events = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/events$/);
      if (events) {
        if (!method('GET')) return true;
        const params = query(req, ['limit']), rawLimit = params.get('limit') ?? '100';
        const tenderId = parseId(events[1]);
        if (!tenderId || !/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) throw new WorkflowError('VALIDATION_ERROR');
        const value = await principal(req);
        if (typeof workflowRepository.events !== 'function') throw new WorkflowError('DB_UNAVAILABLE');
        const records = await workflowRepository.events({ principal: value, tenderId, limit: Number(rawLimit) });
        send(res, 200, { events: records.map(({ id, type, actorId, occurredAt }) => ({ id, type, actorId, occurredAt })) }, requestId); return true;
      }
      const command = pathname.match(/^\/api\/v1\/tenders\/([^/]+)\/commands$/);
      if (!command) { send(res, 404, { error: { code: "NOT_FOUND" } }, requestId); return true; }
      if (!method("POST")) return true; query(req, []); if (!req.headers.origin) { send(res, 403, { error: { code: "FORBIDDEN" } }, requestId); return true; }
      const value = await principal(req); const sessionId = await session(req, value); const token = req.headers["x-csrf-token"];
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token) || !equal(token, csrf(sessionId, value))) { send(res, 403, { error: { code: "FORBIDDEN" } }, requestId); return true; }
      const tenderId = parseId(command[1]); if (!tenderId) throw new WorkflowError("VALIDATION_ERROR"); const parsed = await readJson(req); if (parsed.error) throw new WorkflowError(parsed.error);
      const body = parsed.value;
      if (!own(body) || Object.keys(body).sort().join(",") !== "expectedVersion,payload,requestId,type" || !enabledCommands.has(body.type) || !own(body.payload) || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1 || body.expectedVersion > 2147483646 || !UUID.test(body.requestId)) throw new WorkflowError("VALIDATION_ERROR");
      // Keep transport-level favorite validation; other payloads are validated by the domain repository.
      if (body.type === 'SET_FAVORITE' && (Object.keys(body.payload).join(',') !== 'favorite' || typeof body.payload.favorite !== 'boolean')) throw new WorkflowError('VALIDATION_ERROR');
      // Source-linked outcomes are enabled only by the server's current trusted
      // collector consumer, never a caller-supplied verification flag.
      if (body.type === 'CONFIRM_LOSS' && workflowRepository?.capabilities?.verifiedOutcomes!==true && (Object.keys(body.payload).join(',') !== 'reason' || typeof body.payload.reason !== 'string')) throw new WorkflowError('VALIDATION_ERROR');
      send(res, 200, { workflow: await workflowRepository.execute({ principal: value, tenderId, command: body }) }, requestId); return true;
    } catch (error) { send(res, 503, { error: { code: code(error) } }, requestId); return true; }
  } };
}
