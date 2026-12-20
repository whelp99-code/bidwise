import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateRecommendation, evaluateEligibility } from '../src/domain/recommendation.mjs';

const profile = { keywords: ['network'], regions: ['Seoul'], amountMin: 100, amountMax: 1000, minimumLeadDays: 3, pastPerformance: [{ amount: 500 }] };
const tender = { title: 'Network maintenance', requiredKeywords: ['network'], region: 'Seoul', amount: 500, deadline: '2030-01-10T00:00:00Z', requiredPastPerformance: 300, competitionSignal: 2 };

test('eligibility is evidenced PASS and recommendation factor totals are exact', () => {
  const eligibility = evaluateEligibility(profile, tender);
  assert.equal(eligibility.rulesetVersion, 'rules-v1');
  assert.equal(eligibility.status, 'PASS');
  const recommendation = calculateRecommendation(profile, tender, { now: '2030-01-01T00:00:00Z' });
  assert.equal(recommendation.score, recommendation.factors.reduce((sum, factor) => sum + factor.contribution, 0));
  assert.equal(recommendation.score, 100);
  assert.ok(recommendation.factors.every(({ id, label, maxPoints, contribution, input, evidenceRefs, reason }) => id && label && Number.isInteger(maxPoints) && Number.isInteger(contribution) && input && evidenceRefs.length && reason));
});

test('missing evidence stays UNKNOWN and hard failure is not rankable', () => {
  assert.equal(evaluateEligibility({}, tender).status, 'UNKNOWN');
  const failed = calculateRecommendation(profile, { ...tender, region: 'Busan' }, { now: '2030-01-01T00:00:00Z' });
  assert.equal(failed.eligibility.status, 'FAIL');
  assert.equal(failed.rankable, false);
  assert.equal(failed.priority, 'EXCLUDED');
});
