import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { ENTITY_KINDS, entityTable } from "../ingestion/entity-tables.mjs";

const MIGRATIONS = Object.freeze(["001-foundation.sql", "002a-tenders.sql", "002b-outcomes.sql", "002c-ingestion-runs.sql", "002d-ingestion-scheduler.sql", "003-workflow.sql", "004-auth.sql", "005-foreign-tenders.sql", "006-tender-supplements.sql", "007-company-profile.sql", "008-company-evidence.sql", "009-tender-conditions.sql", "010-ingestion-query-divisions.sql", "011-opening-scopes.sql", "012-submission-scope.sql", "013-company-identity.sql", "014-final-winner-runs.sql", "015-final-winner-refresh.sql", "016-award-operations.sql", "017-contract-operations.sql", "018-document-decisions.sql", "019-generative-jobs.sql", "020-document-redactions.sql", "021-generative-counts.sql", "022-generative-results.sql", "023-generative-executions.sql", "024-contract-links.sql", "025-saved-filters.sql", "026-user-management.sql", "027-invitations.sql", "028-invitation-acceptance.sql"]);
const KINDS = ENTITY_KINDS;
const CODES = new Set(["DB_UNAVAILABLE", "STATE_INVALID", "IMPORT_CONFLICT", "MIGRATION_DRIFT"]);

function failure(code) {
  const error = new Error(CODES.has(code) ? code : "DB_UNAVAILABLE");
  error.code = error.message;
  throw error;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

function digest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function initialState() {
  return { version: 1, sourceRecords: [], current: { tenders: {}, awards: {}, contracts: {} }, revisions: [], checkpoints: {}, fetches: [] };
}

function requiredObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function equalStateValue(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function validTimestamp(value) {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validWindowKey(value) {
  if (typeof value !== "string" || !/^\d{12}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return false;
  const checked = new Date(Date.UTC(year, month - 1, day));
  return checked.getUTCFullYear() === year && checked.getUTCMonth() === month - 1 && checked.getUTCDate() === day;
}

function validBudgetCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= 20;
}

function validReceivedCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function validateState(state) {
  const allowed = new Set(["version", "sourceRecords", "current", "revisions", "checkpoints", "fetches"]);
  if (!requiredObject(state) || state.version !== 1 || !Object.keys(state).every((key) => allowed.has(key)) || !Array.isArray(state.sourceRecords) || !Array.isArray(state.revisions) || !Array.isArray(state.fetches) || !requiredObject(state.current) || !requiredObject(state.checkpoints)) failure("STATE_INVALID");
  const currentBuckets = ["tenders", "awards", "contracts"];
  if (Object.keys(state.current).length !== currentBuckets.length || !currentBuckets.every((key) => requiredObject(state.current[key]))) failure("STATE_INVALID");
  const sourceIds = new Set();
  for (const record of state.sourceRecords) {
    if (typeof record?.id !== "string" || record.id.length === 0 || sourceIds.has(record.id) || typeof record.operationId !== "string" || record.operationId.length === 0 || record.redaction !== "ALLOWLIST_V1" || !requiredObject(record.raw) || !validTimestamp(record.firstObservedAt) || !validTimestamp(record.lastObservedAt)) failure("STATE_INVALID");
    sourceIds.add(record.id);
  }
  const revisionIds = new Set();
  const currentIds = new Set();
  for (const revision of state.revisions) {
    const source = state.sourceRecords.find((item) => item.id === revision?.sourceRecordId);
    if (typeof revision?.id !== "string" || revision.id.length === 0 || revisionIds.has(revision.id) || !source || !requiredObject(revision.record) || !KINDS.includes(revision.record.kind) || !["CURRENT", "OLDER", "CONFLICT"].includes(revision.disposition) || revision.entityId !== revision.record.id || revision.payloadHash !== revision.record.payloadHash || revision.noticeOrd !== revision.record.noticeOrd || revision.revisionTime !== revision.record.revisionTime || source.operationId !== revision.record.operationId || !equalStateValue(source.raw, revision.record.raw) || (revision.revisionTime != null && !validTimestamp(revision.revisionTime))) failure("STATE_INVALID");
    revisionIds.add(revision.id);
    if (revision.disposition === "CURRENT") {
      if (currentIds.has(revision.entityId)) failure("STATE_INVALID");
      currentIds.add(revision.entityId);
    }
  }
  for (const [plural, records] of Object.entries(state.current)) {
    const kind = plural.slice(0, -1);
    for (const [id, record] of Object.entries(records)) {
      const revision = state.revisions.find((item) => item.entityId === id && item.disposition === "CURRENT" && item.record?.payloadHash === record?.payloadHash);
      if (!KINDS.includes(kind) || record?.id !== id || record.kind !== kind || !record.source || !record.businessType || !record.naturalKey || (kind !== "contract" && !record.noticeNo) || !revision || !equalStateValue(record, revision.record) || (record.amount != null && (!Number.isFinite(record.amount) || record.amount < 0)) || [record.deadline, record.sourceAsOf, record.collectedAt].some((value) => value != null && !validTimestamp(value))) failure("STATE_INVALID");
    }
  }
  for (const revision of state.revisions) {
    if (revision.disposition !== "CURRENT") continue;
    const records = state.current[`${revision.record.kind}s`];
    if (!equalStateValue(records[revision.entityId], revision.record)) failure("STATE_INVALID");
  }
  for (const [operationId, checkpoint] of Object.entries(state.checkpoints)) if (typeof operationId !== "string" || operationId.length === 0 || !requiredObject(checkpoint) || !validWindowKey(checkpoint.windowEnd) || !validTimestamp(checkpoint.completedAt)) failure("STATE_INVALID");
  for (const fetch of state.fetches) {
    if (!requiredObject(fetch) || typeof fetch.operationId !== "string" || fetch.operationId.length === 0 || !requiredObject(fetch.window) || !validWindowKey(fetch.window.start) || !validWindowKey(fetch.window.end) || fetch.window.start > fetch.window.end || !["SUCCEEDED", "FAILED"].includes(fetch.status) || !validTimestamp(fetch.startedAt) || !validTimestamp(fetch.completedAt) || !validBudgetCount(fetch.requests) || !validReceivedCount(fetch.received)) failure("STATE_INVALID");
  }
  return state;
}

function timestamp(value) { return value == null ? null : new Date(value).toISOString(); }

async function migrationSource(name) {
  return readFile(new URL(`./migrations/${name}`, import.meta.url), "utf8");
}

export async function expectedMigrationManifest() {
  return Promise.all(MIGRATIONS.map(async version => ({version, checksum: digest(await migrationSource(version))})));
}

async function migrationRows(client) {
  const result = await client.query("SELECT to_regclass('schema_migration') AS name");
  if (!result.rows[0].name) return new Map();
  const rows = await client.query("SELECT version, checksum FROM schema_migration ORDER BY version");
  return new Map(rows.rows.map((row) => [row.version, row.checksum]));
}

function verifyMigrationChecksums(existing, files) {
  const allowed = new Set(files.map((file) => file.name));
  if ([...existing.keys()].some((version) => !allowed.has(version))) failure("MIGRATION_DRIFT");
  for (const file of files) {
    if (existing.has(file.name) && existing.get(file.name) !== digest(file.sql)) failure("MIGRATION_DRIFT");
  }
}

export function createPostgresLiveRepository({ pool }) {
  if (!pool?.connect) throw new TypeError("pool with connect() is required");
  async function withClient(callback) {
    let client;
    let releaseError;
    try {
      client = await pool.connect();
      return await callback(client);
    } catch (error) {
      releaseError = error;
      if (error?.code && CODES.has(error.code)) throw error;
      failure("DB_UNAVAILABLE");
    } finally {
      client?.release(releaseError?.destroyClient ? releaseError : undefined);
    }
  }

  async function migrate() {
    return withClient(async (client) => {
      const files = await Promise.all(MIGRATIONS.map(async (name) => ({ name, sql: await migrationSource(name) })));
      let locked = false;
      try {
        await client.query("SELECT pg_advisory_lock(73103001)");
        locked = true;
        verifyMigrationChecksums(await migrationRows(client), files);
        for (const file of files) {
          await client.query("BEGIN");
          try {
            const existing = await migrationRows(client);
            verifyMigrationChecksums(existing, files);
            if (existing.has(file.name)) {
              await client.query("COMMIT");
              continue;
            }
            await client.query(file.sql);
            await client.query("INSERT INTO schema_migration(version, checksum) VALUES($1,$2)", [file.name, digest(file.sql)]);
            await client.query("COMMIT");
          } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
        }
      } finally {
        if (locked) {
          try {
            await client.query("SELECT pg_advisory_unlock(73103001)");
          } catch {
            const error = new Error("advisory unlock failed");
            error.destroyClient = true;
            throw error;
          }
        }
      }
    });
  }

  async function importState(input) {
    const state = validateState(structuredClone(input));
    const snapshotDigest = digest({ ...state, sourceRecords: [...state.sourceRecords].sort((a, b) => a.id.localeCompare(b.id)), revisions: [...state.revisions].sort((a, b) => a.id.localeCompare(b.id)) });
    return withClient(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock(73103002)");
        const marker = await client.query("SELECT digest FROM ingestion_import WHERE singleton = true");
        if (marker.rows[0]) {
          if (marker.rows[0].digest === snapshotDigest) { await client.query("COMMIT"); return { status: "UNCHANGED" }; }
          failure("IMPORT_CONFLICT");
        }
        const existingRows = await client.query(`
          SELECT EXISTS (
            SELECT 1 FROM source_fetch
            UNION ALL SELECT 1 FROM source_record
            UNION ALL SELECT 1 FROM ingestion_checkpoint
            UNION ALL SELECT 1 FROM tender
            UNION ALL SELECT 1 FROM tender_revision
            UNION ALL SELECT 1 FROM award
            UNION ALL SELECT 1 FROM award_revision
            UNION ALL SELECT 1 FROM contract
            UNION ALL SELECT 1 FROM contract_revision
          ) AS present
        `);
        if (existingRows.rows[0].present) failure("IMPORT_CONFLICT");
        for (const source of state.sourceRecords) await client.query("INSERT INTO source_record VALUES($1,$2,$3,$4,$5,$6)", [source.id, source.operationId, source.raw, timestamp(source.firstObservedAt), timestamp(source.lastObservedAt), source.redaction]);
        for (let sequence = 0; sequence < state.fetches.length; sequence += 1) { const fetch = state.fetches[sequence]; const id = digest({ sequence, fetch }); await client.query("INSERT INTO source_fetch(id,sequence,operation_id,status,started_at,completed_at,record) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, sequence + 1, fetch.operationId, fetch.status, timestamp(fetch.startedAt), timestamp(fetch.completedAt), fetch]); }
        for (const [operationId, checkpoint] of Object.entries(state.checkpoints)) await client.query("INSERT INTO ingestion_checkpoint VALUES($1,$2,$3)", [operationId, checkpoint.windowEnd, timestamp(checkpoint.completedAt)]);
        for (const kind of KINDS) {
          const table = entityTable(kind);
          const plural = `${table}s`;
          for (const record of Object.values(state.current[plural])) await client.query(`INSERT INTO ${table}(id,source,business_type,natural_key,notice_no,current_revision_id,title,amount,deadline,source_as_of,collected_at,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [record.id, record.source, record.businessType, record.naturalKey, record.noticeNo, state.revisions.find((item) => item.entityId === record.id && item.disposition === "CURRENT").id, record.title, record.amount, timestamp(record.deadline), timestamp(record.sourceAsOf), timestamp(record.collectedAt), record]);
          for (const revision of state.revisions.filter((item) => item.record.kind === kind)) await client.query(`INSERT INTO ${table}_revision(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [revision.id, revision.entityId, revision.sourceRecordId, revision.payloadHash, revision.noticeOrd, timestamp(revision.revisionTime), revision.disposition, revision.record]);
        }
        await client.query("INSERT INTO ingestion_import(singleton,digest) VALUES(true,$1)", [snapshotDigest]);
        await client.query("COMMIT"); return { status: "IMPORTED", digest: snapshotDigest };
      } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    });
  }

  async function readState() {
    return withClient(async (client) => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        const state = initialState();
        const sources = await client.query("SELECT * FROM source_record ORDER BY id"); state.sourceRecords = sources.rows.map((row) => ({ id: row.id, operationId: row.operation_id, raw: row.raw, firstObservedAt: row.first_observed_at.toISOString(), lastObservedAt: row.last_observed_at.toISOString(), redaction: row.redaction }));
        const fetches = await client.query("SELECT record FROM source_fetch ORDER BY sequence"); state.fetches = fetches.rows.map((row) => row.record);
        const checkpoints = await client.query("SELECT * FROM ingestion_checkpoint ORDER BY operation_id"); state.checkpoints = Object.fromEntries(checkpoints.rows.map((row) => [row.operation_id, { windowEnd: row.window_end, completedAt: row.completed_at.toISOString() }]));
        for (const kind of KINDS) { const table = entityTable(kind); const rows = await client.query(`SELECT record FROM ${table} ORDER BY id`); state.current[`${table}s`] = Object.fromEntries(rows.rows.map((row) => [row.record.id, row.record])); const revisions = await client.query(`SELECT id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record FROM ${table}_revision ORDER BY id`); state.revisions.push(...revisions.rows.map((row) => ({ id: row.id, entityId: row.entity_id, sourceRecordId: row.source_record_id, payloadHash: row.payload_hash, noticeOrd: row.notice_ord, revisionTime: row.revision_time?.toISOString() ?? null, disposition: row.disposition, record: row.record }))); }
        await client.query("COMMIT"); return state;
      } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    });
  }
  return { migrate, importState, readState, close: () => pool.end() };
}
