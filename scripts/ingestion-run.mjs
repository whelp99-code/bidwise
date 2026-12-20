import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pauseScheduler, runIngestionTick, setSchedulerPolicy } from "../src/server/ingestion/scheduled-runner.mjs";
import { validatePlanningOptions } from "../src/server/ingestion/schedule-plan.mjs";
import { readSchedulerStatus, runIngestionWorker } from "../src/server/ingestion/ingestion-worker.mjs";
import { cancellationWorkerConfig } from '../src/server/workflow-cancellation-worker.mjs';
import {finalWinnerRefreshConfig} from '../src/server/db/postgres-final-winner-refresh.mjs';
import {localCapRenewalEnabled} from '../src/server/ingestion/local-cap-renewal.mjs';

const outputStreams = new WeakMap();
function outputFailure() { const error = new Error("WORKER_OUTPUT_FAILED"); error.code = error.message; return error; }
export async function writeJsonLine(stream, value) {
  try {
    let state = outputStreams.get(stream);
    if (!state) {
      state = { failed: false, pending: new Set() };
      const fail = () => {
        state.failed = true;
        for (const reject of state.pending) reject(outputFailure());
        state.pending.clear();
      };
      // Keep one guard for the stream lifetime: Node can emit error after the
      // write callback has failed, and stderr may itself already be broken.
      stream.on("error", fail);
      stream.on("close", fail);
      outputStreams.set(stream, state);
    }
    if (state.failed || stream.destroyed || stream.writableEnded) throw outputFailure();
    const line = `${JSON.stringify(value)}\n`;
    await new Promise((resolve, reject) => {
      state.pending.add(reject);
      try {
        stream.write(line, (error) => {
          state.pending.delete(reject);
          if (error) state.failed = true;
          if (error || state.failed) reject(outputFailure());
          else resolve();
        });
      } catch {
        state.pending.delete(reject);
        state.failed = true;
        reject(outputFailure());
      }
    });
  } catch { throw outputFailure(); }
}
async function emit(stream, code, status) {
  process.exitCode = status;
  try { await writeJsonLine(stream, { error: { code } }); }
  catch { /* No recursive output when the diagnostic stream has also failed. */ }
}
function invalid() { const error = new Error("INVALID_INPUT"); error.code = error.message; throw error; }
function parse(args) {
  const [command, ...rest] = args; if (!["configure", "run", "watch", "status", "pause"].includes(command)) invalid(); const out = { command, mode: "incremental", maxRequests: 20, intervalSeconds: 60 };
  if (["status", "pause"].includes(command) && rest.length) invalid();
  const seen = new Set();
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]; if (seen.has(flag)) invalid(); seen.add(flag);
    if (command === "configure" && flag === "--policy-file" && rest[index + 1] && !rest[index + 1].startsWith("--")) out.policyFile = rest[++index];
    else if (command === "run" && ["--mode", "--from", "--to", "--max-requests"].includes(flag) && rest[index + 1] && !rest[index + 1].startsWith("--")) out[{ "--mode": "mode", "--from": "from", "--to": "to", "--max-requests": "maxRequests" }[flag]] = rest[++index];
    else if (command === "watch" && flag === "--interval-seconds" && rest[index + 1] && !rest[index + 1].startsWith("--")) out.intervalSeconds = rest[++index];
    else invalid();
  }
  if (command === "configure" ? !out.policyFile : false) invalid();
  if (command === "run") { out.maxRequests = Number(out.maxRequests); validatePlanningOptions({ mode: out.mode, from: out.from, to: out.to, maxJobs: 5 }, new Date()); if (!Number.isInteger(out.maxRequests) || out.maxRequests < 1 || out.maxRequests > 20) invalid(); }
  if (command === "watch") { if (!/^\d+$/.test(out.intervalSeconds)) invalid(); out.intervalSeconds = Number(out.intervalSeconds); if (!Number.isInteger(out.intervalSeconds) || out.intervalSeconds < 60 || out.intervalSeconds > 3600) invalid(); }
  return out;
}
async function policy(file) { try { const info = await stat(file); if (!info.isFile() || info.size > 16 * 1024) invalid(); const parsed = JSON.parse(await readFile(file, "utf8")); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid(); return parsed; } catch { invalid(); } }
async function main() {
  let options; try { options = parse(process.argv.slice(2)); } catch { await emit(process.stderr, "INVALID_INPUT", 2); return; }
  let input; if (options.command === "configure") try { input = await policy(options.policyFile); } catch { await emit(process.stderr, "INVALID_INPUT", 2); return; }
  if (!process.env.DATABASE_URL) { await emit(process.stderr, "DB_CONFIG_MISSING", 2); return; }
  if (["run", "watch"].includes(options.command) && !process.env.DATA_GO_KR_SERVICE_KEY) { await emit(process.stderr, "KEY_MISSING", 2); return; }
  let pool;
  let cancellationPrincipal,finalWinnerRefresh,localCapRenewal;
  try { cancellationPrincipal=options.command==='watch'?cancellationWorkerConfig(process.env):null;finalWinnerRefresh=options.command==='watch'?finalWinnerRefreshConfig(process.env):null;localCapRenewal=options.command==='watch'?localCapRenewalEnabled(process.env):false; }
  catch { await emit(process.stderr,'INVALID_INPUT',2);return; }
  let controller;
  let stop;
  try {
    const { Pool } = await import("pg"); pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 }); pool.on("error", () => undefined);
    if (options.command === "watch") {
      controller = new AbortController();
      stop = () => controller.abort();
      process.on("SIGINT", stop); process.on("SIGTERM", stop);
    }
    const result = options.command === "configure" ? await setSchedulerPolicy({ pool, policy: input })
      : options.command === "run" ? await runIngestionTick({ pool, serviceKey: process.env.DATA_GO_KR_SERVICE_KEY, mode: options.mode, from: options.from, to: options.to, maxRequests: options.maxRequests })
: options.command === "watch" ? await runIngestionWorker({ pool, serviceKey: process.env.DATA_GO_KR_SERVICE_KEY, intervalMs: options.intervalSeconds * 1000, signal: controller.signal, cancellationPrincipal, finalWinnerRefresh, localCapRenewal, onTick: (tick) => writeJsonLine(process.stdout, tick) })
          : options.command === "status" ? await readSchedulerStatus({ pool })
            : await pauseScheduler({ pool });
    if (result.status === "FAILED") await emit(process.stderr, result.code, ["INVALID_INPUT", "KEY_MISSING"].includes(result.code) ? 2 : 1); else { await writeJsonLine(process.stdout, result); process.exitCode = 0; }
  } catch (error) { const code = ["INVALID_INPUT", "KEY_MISSING", "COORDINATOR_BUSY", "WORKER_OUTPUT_FAILED"].includes(error?.code) ? error.code : "DB_UNAVAILABLE"; await emit(process.stderr, code, ["INVALID_INPUT", "KEY_MISSING"].includes(code) ? 2 : 1); } finally { if (stop) { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); } await pool?.end().catch(() => undefined); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
