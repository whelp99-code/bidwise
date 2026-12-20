const ID = /^[0-9a-f]{64}$/;
const REASONS = new Set(["MISSING", "REFRESH", "RETRY", "RECOVER"]);
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
function instant(value) {
  if (!(value instanceof Date) && (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(+parsed)) return null;
  if (typeof value === "string" && parsed.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return parsed;
}

// Runs inside the caller's server-owned connection. No writes, payloads, or credentials.
// Missing work becomes due when this revision's source was first observed, not
// at an artificial epoch that would always outrank eligible retry/refresh work.
export async function selectSupplementCandidates(client, options = {}) {
  if (!client || typeof client.query !== "function" || !options || typeof options !== "object" || Array.isArray(options)) fail("INVALID_INPUT");
  const now = instant(Object.hasOwn(options, "now") ? options.now : new Date());
  const limit = Object.hasOwn(options, "limit") ? options.limit : 10;
  const kinds=Object.hasOwn(options,'kinds')?options.kinds:['regions','licenses','opening'];
  if (!now || !Number.isInteger(limit) || limit < 1 || limit > 20 || !Array.isArray(kinds)||kinds.length<1||kinds.length>3||new Set(kinds).size!==kinds.length||[...kinds].some(k=>!['regions','licenses','opening'].includes(k))||Object.keys(options).some(key => !["now", "limit", "kinds"].includes(key))) fail("INVALID_INPUT");
  let result;
  try {
    result = await client.query(`WITH candidates AS (
      SELECT t.id AS tender_id,t.current_revision_id AS revision_id,k.kind,
        CASE WHEN last_run.id IS NULL THEN 'MISSING'
          WHEN last_run.status='SUCCEEDED' THEN 'REFRESH'
          WHEN last_run.status='RUNNING' THEN 'RECOVER' ELSE 'RETRY' END AS reason,
        CASE WHEN last_run.id IS NULL THEN source.first_observed_at
          WHEN last_run.status='SUCCEEDED' THEN last_run.completed_at + interval '6 hours'
          WHEN last_run.status='RUNNING' THEN last_run.started_at + interval '5 minutes'
          WHEN last_run.code IN ('NORMALIZATION_FAILED','PAGINATION_INCONSISTENT','INVALID_INPUT','STATE_INVALID','PORTAL_ERROR')
            THEN last_run.completed_at + interval '24 hours'
          ELSE last_run.completed_at + least(60,power(2,greatest(1,retries.n))) * interval '1 minute' END AS due_at
      FROM tender t
      JOIN tender_revision revision ON revision.id=t.current_revision_id AND revision.entity_id=t.id
      JOIN source_record source ON source.id=revision.source_record_id
      CROSS JOIN unnest($3::text[]) AS k(kind)
      LEFT JOIN LATERAL (
        SELECT r.id,r.sequence,r.status,r.code,r.started_at,r.completed_at
        FROM tender_supplement_run r
        WHERE r.tender_id=t.id AND r.revision_id=t.current_revision_id AND r.kind=k.kind
        ORDER BY r.sequence DESC LIMIT 1
      ) last_run ON true
      LEFT JOIN LATERAL (
        SELECT r.sequence FROM tender_supplement_run r
        WHERE r.tender_id=t.id AND r.revision_id=t.current_revision_id AND r.kind=k.kind AND r.status='SUCCEEDED'
        ORDER BY r.sequence DESC LIMIT 1
      ) last_success ON true
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n FROM (
          SELECT 1 FROM tender_supplement_run r
          WHERE r.tender_id=t.id AND r.revision_id=t.current_revision_id AND r.kind=k.kind
            AND r.status IN ('FAILED','INTERRUPTED') AND r.sequence > coalesce(last_success.sequence,0)
          ORDER BY r.sequence DESC LIMIT 6
        ) failed_runs
      ) retries ON true
      WHERE t.id ~ '^[0-9a-f]{64}$' AND t.current_revision_id ~ '^[0-9a-f]{64}$'
        AND (k.kind<>'opening' OR (t.business_type IN ('service','goods','construction','foreign') AND NOT EXISTS(SELECT 1 FROM tender_revision conflict WHERE conflict.entity_id=t.id AND conflict.disposition='CONFLICT')))
    ) SELECT tender_id,revision_id,kind,reason,due_at FROM candidates WHERE due_at <= $1::timestamptz
      ORDER BY due_at,tender_id COLLATE "C",kind COLLATE "C" LIMIT $2`, [now.toISOString(), limit,kinds]);
  } catch { fail("DB_UNAVAILABLE"); }
  if (!Array.isArray(result?.rows) || result.rows.length > limit) fail("DB_UNAVAILABLE");
  const seen = new Set();
  return result.rows.map(row => {
    const due = instant(row?.due_at);
    if (!row || typeof row.tender_id !== "string" || !ID.test(row.tender_id) || typeof row.revision_id !== "string" || !ID.test(row.revision_id) ||
        !kinds.includes(row.kind) || !REASONS.has(row.reason) || !due || +due > +now) fail("DB_UNAVAILABLE");
    const identity = `${row.tender_id}:${row.revision_id}:${row.kind}`;
    if (seen.has(identity)) fail("DB_UNAVAILABLE");
    seen.add(identity);
    return { tenderId: row.tender_id, revisionId: row.revision_id, kind: row.kind, reason: row.reason, dueAt: due.toISOString() };
  });
}
