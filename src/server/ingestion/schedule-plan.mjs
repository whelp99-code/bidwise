import { ENDPOINTS, LIVE_OPERATION_IDS } from "./live-client.mjs";

const ORDER = LIVE_OPERATION_IDS;
const INTERVAL = { tender: 60, award: 120, contract: 120 };

function fail(code) { const error = new Error(code); error.code = code; throw error; }
function validObject(value) { return value && typeof value === "object" && !Array.isArray(value); }
function hasInheritedEnumerableKeys(value) { for (const key in value) if (!Object.hasOwn(value, key)) return true; return false; }
function parseKst(value) {
  if (typeof value !== "string" || !/^\d{12}$/.test(value)) return null;
  const year = +value.slice(0, 4); const month = +value.slice(4, 6); const day = +value.slice(6, 8); const hour = +value.slice(8, 10); const minute = +value.slice(10, 12);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59) return null;
  return new Date(Date.UTC(year, month - 1, day, hour - 9, minute));
}

export function isValidKstWindow(value) {
  return Boolean(parseKst(value));
}

function backfillRange(from, to, actualNow) {
  const start = parseKst(from);
  const end = parseKst(to);
  const currentMinute = minute(actualNow);
  if (!start || !end || +start > +end || +end > +currentMinute || +end - +start + 60000 > 30 * 86400000) fail("INVALID_INPUT");
  return { start, end };
}
export function validatePlanningOptions({ mode = "incremental", from, to, maxJobs = 5 } = {}, now = new Date()) {
  const actualNow = date(now);
  if (!actualNow || !["incremental", "reconcile", "backfill"].includes(mode) || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 35) fail("INVALID_INPUT");
  if (mode !== "backfill") {
    if (from !== undefined || to !== undefined) fail("INVALID_INPUT");
    return undefined;
  }
  return backfillRange(from, to, actualNow);
}
function kstKey(date) {
  const values = new Intl.DateTimeFormat("en", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const value = (type) => values.find((part) => part.type === type)?.value;
  return `${value("year")}${value("month")}${value("day")}${value("hour")}${value("minute")}`;
}
function kstDayKey(date) { return kstKey(date).slice(0, 8); }
function kstDayStart(day) {
  const parsed = parseKst(`${day}0000`);
  if (!parsed) fail("INVALID_INPUT");
  return parsed;
}
function minute(date) { return new Date(Math.floor(+date / 60000) * 60000); }
function date(value) {
  if (value instanceof Date) return Number.isFinite(+value) ? new Date(+value) : null;
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((part) => Number(part ?? 0));
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
  const result = new Date(value);
  return Number.isFinite(+result) ? result : null;
}
function addMinutes(value, minutes) { return new Date(+value + minutes * 60000); }
function operationSet(operations) {
  const values = operations ?? ORDER;
  if (!Array.isArray(values) || new Set(values).size !== values.length || !values.every((id) => Object.hasOwn(ENDPOINTS, id))) fail("INVALID_INPUT");
  return values;
}
function attempts(fetches, operationId, window) {
  return fetches.filter((row) => row.operationId === operationId && (!window || row.window?.start === window.start && row.window?.end === window.end));
}
function latestCompleted(rows) { return rows.map((row) => date(row.completedAt)).filter(Boolean).sort((a, b) => +b - +a)[0] ?? null; }
function fairness(fetches, job) {
  const all = latestCompleted(attempts(fetches, job.operationId));
  const exact = latestCompleted(attempts(fetches, job.operationId, job.window));
  return [all ? +all : -Infinity, exact ? +exact : -Infinity, job.window.start, ORDER.indexOf(job.operationId)];
}
function compareTuple(left, right) { for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1; return 0; }

export function planIngestion(input = {}) {
  if (!validObject(input) || hasInheritedEnumerableKeys(input)) fail("INVALID_INPUT");
  const { checkpoints = {}, fetches = [], now, operations, mode = "incremental", from, to, maxJobs = 5, paused = false } = input;
  const actualNow = date(now);
  if (!actualNow || !validObject(checkpoints) || hasInheritedEnumerableKeys(checkpoints) || !Array.isArray(fetches) || typeof paused !== "boolean") fail("INVALID_INPUT");
  const range = validatePlanningOptions({ mode, from, to, maxJobs }, actualNow);
  const asOf = minute(actualNow);
  const selected = operationSet(operations);
  if (fetches.some((row) => !validObject(row) || hasInheritedEnumerableKeys(row))) fail("INVALID_INPUT");
  const normalizedFetches = fetches.map((row) => ({ ...row, completedAt: date(row.completedAt) }));
  if (normalizedFetches.some((row) => !Object.hasOwn(ENDPOINTS, row.operationId) || !["SUCCEEDED", "FAILED"].includes(row.status) || !validObject(row.window) || !parseKst(row.window.start) || !parseKst(row.window.end) || row.window.start > row.window.end || !row.completedAt || +row.completedAt > +actualNow || +parseKst(row.window.end) > +asOf)) fail("INVALID_INPUT");
  if (Object.values(checkpoints).some((value) => !validObject(value) || hasInheritedEnumerableKeys(value))) fail("INVALID_INPUT");
  const checkpointsCopy = Object.fromEntries(Object.entries(checkpoints).map(([id, value]) => [id, { ...value }]));
  if (Object.entries(checkpointsCopy).some(([id, value]) => !Object.hasOwn(ENDPOINTS, id) || !validObject(value) || Object.keys(value).some((key) => !["windowEnd", "completedAt"].includes(key)) || !parseKst(value.windowEnd) || !date(value.completedAt) || +parseKst(value.windowEnd) > +asOf || +date(value.completedAt) > +actualNow)) fail("INVALID_INPUT");
  const jobs = [];
  const diagnostics = [];
  for (const operationId of selected) {
    const endpoint = ENDPOINTS[operationId]; const interval = INTERVAL[endpoint.service]; const checkpoint = checkpointsCopy[operationId];
    let status = "NO_CHECKPOINT"; let nextDueAt = null; let collectionAgeMinutes = null; let coverageLagMinutes = null;
    if (checkpoint) {
      const end = parseKst(checkpoint.windowEnd); const completed = date(checkpoint.completedAt);
      if (!end || !completed || +end > +asOf || +completed > +actualNow) fail("INVALID_INPUT");
      collectionAgeMinutes = Math.max(0, Math.floor((+actualNow - +completed) / 60000));
      coverageLagMinutes = Math.max(0, Math.floor((+asOf - +end) / 60000));
      const coverageDue = addMinutes(end, interval); const collectionDue = addMinutes(completed, interval);
      nextDueAt = new Date(Math.min(+coverageDue, +collectionDue)).toISOString();
      const endWindow = kstKey(new Date(Math.min(+addMinutes(end, interval), +asOf)));
      status = +actualNow >= +new Date(nextDueAt) && endWindow > checkpoint.windowEnd ? "DUE" : "NOT_DUE";
      if (status === "DUE" && mode === "incremental") jobs.push({ operationId, service: endpoint.service, reason: coverageLagMinutes >= interval ? "CATCHUP" : "PERIODIC", window: { start: kstKey(addMinutes(end, -15)), end: endWindow } });
    } else if (mode === "incremental") {
      const anchor = addMinutes(asOf, -1440); jobs.push({ operationId, service: endpoint.service, reason: "BOOTSTRAP", window: { start: kstKey(anchor), end: kstKey(new Date(Math.min(+addMinutes(anchor, interval), +asOf))) } });
    }
    diagnostics.push({ operationId, intervalMinutes: interval, collectionAgeMinutes, coverageLagMinutes, nextDueAt, status: paused ? "PAUSED" : status });
  }
  if (mode === "backfill") {
    const { start, end } = range;
    if (diagnostics.some((row) => !checkpointsCopy[row.operationId] || checkpointsCopy[row.operationId].windowEnd < to)) fail("COVERAGE_NOT_ESTABLISHED");
    for (const operationId of selected) for (let cursor = start; +cursor <= +end;) {
      const nextDay = kstDayStart(kstDayKey(cursor)); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      const dayEnd = addMinutes(nextDay, -1);
      const chunkEnd = new Date(Math.min(+dayEnd, +end)); const window = { start: kstKey(cursor), end: kstKey(chunkEnd) };
      if (!attempts(normalizedFetches, operationId, window).some((row) => row.status === "SUCCEEDED")) jobs.push({ operationId, service: ENDPOINTS[operationId].service, reason: "BACKFILL", window });
      const following = addMinutes(dayEnd, 1);
      if (+following <= +cursor) fail("INVALID_INPUT");
      cursor = following;
    }
  }
  if (mode === "reconcile") {
    for (const operationId of selected) {
      const checkpoint = checkpointsCopy[operationId]; if (!checkpoint) continue;
      for (let offset = 1; offset <= 7; offset += 1) {
        const day = addMinutes(kstDayStart(kstDayKey(asOf)), -offset * 1440); const start = kstDayStart(kstDayKey(day)); const end = addMinutes(kstDayStart(kstDayKey(addMinutes(day, 1440))), -1); const window = { start: kstKey(start), end: kstKey(end) };
        if (checkpoint.windowEnd >= window.end && !attempts(normalizedFetches, operationId, window).some((row) => row.status === "SUCCEEDED" && kstDayKey(date(row.completedAt)) === kstDayKey(asOf))) jobs.push({ operationId, service: ENDPOINTS[operationId].service, reason: "RECONCILE", window });
      }
    }
  }
  const chosen = jobs.sort((a, b) => compareTuple(fairness(normalizedFetches, a), fairness(normalizedFetches, b))).slice(0, maxJobs);
  return { version: 1, asOf: asOf.toISOString(), timezone: "Asia/Seoul", mode, paused, jobs: paused ? [] : chosen, operations: diagnostics };
}

export async function readPlanningState(pool) {
  if (!pool?.connect) fail("DB_UNAVAILABLE");
  let client;
  let poison;
  try {
    client = await pool.connect(); await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const checkpoints = await client.query("SELECT operation_id,window_end,completed_at FROM ingestion_checkpoint ORDER BY operation_id");
    const fetches = await client.query("SELECT operation_id,status,completed_at,record->'window' AS window FROM source_fetch ORDER BY sequence");
    await client.query("COMMIT");
    return { checkpoints: Object.fromEntries(checkpoints.rows.map((row) => [row.operation_id, { windowEnd: row.window_end, completedAt: row.completed_at.toISOString() }])), fetches: fetches.rows.map((row) => ({ operationId: row.operation_id, status: row.status, completedAt: row.completed_at.toISOString(), window: row.window })) };
  } catch {
    try { await client?.query("ROLLBACK"); } catch { poison = new Error("discard"); }
    fail("DB_UNAVAILABLE");
  } finally {
    if (client) {
      try {
        if (typeof client.release !== "function") throw new Error("invalid release");
        client.release(poison);
      } catch { fail("DB_UNAVAILABLE"); }
    }
  }
}
