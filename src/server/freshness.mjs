const HOUR = 60 * 60 * 1000;
export const FRESHNESS_THRESHOLD_HOURS = 24;
export function freshnessFor(fetch, now = new Date(), thresholdHours = FRESHNESS_THRESHOLD_HOURS) {
  if (!fetch?.endedAt) return { status: "UNKNOWN", lastSuccessAt: null, ageHours: null, thresholdHours };
  const ageHours = (new Date(typeof now === "function" ? now() : now).getTime() - new Date(fetch.endedAt).getTime()) / HOUR;
  if (!Number.isFinite(ageHours)) return { status: "UNKNOWN", lastSuccessAt: null, ageHours: null, thresholdHours };
  return { status: ageHours <= thresholdHours ? "FRESH" : "STALE", lastSuccessAt: fetch.endedAt, ageHours: Number(ageHours.toFixed(3)), thresholdHours };
}
export function freshnessSummary(sourceFetches = [], now, thresholdHours) {
  return Object.fromEntries(["tenders", "awards", "contracts"].map((operation) => {
    const latest = sourceFetches.filter((item) => item.operation === operation && item.phase === "process" && item.status === "SUCCEEDED").at(-1);
    return [operation, freshnessFor(latest, now, thresholdHours)];
  }));
}
