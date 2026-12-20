import crypto from "node:crypto";
import {supportsOpening} from './opening-contract.mjs';

const BUSINESS_TYPES = new Set(["goods", "service", "construction", "foreign"]);
const KINDS = new Set(["regions", "licenses", "opening"]);
const OPENING_FIELDS = ['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo','progrsDivCdNm'];
const PII = /(?:[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\+?82[- ]?(?:10|2|[3-6]\d|70)[- ]?\d{3,4}[- ]?\d{4}|0(?:10|2|[3-6]\d|70)[- ]?\d{3,4}[- ]?\d{4}))/;
const COMMON = ["bidNtceNo", "bidNtceOrd", "bsnsDivNm", "rgstDt", "lmtSno"];
const EXTRA = { regions: ["prtcptPsblRgnNm"], licenses: ["lmtGrpNo", "lcnsLmtNm", "permsnIndstrytyList", "indstrytyMfrcFldList"] };
const BUSINESS_NAMES = { 물품: "goods", 용역: "service", 공사: "construction", 외자: "foreign" };

export class SupplementError extends Error {
  constructor(code = "NORMALIZATION_FAILED") {
    const closed = new Set(["INVALID_INPUT", "KEY_MISSING", "NOT_FOUND", "STATE_INVALID", "SYNC_BUSY", "DB_UNAVAILABLE", "POLICY_MISSING", "POLICY_EXPIRED", "PAUSED", "DAILY_BUDGET_EXCEEDED", "REQUEST_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "NORMALIZATION_FAILED", "PAGINATION_INCONSISTENT", "STALE_REVISION", "RUN_INTERRUPTED"]);
    super(closed.has(code) ? code : "NORMALIZATION_FAILED"); this.code = this.message;
  }
}

const fail = () => { throw new SupplementError(); };
const plain = (value, maximum = 200) => {
  if (typeof value !== "string") fail();
  const text = value.trim();
  if (!text || text.length > maximum) fail();
  return text;
};
const digits = (value, maximum) => {
  const text = plain(value, maximum);
  if (!new RegExp(`^\\d{1,${maximum}}$`).test(text)) fail();
  return text;
};
const notice = (value) => {
  const text = plain(value, 40);
  if (!/^[A-Za-z0-9-]{1,40}$/.test(text)) fail();
  return text;
};
const order = (value, response = false) => {
  const text = plain(value, 3);
  if (!(response ? /^\d{3}$/ : /^\d{1,3}$/).test(text)) fail();
  return text.padStart(3, "0");
};
const kst = (value) => {
  const text = plain(value, 19);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!match) fail();
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) fail();
  return text;
};
const secretForms = (serviceKey) => {
  if (serviceKey == null) return [];
  const input = String(serviceKey).trim();
  let decoded = input;
  try { decoded = decodeURIComponent(input); } catch { fail(); }
  return [...new Set([input, decoded, encodeURIComponent(input), encodeURIComponent(decoded)])].filter(Boolean);
};
const safe = (value, forms, maximum = 4000) => {
  const text = plain(value, maximum);
  if (PII.test(text) || forms.some((form) => text.includes(form))) fail();
  return text;
};
const targetOf = (target) => {
  const keys = ["tenderId", "revisionId", "noticeNo", "noticeOrd", "businessType"];
  if (!target || typeof target !== "object" || Array.isArray(target) || Object.keys(target).length !== keys.length || keys.some((key) => !Object.hasOwn(target, key))) fail();
  const { tenderId, revisionId, noticeNo, noticeOrd, businessType } = target;
  if (typeof tenderId !== "string" || typeof revisionId !== "string" || typeof businessType !== "string" || !/^[a-f0-9]{64}$/.test(tenderId) || !/^[a-f0-9]{64}$/.test(revisionId) || !BUSINESS_TYPES.has(businessType)) fail();
  return { tenderId, revisionId, noticeNo: notice(noticeNo), noticeOrd: order(noticeOrd), businessType };
};
const openingTarget = target => {
  const keys=['tenderId','revisionId','noticeNo','noticeOrd','businessType'];
  if (!target || typeof target!=='object' || Array.isArray(target) || Object.keys(target).length!==keys.length || keys.some(k=>!Object.hasOwn(target,k)) || !supportsOpening(target.businessType) || typeof target.tenderId!=='string' || typeof target.revisionId!=='string' || !/^[a-f0-9]{64}$/.test(target.tenderId) || !/^[a-f0-9]{64}$/.test(target.revisionId)) fail();
  for (const k of ['noticeNo','noticeOrd']) if(typeof target[k]!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(target[k])) fail();
  return {...target};
};
function openingRows(target,items,serviceKey){
  const fixed=openingTarget(target), forms=secretForms(serviceKey), seen=new Set();
  if(!Array.isArray(items)||items.length>2000)fail();
  if(Object.values(fixed).some(v=>forms.some(f=>v.includes(f))))fail();
  return items.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))fail();
    const row={};
    for(const k of OPENING_FIELDS.slice(0,4)){
      const v=item[k];if(typeof v!=='string'||!/^[A-Za-z0-9-]{1,40}$/.test(v)||PII.test(v)||forms.some(f=>v.includes(f)))fail();row[k]=v;
    }
    if(row.bidNtceNo!==fixed.noticeNo)fail();
    // A notice lookup includes other orders. Preserve their exact identities;
    // never pad/coerce them or silently discard rows before full-page validation.
    row.progrsDivCdNm=['개찰완료','유찰','재입찰'].includes(item.progrsDivCdNm)?item.progrsDivCdNm:'UNKNOWN';
    const key=JSON.stringify(OPENING_FIELDS.slice(0,4).map(k=>row[k]));if(seen.has(key))fail();seen.add(key);return row;
  });
}
const fieldsFor = (kind) => {
  if (!KINDS.has(kind)) fail();
  if(kind==='opening')return OPENING_FIELDS;
  return [...COMMON, ...EXTRA[kind]];
};
const identity = (kind, row) => kind === 'opening' ? OPENING_FIELDS.slice(0,4).map(k=>row[k]) : kind === "regions" ? [row.bidNtceNo, row.bidNtceOrd, row.lmtSno] : [row.bidNtceNo, row.bidNtceOrd, row.lmtGrpNo, row.lmtSno];
const stable = (value) => Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;

export function normalizeSupplementRows({ kind, target, items, serviceKey } = {}) {
  if(kind==='opening')return openingRows(target,items,serviceKey);
  const fixed = targetOf(target); const fields = fieldsFor(kind); const forms = secretForms(serviceKey);
  if (!Array.isArray(items)) fail();
  if ([fixed.noticeNo, fixed.noticeOrd].some((value) => PII.test(value)) || Object.values(fixed).some((value) => forms.some((form) => String(value).includes(form)))) fail();
  const seen = new Set();
  return items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail();
    const row = {};
    for (const key of fields) {
      const value = item[key];
      if (key === "permsnIndstrytyList" || key === "indstrytyMfrcFldList") row[key] = value == null || (typeof value === "string" && !value.trim()) ? null : safe(value, forms);
      else if (key === "bidNtceNo") row[key] = notice(safe(value, forms));
      else if (key === "bidNtceOrd") row[key] = order(safe(value, forms), true);
      else if (key === "lmtSno" || key === "lmtGrpNo") row[key] = digits(safe(value, forms), 10);
      else if (key === "rgstDt") row[key] = kst(safe(value, forms));
      else row[key] = safe(value, forms, ["prtcptPsblRgnNm", "lcnsLmtNm"].includes(key) ? 200 : 4000);
    }
    if (row.bidNtceNo !== fixed.noticeNo || row.bidNtceOrd !== fixed.noticeOrd || BUSINESS_NAMES[row.bsnsDivNm] !== fixed.businessType) fail();
    const key = JSON.stringify(identity(kind, row));
    if (seen.has(key)) fail();
    seen.add(key);
    return row;
  });
}

export function buildSupplementSnapshot({ kind, target, items } = {}) {
  const fixed = kind==='opening'?openingTarget(target):targetOf(target); const normalized = normalizeSupplementRows({ kind, target: fixed, items });
  const allowed = new Set(fieldsFor(kind));
  for (let index = 0; index < normalized.length; index += 1) {
    const source = items[index];
    if (Object.keys(source).length !== allowed.size || Object.keys(source).some((key) => !allowed.has(key)) || JSON.stringify(stable(source)) !== JSON.stringify(stable(normalized[index]))) fail();
  }
  normalized.sort((left, right) => JSON.stringify(identity(kind, left)) < JSON.stringify(identity(kind, right)) ? -1 : JSON.stringify(identity(kind, left)) > JSON.stringify(identity(kind, right)) ? 1 : 0);
  const payload = { schemaVersion: 1, kind, ...fixed, items: normalized, quality: normalized.length ? kind==='opening'?'PUBLIC_RESULTS_PRESENT':"RESTRICTIONS_PRESENT" : "EMPTY_UNVERIFIED" };
  return { id: crypto.createHash("sha256").update(JSON.stringify(stable(payload))).digest("hex"), payload };
}
