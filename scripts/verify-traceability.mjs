import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TRACE_PATH = 'docs/planning/06-TRACEABILITY.md';
const REQUIRED_COLUMNS = ['REQ', 'Mandatory', '관찰 가능한 결과', '정상 인수 기준', '실패 인수 기준', '설계·계약', 'PR', '테스트', '릴리스 증거'];

export function parseRequirementRows(markdown) {
  const section = String(markdown).split('## 세부 요구사항 공통 계약')[0];
  const lines = section.split(/\r?\n/).filter((line) => line.startsWith('|'));
  if (lines.length < 3) throw new Error('TRACEABILITY_TABLE_MISSING');
  const header = lines[0].split('|').slice(1, -1).map((cell) => cell.trim());
  if (header.length !== REQUIRED_COLUMNS.length || header.some((cell, index) => cell !== REQUIRED_COLUMNS[index])) {
    throw new Error('TRACEABILITY_HEADER_INVALID');
  }
  return lines.slice(2).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

export function verifyTraceability(markdown) {
  const rows = parseRequirementRows(markdown);
  const releaseSection = String(markdown).split('## 릴리스 증거 상태')[1]?.split(/^## /m)[0] ?? '';
  const requirements = rows.filter((row) => /^REQ-[A-Z0-9-]+$/.test(row[0] ?? ''));
  if (requirements.length !== 18) throw new Error(`TRACEABILITY_REQUIREMENT_COUNT_${requirements.length}`);
  const missing = [];
  for (const row of requirements) {
    if (row.length !== REQUIRED_COLUMNS.length) missing.push(`${row[0]}:COLUMN_COUNT`);
    for (const [index, label] of [[1, 'MANDATORY'], [2, 'OBSERVABLE'], [3, 'ACCEPT_PASS'], [4, 'ACCEPT_FAIL'], [5, 'DESIGN'], [6, 'PR'], [7, 'TEST'], [8, 'EVIDENCE']]) {
      if (!row[index] || row[index] === 'N/A') missing.push(`${row[0]}:${label}`);
    }
    if (!/ACCEPT-[A-Z0-9-]+/.test(row[3]) || !/ACCEPT-[A-Z0-9-]+/.test(row[4])) missing.push(`${row[0]}:ACCEPTANCE_ID`);
    if (!/TEST-[A-Z0-9-]+/.test(row[7])) missing.push(`${row[0]}:TEST_ID`);
    if (!/EVD-[A-Z0-9-]+/.test(row[8])) missing.push(`${row[0]}:EVIDENCE_ID`);
    for (const evidenceId of row[8].match(/EVD-[A-Z0-9-]+/g) ?? []) {
      if (!releaseSection.includes(evidenceId)) missing.push(`${row[0]}:${evidenceId}:RELEASE_INDEX`);
    }
  }
  if (missing.length) throw new Error(`TRACEABILITY_ORPHANS:${missing.join(',')}`);
  return { status: 'TRACEABILITY_SCHEMA_OK', requirements: requirements.length, missing: 0 };
}

async function main() {
  const cwd = path.dirname(fileURLToPath(import.meta.url));
  const markdown = await readFile(path.resolve(cwd, '..', TRACE_PATH), 'utf8');
  console.log(JSON.stringify(verifyTraceability(markdown)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
