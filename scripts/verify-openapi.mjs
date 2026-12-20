import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs, redactSecrets, runSmoke } from "./procurement-smoke.mjs";

const VERDICTS = new Set(["PASS", "FAIL", "BLOCKED", "UNKNOWN"]);
const REPORT_KEYS = ["overall", "generatedAt", "window", "requestBudget", "endpoints", "serviceAccess", "envelopeContract", "quality", "linkage", "pagination"];

function closedObject(value, keys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} does not match the closed schema`);
  }
}

function verdict(value, label) {
  if (!VERDICTS.has(value)) throw new Error(`${label} is not a supported verdict`);
}

function validateEndpoint(endpoint) {
  if (!endpoint || typeof endpoint !== "object") throw new Error("endpoint must be an object");
  const allowed = new Set(["id", "service", "registryId", "status", "attempts", "latencyMs", "resultCode", "resultMsg", "totalCount", "returnedItems", "sampleIds", "rawFile", "errorCode", "error", "reason"]);
  if (Object.keys(endpoint).some((key) => !allowed.has(key))) throw new Error("endpoint does not match the closed schema");
  if (!["PASS", "FAIL", "SKIPPED"].includes(endpoint.status)) throw new Error("endpoint status is invalid");
  if (typeof endpoint.id !== "string" || typeof endpoint.service !== "string" || typeof endpoint.registryId !== "string") {
    throw new Error("endpoint provenance is invalid");
  }
}

export function validateOpenApiReport(report) {
  closedObject(report, REPORT_KEYS, "report");
  verdict(report.overall, "overall");
  verdict(report.serviceAccess, "serviceAccess");
  verdict(report.envelopeContract, "envelopeContract");
  closedObject(report.window, ["start", "end"], "window");
  closedObject(report.requestBudget, ["used", "limit"], "requestBudget");
  if (!Array.isArray(report.endpoints)) throw new Error("endpoints must be an array");
  report.endpoints.forEach(validateEndpoint);
  if (!report.quality || typeof report.quality !== "object" || Array.isArray(report.quality)) throw new Error("quality must be an object");
  verdict(report.quality.verdict, "quality verdict");
  if (!report.linkage || typeof report.linkage !== "object" || Array.isArray(report.linkage)) throw new Error("linkage must be an object");
  verdict(report.linkage.verdict, "linkage verdict");
  if (!report.pagination || typeof report.pagination !== "object" || Array.isArray(report.pagination)) throw new Error("pagination must be an object");
  if (!new Set(["COMPLETE_BOUNDED", "PARTIAL", "UNKNOWN"]).has(report.pagination.verdict)) throw new Error("pagination verdict is invalid");
  if (!Array.isArray(report.pagination.rows)) throw new Error("pagination rows must be an array");
  for (const row of report.pagination.rows) {
    closedObject(row, ["operationId", "returned", "totalCount", "status"], "pagination row");
    if (!new Set(["COMPLETE_BOUNDED", "PARTIAL_FIRST_PAGE", "UNKNOWN"]).has(row.status)) throw new Error("pagination row status is invalid");
  }
  return report;
}

export async function verifyOpenApi(options = {}) {
  const output = path.resolve(".artifacts", "api-validation", "latest");
  const result = await runSmoke({ ...options, output });
  validateOpenApiReport(result.report);
  return { ...result, output };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  try {
    await verifyOpenApi({ ...args, serviceKey: key });
    console.log("OPENAPI_VERIFICATION_OK");
  } catch (error) {
    console.error(`OPENAPI_VERIFICATION_ERROR: ${redactSecrets(error.message, [key])}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
