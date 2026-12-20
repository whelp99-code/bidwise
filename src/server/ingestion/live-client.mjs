import { sanitizeLiveItem } from "./live-normalize.mjs";
import {AWARD_CONTRACTS} from './award-contract.mjs';
import {CONTRACT_CONTRACTS} from './contract-contract.mjs';

const CODES = new Set(["INVALID_INPUT", "KEY_MISSING", "OPERATION_NOT_ALLOWED", "REQUEST_BUDGET_EXCEEDED", "DAILY_BUDGET_EXCEEDED", "DB_UNAVAILABLE", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE"]);
CODES.add('PAUSED');
function fail(code) { const error = new Error(code); error.code = CODES.has(code) ? code : "MALFORMED_RESPONSE"; throw error; }
export const ENDPOINTS = Object.freeze({
  "tender-service": { service: "tender", businessType: "service", url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoServc" },
  "tender-goods": { service: "tender", businessType: "goods", url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoThng" },
  "tender-construction": { service: "tender", businessType: "construction", url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoCnstwk" },
  "award-service": { service: "award", businessType: "service", url: "https://apis.data.go.kr/1230000/as/ScsbidInfoService/getScsbidListSttusServc" },
  "contract-service": { service: "contract", businessType: "service", url: "https://apis.data.go.kr/1230000/ao/CntrctInfoService/getCntrctInfoListServc" },
  "tender-foreign": { service: "tender", businessType: "foreign", url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoFrgcpt" },
  ...Object.fromEntries(Object.values(AWARD_CONTRACTS).map(({operationId,service,businessType,url})=>[operationId,{service,businessType,url}])),
  ...Object.fromEntries(Object.values(CONTRACT_CONTRACTS).map(({operationId,service,businessType,url})=>[operationId,{service,businessType,url}])),
});
// Retain legacy order, append new work; schedulers rotate by last-attempt time.
export const LIVE_OPERATION_IDS=Object.freeze(Object.keys(ENDPOINTS));
export const CHANGE_DATE_OPERATIONS = Object.freeze(['tender-service','tender-goods','tender-construction']);
function validTime(value) {
  if (!/^\d{12}$/.test(String(value))) return false;
  const year = +value.slice(0, 4); const month = +value.slice(4, 6); const day = +value.slice(6, 8);
  const hour = +value.slice(8, 10); const minute = +value.slice(10);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour < 24 && minute < 60;
}
function validWindow(window) {
  if (!validTime(window?.start) || !validTime(window?.end) || window.start > window.end) return false;
  const start = Date.UTC(+window.start.slice(0, 4), +window.start.slice(4, 6) - 1, +window.start.slice(6, 8));
  const end = Date.UTC(+window.end.slice(0, 4), +window.end.slice(4, 6) - 1, +window.end.slice(6, 8));
  return end - start <= 31 * 86_400_000;
}
function validServiceKey(value) {
  const input = String(value ?? "").trim();
  if (!input || /^(?:KEY_MISSING|REPLACE_ME|CHANGE_ME)$/i.test(input) || /^YOUR(?:_|-|\s)/i.test(input)) fail("KEY_MISSING");
  try { decodeURIComponent(input); } catch { fail("INVALID_INPUT"); }
}
export function validateLiveRequest({ operationId, serviceKey, window, pageNo = 1, rows = 100, maxRequests = 20, dateBasis = "REGISTERED" }) {
  if (!Object.hasOwn(ENDPOINTS, operationId)) fail("OPERATION_NOT_ALLOWED");
  if (!["REGISTERED","CHANGED"].includes(dateBasis) || dateBasis === "CHANGED" && !CHANGE_DATE_OPERATIONS.includes(operationId)) fail("INVALID_INPUT");
  validServiceKey(serviceKey);
  if (!validWindow(window) || !Number.isInteger(pageNo) || pageNo < 1 || !Number.isInteger(rows) || rows < 1 || rows > 100 || !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 20) fail("INVALID_INPUT");
}
export function createRequestBudget(limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) fail("INVALID_INPUT");
  return { limit, used: 0, consume() { if (this.used >= this.limit) fail("REQUEST_BUDGET_EXCEEDED"); this.used += 1; } };
}
function responseItems(body) {
  const items = body?.items;
  if (Array.isArray(items)) return items;
  if (Array.isArray(items?.item)) return items.item;
  if (items?.item && typeof items.item === "object") return [items.item];
  if (items == null || items === "" || items?.item === "") return [];
  return null;
}
function retryable(error) {
  if (["TIMEOUT", "NETWORK_ERROR"].includes(error.code)) return true;
  if (error.code === "HTTP_ERROR") return error.status === 429 || error.status >= 500;
  const portalCode = String(error.portalCode).replace(/^0+(?=\d)/, "");
  return error.code === "PORTAL_ERROR" && ["1", "4", "23"].includes(portalCode);
}
function requestUrl(endpoint, serviceKey, window, pageNo, rows, dateBasis) {
  let key;
  try { key = decodeURIComponent(String(serviceKey).trim()); } catch { fail("INVALID_INPUT"); }
  const url = new URL(endpoint.url);
  for (const [name, value] of Object.entries({ serviceKey: key, type: "json", inqryDiv: dateBasis === "CHANGED" ? 3 : 1, inqryBgnDt: window.start, inqryEndDt: window.end, pageNo, numOfRows: rows })) url.searchParams.set(name, String(value));
  return url;
}
export async function fetchLivePage({ operationId, serviceKey, window, pageNo, rows, budget, dateBasis = "REGISTERED", fetchImpl = fetch, timeoutMs = 20_000, beforeRequest, retryDelayMs = 250, sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), random = Math.random }) {
  validateLiveRequest({ operationId, serviceKey, window, pageNo, rows, maxRequests: budget?.limit, dateBasis });
  const endpoint = ENDPOINTS[operationId];
  if (!budget?.consume || !Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 2000 || typeof sleep !== "function" || typeof random !== "function" || (beforeRequest != null && typeof beforeRequest !== "function")) fail("INVALID_INPUT");
  let lastError;
  for (let attempts = 1; attempts <= 3; attempts += 1) {
    budget.consume();
    try { await beforeRequest?.(); } catch (error) { fail(["DAILY_BUDGET_EXCEEDED","PAUSED"].includes(error?.code) ? error.code : "DB_UNAVAILABLE"); }
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(requestUrl(endpoint, serviceKey, window, pageNo, rows, dateBasis), { redirect: "error", signal: controller.signal, headers: { accept: "application/json" } });
      if (!response?.ok) {
        const error = new Error("HTTP_ERROR"); error.code = "HTTP_ERROR"; error.status = response?.status;
        throw error;
      }
      let payload; try { payload = await response.json(); } catch { fail("MALFORMED_RESPONSE"); }
      const envelope = payload?.response ?? payload;
      if (!envelope?.header || !Object.hasOwn(envelope.header, "resultCode")) fail("MALFORMED_RESPONSE");
      if (!["", "0", "00", "0000"].includes(String(envelope.header.resultCode))) {
        const error = new Error("PORTAL_ERROR"); error.code = "PORTAL_ERROR"; error.portalCode = String(envelope.header.resultCode);
        throw error;
      }
      const body = envelope.body; const items = responseItems(body); const totalCount = Number(body?.totalCount);
      const rawTotalCount = body?.totalCount;
      const validTotalCount = typeof rawTotalCount === "number" ? Number.isSafeInteger(rawTotalCount) : typeof rawTotalCount === "string" && /^\d+$/.test(rawTotalCount);
      if (!Array.isArray(items) || !validTotalCount || !Number.isSafeInteger(totalCount) || totalCount < 0 || Number(body?.pageNo) !== pageNo || Number(body?.numOfRows) !== rows) fail("MALFORMED_RESPONSE");
      let sanitized;
      try { sanitized = items.map((item) => sanitizeLiveItem(item, { serviceKey })); } catch { fail("MALFORMED_RESPONSE"); }
      return { operationId, service: endpoint.service, businessType: endpoint.businessType, pageNo, rows, totalCount, items: sanitized, fetchedAt: new Date().toISOString(), attempts };
    } catch (error) {
      lastError = error?.code ? error : Object.assign(new Error("NETWORK_ERROR"), { code: error?.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR" });
      if (!retryable(lastError) || attempts === 3) break;
      const boundedDelay = Math.min(2000, retryDelayMs * (2 ** (attempts - 1)));
      const sample = random();
      if (!Number.isFinite(sample) || sample < 0 || sample >= 1) fail("INVALID_INPUT");
      clearTimeout(timer);
      await sleep(Math.floor(sample * (boundedDelay + 1)));
    } finally { clearTimeout(timer); }
  }
  fail(lastError?.code);
}
