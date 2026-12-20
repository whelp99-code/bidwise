import { WorkflowError } from './workflow.mjs';
import { isSourceMetricValues } from '../../public/source-metric-values.js';
import { isJointRegionAlternative } from '../../public/joint-region-values.js';

const FIELDS = { LICENSE: { codes: 'codes' }, REGION: { codes: 'codes' }, CERTIFICATION: { companyTypes: 'codes', certificates: 'codes' }, GOODS: { itemCodes: 'codes', directProductionCodes: 'codes' }, PERFORMANCE: { amount: 'integer', count: 'integer' }, JOINT_VENTURE: { enabled: 'boolean', partnerCodes: 'codes' } };
const fail = () => { throw new WorkflowError('VALIDATION_ERROR'); };
const object = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = (v, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
function detached(raw) {
  let nodes = 0;
  function copy(v, depth = 0) {
    if (++nodes > 20000 || depth > 12) fail();
    if (v === null || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') { if (v.length > 12288) fail(); return v; }
    const array = Array.isArray(v);
    if (!(object(v) || array && Object.getPrototypeOf(v) === Array.prototype)) fail();
    const entries = [], descriptors = Object.getOwnPropertyDescriptors(v);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (array && key === 'length') continue;
      const d = descriptors[key];
      if (typeof key !== 'string' || !Object.hasOwn(d, 'value') || !d.enumerable || array && key !== String(entries.length)) fail();
      entries.push([key, copy(d.value, depth + 1)]);
    }
    if (array && entries.length !== descriptors.length.value) fail();
    return array ? entries.map(([, v]) => v) : Object.fromEntries(entries);
  }
  const out = copy(raw); if (Buffer.byteLength(JSON.stringify(out)) > 12288) fail(); return out;
}
function groups(v) {
  if (!(exact(v, Object.keys(FIELDS))||exact(v,[...Object.keys(FIELDS),'SCORING']))) fail();
  for (const [group, types] of Object.entries({...FIELDS,...(Object.hasOwn(v,'SCORING')?{SCORING:{}}:{})})) {
    const r = v[group]; if (r === null) continue;
    if(group==='SCORING') { if(!exact(r,['values','evidence'])||!isSourceMetricValues(r.values))fail(); }
    else if (!(exact(r, ['alternatives','evidence']) || group==='REGION'&&exact(r,['alternatives','evidence','jointAlternative'])) || !Array.isArray(r.alternatives) || r.alternatives.length > 16) fail();
    if(group==='REGION'&&r.jointAlternative!=null&&(!isJointRegionAlternative(r.jointAlternative)||!r.alternatives.length||r.alternatives.length>15))fail();
    const e = r.evidence;
    if (!exact(e, ['sourceLabel','location','quote','rightsConfirmed']) || !text(e.sourceLabel, 160) || !text(e.location) || e.rightsConfirmed !== true ||
        typeof e.quote !== 'string' || !e.quote || e.quote.length > 2000 || e.quote !== e.quote.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(e.quote)) fail();
    for (const branch of r.alternatives??[]) {
      if (!Array.isArray(branch) || !branch.length || branch.length > 16) fail();
      for (const c of branch) {
        if (!exact(c, ['field','operator','value']) || !text(c.field) || !Object.hasOwn(types, c.field)) fail();
        const type = types[c.field];
        if (type === 'integer') { if (c.operator !== 'MINIMUM' || !Number.isSafeInteger(c.value) || c.value < 0) fail(); }
        else if (type === 'boolean') { if (c.operator !== 'EQUALS' || typeof c.value !== 'boolean') fail(); }
        else if (!['ANY_OF','ALL_OF'].includes(c.operator) || !Array.isArray(c.value) || !c.value.length || c.value.length > 100 || !c.value.every(x => text(x)) || new Set(c.value).size !== c.value.length) fail();
      }
    }
  }
}
export function validateTenderConditionsCommand(raw) {
  const c = detached(raw);
  if (!exact(c, ['requestId','expectedVersion','sourceRevision','type','payload']) || !uuid(c.requestId) || !Number.isInteger(c.expectedVersion) || c.expectedVersion < 0 || c.expectedVersion > 2147483646 || !text(c.sourceRevision)) fail();
  if (c.type === 'SAVE_DRAFT') { if (!exact(c.payload, ['groups'])) fail(); groups(c.payload.groups); }
  else if (!['APPROVE','REVOKE'].includes(c.type) || !exact(c.payload, ['reason']) || !text(c.payload.reason, 1000)) fail();
  return c;
}
export function validateTenderConditionsTarget(raw) {
  const v = detached(raw);
  if (!exact(v, ['principal','tenderId']) || !exact(v.principal, ['organizationId','actorId']) || !uuid(v.principal.organizationId) || !uuid(v.principal.actorId) || !text(v.tenderId)) fail();
  return v;
}
