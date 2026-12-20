import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncFixtures } from "../src/server/ingestion/sync.mjs";
import { contractingProcessId } from "../src/server/ingestion/canonical.mjs";

const tenderFixturePath = path.resolve("data/fixtures/tenders.json");
const awardFixturePath = path.resolve("data/fixtures/awards-contracts.json");
const fixedNow = () => new Date("2026-09-05T00:00:00.000Z");
const runtime = async () => path.join(await mkdtemp(path.join(os.tmpdir(), "procurement-ingestion-")), "ingestion.json");

test("fixture sync deduplicates source records and revisions", async () => {
  const statePath = await runtime();
  const first = await syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now: fixedNow });
  const second = await syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now: fixedNow });
  assert.equal(first.state.sourceRecords.length, second.state.sourceRecords.length);
  assert.equal(first.state.tenderRevisions.length, second.state.tenderRevisions.length);
  assert.equal(second.health.quality.normalizedDuplicate, 0);
});

test("quality reports duplicate canonical natural keys from the fixture batch", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-ingestion-"));
  const duplicateFixturePath = path.join(directory, "tenders.json");
  const fixture = JSON.parse(await readFile(tenderFixturePath, "utf8"));
  fixture.tenders.push({ ...fixture.tenders[0], title: "same natural key duplicate" });
  await writeFile(duplicateFixturePath, JSON.stringify(fixture));
  const result = await syncFixtures({ tenderFixturePath: duplicateFixturePath, awardFixturePath, statePath: path.join(directory, "ingestion.json"), now: fixedNow });
  assert.equal(result.health.quality.normalizedDuplicate, 1);
});

test("changed tender payload creates exactly one revision", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "procurement-ingestion-"));
  const changedFixturePath = path.join(directory, "tenders.json");
  const statePath = path.join(directory, "ingestion.json");
  const fixture = JSON.parse(await readFile(tenderFixturePath, "utf8"));
  await writeFile(changedFixturePath, JSON.stringify(fixture));
  await syncFixtures({ tenderFixturePath: changedFixturePath, awardFixturePath, statePath, now: fixedNow });
  fixture.tenders[0].title = "도시공원 안전조명 제어반 교체 (정정)";
  await writeFile(changedFixturePath, JSON.stringify(fixture));
  const changed = await syncFixtures({ tenderFixturePath: changedFixturePath, awardFixturePath, statePath, now: fixedNow });
  assert.equal(changed.state.tenderRevisions.length, fixture.tenders.length + 1);
});

test("failed sync does not advance checkpoints", async () => {
  const statePath = await runtime();
  await syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now: fixedNow });
  const before = JSON.parse(await readFile(statePath, "utf8")).checkpoints;
  await assert.rejects(syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now: fixedNow, failAfter: 1 }), /Injected ingestion failure/);
  const after = JSON.parse(await readFile(statePath, "utf8")).checkpoints;
  assert.deepEqual(after, before);
});

test("award and contract link state preserves linked, orphan, and UNKNOWN", async () => {
  const result = await syncFixtures({ tenderFixturePath, awardFixturePath, statePath: await runtime(), now: fixedNow });
  const awards = Object.values(result.state.awards); const contracts = Object.values(result.state.contracts);
  assert.ok(awards.some((item) => item.linkStatus === "LINKED"));
  assert.ok(awards.some((item) => item.linkStatus === "ORPHAN" && item.status === "UNKNOWN"));
  assert.ok(contracts.some((item) => item.linkStatus === "LINKED"));
  assert.ok(contracts.some((item) => item.linkStatus === "ORPHAN" && item.status === "UNKNOWN"));
});

test("OCDS-style process and release identifiers are stable and link awards and contracts", async () => {
  const first = await syncFixtures({ tenderFixturePath, awardFixturePath, statePath: await runtime(), now: fixedNow });
  const second = await syncFixtures({ tenderFixturePath, awardFixturePath, statePath: await runtime(), now: fixedNow });
  const tender = Object.values(first.state.tenders).find((item) => item.bidNoticeNo === "syn-tender-001");
  const comparable = Object.values(second.state.tenders).find((item) => item.bidNoticeNo === "syn-tender-001");
  assert.equal(tender.contractingProcessId, comparable.contractingProcessId);
  assert.match(first.state.tenderRevisions.find((item) => item.tenderId === tender.id).releaseId, /^ocds-/);
  assert.equal(Object.values(first.state.awards).find((item) => item.linkedTenderId === tender.id).contractingProcessId, tender.contractingProcessId);
  assert.equal(Object.values(first.state.contracts).find((item) => item.linkedTenderId === tender.id).contractingProcessId, tender.contractingProcessId);
  assert.notEqual(contractingProcessId("SYNTHETIC_FIXTURE", "공사", "syn-tender-001"), contractingProcessId("SYNTHETIC_FIXTURE", "용역", "syn-tender-001"));
});

test("collect and process have separate evidence and collect survives a process failure", async () => {
  const statePath = await runtime();
  await assert.rejects(syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now: fixedNow, failAfter: 0 }), /Injected ingestion failure/);
  const state = JSON.parse(await readFile(statePath, "utf8"));
  assert.ok(state.sourceRecords.length > 0);
  assert.equal(state.sourceFetches.filter((item) => item.phase === "collect" && item.status === "SUCCEEDED").length, 3);
  assert.equal(state.sourceFetches.at(-1).phase, "process");
  assert.equal(state.sourceFetches.at(-1).status, "FAILED");
  assert.deepEqual(state.checkpoints, {});
});
