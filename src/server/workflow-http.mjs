import { WorkflowError } from "../domain/workflow.mjs";

const ERRORS = Object.freeze({
  VALIDATION_ERROR: [400, "요청 형식을 확인해 주세요."],
  NOT_FOUND: [404, "요청한 항목을 찾을 수 없습니다."],
  FORBIDDEN: [403, "이 작업을 수행할 권한이 없습니다."],
  STALE_VERSION: [409, "변경된 내용을 다시 조회해 주세요."],
  INVALID_TRANSITION: [409, "현재 상태에서는 수행할 수 없습니다."],
  ELIGIBILITY_FAILED: [409, "참여 자격 조건을 충족하지 않습니다."],
  UNKNOWN_ACK_REQUIRED: [409, "미확인 자격에 대한 확인이 필요합니다."],
  CHECKLIST_INCOMPLETE: [409, "필수 항목 완료 또는 면제 사유가 필요합니다."],
  LINK_UNCERTAIN: [409, "원천 자료의 연결을 확인할 수 없습니다."],
  STALE_SOURCE: [409, "최신 원천 자료를 다시 확인해 주세요."],
  IDEMPOTENCY_CONFLICT: [409, "요청 키가 다른 내용에 사용되었습니다."],
  STATE_INVALID: [503, "저장된 업무 정보를 확인할 수 없습니다."],
  DB_UNAVAILABLE: [503, "업무 저장소를 사용할 수 없습니다."],
  INVITATIONS_NOT_CONFIGURED: [503, "초대 준비 설정이 구성되지 않았습니다. 관리자에게 확인해 주세요."],
  EVIDENCE_UNAVAILABLE: [503, "근거 정보를 사용할 수 없습니다."],
  AUTH_NOT_CONFIGURED: [503, "인증 연결이 구성되지 않았습니다."],
  UNAUTHORIZED: [401, "인증이 필요합니다."],
  AUTH_UNAVAILABLE: [503, "인증 정보를 확인할 수 없습니다."],
  METHOD_NOT_ALLOWED: [405, "허용되지 않은 요청 방식입니다."],
  PAYLOAD_TOO_LARGE: [413, "요청 본문의 크기가 너무 큽니다."],
  UNSUPPORTED_MEDIA_TYPE: [415, "JSON 형식으로 요청해 주세요."],
  LAST_ADMIN: [409, "MFA와 로그인 자격이 설정된 활성 관리자를 최소 한 명 유지해야 합니다."],
  INVITATION_CONFLICT: [409, "이미 계정이나 유효한 초대가 있습니다. 기존 항목을 확인하세요."],
  INVITATION_LIMIT: [409, "만료되지 않은 미취소 초대가 100개입니다. 불필요한 초대를 취소하세요."],
  INVITATION_INVALID: [409, "사용할 수 없는 초대입니다."],
});
const DOMAIN_CODES = new Set(Object.keys(ERRORS).slice(0, 15));
const MAX_BODY_BYTES = 64 * 1024;

export function sendWorkflowResponse(res, status, body, { requestId, metadata = {}, authMode, workflowBackend }) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (Object.hasOwn(body, "error") && (!body.error || typeof body.error !== "object" || Array.isArray(body.error)))) {
    throw new TypeError("Workflow response body must be an object with a structured error.");
  }
  const allowedMetadata = {};
  for (const key of ["dataMode", "provenance", "authMode", "workflowBackend"]) {
    if (Object.hasOwn(metadata, key)) allowedMetadata[key] = metadata[key];
  }
  const output = { ...body, ...allowedMetadata, authMode, workflowBackend, requestId };
  if (Object.hasOwn(body, "error")) {
    const code = Object.hasOwn(ERRORS, body.error.code) ? body.error.code : "DB_UNAVAILABLE";
    status = ERRORS[code][0];
    output.error = { code, message: ERRORS[code][1], requestId, details: {} };
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  });
  res.end(JSON.stringify(output));
}

class HttpError extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function readCommand(req) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?\s*$/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError("UNSUPPORTED_MEDIA_TYPE");
  }
  const chunks = [];
  let bytes = 0;
  try {
    // Keep the socket available for a structured 413 while draining the body.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) throw new HttpError("PAYLOAD_TOO_LARGE");
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    req.resume();
    if (error instanceof HttpError) throw error;
    throw new HttpError("VALIDATION_ERROR");
  }
}

export function createWorkflowHttpHandler({ workflowRepository, resolvePrincipal } = {}) {
  if (!workflowRepository || !["get", "execute", "events"].every((key) => typeof workflowRepository[key] === "function")) {
    throw new TypeError("Workflow repository must provide get, execute and events.");
  }
  if (resolvePrincipal !== undefined && typeof resolvePrincipal !== "function") {
    throw new TypeError("Workflow principal resolver must be a function.");
  }
  return async function handle(req, res, { pathname, requestId, metadata }) {
    if (!pathname.startsWith("/api/v1/")) return false;
    const options = { requestId, metadata, authMode: "VERIFIED_PRINCIPAL_ADAPTER", workflowBackend: "POSTGRESQL" };
    const sendError = (code) => sendWorkflowResponse(res, ERRORS[code][0], { error: { code } }, options);
    const route = pathname.match(/^\/api\/v1\/tenders\/([^/]*)\/(workflow|events|commands)$/);
    if (!route) { sendError("NOT_FOUND"); return true; }
    const method = route[2] === "commands" ? "POST" : "GET";
    if (req.method !== method) {
      res.setHeader("allow", method);
      sendError("METHOD_NOT_ALLOWED");
      return true;
    }
    if (!resolvePrincipal) { sendError("AUTH_NOT_CONFIGURED"); return true; }
    let principal;
    try { principal = await resolvePrincipal(req); }
    catch { sendError("AUTH_UNAVAILABLE"); return true; }
    if (principal === null) { sendError("UNAUTHORIZED"); return true; }
    try {
      let tenderId;
      try { tenderId = decodeURIComponent(route[1]); }
      catch { throw new HttpError("VALIDATION_ERROR"); }
      if (!tenderId || tenderId.length > 200) throw new HttpError("VALIDATION_ERROR");
      const query = new URL(req.url, "http://localhost").searchParams;
      if ([...query.keys()].some((key) => route[2] !== "events" || key !== "limit") ||
          query.getAll("limit").length > 1) throw new HttpError("VALIDATION_ERROR");
      let body;
      if (route[2] === "events") {
        const rawLimit = query.get("limit") ?? "100";
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) throw new HttpError("VALIDATION_ERROR");
        body = { events: await workflowRepository.events({ principal, tenderId, limit: Number(rawLimit) }) };
      } else if (route[2] === "commands") {
        const command = await readCommand(req);
        body = { workflow: await workflowRepository.execute({ principal, tenderId, command }) };
      } else {
        body = { workflow: await workflowRepository.get({ principal, tenderId }) };
      }
      sendWorkflowResponse(res, 200, body, options);
    } catch (error) {
      const code = error instanceof HttpError || (error instanceof WorkflowError && DOMAIN_CODES.has(error.code))
        ? error.code : "DB_UNAVAILABLE";
      sendError(code);
    }
    return true;
  };
}
