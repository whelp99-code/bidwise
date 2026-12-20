import { WorkflowError } from './workflow.mjs';
import { COMPANY_FACT_TYPES, isCompanyFactValue } from '../../public/company-fact-types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = () => { throw new WorkflowError('VALIDATION_ERROR'); };
const own = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => own(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
const utc = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const number = (v, max) => v === null || (Number.isSafeInteger(v) && v >= 0 && v <= max);

// Reject non-JSON/accessors before cloning. Never execute caller getters or toJSON.
function json(value, depth = 0) {
  if (depth > 8) fail();
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  const array = Array.isArray(value);
  if (!(own(value) || (array && Object.getPrototypeOf(value) === Array.prototype))) fail();
  const entries = [], descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (array && key === 'length') continue;
    const d = descriptors[key];
    if (typeof key !== 'string' || !Object.hasOwn(d, 'value') || !d.enumerable || (array && key !== String(entries.length))) fail();
    entries.push([key, json(d.value, depth + 1)]);
  }
  if (array && entries.length !== descriptors.length.value) fail();
  return array ? entries.map(([, v]) => v) : Object.fromEntries(entries);
}
export function validateCompanyProfile(raw) {
  const value = json(raw);
  if (!exact(value, ['preferences','facts']) || !exact(value.preferences, ['keywords','regions','amountMin','amountMax','minimumLeadDays'])) fail();
  const p = value.preferences;
  for (const key of ['keywords','regions']) if (!Array.isArray(p[key]) || p[key].length > 20 || p[key].some(v => !text(v, 80)) || new Set(p[key]).size !== p[key].length) fail();
  if (!number(p.amountMin, Number.MAX_SAFE_INTEGER) || !number(p.amountMax, Number.MAX_SAFE_INTEGER) || !number(p.minimumLeadDays, 365) ||
      (p.amountMin !== null && p.amountMax !== null && p.amountMin > p.amountMax)) fail();
  if (!Array.isArray(value.facts) || value.facts.length > 32 || new Set(value.facts.map(f => f?.id)).size !== value.facts.length) fail();
  const typedKinds = new Set();
  for (const f of value.facts) {
    if (!exact(f, ['id','kind','value','evidenceRef','validUntil']) || !UUID.test(f.id) ||
        !isCompanyFactValue(f.kind, f.value) || (f.evidenceRef !== null && !UUID.test(f.evidenceRef)) || (f.validUntil !== null && !utc(f.validUntil))) fail();
    if (COMPANY_FACT_TYPES[f.kind].type !== 'text') {
      if (typedKinds.has(f.kind)) fail();
      typedKinds.add(f.kind);
    }
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 8192) fail();
  return value;
}
export function validateCompanyProfilePrincipal(raw) {
  const p = json(raw);
  if (!exact(p, ['organizationId','actorId']) || !UUID.test(p.organizationId) || !UUID.test(p.actorId)) fail();
  return p;
}
export function validateCompanyProfileCommand(raw) {
  const c = json(raw);
  if (!exact(c, ['expectedVersion','requestId','profile']) || !Number.isInteger(c.expectedVersion) || c.expectedVersion < 0 || c.expectedVersion > 2147483646 || !UUID.test(c.requestId)) fail();
  return { expectedVersion: c.expectedVersion, requestId: c.requestId, profile: validateCompanyProfile(c.profile) };
}
export function validateCompanyEvidenceCommand(raw) {
  const c = json(raw);
  if (!exact(c, ['requestId','sourceLabel','contentText','rightsConfirmed']) || !UUID.test(c.requestId) || !text(c.sourceLabel, 160) ||
      typeof c.contentText !== 'string' || !c.contentText || c.contentText !== c.contentText.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(c.contentText) || Buffer.byteLength(c.contentText) > 12000 || c.rightsConfirmed !== true) fail();
  return c;
}
export function validateCompanyReviewCommand(raw) {
  const c = json(raw);
  if (!exact(c, ['requestId','profileVersion','factId','expectedVersion','action','reason']) || !UUID.test(c.requestId) || !UUID.test(c.factId) ||
      !Number.isInteger(c.profileVersion) || c.profileVersion < 1 || c.profileVersion > 2147483647 || !Number.isInteger(c.expectedVersion) || c.expectedVersion < 0 || c.expectedVersion > 2147483646 ||
      !['APPROVE','REVOKE'].includes(c.action) || !text(c.reason, 1000)) fail();
  return c;
}
