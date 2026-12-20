// Structured declarations. A valid value is not evidence approval or legal eligibility.
const object = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k=>Object.hasOwn(v,k));
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v);
export const metricDay = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00.000Z`)) && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0,10) === v;
const codes = v => Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every(text) && new Set(v).size === v.length;
export function isContractCoverage(value) {
  if (!exact(value,['coverage','contracts']) || !exact(value.coverage,['from','through','categoryCodes','complete']) || !metricDay(value.coverage.from) || !metricDay(value.coverage.through) || value.coverage.from > value.coverage.through || !codes(value.coverage.categoryCodes) || value.coverage.complete !== true || !Array.isArray(value.contracts) || value.contracts.length > 20) return false;
  const c=value.coverage, seen=new Set();
  return value.contracts.every(r=>{
    if (!exact(r,['contractId','categoryCodes','agencyCode','agencyGroupCode','completedOn','amountWon']) || !text(r.contractId) || seen.has(r.contractId) || !codes(r.categoryCodes) || !r.categoryCodes.every(k=>c.categoryCodes.includes(k)) || !text(r.agencyCode) || !(r.agencyGroupCode===null||text(r.agencyGroupCode)) || !metricDay(r.completedOn) || r.completedOn<c.from || r.completedOn>c.through || !Number.isSafeInteger(r.amountWon) || r.amountWon<0) return false;
    seen.add(r.contractId);return true;
  });
}
export function isStaffAvailability(v) {
  return exact(v,['from','through','availableStaff']) && metricDay(v.from) && metricDay(v.through) && v.from<=v.through && Number.isSafeInteger(v.availableStaff) && v.availableStaff>=0 && v.availableStaff<=100000;
}
export const METRIC_EXAMPLES = Object.freeze({
  contracts: { coverage: { from:'2023-09-09',through:'2026-09-09',categoryCodes:['001'],complete:true }, contracts:[{contractId:'계약 식별자',categoryCodes:['001'],agencyCode:'기관 코드',agencyGroupCode:null,completedOn:'2026-01-10',amountWon:1000000}] },
  staff: { from:'2026-09-09',through:'2026-09-30',availableStaff:2 },
});
