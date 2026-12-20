import { createHash } from 'node:crypto';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
// INTERNAL: already validated company/source in the caller's authorized RR.
// Returns only a derived evaluator fact, not public company proof details.
export function deriveJointRegionFact({company,item,conditions,evaluationAt,jointStatus}) {
  const c=conditions.requirements,j=c?.groups.REGION?.jointAlternative,p=company.profile;
  if(!p||!j||conditions.sourceStatus!=='CURRENT'||c.sourceRevision!==item.source.revisionId||c.effectiveStatus!=='APPROVED'||c.recordedAt>evaluationAt||p.updatedAt>evaluationAt||jointStatus!=='PASS')return null;
  function approved(kind){
    const f=p.facts.find(f=>f.kind===kind),r=f&&company.reviews.items.find(r=>r.factId===f.id);
    if(!f||!r||company.reviews.profileVersion!==p.version||r.profileVersion!==p.version||r.evidenceId!==f.evidenceRef||r.status!=='APPROVED'||r.version<1||typeof r.reviewedAt!=='string'||r.reviewedAt>evaluationAt||!f.evidenceRef||!/^[a-f0-9]{64}$/.test(r.contentHash)||f.validUntil!==null&&f.validUntil<=evaluationAt)return null;
    return {f,r};
  }
  const enabled=approved('JOINT_VENTURE.enabled'),partners=approved('JOINT_VENTURE.partnerCodes'),proof=approved('JOINT_VENTURE.regionProofs');
  if(!enabled||enabled.f.value!==true||!partners||!partners.f.value.length||!proof)return null;
  const candidates=partners.f.value.map(code=>proof.f.value.proofs.find(x=>x.tenderId===item.id&&x.sourceRevision===item.source.revisionId&&x.partnerCode===code&&x.codeSystem===j.codeSystem));
  const matches=row=>row&&(j.operator==='ANY_OF'?j.regionCodes.some(x=>row.regionCodes.includes(x)):j.regionCodes.every(x=>row.regionCodes.includes(x)));
  const value=candidates.some(matches)?true:candidates.every(Boolean)?false:null;
  if(value===null)return null;
  const facts=[enabled,partners,proof],expires=facts.map(x=>x.f.validUntil).filter(Boolean).sort();
  const refs=facts.map(x=>({id:x.f.evidenceRef,hash:x.r.contentHash}));
  refs.push({id:`joint-region:${hash([item.id,c.version])}`,hash:hash(j)});
  return {field:'jointAlternativeSatisfied',value,profileVersion:p.version,reviewVersion:proof.r.version,status:'APPROVED',validUntil:expires[0]??null,evidenceRefs:[...new Map(refs.map(x=>[x.id,x])).values()]};
}
