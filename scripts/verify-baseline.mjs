import { access, lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { verifyTraceability } from "./verify-traceability.mjs";
import { validateOperationContract } from "./verify-operation-contract.mjs";

const execFileAsync = promisify(execFile);

export const SEED_PATH = "docs/implementation/public-procurement-ai-platform.seed.yaml";
export const ROOT_TEXT_PATHS = Object.freeze([
  "docs/planning/01-DISCOVERY-BASELINE.md",
  "docs/planning/MASTER-DEVELOPMENT-PLAN.md",
  "docs/implementation/EXECUTION-LEDGER.md",
]);
export const STABLE_SEED_IDENTIFIERS = Object.freeze({
  seedId: "seed_public_procurement_internal_mvp_20260905",
  version: "1.0.0",
  interviewId: "current-thread-approved-20260905",
});

export class BaselineContractError extends Error {
  constructor(message) {
    super(message);
    this.name = "BaselineContractError";
  }
}

export function seedIdentifiers(text) {
  const value = String(text ?? "");
  return {
    seedId: value.match(/^\s*seed_id:\s*([^\s#]+)\s*$/m)?.[1] ?? null,
    version: value.match(/^\s*version:\s*([^\s#]+)\s*$/m)?.[1] ?? null,
    interviewId: value.match(/^\s*interview_id:\s*([^\s#]+)\s*$/m)?.[1] ?? null,
  };
}

export function hasStableSeedIdentifiers(text) {
  const actual = seedIdentifiers(text);
  return Object.entries(STABLE_SEED_IDENTIFIERS).every(([key, expected]) => actual[key] === expected);
}

export function assertsOldCurrentRoot(text) {
  return /\/Users\/exampleuser(?:\s|`|'|\)|,|$)/m.test(String(text ?? ""));
}

export function isUntrackedGitPath(code) {
  return Number(code) === 1;
}

export async function runCommand(file, args, options) {
  try {
    const result = await execFileAsync(file, args, { cwd: options.cwd, encoding: "utf8" });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      code: Number.isInteger(error.code) ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? error.message,
    };
  }
}

function requireCondition(condition, message) {
  if (!condition) throw new BaselineContractError(message);
}

export async function verifyBaseline({ cwd = process.cwd(), command = runCommand } = {}) {
  const topLevel = await command("git", ["rev-parse", "--show-toplevel"], { cwd });
  requireCondition(topLevel.code === 0, "git toplevel을 확인할 수 없습니다.");
  requireCondition(path.resolve(topLevel.stdout.trim()) === path.resolve(cwd), "cwd가 자체 Git toplevel이 아닙니다.");

  const gitPath = path.join(cwd, ".git");
  const gitStat = await lstat(gitPath);
  requireCondition(gitStat.isDirectory() || gitStat.isFile(), ".git이 없습니다.");

  const envPath = path.join(cwd, ".env.local");
  await access(envPath);
  const ignored = await command("git", ["check-ignore", "--quiet", ".env.local"], { cwd });
  requireCondition(ignored.code === 0, ".env.local이 ignore되지 않았습니다.");
  const tracked = await command("git", ["ls-files", "--error-unmatch", ".env.local"], { cwd });
  requireCondition(isUntrackedGitPath(tracked.code), ".env.local이 Git에 추적되고 있습니다.");

  const seedText = await readFile(path.join(cwd, SEED_PATH), "utf8");
  requireCondition(hasStableSeedIdentifiers(seedText), "Seed stable identifier가 일치하지 않습니다.");

  const traceabilityText = await readFile(path.join(cwd, "docs/planning/06-TRACEABILITY.md"), "utf8");
  try {
    verifyTraceability(traceabilityText);
  } catch (error) {
    throw new BaselineContractError(`요구사항 추적성 계약이 유효하지 않습니다: ${error.message}`);
  }
  const operationContract = validateOperationContract();
  requireCondition(operationContract.valid, `공공 API operation 계약이 유효하지 않습니다: ${operationContract.errors.join(", ")}`);

  const stalePaths = [];
  for (const relativePath of ROOT_TEXT_PATHS) {
    const text = await readFile(path.join(cwd, relativePath), "utf8");
    if (assertsOldCurrentRoot(text)) stalePaths.push(relativePath);
  }
  requireCondition(stalePaths.length === 0, `legacy root assertion이 남아 있습니다: ${stalePaths.join(", ")}`);

  return {
    ok: true,
    cwd: path.resolve(cwd),
    seed: seedIdentifiers(seedText),
    operationContract: { expected: operationContract.expected, observed: operationContract.observed },
    checkedPaths: ROOT_TEXT_PATHS,
  };
}

export async function main({ cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const result = await verifyBaseline({ cwd });
    stdout.write(`BASELINE_CONTRACT_OK ${JSON.stringify(result)}\n`);
    return result;
  } catch (error) {
    stderr.write(`BASELINE_CONTRACT_FAILED: ${error.message}\n`);
    process.exitCode = 1;
    return { ok: false, error: error.message };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
