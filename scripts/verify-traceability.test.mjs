import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { verifyTraceability } from './verify-traceability.mjs';

test('requirements traceability has 18 complete bidirectional rows', async () => {
  const markdown = await readFile(new URL('../docs/planning/06-TRACEABILITY.md', import.meta.url), 'utf8');
  assert.deepEqual(verifyTraceability(markdown), { status: 'TRACEABILITY_SCHEMA_OK', requirements: 18, missing: 0 });
});

test('traceability rejects an orphaned requirement row', () => {
  const header = '| REQ | Mandatory | 관찰 가능한 결과 | 정상 인수 기준 | 실패 인수 기준 | 설계·계약 | PR | 테스트 | 릴리스 증거 |\n|---|---|---|---|---|---|---|---|---|';
  const valid = Array.from({ length: 18 }, (_, i) => `| REQ-${i} | MUST | observable | ACCEPT-${i} | ACCEPT-FAIL-${i} | DESIGN | PR-${i} | TEST-${i} | EVD-${i} |`).join('\n');
  assert.throws(() => verifyTraceability(`${header}\n${valid.replace('EVD-0', 'N/A')}\n## 세부 요구사항 공통 계약`), /TRACEABILITY_ORPHANS/);
});
