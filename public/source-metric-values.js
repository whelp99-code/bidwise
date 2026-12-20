import { metricDay } from './company-metric-values.js';
export const SOURCE_METRIC_DEFAULTS=Object.freeze({categoryCodes:null,agencyGroupCode:null,staffFrom:null,staffThrough:null,requiredStaff:null,performanceFrom:null,performanceThrough:null});
const text=v=>typeof v==='string'&&v.length>0&&v.length<=200&&v===v.trim()&&!/[\u0000-\u001f\u007f]/.test(v);
export function isSourceMetricValues(v){
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==7||!Object.keys(SOURCE_METRIC_DEFAULTS).every(k=>Object.hasOwn(v,k)))return false;
 return (v.categoryCodes===null||Array.isArray(v.categoryCodes)&&v.categoryCodes.length>0&&v.categoryCodes.length<=20&&v.categoryCodes.every(text)&&new Set(v.categoryCodes).size===v.categoryCodes.length)
  &&(v.agencyGroupCode===null||text(v.agencyGroupCode))
  &&['staffFrom','staffThrough','performanceFrom','performanceThrough'].every(k=>v[k]===null||metricDay(v[k]))
  &&(v.staffFrom===null||v.staffThrough===null||v.staffFrom<=v.staffThrough)
  &&(v.performanceFrom===null||v.performanceThrough===null||v.performanceFrom<=v.performanceThrough)
  &&(v.requiredStaff===null||Number.isSafeInteger(v.requiredStaff)&&v.requiredStaff>=0&&v.requiredStaff<=100000);
}
