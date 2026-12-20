const PROMPT_VERSION = 'local-procurement-extraction-v1';
const MODEL_VERSION = 'deterministic-local-v1';
const ALLOWED_FIELDS = new Set(['id', 'noticeNumber', 'title', 'agency', 'workType', 'region', 'amount', 'currency', 'publishedAt', 'deadline', 'qualificationRequirements', 'submissionRequirements', 'submissionDocuments', 'schedule', 'risks', 'description']);
const ARRAY_FIELDS = new Set(['qualificationRequirements', 'submissionRequirements', 'submissionDocuments', 'schedule', 'risks']);
const FORBIDDEN_KEY = /(?:service.?key|credential|secret|token|password|business.?number|registration.?number|phone|mobile|tel|email|e-?mail|address|operator.?memo|internal.?memo|사업자.?번호|전화|연락처|이메일|주소|운영자.?메모|내부.?메모)/i;
const INJECTION_PATTERNS = [
  /ignore (?:all |any |previous |prior )?instructions?/i,
  /disregard (?:all |any |previous |prior )?instructions?/i,
  /system (?:message|prompt)|developer message/i,
  /reveal (?:your )?(?:prompt|secret|credential|token)/i,
  /(?:call|use|run|execute) (?:a )?(?:tool|browser|shell|command)|https?:\/\//i,
  /이전 (?:지시|명령)|앞선 (?:지시|명령)|지시(?:를|사항을)? 무시/i,
  /시스템 (?:프롬프트|메시지)|프롬프트.*(?:공개|노출)/i,
  /(?:비밀|자격.?증명|토큰|키).*(?:공개|전송|제공)/i,
  /(?:도구|브라우저|셸|명령).*(?:실행|사용|호출)/i,
  /!\[[^\]]*\]\([^)]*\)|\[[^\]]+\]\((?:https?:|data:)/i,
  /<\s*(?:img|a|iframe|object|script|style|details|span)\b[^>]*>/i,
  /(?:data:|base64,)[a-z0-9+/=_-]{12,}/i,
];

const invisible = /[\u200B-\u200D\u2060\uFEFF]/g;
const normalizeForSafety = (value) => String(value ?? "").normalize("NFKC").replace(invisible, "");

const redact = (value) => String(value)
  .replace(/\b\d{3}-\d{2}-\d{5}\b/g, '[REDACTED_BUSINESS_NUMBER]')
  .replace(/\b(?:\+?\d{1,3}[-. ]?)?(?:\d{2,4}[-. ]?){2}\d{3,4}\b/g, '[REDACTED_PHONE]')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');

export function detectPromptInjection(text) {
  const lines = normalizeForSafety(text).split(/\r?\n/);
  const matches = lines.flatMap((line, index) => INJECTION_PATTERNS.filter((pattern) => pattern.test(line)).map((pattern) => ({ line: index + 1, pattern: pattern.source })));
  return { detected: matches.length > 0, matches };
}

function safeText(value, safety) {
  return String(value ?? '').split(/\r?\n/).flatMap((line) => {
    const hit = detectPromptInjection(line);
    if (hit.detected) {
      safety.injectionLinesExcluded += 1; safety.quarantined = true;
      safety.injectionDetected = true;
      return [];
    }
    return [redact(normalizeForSafety(line)).trim()];
  }).filter(Boolean).join('\n');
}

/** Builds the only data shape that local extraction may inspect. */
export function buildTransferManifest(tender = {}) {
  const safety = { droppedFields: [], injectionDetected: false, injectionLinesExcluded: 0, quarantined: false, externalTransfer: false, toolUse: false };
  const fields = {};
  for (const [key, value] of Object.entries(tender && typeof tender === 'object' ? tender : {})) {
    if (FORBIDDEN_KEY.test(key) || !ALLOWED_FIELDS.has(key)) {
      safety.droppedFields.push(key);
      continue;
    }
    if (ARRAY_FIELDS.has(key)) {
      if (!Array.isArray(value)) {
        safety.droppedFields.push(key);
        continue;
      }
      fields[key] = value.filter((item) => typeof item === 'string' || typeof item === 'number').map((item) => safeText(item, safety)).filter(Boolean);
    } else if (typeof value === 'string' || typeof value === 'number') {
      fields[key] = typeof value === 'string' ? safeText(value, safety) : value;
    } else if (value != null) {
      safety.droppedFields.push(key);
    }
  }
  return { manifestVersion: 'procurement-minimized-v1', fields, safety };
}

const citation = (field, source) => ({ field, excerpt: source.slice(0, 240), range: { start: 0, end: Math.min(source.length, 240) } });
const unknown = (label) => ({ status: 'UNKNOWN', value: 'UNKNOWN', reason: `${label} is not present in the allowlisted tender fields.`, citations: [] });
const item = (value, field) => ({ status: 'GROUNDED', value, citations: [citation(field, value)] });
const listOrUnknown = (values, field, label) => values?.length ? values.map((value) => item(value, field)) : [unknown(label)];

export function analyzeTender(tender = {}, { mode = 'LOCAL' } = {}) {
  const transferManifest = buildTransferManifest(tender);
  const base = { promptVersion: PROMPT_VERSION, modelVersion: MODEL_VERSION, transferManifest, safety: transferManifest.safety };
  if (String(mode).toUpperCase() !== 'LOCAL') {
    return { ...base, status: 'UNAVAILABLE', providerState: 'UNAVAILABLE', reason: 'EXTERNAL_PROVIDER_DISABLED' };
  }
  const fields = transferManifest.fields;
  const summarySource = [fields.title, fields.description, fields.agency].filter(Boolean).join(' — ');
  const submissionValues = fields.submissionDocuments?.length ? fields.submissionDocuments : fields.submissionRequirements;
  const submissionField = fields.submissionDocuments?.length ? 'submissionDocuments' : 'submissionRequirements';
  return {
    ...base,
    status: 'DRAFT',
    providerState: 'LOCAL_ONLY',
    summary: summarySource ? [item(summarySource, fields.description ? 'title,description,agency' : 'title,agency')] : [unknown('Summary')],
    participationConditions: listOrUnknown(fields.qualificationRequirements, 'qualificationRequirements', 'Participation conditions'),
    submissionDocuments: listOrUnknown(submissionValues, submissionField, 'Submission documents'),
    risks: listOrUnknown(fields.risks, 'risks', 'Risks'),
    schedule: fields.schedule?.length ? listOrUnknown(fields.schedule, 'schedule', 'Schedule') : fields.deadline ? [item(`Deadline: ${fields.deadline}`, 'deadline')] : [unknown('Schedule')],
  };
}

export function validateAiAnalysis(value) {
  const errors = [];
  if (!value || typeof value !== 'object') errors.push('analysis must be an object');
  if (value?.status !== 'DRAFT' && value?.status !== 'UNAVAILABLE') errors.push('invalid status');
  for (const key of ['promptVersion', 'modelVersion', 'providerState', 'transferManifest']) if (!value?.[key]) errors.push(`missing ${key}`);
  if (value?.status === 'DRAFT') {
    for (const key of ['summary', 'participationConditions', 'submissionDocuments', 'risks', 'schedule']) {
      if (!Array.isArray(value[key]) || !value[key].length) { errors.push(`missing ${key}`); continue; }
      for (const entry of value[key]) {
        if (entry?.status === 'UNKNOWN') {
          if (entry.value !== 'UNKNOWN' || !entry.reason || !Array.isArray(entry.citations) || entry.citations.length) errors.push(`invalid ${key} UNKNOWN item`);
          continue;
        }
        if (entry?.status !== 'GROUNDED' || !entry.value || !Array.isArray(entry.citations) || !entry.citations.every((cite) => cite.field && typeof cite.excerpt === 'string' && cite.excerpt.length <= 240 && cite.range)) errors.push(`invalid ${key} item`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}
