import crypto from "node:crypto";
import { contractNoticeReference } from './contract-reference.mjs';
import {AWARD_CONTRACTS} from './award-contract.mjs';
import {CONTRACT_CONTRACTS,contractAmounts,contractIdentity} from './contract-contract.mjs';
const OPERATIONS = Object.freeze({
  "tender-service": { service: "tender", businessType: "service" },
  "tender-goods": { service: "tender", businessType: "goods" },
  "tender-construction": { service: "tender", businessType: "construction" },
  "award-service": { service: "award", businessType: "service" },
  "contract-service": { service: "contract", businessType: "service" },
  "tender-foreign": { service: "tender", businessType: "foreign" },
  ...Object.fromEntries(Object.values(AWARD_CONTRACTS).map(({operationId,service,businessType})=>[operationId,{service,businessType}])),
  ...Object.fromEntries(Object.values(CONTRACT_CONTRACTS).map(({operationId,service,businessType})=>[operationId,{service,businessType}])),
});
const fields = new Set("bidNtceNo,bidNtceOrd,bidNtceNm,ntceInsttCd,ntceInsttNm,dminsttCd,dminsttNm,bidNtceDt,rgstDt,chgDt,bidClseDt,opengDt,presmptPrce,bdgtAmt,asignBdgtAmt,bidNtceDtlUrl,bidNtceUrl,ntceKindNm,cntrctCnclsMthdNm,sucsfbidMthdNm,untyCntrctNo,dcsnCntrctNo,cntrctNm,cntrctInsttNm,totCntrctAmt,thtmCntrctAmt,cntrctAmt,cntrctCnclsDate,cntrctDate,sucsfbidAmt,bidprcAmt,sucsfbidRate,bidprcrt,opengRank,bidClsfcNo,rbidNo,ntceNo,cntrctInfoUrl,cntrctDtlInfoUrl,rlOpengDt,fnlSucsfDate".split(","));
const stable = (v) => v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
for(const field of ['cnstwkNm','totCntrctAmtCrncy','thtmCntrctAmtCrncy'])fields.add(field);
const hash = (v) => crypto.createHash("sha256").update(JSON.stringify(stable(v))).digest("hex");
const badPII = /(?:[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\+?82[- ]?(?:10|[2-6]\d)[- ]?\d{3,4}[- ]?\d{4}|0(?:10|[2-6]\d)[- ]?\d{3,4}[- ]?\d{4}))/;
const privateIdentifier = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|^(?:\+?82[- ]?(?:10|[2-6]\d)[- ]?\d{3,4}[- ]?\d{4}|0(?:10|[2-6]\d)[- ]?\d{3,4}[- ]?\d{4})$/;
const identifierFields = new Set(['ntceNo','bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo','untyCntrctNo','dcsnCntrctNo','ntceInsttCd','dminsttCd']);
const redact = (value, key) => {
  let safe = String(value);
  if (!key) return safe;
  const forms = new Set([String(key)]);
  try {
    forms.add(decodeURIComponent(String(key)));
    forms.add(encodeURIComponent(decodeURIComponent(String(key))));
  } catch {
    forms.add(encodeURIComponent(String(key)));
  }
  for (const form of forms) if (form) safe = safe.split(form).join("REDACTED");
  return safe;
};
const safeUrl = (value, key) => {
  try {
    const url = new URL(redact(value, key));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    for (const name of [...url.searchParams.keys()]) {
      const decodedName = decodeURIComponent(name);
      const decodedValue = decodeURIComponent(url.searchParams.get(name) ?? "");
      if (/service|key|token|secret|auth/i.test(decodedName)) {
        url.searchParams.delete(name);
        continue;
      }
      if (badPII.test(decodedName) || badPII.test(decodedValue)) return null;
    }
    const decodedPath = decodeURIComponent(url.pathname);
    const decodedFragment = decodeURIComponent(url.hash);
    if (badPII.test(decodedPath) || badPII.test(decodedFragment)) return null;
    return url.toString();
  } catch { return null; }
};
const date = (value) => {
  const compact = String(value ?? "").trim().match(/^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2}))?$/);
  const observed = String(value ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!compact && !observed) return null;
  const parts = compact ?? observed;
  const year = +parts[1]; const month = +parts[2]; const day = +parts[3];
  const hour = +(parts[4] ?? 0); const minute = +(parts[5] ?? 0); const second = +(observed?.[6] ?? 0);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  return new Date(Date.UTC(year, month - 1, day, hour - 9, minute, second)).toISOString();
};
const amount = (...values) => { for (const v of values) if (String(v ?? "").trim() !== "" && Number.isFinite(Number(String(v).replaceAll(",", "")))) return Number(String(v).replaceAll(",", "")); return null; };
const foreignAmount = (...values) => {
  for (const value of values) {
    const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
    if (!(/^(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/).test(text)) continue;
    const plain = text.replaceAll(",", ""); const [integer, fraction = ""] = plain.split(".");
    if (fraction.length > 2) continue;
    const normalized = `${integer.replace(/^0+(?=\d)/, "") || "0"}.${fraction.padEnd(2, "0")}`;
    const number = Number(plain);
    if (Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER && number.toFixed(2) === normalized) return number;
  }
  return null;
};
export function sanitizeLiveItem(item, { serviceKey } = {}) {
  if (!item || typeof item !== "object" || Array.isArray(item) || !String(serviceKey ?? "")) {
    const error = new Error("NORMALIZATION_FAILED"); error.code = "NORMALIZATION_FAILED"; throw error;
  }
  // Identity fields are strings in the upstream contract. Redaction must not
  // turn numbers/booleans into plausible identifiers or erase conflicting types.
  for (const name of ['ntceNo','bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo','untyCntrctNo','dcsnCntrctNo']) if (item[name] != null && typeof item[name] !== 'string') {
    const error = new Error('NORMALIZATION_FAILED'); error.code = 'NORMALIZATION_FAILED'; throw error;
  }
  const raw = {};
  for (const key of fields) {
    const value = item[key];
    if (value == null || typeof value === "object") continue;
    let cleaned = redact(value, serviceKey);
    if(identifierFields.has(key)&&privateIdentifier.test(cleaned)){
      const error=new Error('NORMALIZATION_FAILED');error.code='NORMALIZATION_FAILED';throw error;
    }
    if (["bidNtceNm", "ntceInsttNm", "dminsttNm", "cntrctNm", "cnstwkNm", "cntrctInsttNm"].includes(key) && badPII.test(cleaned)) continue;
    if (/AmtCrncy$/.test(key) && !/^[A-Z]{3}$/.test(cleaned)) continue;
    if (/Url$/i.test(key)) {
      cleaned = safeUrl(cleaned, serviceKey);
      if (!cleaned) continue;
    }
    raw[key] = cleaned;
  }
  if ([raw.bidNtceNo, raw.untyCntrctNo, raw.dcsnCntrctNo].some((value) => String(value ?? "").includes("REDACTED"))) {
    const error = new Error("NORMALIZATION_FAILED"); error.code = "NORMALIZATION_FAILED"; throw error;
  }
  return raw;
}
export function normalizeLiveItem(raw, { operationId, fetchedAt }) {
  const endpoint = Object.hasOwn(OPERATIONS,operationId) ? OPERATIONS[operationId] : null;
  if (!endpoint || !raw || typeof raw !== "object") {
    const error = new Error("NORMALIZATION_FAILED"); error.code = "NORMALIZATION_FAILED"; throw error;
  }
  const kind = endpoint.service;
  const newContract=kind==='contract'&&endpoint.businessType!=='service';
  const newContractIdentity=newContract?contractIdentity(raw):null;
  const currentContractAmount=newContract?contractAmounts(raw,endpoint.businessType).current:null;
  const noticeNo = kind === 'contract' ? contractNoticeReference(raw).noticeNo : raw.bidNtceNo ? String(raw.bidNtceNo) : null;
  const noticeOrd = String(raw.bidNtceOrd ?? "").trim() || null;
  let naturalKey;
  if (kind === "contract") naturalKey = newContractIdentity?.value ?? String(raw.untyCntrctNo || raw.dcsnCntrctNo || "").trim();
  else if (kind === "award") naturalKey = noticeNo ? `${noticeNo}:${noticeOrd ?? "UNKNOWN"}:${String(raw.bidClsfcNo ?? "").trim() || "UNKNOWN"}:${String(raw.rbidNo ?? "").trim() || "UNKNOWN"}` : "";
  else naturalKey = noticeNo ?? "";
  if (!naturalKey) {
    const error = new Error("NORMALIZATION_FAILED"); error.code = "NORMALIZATION_FAILED"; throw error;
  }
  const sourceUrl = safeUrl(raw.bidNtceDtlUrl ?? raw.bidNtceUrl ?? raw.cntrctDtlInfoUrl ?? raw.cntrctInfoUrl, "");
  return {
    id: hash({ kind, businessType: endpoint.businessType, naturalKey }), kind, source: "DATA_GO_KR", operationId,
    businessType: endpoint.businessType, naturalKey, noticeNo, noticeOrd,
    revisionTime: date(raw.chgDt) ?? date(raw.rgstDt) ?? date(raw.bidNtceDt), payloadHash: hash(raw),
    sourceAsOf: date(raw.rgstDt) ?? date(raw.bidNtceDt), collectedAt: fetchedAt,
    title: newContract ? raw[CONTRACT_CONTRACTS[endpoint.businessType].titleField]??null : raw.bidNtceNm ?? raw.cntrctNm ?? null,
    agency: raw.ntceInsttNm ?? raw.dminsttNm ?? raw.cntrctInsttNm ?? null,
    // New award adapters accept only the documented final amount, never a
    // tender estimate fallback. Keep legacy service records reconstructible.
    amount: newContract ? currentContractAmount.currency==='KRW'?foreignAmount(currentContractAmount.value):null : kind === 'award' && endpoint.businessType !== 'service' ? foreignAmount(raw.sucsfbidAmt) : endpoint.businessType === "foreign" ? foreignAmount(raw.presmptPrce, raw.asignBdgtAmt) : amount(raw.presmptPrce, raw.bdgtAmt, raw.asignBdgtAmt, raw.sucsfbidAmt, raw.bidprcAmt, raw.totCntrctAmt, raw.thtmCntrctAmt, raw.cntrctAmt),
    publishedAt: date(raw.bidNtceDt), deadline: date(raw.bidClseDt), sourceUrl, eligibility: "UNKNOWN", raw,
  };
}
