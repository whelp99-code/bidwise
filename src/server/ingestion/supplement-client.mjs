import {portalServiceDenied} from './portal-denial.mjs';
import { SupplementError, normalizeSupplementRows } from "./supplement-normalize.mjs";

import {OPENING_OPERATIONS} from './opening-contract.mjs';

const BASE = "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/";
const OPERATIONS = Object.freeze({ regions: "getBidPblancListInfoPrtcptPsblRgn", licenses: "getBidPblancListInfoLicenseLimit", opening: 'getOpengResultListInfoServc' });
const CODES = new Set(["INVALID_INPUT", "KEY_MISSING", "NOT_FOUND", "STATE_INVALID", "SYNC_BUSY", "DB_UNAVAILABLE", "POLICY_MISSING", "POLICY_EXPIRED", "PAUSED", "DAILY_BUDGET_EXCEEDED", "REQUEST_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "NORMALIZATION_FAILED", "PAGINATION_INCONSISTENT", "STALE_REVISION", "RUN_INTERRUPTED"]);
const fail = (code = "MALFORMED_RESPONSE",serviceDenied=false) => { const e=new SupplementError(CODES.has(code) ? code : "MALFORMED_RESPONSE"); if(serviceDenied)e.serviceDenied=true; throw e; };
const closed = (error, fallback = "NETWORK_ERROR") => {const e=new SupplementError(CODES.has(error?.code) ? error.code : fallback);if(error?.serviceDenied===true)e.serviceDenied=true;return e;};
const key = (value) => {
  if (value != null && typeof value !== "string") fail("INVALID_INPUT");
  const text = (value ?? "").trim();
  if (!text || /^(?:KEY_MISSING|REPLACE_ME|CHANGE_ME)$/i.test(text)) fail("KEY_MISSING");
  try { return decodeURIComponent(text); } catch { fail("INVALID_INPUT"); }
};
const target = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID_INPUT");
  return value;
};
const request = (kind, value, serviceKey, pageNo, rows) => {
  if (!Object.hasOwn(OPERATIONS, kind) || !Number.isInteger(pageNo) || pageNo < 1 || !Number.isInteger(rows) || rows < 1 || rows > 100) fail("INVALID_INPUT");
  const url = new URL(kind==='opening'?OPENING_OPERATIONS[value.businessType]:OPERATIONS[kind], kind==='opening'?'https://apis.data.go.kr/1230000/as/ScsbidInfoService/':BASE); const noticeOrd = String(value.noticeOrd ?? "").trim();
  for (const [name, item] of Object.entries({ inqryDiv: kind==='opening'?'4':"2", bidNtceNo: value.noticeNo, ...(kind==='opening'?{}:{bidNtceOrd:noticeOrd.padStart(3,"0")}), type: "json", pageNo, numOfRows: rows, serviceKey })) url.searchParams.set(name, String(item));
  return url;
};
const itemsOf = (body) => {
  const items = body?.items;
  if (Array.isArray(items)) return items;
  if (Array.isArray(items?.item)) return items.item;
  if (items?.item && typeof items.item === "object" && !Array.isArray(items.item)) return [items.item];
  if (items == null || items === "" || items?.item === "") return [];
  return null;
};
const counter = (value) => {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
};
const timeoutError = () => new SupplementError("TIMEOUT");
async function bytes(response, deadline) {
  if (!response.body) fail("MALFORMED_RESPONSE");
  const reader = response.body.getReader(); const chunks = []; let size = 0;
  try {
    while (true) {
      const step = await Promise.race([reader.read(), deadline]);
      if (step.done) break;
      size += step.value.byteLength;
      if (size > 1024 * 1024) fail("MALFORMED_RESPONSE");
      chunks.push(step.value);
    }
  } finally {
    // Cleanup must not extend the deadline; this sink intentionally absorbs cancellation failure.
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* synchronous cleanup failure is intentionally ignored */ }
    try { reader.releaseLock(); } catch { /* a pending read can make release fail after cancellation */ }
  }
  const output = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

export async function fetchSupplementPage({ kind, target: rawTarget, serviceKey, pageNo = 1, rows = 100, budget, beforeRequest, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  try {
    const fixed = target(rawTarget); const decodedKey = key(serviceKey);
    try { normalizeSupplementRows({ kind, target: fixed, items: [], serviceKey: decodedKey }); } catch { fail("INVALID_INPUT"); }
    const url = request(kind, fixed, decodedKey, pageNo, rows);
    if (!budget || !Number.isInteger(budget.limit) || budget.limit < 1 || budget.limit > 20 || !Number.isInteger(budget.used) || budget.used < 0 || budget.used > budget.limit || typeof budget.consume !== "function" || typeof beforeRequest !== "function" || typeof fetchImpl !== "function" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20_000) fail("INVALID_INPUT");
    try { budget.consume(); } catch (error) { throw closed(error, "REQUEST_BUDGET_EXCEEDED"); }
    try { await beforeRequest(); } catch (error) { throw closed(error, "DB_UNAVAILABLE"); }
    const controller = new AbortController(); let expired = false; let rejectDeadline;
    const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
    const timer = setTimeout(() => { expired = true; controller.abort(); rejectDeadline(timeoutError()); }, timeoutMs);
    let pending;
    try {
      pending = Promise.resolve(fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal, headers: { accept: "application/json" } }));
      // A late response is discarded without awaiting its cleanup, preserving the absolute deadline.
      pending.then((response) => { if (expired) response?.body?.cancel?.().catch(() => {}); }, () => {});
      const response = await Promise.race([pending, deadline]);
      if (!response?.ok) fail("HTTP_ERROR",portalServiceDenied({status:response?.status}));
      const text = new TextDecoder().decode(await bytes(response, deadline));
      let payload; try { payload = JSON.parse(text); } catch { fail(); }
      const envelope = payload?.response ?? payload;
      if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || !envelope.header || typeof envelope.header !== "object" || Array.isArray(envelope.header) || !Object.hasOwn(envelope.header, "resultCode")) fail("MALFORMED_RESPONSE");
      const resultCode = envelope.header.resultCode;
      if (!(typeof resultCode === "number" && resultCode === 0) && !(typeof resultCode === "string" && ["0", "00", "0000"].includes(resultCode))) {
        if (typeof resultCode !== "string" && typeof resultCode !== "number") fail("MALFORMED_RESPONSE");
        fail("PORTAL_ERROR",portalServiceDenied({resultCode}));
      }
      const body = envelope.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) fail("MALFORMED_RESPONSE");
      const source = itemsOf(body); const totalCount = counter(body.totalCount); const actualPage = counter(body.pageNo); const actualRows = counter(body.numOfRows);
      if (!Array.isArray(source) || totalCount == null || actualPage !== pageNo || actualRows !== rows || source.length > rows || totalCount < source.length || (pageNo === 1 && totalCount > 0 && !source.length)) fail();
      return { items: normalizeSupplementRows({ kind, target: fixed, items: source, serviceKey }), totalCount, pageNo, rows };
    } finally { clearTimeout(timer); controller.abort(); }
  } catch (error) { throw closed(error, "NETWORK_ERROR"); }
}
