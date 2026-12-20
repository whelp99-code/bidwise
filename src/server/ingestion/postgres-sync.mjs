import crypto from "node:crypto";
import { ENDPOINTS, CHANGE_DATE_OPERATIONS, createRequestBudget, fetchLivePage, validateLiveRequest } from "./live-client.mjs";
import { normalizeLiveItem } from "./live-normalize.mjs";
import { entityTable } from "./entity-tables.mjs";

const GLOBAL_LOCK = 73103002;
const OPERATION_LOCKS = Object.freeze({
  "tender-service": 73103101,
  "tender-goods": 73103102,
  "tender-construction": 73103103,
  "award-service": 73103104,
  "contract-service": 73103105,
  "tender-foreign": 73103106,
  "award-goods": 73103107,
  "award-construction": 73103108,
  "award-foreign": 73103109,
  "contract-goods": 73103110,
  "contract-construction": 73103111,
  "contract-foreign": 73103112,
});
const CLOSED = new Set(["INVALID_INPUT", "KEY_MISSING", "OPERATION_NOT_ALLOWED", "REQUEST_BUDGET_EXCEEDED", "DAILY_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "PAGINATION_INCONSISTENT", "NORMALIZATION_FAILED", "SYNC_BUSY", "DB_UNAVAILABLE", "RUN_INTERRUPTED"]);
CLOSED.add('PAUSED');

function error(code) {
  const failure = new Error(CLOSED.has(code) ? code : "DB_UNAVAILABLE");
  failure.code = failure.message;
  return failure;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  return value;
}

function hash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function revisionId(entityId, payloadHash) {
  return crypto.createHash("sha256").update(entityId + payloadHash).digest("hex");
}

function timestamp(now) {
  return new Date(now()).toISOString();
}

function kstDay(now) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now()));
  const find = (type) => parts.find((part) => part.type === type)?.value;
  return `${find("year")}-${find("month")}-${find("day")}`;
}

function validateInput(input) {
  const { pool, operationId, serviceKey, window, rows = 100, maxRequests = 20, dailyLimit, now = () => new Date(), retryDelayMs = 250, dateBasis = "REGISTERED" } = input;
  if (!["REGISTERED","REGISTERED_AND_CHANGED"].includes(dateBasis) || dateBasis === "REGISTERED_AND_CHANGED" && !CHANGE_DATE_OPERATIONS.includes(operationId)) throw error("INVALID_INPUT");
  validateLiveRequest({ operationId, serviceKey, window, rows, maxRequests });
  if (!pool?.connect || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000 || typeof now !== "function" || !Number.isFinite(+new Date(now())) || !Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 2000) throw error("INVALID_INPUT");
  return { pool, operationId, serviceKey, window, rows, maxRequests, dailyLimit, now, retryDelayMs, dateBasis };
}

async function transaction(client, callback) {
  await client.query("BEGIN");
  try {
    const result = await callback();
    await client.query("COMMIT");
    return result;
  } catch (cause) {
    try {
      await client.query("ROLLBACK");
    } catch {
      cause.destroyClient = true;
    }
    throw cause;
  }
}

async function globalTransaction(client, callback) {
  return transaction(client, async () => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [GLOBAL_LOCK]);
    return callback();
  });
}

function result(status, code, operationId, runId, requests = 0, received = 0, inserted = 0, revisionsAdded = 0, checkpoint = null) {
  return { status, code, runId, operationId, requests, received, inserted, revisionsAdded, checkpoint, quality: "UNKNOWN" };
}

async function appendFetch(client, { operationId, window, startedAt, status, code, requests, received, completedAt, queryDivisions }) {
  const sequence = await client.query("SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM source_fetch");
  const record = { operationId, window, startedAt, completedAt, status, code, requests, received, ...(queryDivisions !== undefined ? {queryDivisions} : {}) };
  await client.query("INSERT INTO source_fetch(id,sequence,operation_id,status,started_at,completed_at,record) VALUES($1,$2,$3,$4,$5,$6,$7)", [hash({ sequence: sequence.rows[0].next, record }), sequence.rows[0].next, operationId, status, startedAt, completedAt, record]);
}

async function recoverRuns(client, operationId, now) {
  await globalTransaction(client, async () => {
    const previous = await client.query("SELECT id,window_start,window_end,started_at,requests,received,query_divisions FROM ingestion_run WHERE operation_id=$1 AND status='RUNNING' FOR UPDATE", [operationId]);
    for (const row of previous.rows) {
      const completedAt = timestamp(now);
      await client.query("UPDATE ingestion_run SET status='INTERRUPTED', code='RUN_INTERRUPTED', completed_at=$2, heartbeat_at=$2 WHERE id=$1", [row.id, completedAt]);
      await appendFetch(client, { operationId, window: { start: row.window_start, end: row.window_end }, startedAt: row.started_at.toISOString(), completedAt, status: "FAILED", code: "RUN_INTERRUPTED", requests: row.requests, received: Number(row.received), queryDivisions:row.query_divisions ?? null });
    }
  });
}

function recordOrder(candidate, current) {
  const decimal = (value) => typeof value === "string" && /^\d+$/.test(value);
  const candidateOrder = decimal(candidate.noticeOrd);
  const currentOrder = decimal(current.noticeOrd);
  if (candidateOrder !== currentOrder) return 0;
  if (candidateOrder) {
    const relation = BigInt(candidate.noticeOrd) === BigInt(current.noticeOrd) ? 0 : BigInt(candidate.noticeOrd) > BigInt(current.noticeOrd) ? 1 : -1;
    if (relation !== 0) return relation;
  }
  const candidateTime = candidate.revisionTime && Date.parse(candidate.revisionTime);
  const currentTime = current.revisionTime && Date.parse(current.revisionTime);
  if (Number.isFinite(candidateTime) && Number.isFinite(currentTime) && candidateTime !== currentTime) return candidateTime > currentTime ? 1 : -1;
  if (Number.isFinite(candidateTime) && !Number.isFinite(currentTime)) return 1;
  if (!Number.isFinite(candidateTime) && Number.isFinite(currentTime)) return -1;
  return 0;
}

async function stagePage(client, runId, operationId, items, position, now) {
  await globalTransaction(client, async () => {
    const observedAt = timestamp(now);
    for (let index = 0; index < items.length; index += 1) {
      const raw = items[index];
      const id = hash({ operationId, raw });
      await client.query("INSERT INTO source_record(id,operation_id,raw,first_observed_at,last_observed_at,redaction) VALUES($1,$2,$3,$4,$4,'ALLOWLIST_V1') ON CONFLICT(id) DO UPDATE SET last_observed_at=GREATEST(source_record.last_observed_at, EXCLUDED.last_observed_at)", [id, operationId, raw, observedAt]);
      await client.query("INSERT INTO ingestion_run_record(run_id,source_record_id,position) VALUES($1,$2,$3) ON CONFLICT(run_id,source_record_id) DO NOTHING", [runId, id, position + index]);
    }
    await client.query("UPDATE ingestion_run SET received=received+$2, heartbeat_at=$3 WHERE id=$1", [runId, items.length, observedAt]);
  });
}

async function applyRecord(client, record, sourceRecordId) {
  const table = entityTable(record.kind);
  const revisionTable = `${table}_revision`;
  const existingRevisionId = revisionId(record.id, record.payloadHash);
  const knownRevision = await client.query(`SELECT id FROM ${revisionTable} WHERE id=$1`, [existingRevisionId]);
  if (knownRevision.rows[0]) return { inserted: 0, revisionsAdded: 0 };
  const current = await client.query(`SELECT record FROM ${table} WHERE id=$1 FOR UPDATE`, [record.id]);
  let disposition = "CURRENT";
  if (current.rows[0]) {
    const relation = recordOrder(record, current.rows[0].record);
    disposition = relation > 0 ? "CURRENT" : relation < 0 ? "OLDER" : "CONFLICT";
    if (disposition === "CURRENT") await client.query(`UPDATE ${revisionTable} SET disposition='OLDER' WHERE entity_id=$1 AND disposition='CURRENT'`, [record.id]);
  }
  if (!current.rows[0]) {
    await client.query(`INSERT INTO ${table}(id,source,business_type,natural_key,notice_no,current_revision_id,title,amount,deadline,source_as_of,collected_at,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [record.id, record.source, record.businessType, record.naturalKey, record.noticeNo, existingRevisionId, record.title, record.amount, record.deadline, record.sourceAsOf, record.collectedAt, record]);
  } else if (disposition === "CURRENT") {
    await client.query(`UPDATE ${table} SET source=$2,business_type=$3,natural_key=$4,notice_no=$5,current_revision_id=$6,title=$7,amount=$8,deadline=$9,source_as_of=$10,collected_at=$11,record=$12 WHERE id=$1`, [record.id, record.source, record.businessType, record.naturalKey, record.noticeNo, existingRevisionId, record.title, record.amount, record.deadline, record.sourceAsOf, record.collectedAt, record]);
  }
  await client.query(`INSERT INTO ${revisionTable}(id,entity_id,source_record_id,payload_hash,notice_ord,revision_time,disposition,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [existingRevisionId, record.id, sourceRecordId, record.payloadHash, record.noticeOrd, record.revisionTime, disposition, record]);
  return { inserted: current.rows[0] ? 0 : 1, revisionsAdded: 1 };
}

export async function syncPostgres(input) {
  let config;
  try { config = validateInput(input); } catch (cause) { return result("FAILED", cause.code ?? "INVALID_INPUT", input?.operationId ?? null, null); }
  const { pool, operationId, serviceKey, window, rows, maxRequests, dailyLimit, now, retryDelayMs, dateBasis } = config;
  const queryDivisions = dateBasis === "REGISTERED_AND_CHANGED" ? [1,3] : undefined;
  const endpoint = ENDPOINTS[operationId];
  let client;
  let runId = null;
  let ownsLock = false;
  let requests = 0;
  let received = 0;
  let inserted = 0;
  let revisionsAdded = 0;
  let outcome;
  let poison;
  const ownedClientErrorHandler = () => undefined;
  const startedAt = timestamp(now);
  try {
    client = await pool.connect();
    client.on?.("error", ownedClientErrorHandler);
    const lock = await client.query("SELECT pg_try_advisory_lock($1) AS acquired", [OPERATION_LOCKS[operationId]]);
    if (!lock.rows[0].acquired) {
      client.removeListener?.("error", ownedClientErrorHandler);
      client.release();
      client = null;
      return result("FAILED", "SYNC_BUSY", operationId, null);
    }
    ownsLock = true;
    await recoverRuns(client, operationId, now);
    runId = crypto.randomUUID();
    await client.query("INSERT INTO ingestion_run(id,operation_id,window_start,window_end,status,started_at,heartbeat_at,query_divisions) VALUES($1,$2,$3,$4,'RUNNING',$5,$5,$6)", [runId, operationId, window.start, window.end, startedAt, queryDivisions ?? [1]]);
    const budget = createRequestBudget(maxRequests);
    const reserveQuota = async () => {
      await globalTransaction(client, async () => {
        const day = kstDay(now);
        // A private collector can pause this service while the previous HTTP
        // page is in flight. Recheck under the shared quota lock before every
        // reservation, including retries; already-sent requests are not undone.
        const operation=(await client.query('SELECT paused_reason FROM ingestion_scheduler_operation WHERE operation_id=$1',[operationId])).rows;
        if(operation.length!==1)throw error('DB_UNAVAILABLE');
        if(operation[0].paused_reason!==null)throw error('PAUSED');
        const usage = await client.query("INSERT INTO ingestion_daily_usage(service,day,used,budget_limit,updated_at) VALUES($1,$2,0,$3,$4) ON CONFLICT(service,day) DO UPDATE SET updated_at=EXCLUDED.updated_at RETURNING used,budget_limit", [endpoint.service, day, dailyLimit, timestamp(now)]);
        const row = usage.rows[0];
        if (row.used >= Math.min(row.budget_limit, dailyLimit)) throw error("DAILY_BUDGET_EXCEEDED");
        await client.query("UPDATE ingestion_daily_usage SET used=used+1,updated_at=$3 WHERE service=$1 AND day=$2", [endpoint.service, day, timestamp(now)]);
        const updated = await client.query("UPDATE ingestion_run SET requests=requests+1,heartbeat_at=$2 WHERE id=$1 RETURNING requests", [runId, timestamp(now)]);
        requests = updated.rows[0].requests;
      });
    };
    // Registration and change-date streams share one request/day budget and run.
    // Neither partial stream publishes records or advances the checkpoint.
    for (const basis of queryDivisions ? ["REGISTERED","CHANGED"] : ["REGISTERED"]) {
      let expectedTotal = null, pageNo = 1, passReceived = 0;
      const fingerprints = new Set();
      while (true) {
        const page = await fetchLivePage({ operationId, serviceKey, window, pageNo, rows, budget, dateBasis:basis, fetchImpl: input.fetchImpl, beforeRequest: reserveQuota, retryDelayMs, sleep: input.sleep });
        if (expectedTotal == null) expectedTotal = page.totalCount;
        if (page.totalCount !== expectedTotal || page.items.length !== Math.min(rows, expectedTotal - passReceived)) throw error("PAGINATION_INCONSISTENT");
        const fingerprint = hash(page.items);
        if (page.items.length && fingerprints.has(fingerprint)) throw error("PAGINATION_INCONSISTENT");
        fingerprints.add(fingerprint);
        await stagePage(client, runId, operationId, page.items, received, now);
        received += page.items.length; passReceived += page.items.length;
        if (passReceived === expectedTotal) break;
        pageNo += 1;
      }
    }
    const sources = await client.query("SELECT r.source_record_id,s.raw FROM ingestion_run_record r JOIN source_record s ON s.id=r.source_record_id WHERE r.run_id=$1 ORDER BY r.position", [runId]);
    const normalized = sources.rows.map((row) => ({ sourceRecordId: row.source_record_id, record: normalizeLiveItem(row.raw, { operationId, fetchedAt: timestamp(now) }) }));
    const checkpoint = { windowEnd: window.end, completedAt: timestamp(now) };
    await globalTransaction(client, async () => {
      for (const entry of normalized) {
        const update = await applyRecord(client, entry.record, entry.sourceRecordId);
        inserted += update.inserted;
        revisionsAdded += update.revisionsAdded;
      }
      const prior = await client.query("SELECT window_end FROM ingestion_checkpoint WHERE operation_id=$1 FOR UPDATE", [operationId]);
      if (prior.rows[0] && prior.rows[0].window_end > checkpoint.windowEnd) checkpoint.windowEnd = prior.rows[0].window_end;
      await client.query("INSERT INTO ingestion_checkpoint(operation_id,window_end,completed_at) VALUES($1,$2,$3) ON CONFLICT(operation_id) DO UPDATE SET window_end=EXCLUDED.window_end,completed_at=EXCLUDED.completed_at", [operationId, checkpoint.windowEnd, checkpoint.completedAt]);
      await client.query("UPDATE ingestion_run SET status='SUCCEEDED',completed_at=$2,heartbeat_at=$2,received=$3 WHERE id=$1", [runId, checkpoint.completedAt, received]);
      await appendFetch(client, { operationId, window, startedAt, completedAt: checkpoint.completedAt, status: "SUCCEEDED", code: null, requests, received, queryDivisions });
    });
    outcome = result("SUCCEEDED", null, operationId, runId, requests, received, inserted, revisionsAdded, checkpoint);
  } catch (cause) {
    if (cause?.destroyClient) poison = cause;
    const code = CLOSED.has(cause?.code) ? cause.code : "DB_UNAVAILABLE";
    if (client && ownsLock && runId && !cause?.destroyClient) {
      try {
        await globalTransaction(client, async () => {
          const completedAt = timestamp(now);
          const persisted = await client.query("SELECT requests,received FROM ingestion_run WHERE id=$1 FOR UPDATE", [runId]);
          if (!persisted.rows[0]) throw error("DB_UNAVAILABLE");
          requests = persisted.rows[0].requests;
          received = Number(persisted.rows[0].received);
          await client.query("UPDATE ingestion_run SET status='FAILED',code=$2,completed_at=$3,heartbeat_at=$3 WHERE id=$1", [runId, code, completedAt]);
          await appendFetch(client, { operationId, window, startedAt, completedAt, status: "FAILED", code, requests, received, queryDivisions });
        });
      } catch (failure) {
        if (failure?.destroyClient) {
          cause.destroyClient = true;
          poison = failure;
        }
        outcome = result("FAILED", "DB_UNAVAILABLE", operationId, runId, requests, received);
      }
    }
    outcome ??= result("FAILED", cause?.destroyClient ? "DB_UNAVAILABLE" : code, operationId, runId, requests, received);
  } finally {
    let destroy;
    if (client && ownsLock) {
      try {
        const unlocked = await client.query("SELECT pg_advisory_unlock($1) AS released", [OPERATION_LOCKS[operationId]]);
        if (unlocked.rows[0]?.released !== true) throw new Error("operation unlock was not held");
      } catch {
        destroy = new Error("operation unlock failed");
        outcome = result("FAILED", "DB_UNAVAILABLE", operationId, runId, requests, received);
      }
    }
    if (client) {
      client.removeListener?.("error", ownedClientErrorHandler);
      client.release(destroy ?? poison);
    }
  }
  return outcome ?? result("FAILED", "DB_UNAVAILABLE", operationId, runId, requests, received);
}
