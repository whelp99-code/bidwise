import { createHash } from 'node:crypto';
import { WorkflowError } from './workflow.mjs';
import { SCORE_WEIGHTS, PROCUREMENT_RULESET_VERSION } from '../../public/score-contract.js';

export const RULESET_VERSION = PROCUREMENT_RULESET_VERSION;
const FIELDS = {
  LICENSE: { codes: 'codes' }, REGION: { codes: 'codes', jointAlternativeSatisfied:'boolean' },
  CERTIFICATION: { companyTypes: 'codes', certificates: 'codes' },
  GOODS: { itemCodes: 'codes', directProductionCodes: 'codes' },
  PERFORMANCE: { amount: 'number', count: 'number' },
  JOINT_VENTURE: { enabled: 'boolean', partnerCodes: 'codes' },
};
const WEIGHTS = SCORE_WEIGHTS;
const REVIEW_KEYS = [...Object.entries(FIELDS).flatMap(([group, fields]) => Object.keys(fields).map(field => `${group}.${field}`)), 'PREPARATION.minimumLeadDays'];
const fail = () => { throw new WorkflowError('VALIDATION_ERROR'); };
const object = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
const hashText = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const integer = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const utc = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const array = (v, max) => Array.isArray(v) && v.length <= max;
const stable = v => Array.isArray(v) ? v.map(stable) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const digest = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');

// Detached JSON only: neither getters nor toJSON are called during validation.
function detached(raw) {
  let nodes = 0;
  function copy(v, depth = 0) {
    if (++nodes > 20000 || depth > 12) fail();
    if (v === null || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') { if (v.length > 131072) fail(); return v; }
    const isArray = Array.isArray(v);
    if (!(object(v) || isArray && Object.getPrototypeOf(v) === Array.prototype)) fail();
    const descriptors = Object.getOwnPropertyDescriptors(v), entries = [];
    for (const key of Reflect.ownKeys(descriptors)) {
      if (isArray && key === 'length') continue;
      const d = descriptors[key];
      if (typeof key !== 'string' || !Object.hasOwn(d, 'value') || !d.enumerable || isArray && key !== String(entries.length)) fail();
      entries.push([key, copy(d.value, depth + 1)]);
    }
    if (isArray && entries.length !== descriptors.length.value) fail();
    return isArray ? entries.map(([, v]) => v) : Object.fromEntries(entries);
  }
  const result = copy(raw);
  if (Buffer.byteLength(JSON.stringify(result)) > 131072) fail();
  return result;
}
function typed(value, type) {
  return type === 'number' ? integer(value) : type === 'boolean' ? typeof value === 'boolean'
    : array(value, 100) && value.every(text) && new Set(value).size === value.length;
}
function validate(raw) {
  const v = detached(raw), refs = new Map();
  function evidence(values) {
    if (!array(values, 20) || new Set(values.map(r => r?.id)).size !== values.length) fail();
    for (const r of values) {
      if (!exact(r, ['id', 'hash']) || !text(r.id) || !hashText(r.hash) || refs.has(r.id) && refs.get(r.id) !== r.hash) fail();
      refs.set(r.id, r.hash);
    }
  }
  function fact(f, fields) {
    if (!exact(f, ['field', 'value', 'profileVersion', 'reviewVersion', 'status', 'validUntil', 'evidenceRefs']) ||
        !text(f.field) || !Object.hasOwn(fields, f.field) || !typed(f.value, fields[f.field]) || !integer(f.profileVersion, 1) || !integer(f.reviewVersion) ||
        !['APPROVED', 'PENDING', 'REVOKED', 'CONFLICT', 'EXPIRED'].includes(f.status) || !(f.validUntil === null || utc(f.validUntil))) fail();
    evidence(f.evidenceRefs);
  }
  if (!exact(v, ['binding', 'evaluationAt', 'groups', 'preparation', 'factors']) || !utc(v.evaluationAt) ||
      !exact(v.binding, ['organizationId', 'tenderId', 'sourceRevision', 'profileVersion', 'reviewSnapshotHash', 'currentReviewVersions', ...(Object.hasOwn(v.binding ?? {}, 'scoreAdapterVersion') ? ['scoreAdapterVersion'] : [])]) ||
      (Object.hasOwn(v.binding, 'scoreAdapterVersion') && !text(v.binding.scoreAdapterVersion)) ||
      typeof v.binding.organizationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v.binding.organizationId) ||
      !text(v.binding.tenderId) || !text(v.binding.sourceRevision) || !integer(v.binding.profileVersion, 1) || !hashText(v.binding.reviewSnapshotHash) ||
      !(exact(v.binding.currentReviewVersions, REVIEW_KEYS)||exact(v.binding.currentReviewVersions,REVIEW_KEYS.filter(k=>k!=='REGION.jointAlternativeSatisfied'))) || !Object.values(v.binding.currentReviewVersions).every(x => integer(x)) ||
      !exact(v.groups, Object.keys(FIELDS)) || !exact(v.factors, Object.keys(WEIGHTS))) fail();
  for (const [group, fields] of Object.entries(FIELDS)) {
    const g = v.groups[group];
    if (!exact(g, ['requirement', 'facts']) || !array(g.facts, 8) || new Set(g.facts.map(f => f?.field)).size !== g.facts.length) fail();
    for (const f of g.facts) fact(f, fields);
    const r = g.requirement;
    if (r === null) continue;
    if (!exact(r, ['sourceRevision', 'status', 'evidenceRefs', 'alternatives']) || !text(r.sourceRevision) ||
        !['REVIEWED', 'UNREVIEWED', 'CONFLICT'].includes(r.status) || !array(r.alternatives, 16)) fail();
    evidence(r.evidenceRefs);
    for (const branch of r.alternatives) {
      if (!array(branch, 16) || !branch.length) fail();
      for (const c of branch) {
        if (!exact(c, ['field', 'operator', 'value']) || !text(c.field) || !Object.hasOwn(fields, c.field) || !typed(c.value, fields[c.field])) fail();
        const operators = fields[c.field] === 'number' ? ['MINIMUM'] : fields[c.field] === 'boolean' ? ['EQUALS'] : ['ANY_OF', 'ALL_OF'];
        if (!operators.includes(c.operator) || fields[c.field] === 'codes' && !c.value.length) fail();
      }
    }
  }
  const p = v.preparation;
  if (!exact(p, ['deadline', 'deadlineEvidence', 'minimumLeadDays']) || !(p.deadline === null || utc(p.deadline))) fail();
  evidence(p.deadlineEvidence);
  if (p.minimumLeadDays !== null) { fact(p.minimumLeadDays, { minimumLeadDays: 'number' }); if (p.minimumLeadDays.value > 365) fail(); }
  for (const f of Object.values(v.factors)) {
    if (f === null) continue;
    if (!exact(f, ['value', 'evidenceRefs']) || typeof f.value !== 'number' || !Number.isFinite(f.value) || f.value < 0 || f.value > 1) fail();
    evidence(f.evidenceRefs);
  }
  return v;
}
const and = states => states.includes('FAIL') ? 'FAIL' : states.includes('UNKNOWN') ? 'UNKNOWN' : 'PASS';
const or = states => states.includes('PASS') ? 'PASS' : states.every(s => s === 'FAIL') ? 'FAIL' : 'UNKNOWN';
const evidenceUnion = values => [...new Map(values.flat().map(r => [r.id, r])).values()];
function current(f, v, group) {
  return f && f.status === 'APPROVED' && f.reviewVersion > 0 && f.reviewVersion === v.binding.currentReviewVersions[`${group}.${f.field}`] && f.profileVersion === v.binding.profileVersion &&
    f.evidenceRefs.length > 0 && (f.validUntil === null || f.validUntil > v.evaluationAt);
}
function hard(group, g, v) {
  const r = g.requirement;
  if (!r || r.status !== 'REVIEWED' || r.sourceRevision !== v.binding.sourceRevision || !r.evidenceRefs.length)
    return { group, status: 'UNKNOWN', reason: 'SOURCE_REQUIREMENT_UNCONFIRMED', evidenceRefs: r?.evidenceRefs ?? [] };
  if (!r.alternatives.length) return { group, status: 'PASS', reason: 'EXPLICITLY_UNRESTRICTED', evidenceRefs: r.evidenceRefs };
  const used = [...r.evidenceRefs];
  const states = r.alternatives.map(branch => and(branch.map(c => {
    const f = g.facts.find(f => f.field === c.field);
    if (!current(f, v, group)) return 'UNKNOWN';
    used.push(...f.evidenceRefs);
    const pass = c.operator === 'MINIMUM' ? f.value >= c.value : c.operator === 'EQUALS' ? f.value === c.value
      : c.operator === 'ALL_OF' ? c.value.every(x => f.value.includes(x)) : c.value.some(x => f.value.includes(x));
    return pass ? 'PASS' : 'FAIL';
  })));
  const status = or(states);
  return { group, status, reason: status === 'PASS' ? 'REVIEWED_FACTS_MATCH' : status === 'FAIL' ? 'REVIEWED_FACTS_DO_NOT_MATCH' : 'CURRENT_FACT_EVIDENCE_MISSING', evidenceRefs: evidenceUnion([used]) };
}

/** Internal pure evaluator, not an authentication boundary or a legal opinion.
 * The caller must construct this snapshot from validated stored evidence in one
 * authorized transaction. Never accept this input directly from a browser/LLM.
 */
export function evaluateProcurementRules(raw) {
  const v = validate(raw), rules = Object.keys(FIELDS).map(group => hard(group, v.groups[group], v));
  const p = v.preparation, days = p.minimumLeadDays;
  const ready = p.deadline !== null && p.deadlineEvidence.length > 0 && current(days, v, 'PREPARATION') && p.deadline > v.evaluationAt &&
    Date.parse(p.deadline) - Date.parse(v.evaluationAt) >= days.value * 86400000;
  rules.push({ group: 'PREPARATION', status: ready ? 'PASS' : 'UNKNOWN', reason: ready ? 'PREPARATION_WINDOW_SUFFICIENT' : 'PREPARATION_UNCONFIRMED_OR_INSUFFICIENT',
    evidenceRefs: evidenceUnion([p.deadlineEvidence, days?.evidenceRefs ?? []]) });
  const eligibility = and(rules.map(r => r.status));
  const factors = Object.entries(WEIGHTS).map(([code, weight]) => {
    const f = v.factors[code], known = f !== null && f.evidenceRefs.length > 0, value = known ? f.value : 0;
    return { code, value, weight, contribution: value * weight, known, evidenceRefs: known ? f.evidenceRefs : [] };
  });
  const rankable = eligibility === 'PASS', score = rankable ? factors.reduce((sum, f) => sum + f.contribution, 0) : null;
  const rulesetVersion = v.binding.scoreAdapterVersion ? `${RULESET_VERSION}+${v.binding.scoreAdapterVersion}` : RULESET_VERSION;
  return { rulesetVersion, evaluationId: digest({ rulesetVersion, input: v }), binding: v.binding, evaluatedAt: v.evaluationAt,
    eligibility, score, rankable, priority: eligibility === 'FAIL' ? 'EXCLUSION_CANDIDATE' : !rankable ? 'ADDITIONAL_REVIEW' : score >= 80 ? 'MUST_REVIEW' : score >= 65 ? 'RECOMMENDED' : 'ADDITIONAL_REVIEW',
    factorCoverage: factors.filter(f => f.known).length / factors.length, rules, factors, scope: 'MODELLED_RULES_NOT_LEGAL_DETERMINATION' };
}
