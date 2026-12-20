import { WorkflowError } from "../../domain/workflow.mjs";
import { buildSupplementSnapshot } from "../ingestion/supplement-normalize.mjs";

import {supportsOpening} from '../ingestion/opening-contract.mjs';

const CODES = new Set(["INVALID_INPUT", "KEY_MISSING", "NOT_FOUND", "STATE_INVALID", "SYNC_BUSY", "DB_UNAVAILABLE", "POLICY_MISSING", "POLICY_EXPIRED", "PAUSED", "DAILY_BUDGET_EXCEEDED", "REQUEST_BUDGET_EXCEEDED", "TIMEOUT", "NETWORK_ERROR", "HTTP_ERROR", "PORTAL_ERROR", "MALFORMED_RESPONSE", "NORMALIZATION_FAILED", "PAGINATION_INCONSISTENT", "STALE_REVISION", "RUN_INTERRUPTED"]);
const fail = () => { throw new WorkflowError("STATE_INVALID"); };
const own = (value) => value && typeof value === "object" && !Array.isArray(value);
const iso = (value) => { if (value == null) fail(); const date = value instanceof Date ? value : new Date(value); if (!Number.isFinite(date.getTime())) fail(); return date.toISOString(); };
const stable = (value) => Array.isArray(value) ? value.map(stable) : own(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
function validRun(row, kind) {
  if (!row) return null;
  if (typeof row.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.id) || typeof row.sequence !== "string" || !/^[1-9]\d*$/.test(row.sequence) || row.kind !== kind || !["RUNNING", "SUCCEEDED", "FAILED", "INTERRUPTED"].includes(row.status) || !Number.isInteger(row.requests) || row.requests < 0 || row.requests > 20) fail();
  const startedAt = iso(row.started_at);
  if (row.status === "RUNNING") { if (row.completed_at !== null || row.code !== null || row.snapshot_id !== null) fail(); }
  else if (row.completed_at == null || (row.status === "SUCCEEDED" ? row.code !== null || typeof row.snapshot_id !== "string" || !/^[0-9a-f]{64}$/.test(row.snapshot_id) : !CODES.has(row.code) || row.snapshot_id !== null)) fail();
  return { id: row.id, sequence: row.sequence, status: row.status, code: row.code, startedAt, completedAt: row.completed_at === null ? null : iso(row.completed_at), requests: row.requests };
}
function validateTarget(target) {
  if (!own(target) || !["tenderId", "revisionId", "noticeNo", "noticeOrd", "businessType"].every((key) => Object.hasOwn(target, key)) || typeof target.tenderId !== "string" || !target.tenderId || typeof target.revisionId !== "string" || !target.revisionId || typeof target.noticeNo !== "string" || typeof target.businessType !== "string" || (target.noticeOrd !== null && typeof target.noticeOrd !== "string")) fail();
}
export async function readTenderSupplements(client, target) {
  validateTarget(target);
  const rows = await client.query(`WITH latest AS (
    SELECT DISTINCT ON (kind) id,kind FROM tender_supplement_run
    WHERE tender_id=$1 AND revision_id=$2 AND kind IN ('regions','licenses') ORDER BY kind,sequence DESC
  ), succeeded AS (
    SELECT DISTINCT ON (kind) id,kind FROM tender_supplement_run
    WHERE tender_id=$1 AND revision_id=$2 AND kind IN ('regions','licenses') AND status='SUCCEEDED' ORDER BY kind,sequence DESC
  ), picked AS (SELECT id FROM latest UNION SELECT id FROM succeeded)
  SELECT r.id,r.sequence,r.kind,r.status,r.started_at,r.completed_at,r.requests,r.code,r.snapshot_id,
    s.id snapshot_id_row,s.payload,s.created_at
  FROM tender_supplement_run r JOIN picked p ON p.id=r.id
  LEFT JOIN tender_supplement_snapshot s ON s.id=r.snapshot_id ORDER BY r.kind,r.sequence DESC`, [target.tenderId, target.revisionId]);
  return projectSupplements(rows.rows, target);
}
export async function readTenderOpening(client,target){
  validateTarget(target);
  if(!supportsOpening(target.businessType))return {status:'UNSUPPORTED_BUSINESS',snapshot:null,observedAt:null,lastAttempt:null};
  const rows=(await client.query(`WITH picked AS (
   (SELECT id FROM tender_supplement_run WHERE tender_id=$1 AND revision_id=$2 AND kind='opening' ORDER BY sequence DESC LIMIT 1)
   UNION (SELECT id FROM tender_supplement_run WHERE tender_id=$1 AND revision_id=$2 AND kind='opening' AND status='SUCCEEDED' ORDER BY sequence DESC LIMIT 1)
  ) SELECT r.id,r.sequence,r.kind,r.status,r.started_at,r.completed_at,r.requests,r.code,r.snapshot_id,
   s.id snapshot_id_row,s.payload,s.created_at FROM tender_supplement_run r JOIN picked p ON p.id=r.id
   LEFT JOIN tender_supplement_snapshot s ON s.id=r.snapshot_id ORDER BY r.sequence DESC`,[target.tenderId,target.revisionId])).rows;
  return projectSupplements(rows,target,['opening']).opening;
}
function projectSupplements(rows, target, kinds=['regions','licenses']) {
  const output = {};
  for (const kind of kinds) {
    const entries = rows.filter((row) => row.kind === kind); const latest = validRun(entries[0], kind);
    const success = entries.find((row) => row.status === "SUCCEEDED"); let snapshot = null; let observedAt = null;
    if (success) {
      const run = validRun(success, kind);
      if (success.snapshot_id !== success.snapshot_id_row || !own(success.payload)) fail();
      let rebuilt; try { rebuilt = buildSupplementSnapshot({ kind, target, items: success.payload.items }); } catch { fail(); }
      if (rebuilt.id !== success.snapshot_id || !same(rebuilt.payload, success.payload)) fail();
      snapshot = rebuilt.payload; observedAt = iso(success.completed_at); if (!run) fail();
    }
    output[kind] = { status: !latest ? "NOT_COLLECTED" : latest.status === "SUCCEEDED" ? snapshot.quality === "EMPTY_UNVERIFIED" ? "EMPTY_UNVERIFIED" : "READY" : latest.status, snapshot, observedAt, lastAttempt: latest };
  }
  return output;
}

// Caller owns authorization and the read-only repeatable-read transaction.
// Metadata is bounded by 50 targets * 4 runs. Payload packs are <=1 MiB of
// PostgreSQL JSON text, except one oversized target which is processed alone.
// Yielding rather than returning an array prevents retaining every payload pack.
export async function* readTenderSupplementsBatch(client, targets) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 50) fail();
  const seen = new Set(), fixed = [];
  for (const target of targets) {
    validateTarget(target);
    const key = JSON.stringify([target.tenderId, target.revisionId]);
    if (seen.has(key)) fail(); seen.add(key); fixed.push({ ...target });
  }
  const metadata = (await client.query(`WITH batch_targets AS (
    SELECT (ordinality-1)::int target_index,value->>'tenderId' tender_id,value->>'revisionId' revision_id
    FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY
  ) SELECT t.target_index,r.*,s.id snapshot_id_row,octet_length(s.payload::text) payload_bytes
  FROM batch_targets t CROSS JOIN LATERAL (
    WITH latest AS (
      SELECT DISTINCT ON (kind) id FROM tender_supplement_run
      WHERE tender_id=t.tender_id AND revision_id=t.revision_id AND kind IN ('regions','licenses') ORDER BY kind,sequence DESC
    ), succeeded AS (
      SELECT DISTINCT ON (kind) id FROM tender_supplement_run
      WHERE tender_id=t.tender_id AND revision_id=t.revision_id AND kind IN ('regions','licenses') AND status='SUCCEEDED' ORDER BY kind,sequence DESC
    ), picked AS (SELECT id FROM latest UNION SELECT id FROM succeeded)
    SELECT r.id,r.sequence,r.tender_id,r.revision_id,r.kind,r.status,r.started_at,r.completed_at,r.requests,r.code,r.snapshot_id
    FROM tender_supplement_run r JOIN picked p ON p.id=r.id
  ) r LEFT JOIN tender_supplement_snapshot s ON s.id=r.snapshot_id
  ORDER BY t.target_index,r.kind,r.sequence DESC`, [JSON.stringify(fixed.map(({ tenderId, revisionId }) => ({ tenderId, revisionId })))])).rows;
  if (metadata.length > fixed.length * 4) fail();
  const entries = fixed.map(() => []), runIds = new Set();
  for (const row of metadata) {
    const index = row.target_index, target = fixed[index];
    if (!Number.isInteger(index) || !target || row.tender_id !== target.tenderId || row.revision_id !== target.revisionId ||
      !['regions', 'licenses'].includes(row.kind) || runIds.has(row.id)) fail();
    validRun(row, row.kind); runIds.add(row.id);
    if (row.snapshot_id === null) {
      if (row.snapshot_id_row !== null || row.payload_bytes !== null) fail();
    } else if (row.snapshot_id_row !== row.snapshot_id || !Number.isSafeInteger(row.payload_bytes) || row.payload_bytes < 1) fail();
    entries[index].push(row);
    if (entries[index].filter(r => r.kind === row.kind).length > 2) fail();
  }
  for (let start = 0; start < fixed.length;) {
    let end = start, bytes = 0;
    while (end < fixed.length) {
      const size = entries[end].reduce((n, row) => n + (row.payload_bytes ?? 0), 0);
      if (end > start && bytes + size > 1048576) break;
      bytes += size; end++;
      if (bytes > 1048576) break;
    }
    const ids = [...new Set(entries.slice(start, end).flatMap(rows => rows.map(r => r.snapshot_id_row).filter(Boolean)))];
    const payloads = new Map();
    if (ids.length) {
      const rows = (await client.query('SELECT id,payload FROM tender_supplement_snapshot WHERE id=ANY($1::text[]) ORDER BY id', [ids])).rows;
      const expected = new Set(ids);
      for (const row of rows) { if (!expected.has(row.id) || payloads.has(row.id)) fail(); payloads.set(row.id, row.payload); }
      if (payloads.size !== ids.length) fail();
    }
    for (let index = start; index < end; index++) {
      yield { index, supplements: projectSupplements(entries[index].map(row => ({ ...row, payload: payloads.get(row.snapshot_id_row) })), fixed[index]) };
    }
    start = end;
  }
}
