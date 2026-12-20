const RULESET_VERSION = 'rules-v1';

const asArray = (value) => Array.isArray(value) ? value : value == null ? [] : [value];
const text = (value) => typeof value === 'string' ? value.trim() : '';
const normalized = (value) => text(value).toLocaleLowerCase('ko-KR');
const number = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const unique = (values) => [...new Set(values.filter(Boolean))];

function evidence(ref, value) {
  return value === undefined || value === null || value === '' ? [] : [{ ref, value }];
}

function result(id, label, status, reason, refs) {
  return { id, label, status, reason, evidenceRefs: refs };
}

function includesAny(haystack, needles) {
  const source = haystack.map(normalized).filter(Boolean);
  const wanted = needles.map(normalized).filter(Boolean);
  return wanted.some((needle) => source.some((item) => item.includes(needle) || needle.includes(item)));
}

/**
 * Evaluates only evidenced hard constraints.  An absent constraint is UNKNOWN,
 * except an explicit `regionRequired: false`, which is affirmative evidence of
 * no regional restriction.
 */
function evaluate(profile = {}, tender = {}, now = new Date()) {
  const rules = [];
  const requiredKeywords = asArray(tender.requiredKeywords ?? tender.keywords);
  const profileKeywords = asArray(profile.keywords ?? profile.capabilities);
  if (!requiredKeywords.length || !profileKeywords.length) {
    rules.push(result('KEYWORD_ELIGIBILITY', 'Keyword eligibility', 'UNKNOWN', 'Required keywords or company capabilities are missing.', unique([
      ...evidence('tender.requiredKeywords', requiredKeywords.length),
      ...evidence('profile.keywords', profileKeywords.length),
    ])));
  } else if (includesAny(profileKeywords, requiredKeywords)) {
    rules.push(result('KEYWORD_ELIGIBILITY', 'Keyword eligibility', 'PASS', 'At least one required keyword matches an approved capability.', ['tender.requiredKeywords', 'profile.keywords']));
  } else {
    rules.push(result('KEYWORD_ELIGIBILITY', 'Keyword eligibility', 'FAIL', 'No required keyword matches an approved capability.', ['tender.requiredKeywords', 'profile.keywords']));
  }

  const tenderRegions = asArray(tender.requiredRegions ?? tender.region);
  const profileRegions = asArray(profile.regions ?? profile.region);
  if (tender.regionRequired === false) {
    rules.push(result('REGION_ELIGIBILITY', 'Region eligibility', 'PASS', 'Tender explicitly has no regional restriction.', ['tender.regionRequired']));
  } else if (!tenderRegions.length || !profileRegions.length) {
    rules.push(result('REGION_ELIGIBILITY', 'Region eligibility', 'UNKNOWN', 'Tender region or company service region is missing.', unique([
      ...evidence('tender.requiredRegions', tenderRegions.length),
      ...evidence('profile.regions', profileRegions.length),
    ])));
  } else if (includesAny(profileRegions, tenderRegions)) {
    rules.push(result('REGION_ELIGIBILITY', 'Region eligibility', 'PASS', 'Tender region matches a company service region.', ['tender.requiredRegions', 'profile.regions']));
  } else {
    rules.push(result('REGION_ELIGIBILITY', 'Region eligibility', 'FAIL', 'Tender region is outside company service regions.', ['tender.requiredRegions', 'profile.regions']));
  }

  const tenderAmount = number(tender.amount ?? tender.requiredAmount);
  const minimumAmount = number(profile.amountMin ?? profile.minimumAmount);
  const maximumAmount = number(profile.amountMax ?? profile.maximumAmount);
  if (tenderAmount === null || maximumAmount === null) {
    rules.push(result('AMOUNT_ELIGIBILITY', 'Amount eligibility', 'UNKNOWN', 'Tender amount or company maximum amount is missing.', unique([
      ...evidence('tender.amount', tenderAmount),
      ...evidence('profile.amountMax', maximumAmount),
    ])));
  } else if (tenderAmount < (minimumAmount ?? 0) || tenderAmount > maximumAmount) {
    rules.push(result('AMOUNT_ELIGIBILITY', 'Amount eligibility', 'FAIL', 'Tender amount is outside the approved company amount range.', ['tender.amount', 'profile.amountMin', 'profile.amountMax']));
  } else {
    rules.push(result('AMOUNT_ELIGIBILITY', 'Amount eligibility', 'PASS', 'Tender amount is within the approved company amount range.', ['tender.amount', 'profile.amountMax']));
  }

  const deadline = Date.parse(tender.deadline);
  const minimumLeadDays = number(profile.minimumLeadDays ?? profile.minLeadDays);
  const nowMs = new Date(now).getTime();
  const availableDays = Number.isFinite(deadline) && Number.isFinite(nowMs) ? (deadline - nowMs) / 86_400_000 : null;
  if (!Number.isFinite(deadline) || minimumLeadDays === null || !Number.isFinite(nowMs)) {
    rules.push(result('DEADLINE_ELIGIBILITY', 'Deadline readiness', 'UNKNOWN', 'Tender deadline or minimum preparation time is missing.', unique([
      ...evidence('tender.deadline', tender.deadline),
      ...evidence('profile.minimumLeadDays', minimumLeadDays),
    ])));
  } else if (availableDays < minimumLeadDays) {
    rules.push(result('DEADLINE_ELIGIBILITY', 'Deadline readiness', 'FAIL', 'Remaining preparation time is below the approved minimum.', ['tender.deadline', 'profile.minimumLeadDays']));
  } else {
    rules.push(result('DEADLINE_ELIGIBILITY', 'Deadline readiness', 'PASS', 'Remaining preparation time meets the approved minimum.', ['tender.deadline', 'profile.minimumLeadDays']));
  }

  const requiredPerformance = number(tender.requiredPastPerformance ?? tender.minimumPastPerformance);
  const performance = asArray(profile.pastPerformance ?? profile.performances);
  const totalPerformance = performance.reduce((sum, item) => sum + (number(typeof item === 'object' ? item.amount : item) ?? 0), 0);
  if (requiredPerformance === null || !performance.length) {
    rules.push(result('PAST_PERFORMANCE_ELIGIBILITY', 'Past-performance eligibility', 'UNKNOWN', 'Tender performance requirement or approved company performance is missing.', unique([
      ...evidence('tender.requiredPastPerformance', requiredPerformance),
      ...evidence('profile.pastPerformance', performance.length),
    ])));
  } else if (totalPerformance >= requiredPerformance) {
    rules.push(result('PAST_PERFORMANCE_ELIGIBILITY', 'Past-performance eligibility', 'PASS', 'Approved past performance meets the stated requirement.', ['tender.requiredPastPerformance', 'profile.pastPerformance']));
  } else {
    rules.push(result('PAST_PERFORMANCE_ELIGIBILITY', 'Past-performance eligibility', 'FAIL', 'Approved past performance does not meet the stated requirement.', ['tender.requiredPastPerformance', 'profile.pastPerformance']));
  }

  const status = rules.some((rule) => rule.status === 'FAIL') ? 'FAIL'
    : rules.some((rule) => rule.status === 'UNKNOWN') ? 'UNKNOWN' : 'PASS';
  return { rulesetVersion: RULESET_VERSION, status, rules };
}

export function evaluateEligibility(profile = {}, tender = {}) {
  return evaluate(profile, tender);
}

function factor(id, label, maxPoints, contribution, input, evidenceRefs, reason) {
  return { id, label, maxPoints, contribution: Math.max(0, Math.min(maxPoints, Math.round(contribution))), input, evidenceRefs, reason };
}

export function calculateRecommendation(profile = {}, tender = {}, { now = new Date() } = {}) {
  const eligibility = evaluate(profile, tender, now);
  const title = [tender.title, tender.name, tender.description, ...asArray(tender.keywords)].filter(Boolean);
  const keywords = asArray(profile.keywords ?? profile.capabilities);
  const keywordContribution = !keywords.length || !title.length ? 0 : includesAny(title, keywords) ? 30 : 0;
  const regions = asArray(profile.regions ?? profile.region);
  const tenderRegions = asArray(tender.requiredRegions ?? tender.region);
  const regionContribution = tender.regionRequired === false ? 15 : !regions.length || !tenderRegions.length ? 0 : includesAny(regions, tenderRegions) ? 15 : 0;
  const amount = number(tender.amount ?? tender.requiredAmount);
  const min = number(profile.amountMin ?? profile.minimumAmount) ?? 0;
  const max = number(profile.amountMax ?? profile.maximumAmount);
  const amountContribution = amount === null || max === null ? 0 : amount >= min && amount <= max ? 10 : amount >= min * .75 && amount <= max * 1.25 ? 5 : 0;
  const deadline = Date.parse(tender.deadline);
  const leadDays = number(profile.minimumLeadDays ?? profile.minLeadDays);
  const nowMs = new Date(now).getTime();
  const availableDays = Number.isFinite(deadline) && Number.isFinite(nowMs) ? (deadline - nowMs) / 86_400_000 : null;
  const deadlineContribution = availableDays === null || leadDays === null ? 0 : availableDays >= leadDays ? 15 : availableDays >= 0 ? 5 : 0;
  const performances = asArray(profile.pastPerformance ?? profile.performances);
  const requiredPerformance = number(tender.requiredPastPerformance ?? tender.minimumPastPerformance);
  const performanceTotal = performances.reduce((sum, item) => sum + (number(typeof item === 'object' ? item.amount : item) ?? 0), 0);
  const performanceContribution = requiredPerformance === null || !performances.length ? 0 : performanceTotal >= requiredPerformance ? 20 : performanceTotal > 0 ? 10 : 0;
  const competition = number(tender.competitionSignal ?? tender.expectedCompetitors);
  const competitionContribution = competition === null ? 0 : competition <= 3 ? 10 : competition <= 8 ? 5 : 0;

  const factors = [
    factor('KEYWORD_FIT', 'Keyword fit', 30, keywordContribution, { profileKeywords: keywords, tenderText: title }, ['profile.keywords', 'tender.title'], keywordContribution ? 'Approved capabilities match tender text.' : 'No evidenced keyword match.'),
    factor('REGION_FIT', 'Region fit', 15, regionContribution, { profileRegions: regions, tenderRegions }, ['profile.regions', 'tender.region'], regionContribution ? 'Company region can serve the tender.' : 'No evidenced region fit.'),
    factor('AMOUNT_FIT', 'Amount fit', 10, amountContribution, { amount, minimumAmount: min, maximumAmount: max }, ['tender.amount', 'profile.amountMin', 'profile.amountMax'], amountContribution === 10 ? 'Amount is in the preferred range.' : amountContribution ? 'Amount is near the preferred range.' : 'No evidenced amount fit.'),
    factor('DEADLINE_READINESS', 'Deadline readiness', 15, deadlineContribution, { deadline: tender.deadline ?? null, minimumLeadDays: leadDays, availableDays }, ['tender.deadline', 'profile.minimumLeadDays'], deadlineContribution === 15 ? 'Preparation time meets the minimum.' : deadlineContribution ? 'Preparation time is below the minimum.' : 'No evidenced deadline readiness.'),
    factor('PAST_PERFORMANCE_FIT', 'Past-performance fit', 20, performanceContribution, { requiredPerformance, performanceTotal, count: performances.length }, ['tender.requiredPastPerformance', 'profile.pastPerformance'], performanceContribution === 20 ? 'Past performance meets the requirement.' : performanceContribution ? 'Some past performance exists but does not meet the requirement.' : 'No evidenced past-performance fit.'),
    factor('COMPETITION_SIGNAL', 'Competition signal', 10, competitionContribution, { competition }, ['tender.competitionSignal'], competitionContribution === 10 ? 'Provided competition signal is favorable.' : competitionContribution ? 'Provided competition signal is moderate.' : 'Competition signal is unavailable or unfavorable.'),
  ];
  const score = factors.reduce((sum, item) => sum + item.contribution, 0);
  const excluded = eligibility.status === 'FAIL';
  const priority = excluded ? 'EXCLUDED' : score >= 80 ? 'MUST_REVIEW' : score >= 65 ? 'RECOMMENDED' : 'ADDITIONAL_REVIEW';
  return { rulesetVersion: RULESET_VERSION, eligibility, score, factors, rankable: !excluded, priority };
}
