import { planIngestion, readPlanningState, validatePlanningOptions } from "../src/server/ingestion/schedule-plan.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function fail(code, status = 1) { process.stderr.write(`${JSON.stringify({ error: { code } })}\n`); process.exitCode = status; }
function options(args) {
  const result = { mode: "incremental", maxJobs: 5, paused: false };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (seen.has(value)) throw new Error("INVALID_INPUT");
    seen.add(value);
    if (value === "--paused") result.paused = true;
    else if (["--mode", "--from", "--to", "--max-jobs"].includes(value) && args[index + 1] && !args[index + 1].startsWith("--")) result[{ "--mode": "mode", "--from": "from", "--to": "to", "--max-jobs": "maxJobs" }[value]] = args[++index];
    else throw new Error("INVALID_INPUT");
  }
  result.maxJobs = Number(result.maxJobs);
  validatePlanningOptions(result, new Date());
  return result;
}

async function main() {
  let args;
  try { args = options(process.argv.slice(2)); } catch { fail("INVALID_INPUT", 2); return; }
  if (!process.env.DATABASE_URL) { fail("DB_CONFIG_MISSING", 2); return; }
  let pool;
  try {
    const { Pool } = await import("pg");
    pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
    const state = await readPlanningState(pool);
    process.stdout.write(`${JSON.stringify(planIngestion({ ...state, ...args, now: new Date() }))}\n`);
  } catch (error) { fail(["INVALID_INPUT", "COVERAGE_NOT_ESTABLISHED"].includes(error?.code) ? error.code : "DB_UNAVAILABLE", error?.code === "INVALID_INPUT" ? 2 : 1); }
  finally { await pool?.end().catch(() => undefined); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
