import { createHash } from 'node:crypto';
import { evaluateProcurementRules } from '../domain/procurement-rules.mjs';
import { deriveWorkspaceScoreFactors } from './workspace-score-factors.mjs';
import { SCORE_ADAPTER_VERSION } from '../../public/score-contract.js';
import { deriveJointRegionFact } from './workspace-joint-region.mjs';
const fields={LICENSE:['codes'],REGION:['codes','jointAlternativeSatisfied'],CERTIFICATION:['companyTypes','certificates'],GOODS:['itemCodes','directProductionCodes'],PERFORMANCE:['amount','count'],JOINT_VENTURE:['enabled','partnerCodes'],PREPARATION:['minimumLeadDays']};
const factorKeys=['DOMAIN_SIMILARITY','PERFORMANCE_MATCH','REGION_FIT','AMOUNT_FIT','AGENCY_EXPERIENCE','DELIVERY_READINESS'];
const sha=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
// INTERNAL ONLY: validated canonical source/company/conditions from ONE caller RR.
// Six factors use source-scoped, currently approved evidence; never free totals.
export function projectWorkspaceRules({item,company,conditions,evaluationAt,agencyCode=null}) {
  const p=company.profile;
  if(!p)return item.derived;
  const versions=Object.fromEntries(Object.entries(fields).flatMap(([g,fs])=>fs.map(f=>[`${g}.${f}`,0])));
  function fact(group,field){
    if(group==='PERFORMANCE')return null; // free totals have no source-comparable scope
    const f=p.facts.find(f=>f.kind===`${group}.${field}`),r=f&&company.reviews.items.find(r=>r.factId===f.id);
    if(!f||!r)return null;
    versions[`${group}.${field}`]=r.version;
    const current=company.reviews.profileVersion===p.version&&r.profileVersion===p.version&&r.evidenceId===f.evidenceRef&&r.reviewedAt!==null&&r.reviewedAt<=evaluationAt&&p.updatedAt<=evaluationAt;
    return {field,value:f.value,profileVersion:p.version,reviewVersion:r.version,status:current?r.status:'PENDING',validUntil:f.validUntil,evidenceRefs:current&&r.contentHash?[{id:f.evidenceRef,hash:r.contentHash}]:[]};
  }
  const c=conditions.requirements;
  const groups=Object.fromEntries(Object.entries(fields).filter(([g])=>g!=='PREPARATION').map(([g,fs])=>{
    const required=c?.groups[g],reviewed=c?.effectiveStatus==='APPROVED'&&c.recordedAt<=evaluationAt;
    return [g,{facts:fs.map(f=>fact(g,f)).filter(Boolean),requirement:required?{
      sourceRevision:c.sourceRevision,status:reviewed?'REVIEWED':conditions.sourceStatus==='CONFLICT'?'CONFLICT':'UNREVIEWED',
      alternatives:required.alternatives,evidenceRefs:[{id:`condition:${sha([item.id,c.version,g])}`,hash:sha(required.evidence)}]
    }:null}];
  }));
  const preparation={deadline:item.official.deadline,deadlineEvidence:[{id:`source:${sha(item.source.sourceRecordId)}`,hash:item.official.revisionHash}],minimumLeadDays:fact('PREPARATION','minimumLeadDays')};
  const input={binding:{organizationId:company.organizationId,tenderId:item.id,sourceRevision:item.source.revisionId,profileVersion:p.version,scoreAdapterVersion:SCORE_ADAPTER_VERSION,
    reviewSnapshotHash:sha([company.snapshotHash,c?.payloadHash??null,c?.effectiveStatus??null,conditions.sourceStatus]),currentReviewVersions:versions},evaluationAt,groups,preparation,factors:Object.fromEntries(factorKeys.map(k=>[k,null]))};
  const direct=evaluateProcurementRules(input),joint=c?.groups.REGION?.jointAlternative;
  if(joint&&groups.REGION.requirement){
    const r=groups.REGION.requirement;
    r.alternatives=[...r.alternatives,[{field:'jointAlternativeSatisfied',operator:'EQUALS',value:true}]];
    r.evidenceRefs=[...r.evidenceRefs,{id:`joint-region:${sha([item.id,c.version])}`,hash:sha(joint)}];
    const f=deriveJointRegionFact({company,item,conditions,evaluationAt,jointStatus:direct.rules.find(r=>r.group==='JOINT_VENTURE').status});
    if(f){groups.REGION.facts.push(f);versions['REGION.jointAlternativeSatisfied']=f.reviewVersion;}
  }
  const derived=deriveWorkspaceScoreFactors({item,company,conditions,evaluationAt,agencyCode,ruleInput:input,hardResult:evaluateProcurementRules(input),directRegionStatus:direct.rules.find(r=>r.group==='REGION').status});
  if(derived.qualifying?.status==='KNOWN'){
    const f=p.facts.find(f=>f.kind==='PERFORMANCE.contracts'),r=company.reviews.items.find(r=>r.factId===f.id);
    for(const [field,value]of [['count',derived.qualifying.count],['amount',derived.qualifying.amountWon]]){
      versions[`PERFORMANCE.${field}`]=r.version;
      groups.PERFORMANCE.facts.push({field,value,profileVersion:p.version,reviewVersion:r.version,status:'APPROVED',validUntil:f.validUntil,evidenceRefs:[...derived.qualifying.evidenceRefs,...derived.contextRefs]});
    }
  }
  input.factors=derived.factors;
  const result=evaluateProcurementRules(input);
  return {eligibility:result.eligibility,score:result.score,priority:result.priority,stage:'RULES_AND_FACTORS',scope:result.scope,
    evaluationId:result.evaluationId,evaluatedAt:result.evaluatedAt,rulesetVersion:result.rulesetVersion,scoreAdapterVersion:SCORE_ADAPTER_VERSION,factorCoverage:result.factorCoverage,
    factors:result.factors.map(({code,value,weight,contribution,known})=>({code,value,weight,contribution,known,reason:derived.reasons[code]})),
    rules:result.rules.map(({group,status,reason})=>({group,status,reason}))};
}
