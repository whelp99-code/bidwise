const CATEGORY = Object.freeze({ service: "용역", goods: "물품", construction: "공사", foreign: "외자" });

export function toLiveTender(record) {
  return {
    id: record.id,
    noticeNumber: record.noticeNo,
    title: record.title,
    agency: record.agency,
    category: CATEGORY[record.businessType] ?? null,
    region: null,
    amount: record.amount,
    publishedAt: record.publishedAt,
    deadline: record.deadline,
    sourceUrl: record.sourceUrl,
    sourceAsOf: record.sourceAsOf,
    collectedAt: record.collectedAt,
    revisionHash: record.payloadHash,
    description: "",
    requiredKeywords: [],
    requiredRegions: [],
    qualificationRequirements: [],
    submissionDocuments: [],
    risks: [],
    sourceClass: "DATA_GO_KR",
    isSynthetic: false,
    dataMode: "LIVE",
  };
}

export function liveProvenance() {
  return {
    sourceClass: "DATA_GO_KR",
    isSynthetic: false,
    notice: "공공데이터포털 API 수집 표본. 전체 공고·최신성·참여자격은 별도 확인이 필요합니다.",
  };
}
