import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectQaEnvironment} from './verify-qa-environment.mjs';
import {QA_TARGET} from './lib/qa-workspace-guard.mjs';

const matching = {PGTEST_HOST: QA_TARGET.host, PGTEST_PORT: QA_TARGET.port, PGWORKFLOW_TEST_DATABASE: QA_TARGET.database};
const fsReady = {lstat: async () => ({isSocket: () => true, isDirectory: () => false}), access: async () => {}};
const fsMissing = {lstat: async () => {const error = new Error('missing'); error.code = 'ENOENT'; throw error;}, access: async () => {}};

test('QA preflight is ready only when exact environment and socket are present', async () => {
  assert.equal((await inspectQaEnvironment(matching, fsReady)).status, 'READY_FOR_LINUX_QA');
  assert.equal((await inspectQaEnvironment(matching, fsMissing)).status, 'NOT_READY');
  assert.equal((await inspectQaEnvironment({...matching, PGTEST_PORT: '5432'}, fsReady)).status, 'NOT_READY');
});
