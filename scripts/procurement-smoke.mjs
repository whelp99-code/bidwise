import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { contractNoticeReference } from '../src/server/ingestion/contract-reference.mjs';
import { ENDPOINTS as LIVE_OPERATION_ENDPOINTS } from '../src/server/ingestion/live-client.mjs';

const KST = "Asia/Seoul";
const NORMAL_CODES = new Set(["", "0", "00", "0000"]);
const RETRYABLE_PORTAL_CODES = new Set(["01", "04", "05", "23"]);
const REGISTRY_IDS = Object.freeze({ tender: "15129394", award: "15129397", contract: "15129427" });
const SECRET_KEY_PATTERN = /(?:service[_-]?key|api[_-]?key|authorization|token|secret|password|credential)/i;

const LIST_ENDPOINTS = [
  {
    id: "tender-service",
    service: "tender",
    url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoServc",
  },
  {
    id: "tender-goods",
    service: "tender",
    url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoThng",
  },
  {
    id: "tender-construction",
    service: "tender",
    url: "https://apis.data.go.kr/1230000/ad/BidPublicInfoService/getBidPblancListInfoCnstwk",
  },
  {
    id: "award-service",
    service: "award",
    url: "https://apis.data.go.kr/1230000/as/ScsbidInfoService/getScsbidListSttusServc",
  },
  {
    id: "contract-service",
    service: "contract",
    url: "https://apis.data.go.kr/1230000/ao/CntrctInfoService/getCntrctInfoListServc",
  },
];

const OPENING_DETAIL_URL =
  "https://apis.data.go.kr/1230000/as/ScsbidInfoService/getOpengResultListInfoOpengCompt";

export const ENDPOINTS = Object.freeze([
  ...LIST_ENDPOINTS.map(({ id, service, url }) => Object.freeze({ id, service, registryId: REGISTRY_IDS[service], url })),
  Object.freeze({ id: "opening-detail", service: "award", registryId: REGISTRY_IDS.award, url: OPENING_DETAIL_URL }),
]);

export const ALL_OPERATION_ENDPOINTS = Object.freeze(
  Object.entries(LIVE_OPERATION_ENDPOINTS).map(([id, endpoint]) => Object.freeze({
    id,
    service: endpoint.service,
    registryId: REGISTRY_IDS[endpoint.service],
    url: endpoint.url,
  })),
);

const FIELD_GROUPS = {
  tender: [
    ["공고번호", "bidNtceNo"],
    ["공고차수", "bidNtceOrd"],
    ["공고명", "bidNtceNm"],
    ["공고기관", "ntceInsttNm"],
    ["수요기관", "dminsttNm"],
    ["입찰마감", "bidClseDt"],
    ["개찰일시", "opengDt"],
    ["금액", "presmptPrce", "bdgtAmt"],
    ["원문 URL", "bidNtceDtlUrl", "bidNtceUrl"],
  ],
  award: [
    ["공고번호", "bidNtceNo"],
    ["공고차수", "bidNtceOrd"],
    ["분류번호", "bidClsfcNo"],
    ["재입찰번호", "rbidNo"],
    ["낙찰/투찰업체", "bidwinnrNm", "prcbdrNm", "sucsfbidCorpNm"],
    ["사업자번호", "bidwinnrBizno", "prcbdrBizno", "sucsfbidCorpBizrno"],
    ["금액", "sucsfbidAmt", "bidprcAmt"],
    ["비율", "sucsfbidRate", "bidprcrt"],
  ],
  contract: [
    ["계약번호", "untyCntrctNo", "dcsnCntrctNo"],
    ["계약명", "cntrctNm", "cnstwkNm"],
    ["기관", "cntrctInsttNm", "dminsttNm"],
    ["계약금액", "totCntrctAmt", "thtmCntrctAmt", "cntrctAmt"],
    ["계약체결일자", "cntrctCnclsDate"],
    ["계약일자", "cntrctDate"],
    ["계약업체", "corpList"],
  ],
};

export class SmokeError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "SmokeError";
    this.code = String(options.code ?? "UNKNOWN");
    this.retryable = Boolean(options.retryable);
    this.attempts = options.attempts ?? 0;
    this.latencyMs = options.latencyMs ?? 0;
  }
}

export function normalizeServiceKey(value) {
  const key = String(value ?? "").trim();
  if (!/%[0-9a-f]{2}/i.test(key)) return key;
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

export function isMissingServiceKey(value) {
  const key = String(value ?? "").trim();
  return !key
    || /^(?:KEY_MISSING|REPLACE_ME|CHANGE_ME)$/i.test(key)
    || /^YOUR(?:_|-|\s).*/i.test(key)
    || /^<[^>]+>$/.test(key);
}

export function redactSecrets(value, secrets = []) {
  let safe = String(value ?? "")
    .replace(/([?&]serviceKey=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(DATA_GO_KR_SERVICE_KEY\s*=\s*)[^\s'\"&]+/g, "$1[REDACTED]");

  for (const secret of secrets.filter(Boolean)) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      safe = safe.split(form).join("[REDACTED]");
    }
  }
  return safe;
}

export function redactArtifact(value, secrets = []) {
  if (Array.isArray(value)) return value.map((entry) => redactArtifact(entry, secrets));
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : redactArtifact(entry, secrets),
    ]),
  );
}

export function assertArtifactRedacted(value, secrets = []) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets.filter(Boolean)) {
    const forms = new Set([String(secret), encodeURIComponent(String(secret)), normalizeServiceKey(secret)]);
    if ([...forms].some((form) => form && serialized.includes(form))) {
      throw new SmokeError("보안 값이 산출물에 남아 있어 저장을 거부했습니다.", { code: "SECRET_ARTIFACT_REJECTED" });
    }
  }
  return value;
}

function integerOption(name, value, min, max) {
  if (!/^\d+$/.test(String(value ?? ""))) {
    throw new SmokeError(`${name} 값은 정수여야 합니다.`, { code: "INVALID_ARGUMENT" });
  }
  const parsed = Number(value);
  if (parsed < min || parsed > max) {
    throw new SmokeError(`${name} 값은 ${min}~${max} 범위여야 합니다.`, {
      code: "INVALID_ARGUMENT",
    });
  }
  return parsed;
}

function timestampForPath(now) {
  return now.toISOString().replace(/[:.]/g, "-");
}

export function parseArgs(argv, now = new Date()) {
  const parsed = {
    days: 2,
    rows: 10,
    maxRequests: 20,
    output: path.join(".artifacts", "data-spike", timestampForPath(now)),
    allOperations: false,
    pages: 1,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--help") return { ...parsed, help: true };
    if (raw === "--all-operations") { parsed.allOperations = true; continue; }
    if (!raw.startsWith("--")) {
      throw new SmokeError(`알 수 없는 인자: ${raw}`, { code: "INVALID_ARGUMENT" });
    }
    const [flag, inline] = raw.split("=", 2);
    const value = inline ?? argv[++index];
    if (value === undefined || value.startsWith("--")) {
      throw new SmokeError(`${flag} 값을 입력해 주세요.`, { code: "INVALID_ARGUMENT" });
    }
    if (flag === "--days") parsed.days = integerOption(flag, value, 1, 30);
    else if (flag === "--rows") parsed.rows = integerOption(flag, value, 1, 100);
    else if (flag === "--max-requests") {
      parsed.maxRequests = integerOption(flag, value, 5, 100);
    } else if (flag === "--pages") {
      parsed.pages = integerOption(flag, value, 1, 10);
    } else if (flag === "--output") parsed.output = value;
    else throw new SmokeError(`알 수 없는 옵션: ${flag}`, { code: "INVALID_ARGUMENT" });
  }
  return parsed;
}

function kstParts(date) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: KST,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );
}

export function createDateWindow(days, now = new Date()) {
  const start = new Date(now.getTime() - (days - 1) * 86_400_000);
  const startParts = kstParts(start);
  const endParts = kstParts(now);
  const date = (parts) => `${parts.year}${parts.month}${parts.day}`;
  return {
    start: `${date(startParts)}0000`,
    end: `${date(endParts)}${endParts.hour}${endParts.minute}`,
  };
}

export function extractItems(body) {
  if (!body || body.items == null) return [];
  if (Array.isArray(body.items)) return body.items;
  const item = body.items.item;
  if (item == null || item === "") return [];
  return Array.isArray(item) ? item : [item];
}

export function inspectPortalPayload(payload) {
  const commonError = commonPortalError(payload);
  if (commonError) throw portalSmokeError(commonError);

  const envelope = payload?.response ?? payload ?? {};
  const header = envelope.header;
  if (!header || typeof header !== "object" || !Object.hasOwn(header, "resultCode")) {
    throw new SmokeError(
      "응답 형식이 올바르지 않습니다. header.resultCode가 없습니다.",
      { code: "MALFORMED_RESPONSE" },
    );
  }
  const body = envelope.body ?? null;
  const resultCode = String(header.resultCode ?? "").trim();
  const resultMsg = String(header.resultMsg ?? "").trim();

  if (!NORMAL_CODES.has(resultCode)) {
    throw new SmokeError(portalErrorMessage(resultCode, resultMsg), {
      code: resultCode || "PORTAL_ERROR",
      retryable: RETRYABLE_PORTAL_CODES.has(resultCode),
    });
  }
  return {
    header,
    body,
    resultCode,
    resultMsg,
    totalCount: Number(body?.totalCount ?? 0) || 0,
    items: extractItems(body),
  };
}

function commonPortalError(payload) {
  const messageHeader = payload?.OpenAPI_ServiceResponse?.cmmMsgHeader ?? payload?.cmmMsgHeader;
  if (!messageHeader || typeof messageHeader !== "object") return null;
  const code = String(messageHeader.returnReasonCode ?? "").trim();
  const message = String(messageHeader.returnAuthMsg ?? messageHeader.errMsg ?? "").trim();
  return code || message ? { code: code || "PORTAL_ERROR", message } : null;
}

function portalSmokeError({ code, message }) {
  return new SmokeError(portalErrorMessage(code, message), {
    code,
    retryable: RETRYABLE_PORTAL_CODES.has(code),
  });
}

function portalErrorMessage(code, message) {
  const guidance = {
    10: "요청 파라미터가 현재 서비스 계약과 일치하는지 확인해 주세요.",
    12: "현재 키에 연결된 서비스가 없거나 서비스 사용 승인이 필요합니다.",
    20: "이 API의 활용신청/승인 상태를 확인해 주세요.",
    22: "일일 호출 한도를 초과했습니다. 자정 이후 재시도하거나 한도를 증설해 주세요.",
    23: "초당 호출 한도를 초과했습니다. 잠시 후 재시도해 주세요.",
    29: "호출 IP가 차단되었습니다. 허용 IP 또는 차단 정책을 확인해 주세요.",
    30: "인증키가 올바른지와 활용신청 완료 여부를 확인해 주세요.",
    31: "서비스 이용기한이 만료되었습니다. 포털에서 갱신해 주세요.",
  }[Number(code)];
  return [`공공데이터포털 오류 ${code || "UNKNOWN"}`, message, guidance]
    .filter(Boolean)
    .join(": ");
}

function xmlError(text) {
  const read = (tag) => text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, "i"))?.[1]?.trim();
  const code = read("returnReasonCode") || read("resultCode");
  const message = read("returnAuthMsg") || read("errMsg") || read("resultMsg");
  return code || message ? { code: code || "PORTAL_ERROR", message } : null;
}

export function parsePayload(text) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    const parsed = xmlError(text);
    throw new SmokeError(
      parsed?.message
        ? portalErrorMessage(parsed.code, parsed.message)
        : "JSON 응답을 요청했지만 해석할 수 없는 응답을 받았습니다.",
      { code: parsed?.code ?? "NON_JSON_RESPONSE", cause },
    );
  }
}

function portalErrorFromText(text) {
  try {
    const payload = JSON.parse(text);
    const commonError = commonPortalError(payload);
    if (commonError) return portalSmokeError(commonError);
    const envelope = payload?.response ?? payload;
    const header = envelope?.header;
    if (header && Object.hasOwn(header, "resultCode")) {
      const code = String(header.resultCode ?? "").trim();
      if (!NORMAL_CODES.has(code)) return portalSmokeError({ code, message: header.resultMsg });
    }
  } catch (error) {
    if (error instanceof SmokeError) return error;
    const parsed = xmlError(text);
    if (parsed) return portalSmokeError(parsed);
  }
  return null;
}

export function buildUrl(baseUrl, serviceKey, params) {
  const url = new URL(baseUrl);
  url.searchParams.set("serviceKey", serviceKey);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function shouldRetry(error) {
  return error?.retryable || error?.name === "AbortError" || error instanceof TypeError;
}

async function fetchOnce(url, fetchImpl, timeoutMs, serviceKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    const text = await response.text();
    if (!response.ok) {
      const portalError = portalErrorFromText(text);
      if (portalError) {
        throw new SmokeError(redactSecrets(portalError.message, [serviceKey]), {
          code: portalError.code,
          retryable: portalError.retryable,
          cause: portalError,
        });
      }
      throw new SmokeError(`HTTP ${response.status} 응답`, {
        code: `HTTP_${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    const payload = parsePayload(text);
    try {
      return { payload, inspected: inspectPortalPayload(payload) };
    } catch (error) {
      if (error instanceof SmokeError) {
        throw new SmokeError(redactSecrets(error.message, [serviceKey]), {
          code: error.code,
          retryable: error.retryable,
          cause: error,
        });
      }
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function requestPortal({ url, budget, fetchImpl = fetch, timeoutMs = 20_000, serviceKey }) {
  const started = performance.now();
  let lastError;
  let attempts = 0;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    attempts = attempt;
    budget.consume();
    try {
      const result = await fetchOnce(url, fetchImpl, timeoutMs, serviceKey);
      return { ...result, attempts, latencyMs: Math.round(performance.now() - started) };
    } catch (error) {
      lastError = error;
      if (attempt === 3 || !shouldRetry(error)) break;
      await sleep(300 * 2 ** (attempt - 1));
    }
  }

  throw new SmokeError(lastError?.message ?? "요청에 실패했습니다.", {
    code: lastError?.code ?? "NETWORK_ERROR",
    attempts,
    latencyMs: Math.round(performance.now() - started),
    cause: lastError,
  });
}

class RequestBudget {
  constructor(limit) {
    this.limit = limit;
    this.used = 0;
  }

  consume() {
    if (this.used >= this.limit) {
      throw new SmokeError(`요청 예산 ${this.limit}회를 모두 사용했습니다.`, {
        code: "REQUEST_BUDGET_EXCEEDED",
      });
    }
    this.used += 1;
  }
}

function hasValue(value) {
  if (value === 0 || value === false) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return String(value ?? "").trim() !== "";
}

export function fieldCoverage(items, groups) {
  return groups.map(([label, ...fields]) => {
    const present = items.filter((item) => fields.some((field) => hasValue(item?.[field]))).length;
    return {
      label,
      fields,
      present,
      total: items.length,
      rate: items.length ? Number((present / items.length).toFixed(4)) : null,
    };
  });
}

export function duplicateCompositeKeys(items, fields) {
  const counts = new Map();
  for (const item of items) {
    const values = fields.map((field) => {
      if (Array.isArray(field)) {
        return String(field.map((name) => item?.[name]).find(hasValue) ?? "").trim();
      }
      return String(item?.[field] ?? "").trim();
    });
    if (values.every((value) => value === "")) continue;
    const key = values.join("|");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => ({ key, count }));
}

function sampleIds(items, fields) {
  return items.slice(0, 3).map((item) => {
    const values = fields.map((field) => item?.[field]).filter(hasValue);
    return values.join("/") || "(식별자 없음)";
  });
}

function endpointRecord(endpoint, result, rawFile) {
  return {
    id: endpoint.id,
    service: endpoint.service,
    registryId: endpoint.registryId ?? REGISTRY_IDS[endpoint.service],
    status: "PASS",
    attempts: result.attempts,
    latencyMs: result.latencyMs,
    resultCode: result.inspected.resultCode,
    resultMsg: result.inspected.resultMsg,
    totalCount: result.inspected.totalCount,
    returnedItems: result.inspected.items.length,
    sampleIds: sampleIds(result.inspected.items, ["bidNtceNo", "bidNtceOrd", "untyCntrctNo"]),
    rawFile,
  };
}

function failedRecord(endpoint, error, serviceKey) {
  return {
    id: endpoint.id,
    service: endpoint.service,
    registryId: endpoint.registryId ?? REGISTRY_IDS[endpoint.service],
    status: "FAIL",
    attempts: error.attempts ?? 0,
    latencyMs: error.latencyMs ?? 0,
    errorCode: error.code ?? "UNKNOWN",
    error: redactSecrets(error.message, [serviceKey]),
  };
}

async function saveJson(output, filename, value, secrets = []) {
  const safe = redactArtifact(value, secrets);
  assertArtifactRedacted(safe, secrets);
  await writeFile(path.join(output, filename), `${JSON.stringify(safe, null, 2)}\n`, "utf8");
}

export function qualityReport(data) {
  const tenders = data.filter((entry) => entry.endpoint.service === "tender").flatMap((entry) => entry.items);
  const awards = data.filter((entry) => entry.endpoint.service === "award" && entry.endpoint.id !== 'opening-detail').flatMap((entry) => entry.items);
  const openings = data.filter((entry) => entry.endpoint.id === 'opening-detail').flatMap((entry) => entry.items);
  const contracts = data.filter((entry) => entry.endpoint.service === "contract").flatMap((entry) => entry.items);
  const scopedDuplicates=(service,fields)=>data.filter(e=>e.endpoint.service===service&&e.endpoint.id!=='opening-detail').flatMap(e=>duplicateCompositeKeys(e.items,fields).map(d=>({...d,operationId:e.endpoint.id})));
  const operationQuality = Object.fromEntries(data.map((entry) => {
    const { id, service } = entry.endpoint;
    const fields = id === 'opening-detail'
      ? [['공고번호','bidNtceNo'],['공고차수','bidNtceOrd'],['분류번호','bidClsfcNo'],['재입찰번호','rbidNo'],['참여업체 식별','prcbdrBizno'],['순위','opengRank'],['투찰금액','bidprcAmt']]
      : FIELD_GROUPS[service];
    const duplicateFields = id === 'opening-detail'
      ? ['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo','prcbdrBizno']
      : service === 'tender' ? ['bidNtceNo','bidNtceOrd']
        : service === 'award' ? ['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo']
          : [['untyCntrctNo','dcsnCntrctNo']];
    return [id, { service, rows: entry.items.length, coverage: fieldCoverage(entry.items, fields), duplicateKeys: duplicateCompositeKeys(entry.items, duplicateFields).map(({ count }) => ({ count })), ...(id === 'opening-detail' ? { diagnosticOnly: true } : {}) }];
  }));
  return {
    tender: {
      rows: tenders.length,
      coverage: fieldCoverage(tenders, FIELD_GROUPS.tender),
      duplicateKeys: scopedDuplicates('tender', ["bidNtceNo", "bidNtceOrd"]),
    },
    award: {
      rows: awards.length,
      coverage: fieldCoverage(awards, FIELD_GROUPS.award),
      duplicateKeys: scopedDuplicates('award', ["bidNtceNo", "bidNtceOrd", "bidClsfcNo", "rbidNo"]),
    },
    opening: {
      rows: openings.length,
      grain: 'notice/order/class/rebid/participant; not final-award rows',
      coverage: fieldCoverage(openings, [['공고번호','bidNtceNo'],['공고차수','bidNtceOrd'],['분류번호','bidClsfcNo'],['재입찰번호','rbidNo'],['참여업체 식별','prcbdrBizno'],['순위','opengRank'],['투찰금액','bidprcAmt']]),
      duplicateKeys: duplicateCompositeKeys(openings,['bidNtceNo','bidNtceOrd','bidClsfcNo','rbidNo','prcbdrBizno']).map(({count})=>({count})),
      diagnosticOnly: true,
    },
    contract: {
      rows: contracts.length,
      coverage: fieldCoverage(contracts, FIELD_GROUPS.contract),
      duplicateKeys: duplicateCompositeKeys(contracts, [["untyCntrctNo", "dcsnCntrctNo"]]),
    },
    byOperation: operationQuality,
    joinability: joinability(data),
  };
}

function verdictForQuality(section) {
  if (!section.rows) return "UNKNOWN";
  const completeCoverage = section.coverage.every((field) => field.rate === 1);
  return completeCoverage && !section.duplicateKeys.length ? "PASS" : "FAIL";
}

function joinability(data) {
  const valid=v=>typeof v==='string'&&/^[A-Za-z0-9-]{1,200}$/.test(v)&&!v.includes('REDACTED'),order=v=>typeof v==='string'&&/^\d{3}$/.test(v);
  const business=e=>e.endpoint.id.slice(e.endpoint.service.length+1),key=parts=>JSON.stringify(parts),exact=new Set(),numbers=new Set(),awardIds=new Set(),contractIds=new Set();
  for(const e of data.filter(e=>e.endpoint.service==='tender'))for(const row of e.items){if(!valid(row.bidNtceNo))continue;numbers.add(key([business(e),row.bidNtceNo]));if(order(row.bidNtceOrd))exact.add(key([business(e),row.bidNtceNo,row.bidNtceOrd]));}
  for(const e of data.filter(e=>e.endpoint.service==='award'&&e.endpoint.id!=='opening-detail'))for(const row of e.items)if(valid(row.bidNtceNo)&&order(row.bidNtceOrd))awardIds.add(key([business(e),row.bidNtceNo,row.bidNtceOrd]));
  for(const e of data.filter(e=>e.endpoint.service==='contract'))for(const row of e.items){const ref=contractNoticeReference(row);if(ref.status==='REFERENCE_ONLY')contractIds.add(key([business(e),ref.noticeNo]));}
  return {award:{candidates:awardIds.size,matchedToTenderSample:[...awardIds].filter(id=>exact.has(id)).length,comparison:'BUSINESS_NOTICE_ORDER_SAMPLE_OVERLAP'},contract:{candidates:contractIds.size,matchedToTenderSample:[...contractIds].filter(id=>numbers.has(id)).length,comparison:'BUSINESS_NOTICE_REFERENCE_ONLY_SAMPLE_OVERLAP'}};
}

function reportMarkdown(report) {
  const lines = [
    "# 나라장터 OpenAPI 스모크 검증 결과",
    "",
    `- 결과: **${report.overall}**`,
    `- 실행시각: ${report.generatedAt}`,
    `- 조회구간(KST): ${report.window.start} ~ ${report.window.end}`,
    `- 실제 요청 수: ${report.requestBudget.used}/${report.requestBudget.limit}`,
    "",
    "## 엔드포인트",
    "",
    "| 구분 | 결과 | 응답 행 | 전체 건수 | 지연(ms) | 오류 |",
    "|---|---:|---:|---:|---:|---|",
  ];
  for (const row of report.endpoints) {
    lines.push(
      `| ${row.id} | ${row.status} | ${row.returnedItems ?? "-"} | ${row.totalCount ?? "-"} | ${row.latencyMs ?? "-"} | ${row.error ?? ""} |`,
    );
  }
  lines.push("", "## 검증 판정", "", `- 서비스 접근: **${report.serviceAccess}**`, `- 응답 봉투 계약: **${report.envelopeContract}**`, `- 품질: **${report.quality.verdict}**`, `- 연결성: **${report.linkage.verdict}**`);
  lines.push(
    "표본 없음은 API 실패와 다릅니다. 좁은 조회구간에 데이터가 없을 수 있으므로 엔드포인트 결과와 함께 판단해야 합니다.",
    "",
  );
  return lines.join("\n");
}

async function saveMarkdown(output, filename, markdown, secrets = []) {
  const safe = redactSecrets(markdown, secrets);
  assertArtifactRedacted({ markdown: safe }, secrets);
  await writeFile(path.join(output, filename), safe, "utf8");
}

async function executeEndpoint(endpoint, common, context, index) {
  const url = buildUrl(endpoint.url, context.serviceKey, common);
  try {
    const result = await requestPortal({
      url,
      budget: context.budget,
      fetchImpl: context.fetchImpl,
      serviceKey: context.serviceKey,
    });
    const rawFile = `${String(index + 1).padStart(2, "0")}-${endpoint.id}.json`;
    await saveJson(context.output, rawFile, result.payload, [context.serviceKey]);
    return {
      record: endpointRecord(endpoint, result, rawFile),
      endpoint,
      items: result.inspected.items,
    };
  } catch (error) {
    return { record: failedRecord(endpoint, error, context.serviceKey), endpoint, items: [] };
  }
}

async function executeEndpointPages(endpoint, common, context, index, pages) {
  const entries = [];
  for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
    const entry = await executeEndpoint(endpoint, { ...common, pageNo }, context, index * pages + pageNo - 1);
    entries.push(entry);
    if (entry.record.status !== "PASS") break;
    const totalCount = Number(entry.record.totalCount ?? 0);
    if (entry.items.length === 0 || entry.items.length < Number(common.numOfRows) || pageNo * Number(common.numOfRows) >= totalCount) break;
  }
  const first = entries[0];
  const items = entries.flatMap((entry) => entry.items);
  const failed = entries.find((entry) => entry.record.status !== "PASS");
  if (failed) return { ...failed, items, record: { ...failed.record, returnedItems: items.length } };
  return { ...first, items, record: { ...first.record, returnedItems: items.length, attempts: entries.reduce((sum, entry) => sum + Number(entry.record.attempts ?? 0), 0) } };
}

function unknownQuality() {
  return {
    verdict: "UNKNOWN",
    coverage: "UNKNOWN",
    duplicate: "UNKNOWN",
    freshness: { verdict: "UNKNOWN", reason: "검증 가능한 시간 표본이 없습니다." },
    reason: "검증 가능한 표본이 없습니다.",
  };
}

export function reportVerdicts(data) {
  const core = ["tender", "award", "contract"];
  const records = core.map((service) => data.filter((entry) => entry.endpoint.service === service && entry.endpoint.id !== "opening-detail"));
  const allSucceeded = records.every((entries) => entries.length && entries.every((entry) => entry.record.status === "PASS"));
  const access = allSucceeded ? "PASS" : "FAIL";
  if (!allSucceeded) {
    return {
      serviceAccess: access,
      envelopeContract: "UNKNOWN",
      quality: unknownQuality(),
      linkage: { verdict: "UNKNOWN", reason: "접근 실패로 후속 검증을 판정하지 않았습니다." },
      rawQuality: null,
    };
  }
  const hasRows = data.some((entry) => entry.items.length > 0);
  const rawQuality = qualityReport(data);
  const qualitySections = ['tender','award','contract'].map(name=>rawQuality[name]);
  const qualitySectionVerdicts = qualitySections.map(verdictForQuality);
  const qualityVerdict = qualitySectionVerdicts.includes("FAIL")
    ? "FAIL"
    : qualitySectionVerdicts.every((verdict) => verdict === "PASS")
      ? "PASS"
      : "UNKNOWN";
  const quality = hasRows
    ? {
        verdict: qualityVerdict,
        coverage: rawQuality,
        duplicate: Object.fromEntries(Object.entries(rawQuality).filter(([, section]) => section?.duplicateKeys).map(([name, section]) => [name, section.duplicateKeys])),
        freshness: { verdict: "UNKNOWN", reason: "공식 응답의 시간 필드 형식별 신선도 기준이 아직 관찰되지 않았습니다." },
      }
    : unknownQuality();
  const linkageData = rawQuality.joinability;
  const linkageVerdicts = [linkageData.award, linkageData.contract].map((section) => (
    section.matchedToTenderSample > 0 ? "PASS" : "UNKNOWN"
  ));
  const linkage = !hasRows
    ? { verdict: "UNKNOWN", ...linkageData, reason: "검증 가능한 표본이 없습니다." }
    : {
        verdict: 'UNKNOWN',
        sampleOverlapVerdict: linkageVerdicts.every((verdict) => verdict === "PASS")
            ? "PASS"
            : "UNKNOWN",
        ...linkageData,
        integrityVerdict: 'UNKNOWN',
        basis: 'BOUNDED_LIST_SAMPLE_OVERLAP_NOT_FULL_INTEGRITY',
        reason: '독립 목록 표본의 비중첩은 부모 부재나 참조 무결성 실패의 증거가 아닙니다. 계약은 차수 없는 번호 참고 중첩만 관측합니다.',
      };
  return { serviceAccess: access, envelopeContract: allSucceeded ? "PASS" : "UNKNOWN", quality, linkage, rawQuality };
}

export function paginationVerdict(data) {
  const endpoints = data.filter((entry) => entry.endpoint.id !== "opening-detail" && entry.record.status === "PASS");
  if (!endpoints.length) return { verdict: "UNKNOWN", reason: "검증 가능한 endpoint가 없습니다." };
  const rows = endpoints.map((entry) => ({
    operationId: entry.endpoint.id,
    returned: entry.items.length,
    totalCount: Number.isSafeInteger(entry.record.totalCount) ? entry.record.totalCount : null,
    status: Number.isSafeInteger(entry.record.totalCount)
      ? entry.items.length >= entry.record.totalCount ? "COMPLETE_BOUNDED" : "PARTIAL_FIRST_PAGE"
      : "UNKNOWN",
  }));
  return {
    verdict: rows.some((row) => row.status === "PARTIAL_FIRST_PAGE") ? "PARTIAL" : rows.every((row) => row.status === "COMPLETE_BOUNDED") ? "COMPLETE_BOUNDED" : "UNKNOWN",
    rows,
    basis: "RETURNED_PAGE_ITEMS_VS_TOTAL_COUNT",
  };
}

function blockedReport(window, limit) {
  return {
    overall: "BLOCKED",
    generatedAt: new Date().toISOString(),
    window,
    requestBudget: { used: 0, limit },
    serviceAccess: "BLOCKED",
    envelopeContract: "UNKNOWN",
    quality: unknownQuality(),
    linkage: { verdict: "UNKNOWN", reason: "접근 키가 없어 표본을 조회하지 않았습니다." },
    endpoints: [],
  };
}

async function optionalOpeningDetail(awardItems, context, rows) {
  const candidate = awardItems.find((item) => hasValue(item.bidNtceNo));
  const endpoint = { id: "opening-detail", service: "award", registryId: REGISTRY_IDS.award, url: OPENING_DETAIL_URL };
  if (!candidate) {
    return {
      record: {
        id: endpoint.id,
        service: endpoint.service,
        registryId: endpoint.registryId,
        status: "SKIPPED",
        reason: "개찰 표본 없음",
      },
      endpoint,
      items: [],
    };
  }
  const params = {
    pageNo: 1,
    numOfRows: rows,
    type: "json",
    bidNtceNo: candidate.bidNtceNo,
    bidNtceOrd: candidate.bidNtceOrd,
  };
  return executeEndpoint(endpoint, params, context, LIST_ENDPOINTS.length);
}

export async function runSmoke(options) {
  const serviceKey = normalizeServiceKey(options.serviceKey);
  const output = path.resolve(options.output);
  const window = createDateWindow(options.days, options.now ?? new Date());
  const missingOrPlaceholderKey = isMissingServiceKey(serviceKey);
  await mkdir(output, { recursive: true });
  if (missingOrPlaceholderKey) {
    const report = blockedReport(window, options.maxRequests);
    await saveJson(output, "report.json", report, [serviceKey]);
    await saveMarkdown(output, "report.md", reportMarkdown(report), [serviceKey]);
    return { report, output };
  }
  const budget = new RequestBudget(options.maxRequests);
  const context = { serviceKey, budget, output, fetchImpl: options.fetchImpl ?? fetch };
  const common = {
    pageNo: 1,
    numOfRows: options.rows,
    type: "json",
    inqryDiv: 1,
    inqryBgnDt: window.start,
    inqryEndDt: window.end,
  };
  const data = [];
  const listEndpoints = options.allOperations ? ALL_OPERATION_ENDPOINTS : LIST_ENDPOINTS;
  for (const [index, endpoint] of listEndpoints.entries()) {
    data.push(await executeEndpointPages(endpoint, common, context, index, options.pages ?? 1));
  }
  const awardItems = data.find((entry) => entry.endpoint.id === "award-service")?.items ?? [];
  data.push(await optionalOpeningDetail(awardItems, context, options.rows));

  const verdicts = reportVerdicts(data);
  const report = {
    overall: verdicts.serviceAccess === "PASS" ? "PASS" : "FAIL",
    generatedAt: new Date().toISOString(),
    window,
    requestBudget: { used: budget.used, limit: budget.limit },
    endpoints: data.map((entry) => entry.record),
    serviceAccess: verdicts.serviceAccess,
    envelopeContract: verdicts.envelopeContract,
    quality: verdicts.quality,
    linkage: verdicts.linkage,
    pagination: paginationVerdict(data),
  };
  await saveJson(output, "report.json", report, [serviceKey]);
  await saveMarkdown(output, "report.md", reportMarkdown(report), [serviceKey]);
  return { report, output };
}

function helpText() {
  return [
    "사용법: npm run data:smoke -- [옵션]",
    "  --days 2           최근 조회 일수(1~30)",
    "  --rows 10          엔드포인트별 표본 수(1~100)",
    "  --max-requests 20  재시도 포함 최대 요청 수(5~20)",
    "  --all-operations   3개 API의 12개 업무 operation을 모두 조회",
    "  --pages 1          operation별 최대 페이지 수(1~10)",
    "  --output PATH      결과 저장 경로",
  ].join("\n");
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) return console.log(helpText());
    const result = await runSmoke({
      ...args,
      serviceKey: process.env.DATA_GO_KR_SERVICE_KEY,
    });
    console.log(`검증 결과: ${result.report.overall}`);
    console.log(`보고서: ${path.join(result.output, "report.md")}`);
    if (result.report.overall !== "PASS") process.exitCode = 1;
  } catch (error) {
    const key = normalizeServiceKey(process.env.DATA_GO_KR_SERVICE_KEY);
    console.error(`검증 중단: ${redactSecrets(error.message, [key])}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
