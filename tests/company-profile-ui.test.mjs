import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { parsePreferences, createProfileWriter } from '../public/company-profile.js';
import { workspaceHarness, ok, tick } from './helpers/workspace-dom.mjs';
import { COMPANY_FACT_TYPES, parseCompanyFactValue, formatCompanyFactValue } from '../public/company-fact-types.js';
import { validateCompanyProfile } from '../src/domain/company-profile.mjs';

test('all eleven typed fact fields round-trip UI and server without coercing legacy facts', () => {
  const typed = Object.entries(COMPANY_FACT_TYPES).filter(([kind, spec]) => spec.type !== 'text' && !['BUSINESS.keywords','BUSINESS.categoryCodes','PERFORMANCE.contracts','CAPACITY.staff','JOINT_VENTURE.regionProofs'].includes(kind));
  assert.equal(typed.length, 11);
  assert.deepEqual(typed.map(([kind]) => kind), ['LICENSE.codes','REGION.codes','CERTIFICATION.companyTypes','CERTIFICATION.certificates','GOODS.itemCodes','GOODS.directProductionCodes','PERFORMANCE.amount','PERFORMANCE.count','JOINT_VENTURE.enabled','JOINT_VENTURE.partnerCodes','PREPARATION.minimumLeadDays']);
  const facts = typed.map(([kind, spec]) => {
    const values = spec.type === 'codes' ? [[], ['0036', '0101']] : spec.type === 'boolean' ? [true, false] : [0, spec.max];
    for (const value of values) assert.deepEqual(parseCompanyFactValue(kind, formatCompanyFactValue(kind, value)), value);
    return { id: crypto.randomUUID(), kind, value: values[0], evidenceRef: null, validUntil: null };
  });
  facts.push({ id: crypto.randomUUID(), kind: 'LICENSE', value: '정보통신공사업', evidenceRef: null, validUntil: null });
  const p = { preferences: { keywords: [], regions: [], amountMin: null, amountMax: null, minimumLeadDays: null }, facts };
  const detached = validateCompanyProfile(p); assert.deepEqual(detached, p);
  assert.equal(parseCompanyFactValue('LICENSE', '정보통신공사업'), '정보통신공사업');
  assert.equal(formatCompanyFactValue('JOINT_VENTURE.enabled', false), 'false');
  assert.equal(formatCompanyFactValue('PERFORMANCE.count', 0), '0');
  assert.equal(formatCompanyFactValue('LICENSE.codes', []), '[]');
  p.facts[0].value.push('mutation'); assert.deepEqual(detached.facts[0].value, []);
});

test('typed fields reject blank, ambiguous, wrong-type and duplicate values on both boundaries', () => {
  for (const [kind, values] of Object.entries({
    'LICENSE.codes': ['', '0036\n0036', '[]\n0036', 'a\tb', 'x'.repeat(201), '0036\n\n0101', ' 0036 ', '0036\n', '\n0036', '0036\n 0101'],
    'PERFORMANCE.amount': ['', '-1', '1.5', '1e3', '9007199254740992', 'true'],
    'PREPARATION.minimumLeadDays': ['366'],
    'JOINT_VENTURE.enabled': ['', '0', '1', 'yes', 'False'],
    UNKNOWN: ['value'],
  })) for (const value of values) assert.throws(() => parseCompanyFactValue(kind, value));
  const p = { preferences: { keywords: [], regions: [], amountMin: null, amountMax: null, minimumLeadDays: null }, facts: [] };
  const fact = (kind, value) => ({ id: crypto.randomUUID(), kind, value, evidenceRef: null, validUntil: null });
  for (const f of [fact('LICENSE.codes', '0036'), fact('LICENSE.codes', [36]), fact('LICENSE.codes', ['0036','0036']), fact('PERFORMANCE.count', '0'), fact('PERFORMANCE.amount', -1), fact('JOINT_VENTURE.enabled', 0), fact('PREPARATION.minimumLeadDays', 366)])
    assert.throws(() => validateCompanyProfile({ ...p, facts: [f] }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => validateCompanyProfile({ ...p, facts: [fact('LICENSE.codes', []), fact('LICENSE.codes', ['0036'])] }), { code: 'VALIDATION_ERROR' });
  assert.equal(validateCompanyProfile({ ...p, facts: [fact('LICENSE', 'a'), fact('LICENSE', 'b')] }).facts.length, 2);
  // Field shape and total UTF-8 profile size are independent, cumulative bounds.
  const large = Array.from({ length: 100 }, (_, n) => `${n}${'x'.repeat(195)}`);
  assert.deepEqual(parseCompanyFactValue('LICENSE.codes', large.join('\n')), large);
  assert.throws(() => validateCompanyProfile({ ...p, facts: [fact('LICENSE.codes', large)] }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => parseCompanyFactValue('LICENSE.codes', Array.from({ length: 101 }, (_, n) => String(n)).join('\n')));
  const unsafe = fact('LICENSE.codes', []); Object.defineProperty(unsafe, 'value', { get() { assert.fail('getter ran'); }, enumerable: true });
  assert.throws(() => validateCompanyProfile({ ...p, facts: [unsafe] }), { code: 'VALIDATION_ERROR' });
});

const fields = { keywords: 'CCTV\n 영상', regions: '', amountMin: '', amountMax: '0', minimumLeadDays: '0' };
test('profile form maps empty vs zero, multiline and rejects invalid preferences', () => {
  assert.deepEqual(parsePreferences(fields), { keywords: ['CCTV','영상'], regions: [], amountMin: null, amountMax: 0, minimumLeadDays: 0 });
  for (const change of [{ amountMin: '1' }, { amountMax: '1.5' }, { amountMax: '9007199254740992' }, { minimumLeadDays: '366' }, { keywords: 'a\na' }, { regions: 'x'.repeat(81) }, { keywords: 'a\tb' }]) assert.throws(() => parsePreferences({ ...fields, ...change }));
});
test('ambiguous profile write preserves exact id/body until explicit retry succeeds', async () => {
  const calls = []; let fail = true;
  const writer = createProfileWriter(async (path, options) => { calls.push({ path, ...options }); if (fail) throw Object.assign(new Error('lost response'), { status: 503 }); return { profile: { version: 1 } }; }, () => 'csrf');
  await assert.rejects(writer.send('/profile', { expectedVersion: 0 }, { type: 'profile' }));
  assert.equal(writer.hasPending(), true);
  await assert.rejects(writer.send('/profile', { expectedVersion: 1 }, {})); assert.equal(calls.length, 1);
  fail = false; assert.deepEqual(await writer.retry(), { result: { profile: { version: 1 } }, context: { type: 'profile' } });
  assert.deepEqual(calls[0], calls[1]); assert.match(JSON.parse(calls[0].body).requestId, /^[a-f0-9-]{36}$/);
  assert.equal(writer.hasPending(), false);
});
test('definitive client rejection clears pending, but throttling/timeout retain it', async () => {
  for (const status of [400,401,403,409,408,429,0]) {
    const writer = createProfileWriter(async () => { throw Object.assign(new Error(), { status }); }, () => 'csrf');
    await assert.rejects(writer.send('/profile', {}, {})); assert.equal(writer.hasPending(), [408,429,0].includes(status)); writer.clear(); assert.equal(writer.hasPending(), false);
  }
});
test('profile UI renders inert text, separates provenance and clears on dispose', async () => {
  const source = await readFile(new URL('../public/company-profile.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage|eval\(/);
  assert.match(source, /profile\.profile\?\.version.*reviews\.profileVersion/);
  assert.match(source, /body\.replaceChildren\(\); section\.remove\(\)/);
  assert.match(source, /원본 진위나 법적 참여 자격을 보증하지 않습니다/);
  const css = await readFile(new URL('../public/company-profile.css', import.meta.url), 'utf8');
  assert.match(css, /\.company-fact h4\{white-space:pre-wrap;overflow-wrap:anywhere\}/);
});
test('workspace respects profile exit veto and clears the component exactly once on logout', async () => {
  let leave = false, disposed = 0, logouts = 0;
  const h = workspaceHarness({ companyModule: { mountCompanyProfile: () => ({ canLeave: () => leave, dispose: () => disposed++ }) } });
  const starting = h.start({ onSessionLost() {}, onLogout: async () => logouts++ });
  await tick(); h.requests[0].resolve(ok({ csrfToken: 'csrf' }));
  await tick(); h.requests[1].resolve(ok({ items: [], total:0, evaluationAt:'2026-09-08T00:00:00.000Z', nextCursor: null, asOf:'2026-09-08T01:02:03.000Z' }));
  const workspace = await starting, logout = h.allNodes().find(n => n.id === 'workspaceLogout');
  await logout.fire('click'); assert.equal(disposed, 0); assert.equal(logouts, 0);
  leave = true; await logout.fire('click'); assert.equal(disposed, 1); assert.equal(logouts, 1);
  workspace.dispose(); assert.equal(disposed, 1);
});
