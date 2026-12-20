import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServer } from "../src/server.mjs";

const now = () => new Date("2026-09-07T01:00:00.000Z");
const record = (id, overrides = {}) => ({ id, kind: "tender", source: "DATA_GO_KR", operationId: "tender-service", businessType: "service", naturalKey: id, noticeNo: id, noticeOrd: "1", revisionTime: "2026-09-07T00:00:00.000Z", payloadHash: `hash-${id}`, sourceAsOf: "2026-09-07T00:00:00.000Z", collectedAt: "2026-09-07T00:01:00.000Z", title: `공고 ${id}`, agency: "기관", amount: 0, publishedAt: "2026-09-07T00:00:00.000Z", deadline: "2026-09-08T00:00:00.000Z", sourceUrl: "https://example.test", eligibility: "UNKNOWN", raw: { mustNotLeak: true }, ...overrides });
const state = (records) => ({ version: 1, sourceRecords: [], current: { tenders: Object.fromEntries(records.map((row) => [row.id, row])), awards: {}, contracts: {} }, revisions: [], checkpoints: { "tender-service": { windowEnd: "202609070000", completedAt: "2026-09-07T00:01:00.000Z" } }, fetches: [{ status: "SUCCEEDED", completedAt: "2026-09-07T00:01:00.000Z" }] });
const stop = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
async function start(contents, directory = null) { const runtime = directory ?? await mkdtemp(path.join(os.tmpdir(), "live-server-")); const liveStatePath = path.join(runtime, "live.json"); await writeFile(liveStatePath, contents); const server = await createAppServer({ dataMode: "LIVE", liveStatePath, statePath: path.join(runtime, "workflow.json"), fixturePath: path.join(runtime, "missing.json"), now }); await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); return { server, runtime, liveStatePath }; }
async function request(server, pathname, options = {}) { const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, options); return { status: response.status, mode: response.headers.get("x-data-mode"), body: await response.json() }; }

test("LIVE serves current tender values without raw or fixtures and mode-correct static UI", async () => {
  const { server } = await start(JSON.stringify(state([record("L-1"), record("L-2", { amount: null, publishedAt: null, deadline: null })])));
  try {
    const list = await request(server, "/api/tenders?minAmount=0");
    assert.equal(list.status, 200); assert.equal(list.mode, "LIVE"); assert.equal(list.body.dataMode, "LIVE"); assert.equal(list.body.items.length, 1); assert.equal(list.body.items[0].amount, 0); assert.equal("raw" in list.body.items[0], false);
    const detail = await request(server, "/api/tenders/L-1"); assert.equal(detail.body.tender.noticeNumber, "L-1"); assert.equal(detail.body.tender.recommendation.eligibility.status, "UNKNOWN");
    const dashboard = await request(server, "/api/dashboard"); assert.deepEqual(dashboard.body.sourceAsOf, { oldest: "2026-09-07T00:00:00.000Z", newest: "2026-09-07T00:00:00.000Z", known: 2, total: 2 }); assert.equal(dashboard.body.asOfTimeZone, "Asia/Seoul"); assert.ok(dashboard.body.asOf); assert.ok(dashboard.body.todayLabel); assert.equal(dashboard.body.sourceHealth, "SUCCEEDED"); assert.equal(dashboard.body.sourceImpact.status, "SUCCEEDED");
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`); assert.equal(response.status, 200); assert.equal(response.headers.get("x-data-mode"), "LIVE"); assert.equal(response.headers.get("cache-control"), "no-store"); assert.match(await response.text(), /dataProvenance/);
    const favicon = await fetch(`http://127.0.0.1:${server.address().port}/favicon.svg`); assert.equal(favicon.status, 200); assert.equal(favicon.headers.get("content-type"), "image/svg+xml"); assert.equal(favicon.headers.get("x-data-mode"), "LIVE");
  } finally { await stop(server); }
});

test("LIVE state errors are 503 without fallback and foreign loopback authority is rejected", async () => {
  const { server } = await start("{");
  try {
    const unavailable = await request(server, "/api/tenders"); assert.equal(unavailable.status, 503); assert.equal(unavailable.body.error, "Live source unavailable.");
  } finally { await stop(server); }
  const { server: valid } = await start(JSON.stringify(state([])));
  try {
    const blocked = await request(valid, "/api/tenders", { headers: { origin: "http://example.test" } }); assert.equal(blocked.status, 403); assert.equal("items" in blocked.body, false);
    const insecure = await request(valid, "/api/tenders", { headers: { origin: `https://127.0.0.1:${valid.address().port}` } }); assert.equal(insecure.status, 403);
    const malformed = await request(valid, "/api/tenders", { headers: { origin: "not a url" } }); assert.equal(malformed.status, 403);
  } finally { await stop(valid); }
});

test("LIVE preserves workflow overlay across same-id source refresh and restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "live-server-"));
  const first = await start(JSON.stringify(state([record("L-1")])), directory);
  try {
    const status = await request(first.server, "/api/tenders/L-1/status", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "REVIEW", expectedVersion: 1 }) });
    const favorite = await request(first.server, "/api/tenders/L-1/favorite", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ favorite: true, expectedVersion: status.body.tender.version }) });
    await request(first.server, "/api/tenders/L-1/memos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "keep", expectedVersion: favorite.body.tender.version }) });
  } finally { await stop(first.server); }
  await writeFile(first.liveStatePath, JSON.stringify(state([record("L-1", { title: "정정 공고", payloadHash: "changed" })])));
  const second = await start(await readFile(first.liveStatePath, "utf8"), directory);
  try { const detail = await request(second.server, "/api/tenders/L-1"); assert.equal(detail.body.tender.title, "정정 공고"); assert.equal(detail.body.tender.status, "REVIEW"); assert.equal(detail.body.tender.favorite, true); assert.equal(detail.body.tender.memos[0].text, "keep"); } finally { await stop(second.server); }
});

test("LIVE rejects synthetic workflow state and has empty health plus stable null sorting", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "live-server-"));
  await writeFile(path.join(directory, "workflow.json"), JSON.stringify({ version: 1, dataMode: "SYNTHETIC", tenders: {}, auditEvents: [] }));
  await assert.rejects(createAppServer({ dataMode: "LIVE", liveStatePath: path.join(directory, "live.json"), statePath: path.join(directory, "workflow.json"), fixturePath: path.join(directory, "missing"), now }), /mode mismatch/);
  const { server } = await start(JSON.stringify(state([record("zero", { amount: 0, publishedAt: "invalid", deadline: "invalid", sourceAsOf: "invalid" }), record("null", { amount: null, deadline: null }), record("two", { amount: 2, deadline: "2026-09-08T00:00:00.000Z" })])));
  try {
    const asc = await request(server, "/api/tenders?sort=amount&order=asc"); const desc = await request(server, "/api/tenders?sort=amount&order=desc");
    assert.deepEqual(asc.body.items.map((item) => item.id), ["zero", "two", "null"]); assert.deepEqual(desc.body.items.map((item) => item.id), ["two", "zero", "null"]);
    const deadline = await request(server, "/api/tenders?deadlineTo=2026-09-09"); assert.deepEqual(deadline.body.items.map((item) => item.id), ["two"]);
    const dashboard = await request(server, "/api/dashboard"); assert.equal(dashboard.status, 200); assert.equal(dashboard.body.metrics.todayNew, 2); assert.equal(dashboard.body.sourceAsOf.known, 2);
  } finally { await stop(server); }
  const { server: empty } = await start(JSON.stringify(state([])));
  try { const health = await request(empty, "/api/health"); assert.equal(health.body.ingestion.status, "EMPTY"); } finally { await stop(empty); }
});

test("LIVE failed fetch health is never downgraded to EMPTY", async () => {
  const failed = state([]); failed.fetches = [{ status: "FAILED", completedAt: "2026-09-07T00:00:00.000Z" }];
  const { server } = await start(JSON.stringify(failed));
  try { const health = await request(server, "/api/health"); const dashboard = await request(server, "/api/dashboard"); assert.equal(health.body.ingestion.status, "FAILED"); assert.equal(dashboard.body.sourceHealth, "FAILED"); } finally { await stop(server); }
});
