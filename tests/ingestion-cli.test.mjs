import assert from "node:assert/strict";
import test from "node:test";
import { Writable } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, copyFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonLine } from "../scripts/ingestion-run.mjs";
import { runIngestionWorker } from "../src/server/ingestion/ingestion-worker.mjs";
import { createAppServer } from "../src/server.mjs";

const cli = new URL("../scripts/ingestion-run.mjs", import.meta.url);
const turn = () => new Promise((resolve) => setImmediate(resolve));
const privateError = () => Object.assign(new Error("MOCK_PRIVATE_WRITE_DETAIL"), { code: "EPIPE" });
const closedOutput = (error) => { assert.equal(error.code, "WORKER_OUTPUT_FAILED"); assert.equal(error.message, "WORKER_OUTPUT_FAILED"); assert.doesNotMatch(error.stack, /MOCK_PRIVATE_WRITE_DETAIL|EPIPE/); return true; };
const broken = (kind) => new Writable({ write(_chunk, _encoding, done) {
  if (kind === "throw") throw privateError();
  setImmediate(() => kind === "close" ? this.destroy() : done(privateError()));
} });

test("writeJsonLine waits for delayed callback and writes exact JSON line", async () => {
  let done; let output = ""; let settled = false;
  const stream = new Writable({ write(chunk, _encoding, callback) { output += chunk; done = callback; } });
  try {
    const pending = writeJsonLine(stream, { status: "STOPPED", text: "한글\nquoted\"" }).then(() => { settled = true; });
    await turn(); assert.equal(settled, false); assert.equal(typeof done, "function");
    done(); await pending; assert.equal(settled, true);
    assert.equal(output, '{"status":"STOPPED","text":"한글\\nquoted\\\""}\n');
  } finally { stream.destroy(); }
});

for (const kind of ["EPIPE", "close", "throw"]) test(`writeJsonLine closes ${kind} and rejects future writes`, async () => {
  const stream = broken(kind);
  try {
    await assert.rejects(writeJsonLine(stream, { tick: 1 }), closedOutput);
    await turn(); // Also observe Node's error event after a failed write callback.
    await assert.rejects(writeJsonLine(stream, { tick: 2 }), closedOutput);
  } finally { stream.destroy(); }
});

function child(args, env = {}, setup = "") {
  const source = `import net from 'node:net'; net.Socket.prototype.connect = () => { throw new Error('UNEXPECTED_NETWORK'); }; ${setup}
    process.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, ...${JSON.stringify(args)}]; await import(${JSON.stringify(cli.href)});`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], { env, encoding: "utf8", timeout: 5000 });
}
function assertInput(result, code) {
  assert.equal(result.error, undefined); assert.equal(result.signal, null); assert.equal(result.status, 2);
  assert.equal(result.stdout, ""); assert.equal(result.stderr, `${JSON.stringify({ error: { code } })}\n`);
}
test("invalid CLI with broken stderr exits 2 without raw stack", () => {
  const result = child(["invalid"], {}, "process.stderr._write = (_c, _e, done) => setImmediate(() => done(new Error('MOCK_PRIVATE_STDERR_DETAIL')));");
  assert.equal(result.error, undefined); assert.equal(result.signal, null); assert.equal(result.status, 2);
  assert.equal(result.stdout, ""); assert.equal(result.stderr, "");
});
test("sanitized CLI rejects unknown and duplicate flags and every interval boundary", () => {
  const invalid = [[], ["unknown"], ["status", "--bad"], ["pause", "--bad"], ["watch", "--bad"], ["run", "--bad"], ["configure", "--bad"],
    ["watch", "--interval-seconds", "60", "--interval-seconds", "60"], ["run", "--mode", "incremental", "--mode", "incremental"],
    ["configure", "--policy-file", "unused", "--policy-file", "unused"], ["watch", "--interval-seconds"]];
  for (const value of ["-1", "0", "59", "3601", "60.5", "NaN", "Infinity", "6e1", "", " 60"]) invalid.push(["watch", "--interval-seconds", value]);
  for (const args of invalid) assertInput(child(args), "INVALID_INPUT");
  for (const value of ["60", "3600"]) assertInput(child(["watch", "--interval-seconds", value]), "DB_CONFIG_MISSING");
});
test("all CLI commands require DB config and run/watch require a key before any connection", async () => {
  const directory = await mkdtemp("/tmp/ingestion-cli-env-");
  try {
    const policyFile = path.join(directory, "policy.json"); await writeFile(policyFile, "{}");
    for (const args of [["status"], ["pause"], ["run"], ["watch"], ["configure", "--policy-file", policyFile]]) assertInput(child(args), "DB_CONFIG_MISSING");
    for (const command of ["run", "watch"]) assertInput(child([command], { DATABASE_URL: "disabled-test-config" }), "KEY_MISSING");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("worker output callback failure closes after one attempt without sleep or DB", async () => {
  const stream = broken("EPIPE"); let attempts = 0; let sleeps = 0; let connections = 0; let fetches = 0;
  try {
    const result = await runIngestionWorker({ serviceKey: "mock", pool: { connect: async () => { connections++; throw new Error("forbidden DB"); } },
      fetchImpl: async () => { fetches++; throw new Error("forbidden fetch"); },
      runTick: async () => { attempts++; return { status: "SKIPPED", code: "PAUSED", tickId: null, requests: 0, jobs: [] }; },
      sleep: async () => { sleeps++; throw new Error("forbidden sleep"); }, onTick: (tick) => writeJsonLine(stream, tick) });
    assert.deepEqual(result, { status: "FAILED", code: "WORKER_OUTPUT_FAILED", ticks: 1, requests: 0 });
    assert.deepEqual({ attempts, sleeps, connections, fetches }, { attempts: 1, sleeps: 0, connections: 0, fetches: 0 }); await turn();
  } finally { stream.destroy(); }
});

const now = () => new Date("2026-09-07T03:00:00.000Z");
const liveState = { version: 1, sourceRecords: [], current: { tenders: {}, awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [] };
const snapshot = { version: 1, asOf: now().toISOString(), timezone: "Asia/Seoul", policy: { state: "MISSING", day: null, enabled: false },
  quota: ["tender", "award", "contract"].map((service) => ({ service, day: "2026-09-07", used: 0, allowance: null, remaining: null })), lastTick: null,
  operations: ["tender-service", "tender-goods", "tender-construction", "award-service", "contract-service", "tender-foreign", "award-goods", "award-construction", "award-foreign"].map((operationId) => ({ operationId, pausedReason: null, lastAttemptAt: null, head: null, collectionAgeMinutes: null, coverageLagMinutes: null, nextDueAt: null, coverageStatus: "NO_CHECKPOINT" })), quality: "UNKNOWN", linkage: "UNKNOWN" };
async function withServer(options, check) {
  const directory = await mkdtemp("/tmp/ingestion-cli-http-"); let server;
  try {
    const paths = { statePath: path.join(directory, "workflow.json"), ingestionStatePath: path.join(directory, "ingestion.json"), liveStatePath: path.join(directory, "live.json"), fixturePath: path.join(directory, "tenders.json"), awardFixturePath: path.join(directory, "awards.json") };
    if (options.dataMode === "SYNTHETIC") await Promise.all([copyFile(new URL("../data/fixtures/tenders.json", import.meta.url), paths.fixturePath), copyFile(new URL("../data/fixtures/awards-contracts.json", import.meta.url), paths.awardFixturePath)]);
    server = await createAppServer({ now, ...paths, ...options });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    await check(`http://127.0.0.1:${server.address().port}/api/health`);
  } finally {
    try { if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
for (const mode of ["absent", "throwing", "success"]) test(`LIVE health ${mode} provider preserves source fields and rejects foreign Origin first`, async () => {
  let calls = 0; let reads = 0;
  const options = { dataMode: "LIVE", liveRepository: { readState: async () => { reads++; return structuredClone(liveState); } } };
  if (mode !== "absent") options.schedulerStatusProvider = async () => { calls++; if (mode === "throwing") throw new Error("MOCK_PRIVATE_PROVIDER_DETAIL"); return snapshot; };
  await withServer(options, async (url) => {
    const denied = await fetch(url, { headers: { origin: "http://foreign.invalid" } });
    assert.equal(denied.status, 403); assert.equal((await denied.json()).error, "Access denied."); assert.equal(calls, 0); assert.equal(reads, 0);
    const response = await fetch(url); const body = await response.json();
    assert.equal(response.status, 200); assert.equal(response.headers.get("x-data-mode"), "LIVE"); assert.equal(body.dataMode, "LIVE"); assert.equal(body.ok, true);
    assert.equal(body.provenance.isSynthetic, false); assert.equal(body.provenance.sourceClass, "DATA_GO_KR"); assert.ok(body.provenance.notice); assert.ok(body.telemetry);
    assert.deepEqual(body.ingestion, { dataMode: "LIVE", status: "EMPTY", lastSuccessAt: null, lastAttemptAt: null, ageMinutes: null,
      storageBackend: "POSTGRESQL", counts: { tenders: 0, awards: 0, contracts: 0 }, checkpoints: {}, quality: "UNKNOWN", linkage: "UNKNOWN" });
    assert.deepEqual(body.scheduler, mode === "absent" ? { status: "NOT_CONFIGURED" } : mode === "throwing" ? { status: "UNAVAILABLE", code: "DB_UNAVAILABLE" } : { status: "OBSERVED", snapshot });
    assert.equal(calls, mode === "absent" ? 0 : 1); assert.equal(reads, 1); assert.doesNotMatch(JSON.stringify(body), /MOCK_PRIVATE_PROVIDER_DETAIL|stack/);
  });
});
test("SYNTHETIC health is NOT_APPLICABLE with isolated fixture state and no provider calls", async () => {
  let calls = 0;
  await withServer({ dataMode: "SYNTHETIC", schedulerStatusProvider: () => { calls++; throw new Error("must not call"); } }, async (url) => {
    const response = await fetch(url); const body = await response.json(); assert.equal(response.status, 200);
    assert.deepEqual(body.scheduler, { status: "NOT_APPLICABLE" }); assert.equal(body.dataMode, "SYNTHETIC"); assert.equal(body.provenance.isSynthetic, true); assert.ok(body.ingestion); assert.equal(calls, 0);
  });
});
test("invalid scheduler provider is rejected before creating server state", async () => {
  await assert.rejects(withServer({ dataMode: "LIVE", schedulerStatusProvider: 42 }, () => assert.fail("must not listen")), /Invalid scheduler status provider/);
});
