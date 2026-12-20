import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runSupplementalProbe } from "./probe-tender-supplements.mjs";

const node = "/Users/exampleuser/.nvm/versions/node/v22.23.0/bin/node", exec = promisify(execFile);
const notice = { bidNtceNo: "N-1", bidNtceOrd: "1" }, window = { start: "202609010000", end: "202609081200" };
const row = (extra = {}) => ({ bidNtceNo: "N-1", bidNtceOrd: "1", rgstDt: "20260901", indstrytyLmtYn: "N", cmmnSpldmdCorpRgnLmtYn: "N", bsnsDivNm: "x", lmtSno: "1", prtcptPsblRgnNm: "r", lmtGrpNo: "1", lcnsLmtNm: "l", permsnIndstrytyList: "p", indstrytyMfrcFldList: "i", ...extra });
const response = (items, total = items.length, pageNo = 1, code = "00") => new Response(JSON.stringify({ response: { header: { resultCode: code }, body: { totalCount: total, pageNo, numOfRows: 20, items: { item: items } } } }), { status: 200 });
function fake(responses) { let calls = 0; return { fetch: async () => responses[calls++], calls: () => calls }; }

test("fixed host, paths, decoded key, query, and redirect policy are exact", async () => {
  const seen = []; const fetch = async (url, init) => { seen.push([new URL(url), init]); return response([], 0); };
  await runSupplementalProbe({ serviceKey: "a%2Bb", notice, window, fetchImpl: fetch });
  assert.equal(seen.length, 3);
  for (const [url, init] of seen) { assert.equal(url.origin, "https://apis.data.go.kr"); assert.match(url.pathname, /^\/1230000\/ad\/BidPublicInfoService\/getBidPblancListInfo(?:Frgcpt|PrtcptPsblRgn|LicenseLimit)$/); assert.equal(url.searchParams.get("serviceKey"), "a+b"); assert.equal(url.searchParams.get("type"), "json"); assert.equal(url.searchParams.get("pageNo"), "1"); assert.equal(url.searchParams.get("numOfRows"), "20"); assert.equal(init.redirect, "error"); }
  assert.equal(seen[0][0].searchParams.get("inqryBgnDt"), window.start); assert.equal(seen[1][0].searchParams.get("bidNtceNo"), notice.bidNtceNo);
});

test("two pages use fixed paths, six-request ceiling, and canonical report shape", async () => {
  const first = Array.from({ length: 20 }, (_, i) => row({ bidNtceNo: `F-${i}`, lmtSno: String(i), lmtGrpNo: String(i) }));
  const second = [row({ bidNtceNo: "F-z", lmtSno: "z", lmtGrpNo: "z" })], matched = Array.from({ length: 20 }, (_, i) => row({ lmtSno: String(i), lmtGrpNo: String(i) })), matchedLast = [row({ lmtSno: "z", lmtGrpNo: "z" })];
  const f = fake([response(first, 21), response(second, 21, 2), response(matched, 21), response(matchedLast, 21, 2), response(matched, 21), response(matchedLast, 21, 2)]);
  const report = await runSupplementalProbe({ serviceKey: "k%2B", notice, window, fetchImpl: f.fetch });
  assert.equal(f.calls(), 6); assert.equal(report.requestsUsed, 6); assert.deepEqual(Object.keys(report).sort(), ["noticeFingerprint", "observedAt", "operations", "requestsUsed", "schemaVersion", "window"]);
  assert.ok(report.operations.every((o) => o.contract === "PASS" && o.pagination === "COMPLETE_SAMPLE_WINDOW"));
});
test("empty, field-missing, mismatch, and identity duplicates remain explicit", async () => {
  const empty = fake([response([], 0), response([], 0), response([], 0)]);
  const a = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: empty.fetch });
  assert.equal(a.operations[0].quality, "SAMPLE_EMPTY"); assert.equal(a.operations[1].linkage, "UNKNOWN");
  const varied = fake([response([row({ lmtSno: "1" })]), response([row({ bidNtceNo: "OTHER", lmtSno: "1" })]), response([row({ lmtSno: "1" }), row({ lmtSno: "1" })])]);
  const b = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: varied.fetch });
  assert.equal(b.operations[0].fieldCoverage.bidNtceNo.present, 1); assert.equal(b.operations[1].linkage, "MISMATCH"); assert.equal(b.operations[1].pagination, "COMPLETE_SAMPLE_WINDOW"); assert.equal(b.operations[2].pagination, "INCONSISTENT");
});
test("total changes and malformed page bodies are contract failures", async () => {
  const f = fake([response(Array.from({ length: 20 }, row), 21), response([row({ lmtSno: "z" })], 22, 2), response([], 1), response([], 1), response([], 1)]);
  const r = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: f.fetch });
  assert.equal(r.operations[0].pagination, "INCONSISTENT"); assert.equal(r.operations[1].contract, "FAIL"); assert.equal(r.operations[1].pages[0].errorCode, "MALFORMED_RESPONSE");
});
test("strict inputs make no fetch, and secret upstream errors are closed", async () => {
  let calls = 0; const fetch = async () => { calls += 1; return response([]); };
  for (const options of [{ serviceKey: "KEY_MISSING", notice, window }, { serviceKey: "k", notice: { ...notice, bidNtceNo: " bad" }, window }, { serviceKey: "k", notice, window: { ...window, start: "202602300000" } }, { serviceKey: "k", notice, window: { start: null, end: 42 } }, { serviceKey: "k", notice, window: { ...window, end: "202609400000" } }, { serviceKey: "k", notice, window, unknown: true }]) await assert.rejects(runSupplementalProbe({ ...options, fetchImpl: fetch }), (e) => ["KEY_MISSING", "INVALID_INPUT"].includes(e.code));
  assert.equal(calls, 0);
  const r = await runSupplementalProbe({ serviceKey: "super-secret", notice, window, fetchImpl: async () => { throw new Error("super-secret https://bad.example/body"); } });
  assert.equal(r.operations[0].pages[0].errorCode, "NETWORK_ERROR"); assert.equal(JSON.stringify(r).includes("super-secret"), false);
});
test("missing header has no access proof; missing identity is UNKNOWN; unsafe count is malformed", async () => {
  const missingHeader = new Response(JSON.stringify({ response: { body: { totalCount: 0, pageNo: 1, numOfRows: 20, items: [] } } }));
  const identityMissing = response([row({ lmtSno: null })]);
  const unsafe = new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { totalCount: "9007199254740993", pageNo: 1, numOfRows: 20, items: [] } } }));
  const a = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: fake([missingHeader, response([], 0), response([], 0)]).fetch });
  const b = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: fake([response([], 0), identityMissing, response([], 0)]).fetch });
  const c = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: fake([unsafe, response([], 0), response([], 0)]).fetch });
  assert.deepEqual([a.operations[0].access, a.operations[0].contract], ["UNKNOWN", "UNKNOWN"]); assert.equal(b.operations[1].pagination, "UNKNOWN"); assert.equal(c.operations[0].pages[0].errorCode, "MALFORMED_RESPONSE");
});
test("access evidence persists, while only its malformed success page fails contract", async () => {
  const first = () => response(Array.from({ length: 20 }, (_, i) => row({ bidNtceNo: `F-${i}` })), 21);
  const portal = response([], 0, 2, "20");
  const missingHeader = new Response(JSON.stringify({ response: { body: {} } }), { status: 200 });
  const malformedSuccess = new Response(JSON.stringify({ response: { header: { resultCode: "00" }, body: { totalCount: 21, pageNo: 2, numOfRows: 19, items: [] } } }), { status: 200 });
  for (const [failure, contract] of [[portal, "UNKNOWN"], [missingHeader, "UNKNOWN"], [malformedSuccess, "FAIL"]]) {
    const report = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: fake([first(), failure, response([], 0), response([], 0)]).fetch });
    assert.equal(report.operations[0].access, "PASS"); assert.equal(report.operations[0].contract, contract); assert.equal(report.operations[0].pages[1].httpStatus, 200); assert.ok(report.operations[0].pages[1].elapsedMs >= 0);
  }
});
test("oversize stream cancels at one MiB and records a closed error", async () => {
  let cancelled = false; const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel() { cancelled = true; } });
  const report = await runSupplementalProbe({ serviceKey: "k", notice, window, fetchImpl: async () => new Response(stream) });
  assert.equal(report.operations[0].pages[0].errorCode, "RESPONSE_TOO_LARGE"); assert.equal(report.operations[0].pages[0].httpStatus, 200); assert.equal(cancelled, true);
});
test("expired fetch and body ignoring abort are bounded and do not leak rejection", async () => {
  const never = () => new Promise(() => {});
  const started = Date.now(); const a = await runSupplementalProbe({ serviceKey: "k", notice, window, timeoutMs: 15, fetchImpl: never });
  assert.ok(Date.now() - started < 250); assert.equal(a.operations[0].pages[0].errorCode, "TIMEOUT");
  const body = new ReadableStream({ pull() { return new Promise(() => {}); } });
  const b = await runSupplementalProbe({ serviceKey: "k", notice, window, timeoutMs: 15, fetchImpl: async () => new Response(body) });
  assert.equal(b.operations[0].pages[0].errorCode, "TIMEOUT");
});
test("CLI has no import/no-args network, preserves synthetic source, and writes protected artifact", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "supplement-cli-")); const preload = path.join(dir, "fake-fetch.mjs");
  try { await mkdir(path.join(dir, ".runtime/live"), { recursive: true }); const source = JSON.stringify({ current: { tenders: { b: { id: "b", businessType: "goods", noticeNo: "N-2", noticeOrd: "1" }, a: { id: "a", businessType: "construction", noticeNo: "N-1", noticeOrd: "1" } } } }); await writeFile(path.join(dir, ".runtime/live/ingestion.json"), source);
    await writeFile(preload, `globalThis.fetch=async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{totalCount:0,pageNo:1,numOfRows:20,items:{item:[]}}}}));`);
    const script = path.resolve("scripts/probe-tender-supplements.mjs"); const imported = await exec(node, ["--input-type=module", "-e", `import(${JSON.stringify(`file://${script}`)});`], { cwd: dir }); assert.equal(imported.stderr, ""); const noArgs = await exec(node, [script], { cwd: dir }); assert.match(noArgs.stdout, /usage/); assert.equal((await readdir(dir)).includes("artifacts"), false);
    const run = await exec(node, ["--import", preload, script, "--run"], { cwd: dir, env: { ...process.env, DATA_GO_KR_SERVICE_KEY: "synthetic-key" } }); assert.match(run.stdout, /requests=3/);
    assert.equal(await readFile(path.join(dir, ".runtime/live/ingestion.json"), "utf8"), source); const files = await readdir(path.join(dir, "artifacts")); assert.equal(files.length, 1); const artifact = await readFile(path.join(dir, "artifacts", files[0]), "utf8"); assert.doesNotMatch(artifact, /synthetic-key/); assert.match(artifact, /"sourceIntegrity":\{"beforeSha256":"[a-f0-9]{64}","afterSha256":"[a-f0-9]{64}","unchanged":true\}/); assert.equal((await stat(path.join(dir, "artifacts", files[0]))).mode & 0o777, 0o600);
    await assert.rejects(exec(node, [script, "--help", "wrong"], { cwd: dir }), (e) => e.code === 1); await assert.rejects(exec(node, ["--import", preload, script, "--run"], { cwd: dir, env: { ...process.env, DATA_GO_KR_SERVICE_KEY: "" } }), (e) => e.code === 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
