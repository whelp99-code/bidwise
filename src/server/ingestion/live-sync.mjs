import crypto from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequestBudget, fetchLivePage } from "./live-client.mjs";
import { normalizeLiveItem, sanitizeLiveItem } from "./live-normalize.mjs";
import { entityCategory } from "./entity-tables.mjs";

const CODES = new Set(["INVALID_INPUT", "KEY_MISSING", "OPERATION_NOT_ALLOWED", "REQUEST_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "PAGINATION_INCONSISTENT", "NORMALIZATION_FAILED", "NORMALIZATION_CONFLICT", "SYNC_BUSY", "STATE_INVALID", "PERSIST_FAILED"]);
const empty = () => ({ version: 1, sourceRecords: [], current: { tenders: {}, awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [] });
const stamp = (now) => new Date(typeof now === "function" ? now() : now ?? Date.now()).toISOString();
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function hash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}
const fail = (code) => { const error = new Error(code); error.code = CODES.has(code) ? code : "PERSIST_FAILED"; throw error; };
const stateKeys = new Set(["version", "sourceRecords", "current", "revisions", "checkpoints", "fetches"]);
const dictionary = (value) => value && typeof value === "object" && !Array.isArray(value);
const valid = (state) => dictionary(state)
  && Object.keys(state).every((key) => stateKeys.has(key))
  && state.version === 1
  && Array.isArray(state.sourceRecords)
  && dictionary(state.current)
  && ["tenders", "awards", "contracts"].every((key) => dictionary(state.current[key]))
  && Array.isArray(state.revisions)
  && dictionary(state.checkpoints)
  && Array.isArray(state.fetches);
export async function readLiveState(statePath) {
  try {
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (!valid(state)) fail("STATE_INVALID");
    return state;
  } catch (error) {
    if (error?.code === "ENOENT") return empty();
    if (error instanceof SyntaxError) fail("STATE_INVALID");
    throw error;
  }
}

async function persist(statePath, state) {
  try {
    await mkdir(path.dirname(statePath), { recursive: true });
    const temporary = path.join(path.dirname(statePath), `.${path.basename(statePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, statePath);
  } catch {
    fail("PERSIST_FAILED");
  }
}
const category = entityCategory;
const order = (record, current) => { const a = Number(record.noticeOrd), b = Number(current.noticeOrd); if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a > b ? 1 : -1; if (record.revisionTime && current.revisionTime && record.revisionTime !== current.revisionTime) return record.revisionTime > current.revisionTime ? 1 : -1; if (!record.revisionTime && current.revisionTime) return -1; if (record.revisionTime && !current.revisionTime) return 1; return 0; };
function sourceRecord(state, operationId, raw, at) {
  const id = hash({ operationId, raw });
  const found = state.sourceRecords.find((record) => record.id === id);
  if (found) {
    found.lastObservedAt = at;
    return found;
  }
  const created = { id, operationId, raw, firstObservedAt: at, lastObservedAt: at, redaction: "ALLOWLIST_V1" };
  state.sourceRecords.push(created);
  return created;
}
function apply(state, record, sourceRecordId) { const bucket = state.current[category(record.kind)]; const prior = bucket[record.id]; const revisionId = crypto.createHash("sha256").update(record.id + record.payloadHash).digest("hex"); if (state.revisions.some((r) => r.id === revisionId)) return { inserted: 0, revisionsAdded: 0 }; const revision = { id: revisionId, entityId: record.id, sourceRecordId, noticeOrd: record.noticeOrd, revisionTime: record.revisionTime, payloadHash: record.payloadHash, record, disposition: "CURRENT" };
  if (!prior) { state.revisions.push(revision); bucket[record.id] = record; return { inserted: 1, revisionsAdded: 1 }; }
  const relation = order(record, prior); if (relation === 0) revision.disposition = "CONFLICT"; else if (relation < 0) revision.disposition = "OLDER"; else { for (const old of state.revisions) if (old.entityId === record.id && old.disposition === "CURRENT") old.disposition = "OLDER"; bucket[record.id] = record; }
  state.revisions.push(revision); return { inserted: 0, revisionsAdded: 1 };
}
const result = (status, code, operationId, budget, received, inserted, revisionsAdded, checkpoint) => ({ status, code, operationId, requests: budget?.used ?? 0, received, inserted, revisionsAdded, checkpoint, quality: "UNKNOWN" });
export async function syncLive({ statePath, operationId, serviceKey, window, rows = 100, maxRequests = 20, fetchImpl, now }) {
  let lock; const lockPath = `${statePath}.lock`; let budget; let state; const startedAt = stamp(now); let received = 0; let inserted = 0; let revisionsAdded = 0;
  try { if (!statePath || !String(serviceKey ?? "").trim()) return result("FAILED", !String(serviceKey ?? "").trim() ? "KEY_MISSING" : "INVALID_INPUT", operationId, null, 0, 0, 0, null); try { await mkdir(path.dirname(statePath), { recursive: true }); lock = await open(lockPath, "wx", 0o600); } catch (error) { if (error?.code === "EEXIST") return result("FAILED", "SYNC_BUSY", operationId, null, 0, 0, 0, null); fail("PERSIST_FAILED"); }
    state = await readLiveState(statePath); budget = createRequestBudget(maxRequests); const working = structuredClone(state); const runSourceRecordIds = new Set(); let expectedTotal; const fingerprints = new Set(); let pageNo = 1;
    while (true) { const page = await fetchLivePage({ operationId, serviceKey, window, pageNo, rows, budget, fetchImpl }); if (expectedTotal == null) expectedTotal = page.totalCount; if (page.totalCount !== expectedTotal || page.items.length !== Math.min(rows, expectedTotal - received)) fail("PAGINATION_INCONSISTENT"); const fingerprint = crypto.createHash("sha256").update(JSON.stringify(page.items)).digest("hex"); if (page.items.length && fingerprints.has(fingerprint)) fail("PAGINATION_INCONSISTENT"); fingerprints.add(fingerprint);
      for (const item of page.items) { const raw = sanitizeLiveItem(item, { serviceKey }); runSourceRecordIds.add(sourceRecord(working, operationId, raw, startedAt).id); }
      await persist(statePath, working); received += page.items.length; if (received === expectedTotal) break; pageNo += 1;
    }
    for (const record of working.sourceRecords.filter((row) => runSourceRecordIds.has(row.id))) { const normalized = normalizeLiveItem(record.raw, { operationId, fetchedAt: startedAt }); const update = apply(working, normalized, record.id); inserted += update.inserted; revisionsAdded += update.revisionsAdded; }
    const checkpoint = { windowEnd: window.end, completedAt: stamp(now) }; working.checkpoints[operationId] = checkpoint; working.fetches.push({ operationId, window, startedAt, completedAt: stamp(now), status: "SUCCEEDED", code: null, requests: budget.used, received }); await persist(statePath, working); return result("SUCCEEDED", null, operationId, budget, received, inserted, revisionsAdded, checkpoint);
  } catch (error) { const code = CODES.has(error?.code) ? error.code : "PERSIST_FAILED"; const checkpoint = state?.checkpoints?.[operationId] ?? null; if (lock && state) { try { const failed = await readLiveState(statePath); failed.fetches.push({ operationId, window, startedAt, completedAt: stamp(now), status: "FAILED", code, requests: budget?.used ?? 0, received }); await persist(statePath, failed); } catch { return result("FAILED", "PERSIST_FAILED", operationId, budget, received, 0, 0, checkpoint); } } return result("FAILED", code, operationId, budget, received, 0, 0, checkpoint);
  } finally { if (lock) { try { await lock.close(); await rm(lockPath); } catch {} } }
}
export function liveHealth(state, { now } = {}) {
  const fetches = Array.isArray(state?.fetches) ? state.fetches : [];
  if (!fetches.length) return { dataMode: "LIVE", status: "EMPTY", lastSuccessAt: null, lastAttemptAt: null, ageMinutes: null };
  const latest = fetches.at(-1);
  const success = [...fetches].reverse().find((row) => row.status === "SUCCEEDED");
  const ageMinutes = success ? Math.max(0, Math.floor((+new Date(typeof now === "function" ? now() : now ?? Date.now()) - +new Date(success.completedAt)) / 60000)) : null;
  const status = latest.status === "FAILED" ? "FAILED" : (!success ? "EMPTY" : ageMinutes > 90 ? "STALE" : "SUCCEEDED");
  return { dataMode: "LIVE", status, lastSuccessAt: success?.completedAt ?? null, lastAttemptAt: latest.completedAt ?? null, ageMinutes };
}
