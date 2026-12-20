// Shared data declarations only. Typed input is not verified evidence or eligibility.
import { isContractCoverage, isStaffAvailability, METRIC_EXAMPLES } from './company-metric-values.js';
import { isJointRegionProofs, JOINT_REGION_EXAMPLE } from './joint-region-values.js';
export const COMPANY_FACT_TYPES = Object.freeze(Object.fromEntries(Object.entries({
  LICENSE: { label: '면허·업종 (기존 자유기술)', type: 'text' },
  REGISTERED_REGION: { label: '등록 소재지 (기존 자유기술)', type: 'text' },
  PAST_PERFORMANCE: { label: '수행 실적 (기존 자유기술)', type: 'text' },
  'LICENSE.codes': { label: '면허·업종 코드', type: 'codes' },
  'REGION.codes': { label: '등록 소재지 코드', type: 'codes' },
  'CERTIFICATION.companyTypes': { label: '기업 구분 코드', type: 'codes' },
  'CERTIFICATION.certificates': { label: '인증 코드', type: 'codes' },
  'GOODS.itemCodes': { label: '세부품명 코드', type: 'codes' },
  'GOODS.directProductionCodes': { label: '직접생산 코드', type: 'codes' },
  'PERFORMANCE.amount': { label: '실적 금액 (원·적용 범위는 증빙에 명시)', type: 'integer', max: Number.MAX_SAFE_INTEGER },
  'PERFORMANCE.count': { label: '실적 건수 (적용 범위는 증빙에 명시)', type: 'integer', max: Number.MAX_SAFE_INTEGER },
  'JOINT_VENTURE.enabled': { label: '공동수급 가능 여부', type: 'boolean' },
  'JOINT_VENTURE.partnerCodes': { label: '공동수급 파트너 코드', type: 'codes' },
  'JOINT_VENTURE.regionProofs': { label: '공고별 공동수급 파트너 지역 근거 (JSON)', type: 'jointRegions' },
  'PREPARATION.minimumLeadDays': { label: '내부 최소 준비기간 (일·검토 대상 사실)', type: 'integer', max: 365 },
  'BUSINESS.keywords': { label: '검토 대상 사업 키워드', type: 'codes' },
  'BUSINESS.categoryCodes': { label: '검토 대상 사업 분류 코드', type: 'codes' },
  'PERFORMANCE.contracts': { label: '기간·분야별 계약 실적 목록 (JSON)', type: 'contracts' },
  'CAPACITY.staff': { label: '기간별 가용인력 (JSON·개인명 금지)', type: 'staff' },
}).map(([kind, spec]) => [kind, Object.freeze(spec)])));
const specFor = kind => typeof kind === 'string' && Object.hasOwn(COMPANY_FACT_TYPES, kind) ? COMPANY_FACT_TYPES[kind] : null;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
// Server callers first detach JSON to reject accessors and non-JSON values.
export function isCompanyFactValue(kind, value) {
  const spec = specFor(kind);
  if (!spec) return false;
  if (spec.type === 'text') return text(value);
  if (spec.type === 'integer') return Number.isSafeInteger(value) && value >= 0 && value <= spec.max;
  if (spec.type === 'boolean') return typeof value === 'boolean';
  if (spec.type === 'contracts') return isContractCoverage(value);
  if (spec.type === 'staff') return isStaffAvailability(value);
  if (spec.type === 'jointRegions') return isJointRegionProofs(value);
  return Array.isArray(value) && value.length <= 100 && value.every(v => text(v) && v !== '[]') && new Set(value).size === value.length;
}
export function companyFactHint(kind) {
  const type = specFor(kind)?.type;
  if (type === 'jointRegions') return `공고 내부 ID·원천 revision·파트너 공식 코드·지역 코드 체계와 버전을 정확히 적으세요. 각 행의 모든 지역은 같은 파트너의 근거여야 합니다. 최대 20행, 프로필 전체 8KiB입니다. 별도 증빙을 연결하고 검토해야 하며, 이 등록만으로 공동수급 허용 또는 지역 조건 충족이 확정되지 않습니다. 개인명·연락처를 입력하지 마세요. JSON 예: ${JSON.stringify(JOINT_REGION_EXAMPLE)}`;
  if (['contracts','staff'].includes(type)) return `${type === 'contracts' ? '지정 기간·분야의 전체 완료 계약을 누락 없이 선언해야 합니다. 날짜는 한국 달력 기준 YYYY-MM-DD, 금액은 원 단위 정수입니다. 최대 20건이며 프로필 전체 8KiB 제한을 넘으면 나누어 누락 등록하지 마세요. 범위가 불완전하면 이 유형으로 등록하지 마세요.' : '업무 수행 기간 전체에 가용한 인원수입니다. 개인명·연락처는 입력하지 마세요. 날짜는 한국 달력 기준 YYYY-MM-DD입니다.'} JSON 예: ${JSON.stringify(METRIC_EXAMPLES[type])}`;
  return type === 'codes' ? '공식 코드를 한 줄에 하나씩 입력하세요. 선행 0은 보존합니다. 없음을 직접 선언하려면 []를 입력하세요. 빈칸은 미입력이며 저장할 수 없습니다.'
    : type === 'integer' ? `0 이상의 정수만 입력하세요${kind === 'PREPARATION.minimumLeadDays' ? ' (최대 365일)' : ''}. 빈칸은 0이 아닙니다. 실적의 기간·종류·공고별 적용 범위는 증빙에 명시해야 합니다.`
    : type === 'boolean' ? '가능은 true, 불가는 false를 명시하세요. 빈칸을 false로 간주하지 않습니다.'
    : '자유기술 내용입니다. 기존 이름이나 선호 조건을 공식 코드로 자동 변환하지 않습니다.';
}
export function parseCompanyFactValue(kind, input) {
  const spec = specFor(kind);
  if (!spec || typeof input !== 'string' || !input.trim()) throw new Error('사실 종류와 입력 내용을 확인하세요.');
  const raw = spec.type === 'text' ? input.trim() : input; let value;
  if (spec.type === 'codes') value = raw === '[]' ? [] : raw.split(/\r?\n/);
  else if (spec.type === 'integer') value = /^\d+$/.test(raw) ? Number(raw) : null;
  else if (spec.type === 'boolean') value = raw === 'true' ? true : raw === 'false' ? false : null;
  else if (['contracts','staff','jointRegions'].includes(spec.type)) { try { value = parseUniqueJSON(raw); } catch { throw new Error('중복 키 없이 예시에 맞는 JSON 객체를 입력하세요.'); } }
  else value = raw;
  if (!isCompanyFactValue(kind, value)) throw new Error('사실 입력 형식·중복·길이·허용 범위를 확인하세요.');
  return value;
}
// JSON.parse validates grammar first; this lexical pass rejects duplicate decoded
// property names at every object depth (including escaped aliases).
export function parseUniqueJSON(raw) {
  if (raw.length > 65536) throw new Error('JSON_TOO_LARGE');
  const value = JSON.parse(raw), stack = [];
  for (const [token] of raw.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g)) {
    const top = stack.at(-1);
    if (token === '{') stack.push({ keys: new Set(), key: true });
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (top && token === ':') top.key = false;
    else if (top && token === ',') top.key = true;
    else if (top?.key && token.startsWith('"')) {
      const key = JSON.parse(token);
      if (top.keys.has(key)) throw new Error('DUPLICATE_JSON_KEY');
      top.keys.add(key);
    }
  }
  return value;
}
export function formatCompanyFactValue(kind, value) {
  if (!isCompanyFactValue(kind, value)) throw new Error('저장된 사실 형식을 확인할 수 없습니다.');
  if (['contracts','staff','jointRegions'].includes(specFor(kind).type)) return JSON.stringify(value,null,2);
  return Array.isArray(value) ? value.length ? value.join('\n') : '[]' : String(value);
}
