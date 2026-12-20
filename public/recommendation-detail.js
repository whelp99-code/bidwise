const names={DOMAIN_SIMILARITY:'사업 분야 일치',PERFORMANCE_MATCH:'최근 3년 유사 실적',REGION_FIT:'지역 조건',AMOUNT_FIT:'선호 금액 범위',AGENCY_EXPERIENCE:'발주기관 수행 경험',DELIVERY_READINESS:'준비기간·가용인력'};
const groups={LICENSE:'면허·업종',REGION:'지역',CERTIFICATION:'기업·인증',GOODS:'물품·직접생산',PERFORMANCE:'실적·금액',JOINT_VENTURE:'공동수급',PREPARATION:'준비기간'};
const status={PASS:'규칙 충족',FAIL:'규칙 불충족',UNKNOWN:'근거 미확인'};
const reason={REVIEWED_KEYWORD_CATEGORY_AXES:'승인된 키워드·분류를 공고와 비교',DOMAIN_AXES_UNCONFIRMED:'키워드 또는 분류 근거 미확인',SIMILAR_CONTRACTS_LAST_THREE_YEARS:'기간·분야가 일치하는 완료 계약',DIRECT_REGION_RULE_RESULT:'검토된 지역 조건의 직접 충족 여부',REGION_UNCONFIRMED:'지역 조건 또는 회사 소재지 미확인',DECLARED_WON_RANGE_25_PERCENT:'회사 선호 금액·±25% 범위 비교',WON_RANGE_UNCONFIRMED:'원화 금액 또는 양쪽 선호 범위 미확인',SCOPED_AGENCY_CONTRACT_COUNTS:'같은 기관 또는 같은 기관군 실적',AGENCY_SCOPE_UNCONFIRMED:'기관·기관군 또는 실적 범위 미확인',EXPLICIT_CAPACITY_OR_TIME_SHORTAGE:'준비기간 또는 가용인력 부족',TIME_AND_STAFF_SATISFIED:'준비기간·가용인력 모두 충족',ONE_DELIVERY_AXIS_UNCONFIRMED:'준비기간·가용인력 중 한 항목 미확인',DELIVERY_UNCONFIRMED:'준비기간·가용인력 모두 미확인'};
const el=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
reason.REVIEWED_JOINT_REGION_ALTERNATIVE='원문이 허용한 공동수급 지역 대안과 같은 파트너의 승인 근거 일치';
import { hasCurrentScoreVersion, SCORE_WEIGHTS } from './score-contract.js';
export function mountRecommendationDetail(host,derived){
 if(!derived||derived.stage!=='RULES_AND_FACTORS')return;
 const root=document.createElement('section');root.className='drawer-section recommendation-detail';root.setAttribute('aria-label','추천 점수와 근거');
 root.append(el('h3','추천 점수와 근거'),el('p','입력·검토된 자료에 대한 규칙 계산입니다. 법적 참여 자격, 낙찰 가능성 또는 수익을 보증하지 않습니다. 자동 참여·제외하지 않습니다.'));
 if(!['PASS','FAIL','UNKNOWN'].includes(derived.eligibility)||!Array.isArray(derived.factors)||derived.factors.length!==6||!Array.isArray(derived.rules)||derived.rules.length!==7||!Number.isFinite(derived.factorCoverage)||derived.factorCoverage<0||derived.factorCoverage>1){root.append(el('p','평가 응답을 확인할 수 없습니다. 다시 조회하세요.'));host.append(root);return;}
 if(!hasCurrentScoreVersion(derived)){root.append(el('p','평가 버전이 변경되었습니다. 화면을 새로고침하세요.'));host.append(root);return;}
 const unique=new Set(),weights=Object.values(SCORE_WEIGHTS);
 for(const [i,f]of derived.factors.entries())if(!f||!Object.hasOwn(names,f.code)||f.code!==Object.keys(names)[i]||unique.has(f.code)||typeof f.known!=='boolean'||!Number.isFinite(f.value)||f.value<0||f.value>1||f.weight!==weights[i]||f.contribution!==f.value*f.weight||!f.known&&f.value!==0){root.append(el('p','평가 응답을 확인할 수 없습니다. 다시 조회하세요.'));host.append(root);return;}else unique.add(f.code);
 const known=derived.factors.filter(f=>f.known).length,total=derived.factors.reduce((n,f)=>n+f.contribution,0);
 const ruleSet=new Set(derived.rules.map(r=>r?.group));
 const aggregate=derived.rules.some(r=>r?.status==='FAIL')?'FAIL':derived.rules.some(r=>r?.status==='UNKNOWN')?'UNKNOWN':'PASS';
 if(aggregate!==derived.eligibility||known/6!==derived.factorCoverage||(derived.eligibility==='PASS'?derived.score!==total:derived.score!==null)||ruleSet.size!==7||derived.rules.some(r=>!Object.hasOwn(groups,r?.group)||!Object.hasOwn(status,r?.status))){root.append(el('p','평가 응답을 확인할 수 없습니다. 다시 조회하세요.'));host.append(root);return;}
 const verdict=derived.eligibility==='PASS'?`${derived.score.toFixed(1)}점 / 100점`:'점수 산출 보류';
 root.append(el('p',`${status[derived.eligibility]} · ${verdict} · 근거 확인 ${known}/6개`),el('p','미확정 요소는 점수에 0으로 반영하며, 확인된 요소만으로 100점 환산하지 않습니다.'));
 const list=document.createElement('ul');
 for(const f of derived.factors)list.append(el('li',`${names[f.code]}: ${f.known?`${f.contribution.toFixed(1)} / ${f.weight}점`:`미확정 (0 / ${f.weight}점)`} — ${reason[f.reason]??'공고·회사 자료의 범위 또는 현재 승인 근거를 확인하세요.'}`));
 root.append(list,el('h4','참여 조건별 판정'));
 const rules=document.createElement('ul');for(const r of derived.rules)rules.append(el('li',`${groups[r.group]}: ${status[r.status]}`));root.append(rules);
 host.append(root);
}
