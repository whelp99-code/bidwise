import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");

function helpers() {
  const start = app.indexOf("(() => {");
  const boundary = app.indexOf("  $('#filterForm').addEventListener");
  assert.ok(start >= 0);
  assert.ok(boundary > start);
  const source = `${app.slice(start, boundary)}  globalThis.liveHelpers = { safeSourceUrl, formatMoney, formatDate, formatNumber };\n})();`;
  const context = { Intl, URL, document: { querySelector() { return null; } }, globalThis: {} };
  vm.runInNewContext(source, context);
  return context.globalThis.liveHelpers;
}

test("LIVE UI uses neutral startup provenance and mode-correct source rendering", () => {
  assert.match(html, /id="dataProvenance"[^>]*>데이터 출처 확인 중/);
  assert.match(html, /rel="icon" href="\/favicon\.svg" type="image\/svg\+xml"/);
  assert.match(app, /dataMode === 'LIVE'/);
  assert.match(app, /공공데이터포털 API 수집 데이터/);
  assert.match(app, /SYNTHETIC DATA/);
  assert.match(app, /FAILED: '수집 실패'/);
  assert.match(app, /평가 대기/);
  assert.match(app, /value == null/);
});

test("LIVE source link is URL-validated and assigned through DOM properties", () => {
  assert.match(app, /const safeSourceUrl/);
  assert.match(app, /\^https\?:\$/);
  assert.match(app, /!url\.username && !url\.password/);
  assert.match(app, /document\.createElement\('a'\)/);
  assert.match(app, /link\.href = sourceUrl/);
  assert.match(app, /link\.rel = 'noopener noreferrer'/);
  assert.doesNotMatch(app, /href="\$\{tender\.sourceUrl/);
});

test("LIVE display helpers fail closed for unsafe URL and preserve null versus zero", () => {
  const { safeSourceUrl, formatMoney, formatDate, formatNumber } = helpers();
  assert.equal(safeSourceUrl("javascript:alert(1)"), null);
  assert.equal(safeSourceUrl("https://user@example.test/path"), null);
  assert.equal(safeSourceUrl("https://example.test/path"), "https://example.test/path");
  assert.equal(formatMoney(null), "금액 미기재");
  assert.equal(formatMoney(0), "0원");
  assert.equal(formatNumber(null), "—");
  assert.equal(formatDate("invalid"), "미정");
});

test("LIVE detail shows provenance coordinates without raw payload rendering", () => {
  for (const label of ["noticeNumber", "collectedAt", "sourceAsOf", "revisionHash", "OFFICIAL DATA SAMPLE"]) assert.match(app, new RegExp(label));
  assert.doesNotMatch(app, /tender\.raw/);
});

test("LIVE drawer wraps full revision data and fails closed for unknown data mode", async () => {
  const responsive = await readFile(new URL("../public/responsive-fixes.css", import.meta.url), "utf8");
  assert.match(app, /DATA SOURCE UNCONFIRMED/);
  assert.match(app, /sourceHealth && typeof sourceHealth === 'object'/);
  assert.match(app, /class="revision-hash"/);
  assert.match(responsive, /\.metadata dd,[\s\S]*\.revision-hash/);
  assert.match(responsive, /overflow-wrap: anywhere/);
  assert.match(responsive, /grid-template-columns: minmax\(84px, 34%\) minmax\(0, 1fr\)/);
  assert.doesNotMatch(responsive, /\.drawer[^\n]*overflow-x:\s*hidden/);
});

test("drawer focus recovery resolves the refreshed row by dataset rather than selector interpolation", () => {
  assert.match(app, /lastFocusTenderId/);
  assert.match(app, /querySelectorAll\('\[data-detail-id\]'\)/);
  assert.match(app, /button\.dataset\.detailId === state\.lastFocusTenderId/);
  assert.match(app, /state\.lastFocus\?\.isConnected/);
  assert.doesNotMatch(app, /querySelector\(`\[data-detail-id="\$\{state\.lastFocusTenderId/);
});
