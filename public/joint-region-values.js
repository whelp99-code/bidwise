// Human-declared, source-specific partner evidence; never legal eligibility.
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v === v.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
const exact = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
export const JOINT_REGION_EXAMPLE = Object.freeze({proofs:Object.freeze([Object.freeze({tenderId:'공고 내부 ID',sourceRevision:'원천 revision',partnerCode:'파트너 공식 코드',codeSystem:'지역 코드 체계·버전',regionCodes:Object.freeze(['001'])})])});
// Server callers must first detach plain JSON, rejecting getters/prototypes.
export function isJointRegionProofs(v) {
  if(!exact(v,['proofs']) || !Array.isArray(v.proofs) || !v.proofs.length || v.proofs.length > 20)return false;
  const seen = new Set();
  for(const p of v.proofs){
    if(!exact(p,['tenderId','sourceRevision','partnerCode','codeSystem','regionCodes']) || !['tenderId','sourceRevision','partnerCode','codeSystem'].every(k=>text(p[k])) || !Array.isArray(p.regionCodes) || !p.regionCodes.length || p.regionCodes.length>20 || !p.regionCodes.every(text) || new Set(p.regionCodes).size!==p.regionCodes.length)return false;
    const key=JSON.stringify([p.tenderId,p.sourceRevision,p.partnerCode,p.codeSystem]);
    if(seen.has(key))return false;
    seen.add(key);
  }
  return true;
}

export function isJointRegionAlternative(v) {
  if(!exact(v,['codeSystem','operator','regionCodes','evidence'])||!text(v.codeSystem)||!['ANY_OF','ALL_OF'].includes(v.operator)||!Array.isArray(v.regionCodes)||!v.regionCodes.length||v.regionCodes.length>20||!v.regionCodes.every(text)||new Set(v.regionCodes).size!==v.regionCodes.length)return false;
  const e=v.evidence;
  return exact(e,['sourceLabel','location','quote','rightsConfirmed'])&&text(e.sourceLabel)&&e.sourceLabel.length<=160&&text(e.location)&&e.rightsConfirmed===true&&typeof e.quote==='string'&&e.quote.length>0&&e.quote.length<=2000&&e.quote===e.quote.trim()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(e.quote);
}
