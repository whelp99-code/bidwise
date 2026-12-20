import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServer } from "../src/server.mjs";
import { WorkflowStore } from "../src/store.mjs";

const fixturePath = path.resolve("data/fixtures/tenders.json");
const now = () => new Date("2026-09-05T00:00:00.000Z");
const start = async (statePath) => {
  const server = await createAppServer({ fixturePath, statePath, now });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
};
const stop = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
const request = async (server, pathname, options) => {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, options);
  return { status: response.status, body: await response.json() };
};

test("HTTP workflow contract persists mutations across a server restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-workflow-"));
  const statePath = path.join(directory, "state.json");
  let server;
  try {
    server = await start(statePath);
  const health = await request(server, "/api/health");
  assert.equal(health.status, 200); assert.equal(health.body.dataMode, "SYNTHETIC");
  assert.equal(health.body.ingestion.quality.normalizedDuplicate, 0);
  assert.equal(health.body.ingestion.latestCursor["SYNTHETIC_FIXTURE:tenders:checkpoint"].cursor, "2026-09-05T00:00:00.000Z");
  assert.equal(health.body.telemetry.requests, 0);
  const dashboard = await request(server, "/api/dashboard");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.body.dataMode, "SYNTHETIC");
  assert.equal(dashboard.body.asOfTimeZone, "Asia/Seoul");
  assert.equal(dashboard.body.sourceImpact.tenders.status, "FRESH");
  assert.deepEqual(Object.keys(dashboard.body.metrics).sort(), ["excluded", "interestedParticipating", "todayNew", "undecided", "urgentDeadlines"]);
  const listed = await request(server, "/api/tenders?sort=score&order=desc&category=용역");
  assert.equal(listed.status, 200); assert.ok(listed.body.items.length); assert.ok(listed.body.items.every((item) => item.recommendation));
  const defaultList = await request(server, "/api/tenders");
  assert.ok(defaultList.body.items[0].recommendation.score >= defaultList.body.items[1].recommendation.score);
  const emptyFilters = await request(server, "/api/tenders?category=&region=&status=&favorite=&minAmount=&deadlineFrom=");
  assert.equal(emptyFilters.status, 200); assert.equal(emptyFilters.body.pagination.total, 12);
  const unknown = (await request(server, "/api/tenders/syn-tender-003")).body.tender;
  const excluded = (await request(server, "/api/tenders/syn-tender-006")).body.tender;
  assert.equal(unknown.recommendation.eligibility.status, "UNKNOWN"); assert.equal(excluded.recommendation.priority, "EXCLUDED");
  const detail = await request(server, "/api/tenders/syn-tender-001");
  assert.deepEqual(detail.body.tender.allowedTransitions, ["REVIEW", "HOLD", "EXCLUDED"]);
  const analysis = await request(server, "/api/tenders/syn-tender-001/ai-analysis");
  assert.equal(analysis.body.analysis.status, "DRAFT"); assert.ok(analysis.body.analysis.submissionDocuments[0].citations.length);
  assert.equal((await request(server, "/api/tenders/syn-tender-001/status", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "REVIEW", expectedVersion: 1 }) })).status, 200);
  assert.equal((await request(server, "/api/tenders/syn-tender-001/favorite", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ favorite: true, expectedVersion: 2 }) })).status, 200);
  const memo = await request(server, "/api/tenders/syn-tender-001/memos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: " synthetic review note ", expectedVersion: 3 }) });
  assert.equal(memo.status, 201); assert.equal(memo.body.tender.memos[0].text, "synthetic review note");
    await stop(server);
    server = await start(statePath);
  const restored = (await request(server, "/api/tenders/syn-tender-001")).body.tender;
  assert.equal(restored.status, "REVIEW"); assert.equal(restored.favorite, true); assert.equal(restored.memos.length, 1);
  const profile = server.store.getCompanyProfile(); const provenance = server.store.getProvenance();
  profile.keywords.push("mutated"); provenance.notice = "mutated";
  assert.equal(server.store.getCompanyProfile().keywords.includes("mutated"), false);
  assert.notEqual(server.store.getProvenance().notice, "mutated");
  } finally {
    if (server?.listening) await stop(server);
  }
});

test("health exposes aggregate vendor-neutral telemetry without request bodies or secret values", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-workflow-")); let server;
  try {
    server = await start(path.join(directory, "state.json"));
    await request(server, "/api/tenders?email=private@example.test");
    const health = await request(server, "/api/health");
    assert.ok(health.body.telemetry.requests >= 1);
    assert.equal(JSON.stringify(health.body.telemetry).includes("private@example.test"), false);
    assert.equal(JSON.stringify(health.body.telemetry).includes("raw"), false);
    assert.ok(health.body.telemetry.ingestionCollected > 0);
  } finally { if (server?.listening) await stop(server); }
});

test("invalid status transition leaves persisted state unchanged", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-workflow-"));
  const statePath = path.join(directory, "state.json");
  const store = await new WorkflowStore({ fixturePath, statePath, now }).init();
  await assert.rejects(store.updateStatus("syn-tender-002", "PARTICIPATING", null, 1), { status: 409 });
  assert.equal(store.get("syn-tender-002").status, "NEW"); assert.equal(store.events().length, 0);
});

test("dashboard today metric is fixed to Asia/Seoul across host time zones", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-workflow-"));
  const statePath = path.join(directory, "state.json");
  let server;
  try {
    server = await createAppServer({
      fixturePath,
      statePath,
      now: () => new Date("2026-09-04T16:00:00.000Z"),
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dashboard = await request(server, "/api/dashboard");
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.body.metrics.todayNew, 2);
  } finally {
    if (server?.listening) await stop(server);
  }
});
