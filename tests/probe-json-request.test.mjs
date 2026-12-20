import test from 'node:test';
import assert from 'node:assert/strict';
import { probeJsonRequest } from '../scripts/deployment/probe-json-request.mjs';

test('returns status-bearing response and parsed body', async () => {
  const response = { status: 401, json: async () => ({ error: 'denied' }) };
  assert.deepEqual(await probeJsonRequest('http://example.invalid', {}, { fetchImpl: async () => response }), { response, value: { error: 'denied' } });
});
for (const stage of ['headers', 'body']) test(`bounds stalled ${stage} even if transport ignores abort`, async () => {
  let signal;
  const pending = () => new Promise(() => {});
  await assert.rejects(probeJsonRequest('http://example.invalid', {}, {
    timeoutMs: 20,
    fetchImpl: async (_url, options) => { signal = options.signal; return stage === 'headers' ? pending() : { json: pending }; },
  }), { message: 'PROBE_TIMEOUT' });
  assert.equal(signal.aborted, true);
});
test('does not leak underlying transport errors', async () => {
  await assert.rejects(probeJsonRequest('http://example.invalid', {}, { fetchImpl: async () => { throw Error('PRIVATE_SENTINEL'); } }), { message: 'PROBE_REQUEST_FAILED' });
});
