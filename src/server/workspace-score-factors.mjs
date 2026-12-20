import { createHash } from 'node:crypto';
import { deriveScopedCompanyMetrics } from '../domain/company-metrics.mjs';
import { SOURCE_METRIC_DEFAULTS } from '../../public/source-metric-values.js';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const refs=(...lists)=>[...new Map(lists.flat().map(r=>[r.id,r])).values()];
// INTERNAL: validated stored company/conditions and canonical source in caller RR.
export function deriveWorkspaceScoreFactors({item,company,conditions,evaluationAt,agencyCode,ruleInput,hardResult,directRegionStatus=null}){
 const current=conditions.requirements?.effectiveStatus==='APPROVED'&&conditions.requirements.recordedAt<=evaluationAt;
 const context=current?conditions.requirements.groups.SCORING:null;
 const values=context?.values??SOURCE_METRIC_DEFAULTS;
 const sourceRef={id:`source:${hash(item.source.sourceRecordId)}`,hash:item.official.revisionHash};
 const contextRefs=context?[{id:`scoring:${hash([item.id,conditions.requirements.version])}`,hash:hash(context)}]:[];
 const day=new Date(Date.parse(evaluationAt)+9*3600000).toISOString().slice(0,10),year=+day.slice(0,4)-3;
 // Calendar anniversary, leap-day clamps to last day of the target month.
 const month=+day.slice(5,7),d=Math.min(+day.slice(8),new Date(Date.UTC(year,month,0)).getUTCDate());
 const from=`${String(year).padStart(4,'0')}-${day.slice(5,7)}-${String(d).padStart(2,'0')}`;
 const p=company.profile;
 const profile={preferences:p.preferences,facts:p.facts};
 const scope={periodFrom:from,periodThrough:day,categoryCodes:values.categoryCodes,agencyCode,agencyGroupCode:values.agencyGroupCode,staffFrom:values.staffFrom,staffThrough:values.staffThrough,requiredStaff:values.requiredStaff};
 const input={evaluationAt,profileVersion:p.version,profile,reviews:p.updatedAt<=evaluationAt?company.reviews:{...company.reviews,items:[]},scope};
 const metrics=deriveScopedCompanyMetrics(input);
 const qualifying=values.performanceFrom!==null&&values.performanceThrough!==null?deriveScopedCompanyMetrics({...input,scope:{...scope,periodFrom:values.performanceFrom,periodThrough:values.performanceThrough}}).performance:null;
 const factors={},reasons={};
 function set(key,value,evidence,reason){factors[key]=value===null?null:{value,evidenceRefs:refs(evidence)};reasons[key]=reason;}
 const kw=metrics.domain['BUSINESS.keywords'],cat=metrics.domain['BUSINESS.categoryCodes'];
 const domainKnown=kw.status==='KNOWN'&&cat.status==='KNOWN'&&typeof item.official.title==='string'&&values.categoryCodes!==null;
 const keyword=domainKnown&&kw.value.some(k=>item.official.title.normalize('NFKC').toLocaleLowerCase('ko').includes(k.normalize('NFKC').toLocaleLowerCase('ko'))),category=domainKnown&&cat.value.some(c=>values.categoryCodes.includes(c));
 set('DOMAIN_SIMILARITY',domainKnown?(Number(keyword)+Number(category))/2:null,refs(kw.evidenceRefs,cat.evidenceRefs,contextRefs,[sourceRef]),domainKnown?'REVIEWED_KEYWORD_CATEGORY_AXES':'DOMAIN_AXES_UNCONFIRMED');
 const perf=metrics.performance;
 set('PERFORMANCE_MATCH',perf.status==='KNOWN'?(perf.count>=3?1:perf.count>=1?.5:0):null,refs(perf.evidenceRefs,contextRefs,[sourceRef]),perf.status==='KNOWN'?'SIMILAR_CONTRACTS_LAST_THREE_YEARS':perf.reason);
 const region=hardResult.rules.find(r=>r.group==='REGION');
 const jointOnly=region.status==='PASS'&&directRegionStatus!==null&&directRegionStatus!=='PASS';
 set('REGION_FIT',region.status==='PASS'?(jointOnly?.5:1):region.status==='FAIL'?0:null,region.evidenceRefs,jointOnly?'REVIEWED_JOINT_REGION_ALTERNATIVE':region.status==='UNKNOWN'?'REGION_UNCONFIRMED':'DIRECT_REGION_RULE_RESULT');
 const {amountMin:min,amountMax:max}=p.preferences,a=item.official.amount;
 const amountKnown=p.updatedAt<=evaluationAt&&item.official.category!=='외자'&&[a,min,max].every(Number.isSafeInteger)&&a>=0&&min>=0&&max>=min;
 const amountFit=amountKnown?(a>=min&&a<=max?1:BigInt(a)*4n>=BigInt(min)*3n&&BigInt(a)*4n<=BigInt(max)*5n?.5:0):null;
 set('AMOUNT_FIT',amountFit,[sourceRef,{id:`preferences:${hash([company.organizationId,p.version])}`,hash:hash(p.preferences)}],amountKnown?'DECLARED_WON_RANGE_25_PERCENT':'WON_RANGE_UNCONFIRMED');
 const ag=metrics.agency;
 const agencyFit=ag.status!=='KNOWN'?null:ag.sameAgencyCount>=2?1:ag.sameAgencyCount===1||ag.similarAgencyCount>0?.5:ag.similarAgencyCount===null?null:0;
 set('AGENCY_EXPERIENCE',agencyFit,refs(ag.evidenceRefs,contextRefs,[sourceRef]),agencyFit===null?'AGENCY_SCOPE_UNCONFIRMED':'SCOPED_AGENCY_CONTRACT_COUNTS');
 const minimum=ruleInput.preparation.minimumLeadDays;
 const prep=minimum?.status==='APPROVED'&&minimum.reviewVersion>0&&minimum.evidenceRefs.length&&(minimum.validUntil===null||minimum.validUntil>evaluationAt)&&ruleInput.preparation.deadline!==null?Date.parse(ruleInput.preparation.deadline)>Date.parse(evaluationAt)&&Date.parse(ruleInput.preparation.deadline)-Date.parse(evaluationAt)>=minimum.value*86400000:null;
 const staff=metrics.staff.status==='KNOWN'?metrics.staff.meets:null;
 const delivery=prep===false||staff===false?0:prep===true&&staff===true?1:prep===true||staff===true?.5:null;
 set('DELIVERY_READINESS',delivery,refs(minimum?.evidenceRefs??[],metrics.staff.evidenceRefs,contextRefs,[sourceRef]),delivery===null?'DELIVERY_UNCONFIRMED':delivery===0?'EXPLICIT_CAPACITY_OR_TIME_SHORTAGE':delivery===1?'TIME_AND_STAFF_SATISFIED':'ONE_DELIVERY_AXIS_UNCONFIRMED');
 return {factors,reasons,qualifying,contextRefs};
}
