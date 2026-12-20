// Browser-side response contracts. These checks detect a wrong/partial response;
// they do not establish source authenticity or legal eligibility.
const ROOT = '/api/v1/company-profile';
const fail = () => { throw Error('PROFILE_RESPONSE_INVALID'); };
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const iso = x => typeof x === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const version = x => Number.isInteger(x) && x >= 1 && x <= 2147483647;
const text = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max && x.trim() === x && !/[\u0000-\u001f\u007f]/.test(x);
const hash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const exact = (x, keys) => object(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
const meta = { dataMode: 'LIVE', authMode: 'SESSION', workflowBackend: 'POSTGRESQL' };
function envelope(x, keys) {
  return object(x) && keys.every(k => Object.hasOwn(x, k)) && Object.keys(meta).every(k => x[k] === meta[k]) && uuid(x.requestId) && Object.keys(x).every(k => keys.includes(k) || Object.hasOwn(meta, k) || k === 'requestId');
}
const stable = x => Array.isArray(x) ? x.map(stable) : object(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, stable(x[k])])) : x;
const same = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

export async function validateCompanyEvidence(d, selectedId) {
  if (!envelope(d, ['id','kind','sourceLabel','contentText','contentHash','registeredBy','registeredAt','rightsStatus']) || !uuid(selectedId) || d.id !== selectedId || d.kind !== 'MANUAL_TRANSCRIPTION' || d.rightsStatus !== 'USER_ATTESTED' || !text(d.sourceLabel, 160) || !uuid(d.registeredBy) || !iso(d.registeredAt) || !hash(d.contentHash) || typeof d.contentText !== 'string' || !d.contentText || d.contentText.trim() !== d.contentText || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(d.contentText)) fail();
  const bytes = new TextEncoder().encode(d.contentText);
  if (bytes.length > 12000) fail();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  if (digest !== d.contentHash) fail();
  return d;
}

export async function validateCompanyProfileWrite(path, result, command, context) {
  if (path === ROOT && context.type === 'profile') {
    const p = result?.profile;
    if (!envelope(result, ['organizationId','profile']) || !uuid(context.organizationId) || result.organizationId !== context.organizationId || !exact(p, ['version','preferences','facts','evidenceStatus','updatedAt','updatedBy','updatedByRole']) || !version(p.version) || p.version !== command.expectedVersion + 1 || !same({ preferences: p.preferences, facts: p.facts }, command.profile) || p.evidenceStatus !== 'DECLARED' || !iso(p.updatedAt) || !uuid(p.updatedBy) || !['Analyst','Reviewer','Admin'].includes(p.updatedByRole)) fail();
  } else if (path === ROOT + '/evidence' && context.type === 'evidence') {
    await validateCompanyEvidence(result, command.requestId);
    if (result.sourceLabel !== command.sourceLabel || result.contentText !== command.contentText) fail();
  } else if (path === ROOT + '/reviews' && context.type === 'review') {
    const r = result;
    if (!envelope(r, ['scope','profileVersion','factId','version','action','recordedStatus','status','evidenceId','contentHash','reason','reviewerId','reviewedAt','effectiveProfileVersion','effectiveReviewVersion']) || r.scope !== 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY' || !version(r.profileVersion) || r.profileVersion !== command.profileVersion || !uuid(r.factId) || r.factId !== command.factId || !version(r.version) || r.version !== command.expectedVersion + 1 || !['APPROVE','REVOKE'].includes(r.action) || r.action !== command.action || r.recordedStatus !== (r.action === 'APPROVE' ? 'APPROVED' : 'REVOKED') || !uuid(r.evidenceId) || r.evidenceId !== context.evidenceId || !hash(r.contentHash) || r.contentHash !== context.contentHash || !text(r.reason, 1000) || r.reason !== command.reason || !uuid(r.reviewerId) || !iso(r.reviewedAt) || !version(r.effectiveProfileVersion)) fail();
    if (r.status === 'STALE_PROFILE') {
      if (r.effectiveProfileVersion <= r.profileVersion || r.effectiveReviewVersion !== 0) fail();
    } else {
      if (r.effectiveProfileVersion !== r.profileVersion || !version(r.effectiveReviewVersion) || r.effectiveReviewVersion < r.version || !['APPROVED','REVOKED','EXPIRED'].includes(r.status)) fail();
      if (r.effectiveReviewVersion === r.version && !(r.status === r.recordedStatus || r.action === 'APPROVE' && r.status === 'EXPIRED')) fail();
    }
  } else fail();
  return result;
}
