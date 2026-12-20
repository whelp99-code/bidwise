import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { validateCompanyEvidence, validateCompanyProfileWrite } from '../public/company-profile-response.js';
import { createProfileWriter } from '../public/company-profile.js';

const root = '/api/v1/company-profile', org = randomUUID(), actor = randomUUID(), fact = randomUUID();
const at = '2026-09-09T00:00:00.000Z';
const transport = () => ({ dataMode: 'LIVE', authMode: 'SESSION', workflowBackend: 'POSTGRESQL', requestId: randomUUID() });
const digest = text => createHash('sha256').update(text).digest('hex');
const evidenceCommand = () => ({ requestId: randomUUID(), sourceLabel: '합성 문서', contentText: '<script>literal</script>\n합성 내용', rightsConfirmed: true });
const document = c => ({ ...transport(), id: c.requestId, kind: 'MANUAL_TRANSCRIPTION', sourceLabel: c.sourceLabel, contentText: c.contentText, contentHash: digest(c.contentText), registeredBy: actor, registeredAt: at, rightsStatus: 'USER_ATTESTED' });
const profileCommand = () => ({ expectedVersion: 0, profile: { preferences: { keywords: ['영상'], regions: [], amountMin: null, amountMax: 0, minimumLeadDays: null }, facts: [] } });
const profileResult = c => ({ ...transport(), organizationId: org, profile: { ...c.profile, version: c.expectedVersion + 1, evidenceStatus: 'DECLARED', updatedAt: at, updatedBy: actor, updatedByRole: 'Reviewer' } });
const reviewCommand = () => ({ requestId: randomUUID(), profileVersion: 1, factId: fact, expectedVersion: 0, action: 'APPROVE', reason: '직접 대조' });
const reviewContext = { type: 'review', evidenceId: randomUUID(), contentHash: digest('review text') };
const reviewResult = c => ({ ...transport(), scope: 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY', profileVersion: c.profileVersion, factId: c.factId, version: c.expectedVersion + 1, action: c.action, recordedStatus: c.action === 'APPROVE' ? 'APPROVED' : 'REVOKED', status: 'APPROVED', evidenceId: reviewContext.evidenceId, contentHash: reviewContext.contentHash, reason: c.reason, reviewerId: actor, reviewedAt: at, effectiveProfileVersion: 1, effectiveReviewVersion: 1 });

test('evidence requires exact provenance, selected ID, UTF-8 bounds and computed content digest', async () => {
  const c = evidenceCommand(), d = document(c);
  await validateCompanyEvidence(d, d.id);
  for (const mutation of [x => x.id = randomUUID(), x => x.kind = 'ORIGINAL_VERIFIED', x => x.rightsStatus = 'UNKNOWN', x => x.contentHash = '0'.repeat(64), x => x.contentText += 'changed', x => x.registeredAt = '2026-02-30T00:00:00.000Z', x => x.registeredBy = 'bad', x => x.sourceLabel = 'x\nlabel', x => x.contentText = '가'.repeat(4001), x => x.contentText += '\u0000', x => x.extra = 'unexpected']) {
    const broken = structuredClone(d); mutation(broken);
    await assert.rejects(validateCompanyEvidence(broken, d.id), /PROFILE_RESPONSE_INVALID/);
  }
  await validateCompanyEvidence({ ...d, dataMode: 'LIVE', authMode: 'SESSION', workflowBackend: 'POSTGRESQL', requestId: randomUUID() }, d.id);
  for (const k of Object.keys(transport())) { const broken = { ...d }; delete broken[k]; await assert.rejects(validateCompanyEvidence(broken, d.id)); }
});

test('profile confirmation is bound to organization, submitted payload and exact next version', async () => {
  const c = profileCommand(), r = profileResult(c), context = { type: 'profile', organizationId: org };
  await validateCompanyProfileWrite(root, r, c, context);
  for (const mutation of [x => x.organizationId = randomUUID(), x => x.profile.version = 2, x => x.profile.preferences.amountMax = null, x => x.profile.updatedByRole = 'Viewer', x => x.profile.updatedAt = 'bad', x => x.profile.extra = true, x => delete x.profile.facts, x => x.profile.evidenceStatus = 'VERIFIED']) {
    const broken = structuredClone(r); mutation(broken);
    await assert.rejects(validateCompanyProfileWrite(root, broken, c, context));
  }
});

test('evidence registration confirmation binds request UUID and actual submitted text', async () => {
  const c = evidenceCommand(), d = document(c), context = { type: 'evidence' };
  await validateCompanyProfileWrite(root + '/evidence', d, c, context);
  const other = { ...d, contentText: 'different valid text', contentHash: digest('different valid text') };
  await assert.rejects(validateCompanyProfileWrite(root + '/evidence', other, c, context));
  await assert.rejects(validateCompanyProfileWrite(root + '/evidence', { ...d, id: randomUUID() }, c, context));
});

test('review confirmation accepts historical replay with newer effective state, not unrelated records', async () => {
  const c = reviewCommand(), r = reviewResult(c);
  await validateCompanyProfileWrite(root + '/reviews', r, c, reviewContext);
  await validateCompanyProfileWrite(root + '/reviews', { ...r, status: 'REVOKED', effectiveReviewVersion: 2 }, c, reviewContext);
  await validateCompanyProfileWrite(root + '/reviews', { ...r, status: 'STALE_PROFILE', effectiveProfileVersion: 2, effectiveReviewVersion: 0 }, c, reviewContext);
  for (const mutation of [x => x.factId = randomUUID(), x => x.version = 2, x => x.action = 'REVOKE', x => x.evidenceId = randomUUID(), x => x.contentHash = '0'.repeat(64), x => x.reason = 'other', x => x.recordedStatus = 'REVOKED', x => x.status = 'REVOKED', x => x.effectiveReviewVersion = 0, x => x.effectiveProfileVersion = null, x => x.extra = true]) {
    const broken = structuredClone(r); mutation(broken);
    await assert.rejects(validateCompanyProfileWrite(root + '/reviews', broken, c, reviewContext));
  }
});

test('malformed successful writes retain the exact request until a valid explicit retry for all three routes', async () => {
  for (const type of ['profile', 'evidence', 'review']) {
    const path = root + ({ profile: '', evidence: '/evidence', review: '/reviews' }[type]);
    const payload = ({ profile: profileCommand, evidence: evidenceCommand, review: reviewCommand }[type])();
    const context = type === 'review' ? reviewContext : { type, organizationId: org };
    const calls = []; let valid = false;
    const writer = createProfileWriter(async (path, options) => {
      calls.push({ path, body: options.body }); if (!valid) return {};
      const c = JSON.parse(options.body); return ({ profile: profileResult, evidence: document, review: reviewResult }[type])(c);
    }, () => 'csrf', validateCompanyProfileWrite);
    await assert.rejects(writer.send(path, payload, context)); assert.equal(writer.hasPending(), true);
    await assert.rejects(writer.send(path, payload, context)); assert.equal(calls.length, 1);
    valid = true; await writer.retry(); assert.deepEqual(calls[0], calls[1]); assert.equal(writer.hasPending(), false);
  }
});
