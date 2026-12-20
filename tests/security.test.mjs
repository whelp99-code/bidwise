import assert from "node:assert/strict";
import { chmod, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppServer } from "../src/server.mjs";

const fixturePath = path.resolve("data/fixtures/tenders.json");
const headers = (role, organization = "synthetic-org") => ({ "content-type": "application/json", "x-local-role": role, "x-local-organization": organization });
async function start() { const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-security-")); const server = await createAppServer({ fixturePath, statePath: path.join(directory, "state.json") }); await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); return server; }
const stop = (server) => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
async function request(server, pathname, options = {}) { const { port } = server.address(); const result = await fetch(`http://127.0.0.1:${port}${pathname}`, options); return { status: result.status, body: await result.json() }; }

test("local development authorization is deny-by-default and does not expose foreign organizations", async () => {
  const server = await start();
  try {
    const health = await request(server, "/api/health");
    assert.equal(health.status, 200); assert.equal(health.body.authMode, "LOCAL_DEVELOPMENT"); assert.equal(health.body.localTrustedMode, true);
    const foreign = await request(server, "/api/tenders", { headers: headers("Admin", "foreign-org") });
    assert.equal(foreign.status, 403); assert.equal("items" in foreign.body, false); assert.equal("tender" in foreign.body, false);
    assert.equal((await request(server, "/api/tenders", { headers: headers("Nope") })).status, 403);
    const viewer = await request(server, "/api/tenders/syn-tender-001/favorite", { method: "PUT", headers: headers("Viewer"), body: JSON.stringify({ favorite: true, expectedVersion: 1 }) });
    assert.equal(viewer.status, 403);
  } finally { await stop(server); }
});

test("Analyst may work only in review lanes while Reviewer and Admin may approve", async () => {
  const server = await start();
  try {
    const analystReview = await request(server, "/api/tenders/syn-tender-001/status", { method: "PATCH", headers: headers("Analyst"), body: JSON.stringify({ status: "REVIEW", expectedVersion: 1 }) });
    assert.equal(analystReview.status, 200); assert.equal(analystReview.body.tender.version, 2);
    assert.equal((await request(server, "/api/tenders/syn-tender-001/favorite", { method: "PUT", headers: headers("Analyst"), body: JSON.stringify({ favorite: true, expectedVersion: 2 }) })).status, 200);
    assert.equal((await request(server, "/api/tenders/syn-tender-001/memos", { method: "POST", headers: headers("Analyst"), body: JSON.stringify({ text: "review note", expectedVersion: 3 }) })).status, 201);
    assert.equal((await request(server, "/api/tenders/syn-tender-001/status", { method: "PATCH", headers: headers("Analyst"), body: JSON.stringify({ status: "HOLD", reason: "needs evidence", expectedVersion: 4 }) })).status, 200);
    const analystParticipating = await request(server, "/api/tenders/syn-tender-001/status", { method: "PATCH", headers: headers("Analyst"), body: JSON.stringify({ status: "PARTICIPATING", expectedVersion: 2 }) });
    assert.equal(analystParticipating.status, 403);
    assert.equal((await request(server, "/api/tenders/syn-tender-002/status", { method: "PATCH", headers: headers("Reviewer"), body: JSON.stringify({ status: "REVIEW", expectedVersion: 1 }) })).status, 200);
    assert.equal((await request(server, "/api/tenders/syn-tender-002/status", { method: "PATCH", headers: headers("Reviewer"), body: JSON.stringify({ status: "INTERESTED", expectedVersion: 2 }) })).status, 200);
    const reviewer = await request(server, "/api/tenders/syn-tender-002/status", { method: "PATCH", headers: headers("Reviewer"), body: JSON.stringify({ status: "PARTICIPATING", expectedVersion: 3 }) });
    assert.equal(reviewer.status, 200);
    assert.equal((await request(server, "/api/tenders/syn-tender-003/status", { method: "PATCH", headers: headers("Analyst"), body: JSON.stringify({ status: "EXCLUDED", reason: "not permitted", expectedVersion: 1 }) })).status, 403);
    assert.equal((await request(server, "/api/tenders/syn-tender-004/status", { method: "PATCH", headers: headers("Analyst"), body: JSON.stringify({ status: "COMPLETED", expectedVersion: 1 }) })).status, 403);
  } finally { await stop(server); }
});

test("expected version conflict does not add an audit event or change workflow state", async () => {
  const server = await start();
  try {
    const result = await request(server, "/api/tenders/syn-tender-001/favorite", { method: "PUT", headers: headers("Admin"), body: JSON.stringify({ favorite: true, expectedVersion: 99 }) });
    assert.equal(result.status, 409); assert.equal(server.store.get("syn-tender-001").favorite, false); assert.equal(server.store.events().length, 0);
  } finally { await stop(server); }
});

test("audit persistence failure leaves the in-memory workflow state unchanged", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-security-"));
  const statePath = path.join(directory, "state.json");
  const server = await createAppServer({ fixturePath, statePath, ingestionStatePath: path.join(directory, "ingestion.json") });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await chmod(directory, 0o500);
    const result = await request(server, "/api/tenders/syn-tender-001/favorite", { method: "PUT", headers: headers("Admin"), body: JSON.stringify({ favorite: true, expectedVersion: 1 }) });
    assert.equal(result.status, 500); assert.equal(server.store.get("syn-tender-001").favorite, false); assert.equal(server.store.events().length, 0);
  } finally { await chmod(directory, 0o700); if (server.listening) await stop(server); }
});
