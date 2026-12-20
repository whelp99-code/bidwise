import crypto from "node:crypto";

const UNKNOWN = "UNKNOWN";
const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
};

export const payloadHash = (value) => crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
export const sourceKey = (source, operation, naturalKey) => `${source}:${operation}:${naturalKey}`;
export const tenderKey = (source, businessType, bidNoticeNo) => `${source}:${businessType}:${bidNoticeNo}`;
// Stable IDs intentionally use source business keys, never ingestion order or a random UUID.
export const contractingProcessId = (source, businessType, bidNoticeNo) => `ocds-${payloadHash({ source, businessType, bidNoticeNo }).slice(0, 24)}`;
export const releaseId = (processId, bidNoticeOrder, revisionHash) => `ocds-${payloadHash({ processId, bidNoticeOrder, revisionHash }).slice(0, 24)}`;

export function normalizeTender(input, { source = "SYNTHETIC_FIXTURE" } = {}) {
  const bidNoticeNo = input.bidNoticeNo ?? input.id;
  const businessType = input.businessType ?? input.category;
  if (!bidNoticeNo || !businessType || !input.title) throw new Error("Tender requires bid notice number, business type, and title.");
  const bidNoticeOrder = input.bidNoticeOrder ?? input.revisionOrder ?? "1";
  const normalized = {
    source,
    businessType,
    bidNoticeNo: String(bidNoticeNo),
    bidNoticeOrder: String(bidNoticeOrder),
    title: input.title,
    noticeAgencyName: input.noticeAgencyName ?? input.agency ?? UNKNOWN,
    demandAgencyName: input.demandAgencyName ?? UNKNOWN,
    bidCloseAt: input.bidCloseAt ?? input.deadline ?? null,
    openingAt: input.openingAt ?? null,
    estimatedAmount: input.estimatedAmount ?? input.amount ?? null,
    sourceUrl: input.sourceUrl ?? null,
    presentation: { ...input },
  };
  const processId = contractingProcessId(normalized.source, normalized.businessType, normalized.bidNoticeNo);
  const revisionHash = payloadHash({ ...normalized, presentation: undefined });
  return { ...normalized, contractingProcessId: processId, releaseId: releaseId(processId, normalized.bidNoticeOrder, revisionHash) };
}

export function normalizeAward(input, { source = "SYNTHETIC_FIXTURE" } = {}) {
  const bidNoticeNo = input.bidNoticeNo ?? UNKNOWN;
  const awardSequence = String(input.awardSequence ?? "1");
  return {
    source,
    naturalKey: String(input.id ?? `${bidNoticeNo}:${awardSequence}`),
    bidNoticeNo,
    businessType: input.businessType ?? UNKNOWN,
    awardSequence,
    winner: input.winner ?? UNKNOWN,
    amount: input.amount ?? null,
    awardedAt: input.awardedAt ?? null,
    status: input.status ?? UNKNOWN,
  };
}

export function normalizeContract(input, { source = "SYNTHETIC_FIXTURE" } = {}) {
  return {
    source,
    naturalKey: String(input.contractExternalId ?? input.id ?? payloadHash(input)),
    contractExternalId: input.contractExternalId ?? UNKNOWN,
    bidNoticeNo: input.bidNoticeNo ?? UNKNOWN,
    businessType: input.businessType ?? UNKNOWN,
    organization: input.organization ?? UNKNOWN,
    vendors: input.vendors ?? [],
    amount: input.amount ?? null,
    period: input.period ?? UNKNOWN,
    status: input.status ?? UNKNOWN,
  };
}
