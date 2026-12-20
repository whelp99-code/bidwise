import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeAward, normalizeContract, normalizeTender, payloadHash, sourceKey, tenderKey } from "./canonical.mjs";
import { freshnessSummary } from "../freshness.mjs";

const clone = (value) => structuredClone(value);
const iso = (now) => new Date(typeof now === "function" ? now() : now ?? new Date()).toISOString();
const emptyState = () => ({ version: 1, sourceFetches: [], sourceRecords: [], tenders: {}, tenderRevisions: [], awards: {}, contracts: {}, checkpoints: {} });

async function load(statePath) {
  try { return { ...emptyState(), ...JSON.parse(await readFile(statePath, "utf8")) }; }
  catch (error) { if (error?.code === "ENOENT") return emptyState(); throw error; }
}
async function persist(statePath, state) {
  await mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`, "utf8");
  await rename(temporary, statePath);
}
async function fixtureRows(fixturePath, field) {
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  return { cursor: fixture.cursor ?? null, rows: Array.isArray(fixture) ? fixture : fixture[field] ?? [] };
}
function upsertRecord(state, { source, operation, naturalKey, raw, at }) {
  const hash = payloadHash(raw);
  const key = sourceKey(source, operation, naturalKey);
  const existing = state.sourceRecords.find((record) => record.key === key && record.payloadHash === hash);
  if (existing) { existing.lastObservedAt = at; return { record: existing, created: false }; }
  const record = { id: crypto.randomUUID(), key, source, operation, naturalKey, payloadHash: hash, rawJson: raw, schemaVersion: 1, retrievedAt: at, lastObservedAt: at };
  state.sourceRecords.push(record);
  return { record, created: true };
}
function link(state, item) {
  if (item.bidNoticeNo === "UNKNOWN" || item.businessType === "UNKNOWN") return { linkStatus: "ORPHAN", linkedTenderId: null };
  const tender = state.tenders[tenderKey(item.source, item.businessType, item.bidNoticeNo)];
  return tender ? { linkStatus: "LINKED", linkedTenderId: tender.id, contractingProcessId: tender.contractingProcessId } : { linkStatus: "ORPHAN", linkedTenderId: null, contractingProcessId: null };
}
function duplicateCount(rows, key) {
  const counts = new Map();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return [...counts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0);
}
function quality(state) {
  const tenders = Object.values(state.tenders);
  const linked = [...Object.values(state.awards), ...Object.values(state.contracts)].filter((item) => item.linkStatus === "LINKED").length;
  const candidates = Object.keys(state.awards).length + Object.keys(state.contracts).length;
  const validKeys = tenders.filter((item) => item.bidNoticeNo && item.businessType).length;
  const visible = tenders.filter((item) => item.title && item.bidCloseAt).length;
  const latestFetches = new Map();
  for (const fetch of state.sourceFetches) if (fetch.status === "SUCCEEDED") latestFetches.set(fetch.operation, fetch);
  return {
    keyCoverage: tenders.length ? validKeys / tenders.length : null,
    requiredDisplayCoverage: tenders.length ? visible / tenders.length : null,
    normalizedDuplicate: [...latestFetches.values()].reduce((total, fetch) => total + (fetch.normalizedDuplicate ?? 0), 0),
    joinability: { candidates, linked, orphan: candidates - linked, rate: candidates ? linked / candidates : null },
  };
}

export async function syncFixtures({ tenderFixturePath, awardFixturePath, statePath, now, failAfter } = {}) {
  const at = iso(now);
  const state = await load(statePath);
  const [tenderFixture, awardFixture] = await Promise.all([fixtureRows(tenderFixturePath, "tenders"), fixtureRows(awardFixturePath, "awards")]);
  const source = "SYNTHETIC_FIXTURE";
  const operations = [
    { operation: "tenders", rows: tenderFixture.rows.map((row) => ({ raw: row, normalized: normalizeTender(row, { source }) })), cursor: tenderFixture.cursor },
    { operation: "awards", rows: awardFixture.rows.map((row) => ({ raw: row, normalized: normalizeAward(row, { source }) })), cursor: awardFixture.cursor },
    { operation: "contracts", rows: (JSON.parse(await readFile(awardFixturePath, "utf8"))).contracts.map((row) => ({ raw: row, normalized: normalizeContract(row, { source }) })), cursor: awardFixture.cursor },
  ];
  // Collect is durable on its own: raw evidence survives a subsequent process failure.
  for (const { operation, rows, cursor } of operations) {
    let collected = 0;
    for (const item of rows) {
      const naturalKey = operation === "tenders" ? `${item.normalized.bidNoticeNo}:${item.normalized.bidNoticeOrder}` : item.normalized.naturalKey;
      if (upsertRecord(state, { source, operation, naturalKey, raw: item.raw, at }).created) collected += 1;
    }
    state.sourceFetches.push({ id: crypto.randomUUID(), source, operation, phase: "collect", status: "SUCCEEDED", count: rows.length, collected, cursor, startedAt: at, endedAt: at });
  }
  await persist(statePath, state);
  let processed = 0;
  try {
    for (const { operation, rows } of operations) {
      for (const item of rows) {
        if (failAfter != null && processed++ >= failAfter) throw new Error("Injected ingestion failure.");
        const naturalKey = operation === "tenders" ? `${item.normalized.bidNoticeNo}:${item.normalized.bidNoticeOrder}` : item.normalized.naturalKey;
        const record = state.sourceRecords.find((candidate) => candidate.key === sourceKey(source, operation, naturalKey) && candidate.payloadHash === payloadHash(item.raw));
        if (operation === "tenders" && !state.tenderRevisions.some((revision) => revision.sourceRecordId === record.id)) {
          const key = tenderKey(source, item.normalized.businessType, item.normalized.bidNoticeNo);
          const tender = (state.tenders[key] ??= { id: crypto.randomUUID(), key, source, businessType: item.normalized.businessType, bidNoticeNo: item.normalized.bidNoticeNo, contractingProcessId: item.normalized.contractingProcessId, firstSeenAt: at, currentRevisionId: null });
          const revisionHash = payloadHash(item.normalized);
          const revision = { id: crypto.randomUUID(), tenderId: tender.id, bidNoticeOrder: item.normalized.bidNoticeOrder, revisionHash, releaseId: item.normalized.releaseId, sourceRecordId: record.id, effectiveAt: at, ...item.normalized };
          state.tenderRevisions.push(revision); tender.currentRevisionId = revision.id; tender.title = revision.title; tender.bidCloseAt = revision.bidCloseAt; tender.presentation = revision.presentation;
        }
        if (operation === "awards") state.awards[sourceKey(source, operation, naturalKey)] = { ...item.normalized, ...link(state, item.normalized), sourceRecordId: record.id, observedAt: at };
        if (operation === "contracts") state.contracts[sourceKey(source, operation, naturalKey)] = { ...item.normalized, ...link(state, item.normalized), sourceRecordId: record.id, observedAt: at };
      }
    }
    for (const { operation, rows, cursor } of operations) {
      const naturalKey = (item) => operation === "tenders" ? `${item.normalized.source}:${item.normalized.businessType}:${item.normalized.bidNoticeNo}:${item.normalized.bidNoticeOrder}` : `${item.normalized.source}:${item.normalized.naturalKey}`;
      state.sourceFetches.push({ id: crypto.randomUUID(), source, operation, phase: "process", status: "SUCCEEDED", count: rows.length, processed: rows.length, normalizedDuplicate: duplicateCount(rows, naturalKey), cursor, startedAt: at, endedAt: at });
      state.checkpoints[sourceKey(source, operation, "checkpoint")] = { source, operation, cursor, succeededAt: at };
    }
    await persist(statePath, state);
    return { state: clone(state), health: ingestionHealth(state, now) };
  } catch (error) {
    const failed = await load(statePath);
    failed.sourceFetches.push({ id: crypto.randomUUID(), source, operation: "sync", phase: "process", status: "FAILED", error: error.message, startedAt: at, endedAt: at });
    await persist(statePath, failed);
    throw error;
  }
}

export function ingestionHealth(state, now) { return { status: "SUCCEEDED", latestCursor: clone(state.checkpoints), quality: quality(state), phases: state.sourceFetches.map(({ source, operation, phase, status, count, collected, processed, error }) => ({ source, operation, phase: phase ?? "process", status, count, collected: collected ?? null, processed: processed ?? null, error: error ?? null })), freshness: freshnessSummary(state.sourceFetches, now) }; }
