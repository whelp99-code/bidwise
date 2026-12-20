// Version both derivation policy and its public response contract together.
export const SCORE_ADAPTER_VERSION = 'ai01-factors-v2';
export const PROCUREMENT_RULESET_VERSION = 'ai01-rules-v2';
export const WORKSPACE_SCORE_VERSION = `${PROCUREMENT_RULESET_VERSION}+${SCORE_ADAPTER_VERSION}`;
export const hasCurrentScoreVersion = derived => derived?.scoreAdapterVersion === SCORE_ADAPTER_VERSION && derived?.rulesetVersion === WORKSPACE_SCORE_VERSION;
export const SCORE_WEIGHTS = Object.freeze({ DOMAIN_SIMILARITY:30, PERFORMANCE_MATCH:25, REGION_FIT:15, AMOUNT_FIT:10, AGENCY_EXPERIENCE:10, DELIVERY_READINESS:10 });
export function recommendationScoreLabel(derived) {
  return hasCurrentScoreVersion(derived) && derived?.eligibility === 'PASS' && Number.isFinite(derived.score) && derived.score >= 0 && derived.score <= 100 ? `${derived.score}점` : '평가 대기';
}
