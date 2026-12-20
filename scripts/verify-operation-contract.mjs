import { ENDPOINTS, LIVE_OPERATION_IDS } from "../src/server/ingestion/live-client.mjs";
import { AWARD_CONTRACTS } from "../src/server/ingestion/award-contract.mjs";
import { CONTRACT_CONTRACTS } from "../src/server/ingestion/contract-contract.mjs";

export const REQUIRED_OPERATIONS = Object.freeze([
  "tender-service", "tender-goods", "tender-construction", "tender-foreign",
  "award-service", "award-goods", "award-construction", "award-foreign",
  "contract-service", "contract-goods", "contract-construction", "contract-foreign",
]);

export function validateOperationContract({ endpoints = ENDPOINTS, operationIds = LIVE_OPERATION_IDS } = {}) {
  const errors = [];
  const endpointMap = new Map(Object.entries(endpoints));
  if (REQUIRED_OPERATIONS.length !== new Set(REQUIRED_OPERATIONS).size) errors.push("required operation list contains duplicates");
  for (const operationId of REQUIRED_OPERATIONS) {
    const endpoint = endpointMap.get(operationId);
    if (!endpoint) { errors.push(`${operationId} missing from live endpoint registry`); continue; }
    if (!endpoint.url?.startsWith("https://apis.data.go.kr/")) errors.push(`${operationId} has non-official endpoint URL`);
    const [service, businessType] = operationId.split("-");
    if (endpoint.service !== service) errors.push(`${operationId} service mismatch`);
    if (endpoint.businessType !== businessType) errors.push(`${operationId} business type mismatch`);
    if (service === "award" && AWARD_CONTRACTS[businessType]?.url !== endpoint.url) errors.push(`${operationId} award contract mismatch`);
    if (service === "contract" && CONTRACT_CONTRACTS[businessType]?.url !== endpoint.url) errors.push(`${operationId} contract contract mismatch`);
  }
  for (const operationId of operationIds) if (!REQUIRED_OPERATIONS.includes(operationId)) errors.push(`unexpected operation ${operationId}`);
  if (operationIds.length !== REQUIRED_OPERATIONS.length) errors.push(`expected ${REQUIRED_OPERATIONS.length} live operations, got ${operationIds.length}`);
  return { valid: errors.length === 0, expected: REQUIRED_OPERATIONS.length, observed: operationIds.length, errors };
}

export function main({ stdout = process.stdout, stderr = process.stderr } = {}) {
  const result = validateOperationContract();
  if (!result.valid) { stderr.write(`OPERATION_CONTRACT_NOT_READY\n${result.errors.map((error) => `- ${error}`).join("\n")}\n`); return result; }
  stdout.write(`OPERATION_CONTRACT_OK count=${result.observed}\n`); return result;
}

if (process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url) process.exitCode = main().valid ? 0 : 1;
