import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const read = (file) => readFile(new URL(file, root), 'utf8');

test('UI contract: provenance, today hierarchy, and semantic controls are present', async () => {
  const html = await read('public/index.html');
  for (const label of ['데이터 출처 확인 중', '오늘의 입찰 업무', '오늘 신규', '마감 임박', '검토 미결', '관심 · 참여', '제외', 'RULE DAILY BRIEF', '우선 검토 공고']) assert.match(html, new RegExp(label));
  assert.match(html, /id="dataProvenance"/);
  assert.match(html, /id="sourceTiming"/);
  assert.match(html, /<main id="main-content"/);
  assert.match(html, /<nav>/);
  assert.match(html, /<form id="filterForm"/);
  assert.match(html, /<button[^>]*type="button"[^>]*aria-label="상세 패널 닫기"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /<table>/);
});

test('UI contract: responsive CSS and accessible interaction states exist', async () => {
  const css = `${await read('public/styles.css')}\n${await read('public/responsive-fixes.css')}`;
  assert.match(css, /@media \(max-width:1100px\)/);
  assert.match(css, /@media \(max-width:760px\)/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /\.table-wrap[\s\S]*overflow-x: auto/);
  assert.match(css, /\.drawer\[aria-hidden="true"\][\s\S]*display: none/);
  assert.match(css, /\.table-wrap table[\s\S]*table-layout: fixed/);
  assert.match(css, /td:nth-child\(3\)[\s\S]*display: none/);
});

test('UI contract: only same-origin API and local resources are used', async () => {
  const [html, js] = await Promise.all([read('public/index.html'), read('public/app.js')]);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.match(html, /href="\/responsive-fixes\.css"/);
  assert.match(js, /fetch\(`\/api\$\{path\}`/);
  assert.doesNotMatch(js, /https?:\/\//i);
});

test('UI contract: integrated endpoint wrappers, backend statuses, and mutation body keys are used', async () => {
  const [html, js] = await Promise.all([read('public/index.html'), read('public/app.js')]);
  for (const status of ['NEW', 'REVIEW', 'INTERESTED', 'HOLD', 'PARTICIPATING', 'EXCLUDED', 'COMPLETED']) assert.match(html + js, new RegExp(status));
  assert.match(html, /option value="score" selected/);
  assert.match(js, /result\.tender/);
  assert.match(js, /result\.analysis/);
  assert.match(js, /JSON\.stringify\(\{ text:/);
  assert.match(js, /statusReason/);
  assert.match(js, /factor\.contribution/);
  assert.match(js, /entry\.citations/);
  assert.match(html, /name="minAmount"/);
  assert.match(html, /name="deadlineTo"/);
  assert.match(html, /name="favorite"/);
  assert.match(html, /<script type="module" src="\/app\.js">/);
  assert.match(js, /query\.delete\(key\)/);
  assert.match(js, /event\.key === 'Escape'/);
  assert.match(js, /timeZone: 'Asia\/Seoul'/);
  assert.match(js, /변경할 상태를 선택하세요/);
  assert.match(js, /entry\.reason/);
  assert.match(js, /maxlength=\"2000\"/);
  assert.match(js, /'Keyword fit': '키워드 적합도'/);
  assert.match(html, /규칙 또는 내부 제외/);
});
