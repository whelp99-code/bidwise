import { access, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const GATE_STATES = Object.freeze(["PASS", "FAIL", "BLOCKED", "UNKNOWN", "NOT_RUN", "PARTIAL"]);
export const GATE_RULES = Object.freeze({
  local_mvp: Object.freeze(["PASS", "FAIL"]),
  live_api: Object.freeze(["PASS", "FAIL", "BLOCKED", "UNKNOWN"]),
  security: Object.freeze(["PASS", "FAIL", "PARTIAL"]),
  operations: Object.freeze(["PASS", "FAIL", "PARTIAL", "NOT_RUN"]),
  deployment: Object.freeze(["PASS", "FAIL", "NOT_RUN"]),
  uat: Object.freeze(["PASS", "FAIL", "NOT_RUN"]),
});
export const REQUIRED_GATE_NAMES = Object.freeze(Object.keys(GATE_RULES));
export const API_REPORT_PATH = ".artifacts/api-validation/latest/report.json";
export const RELEASE_REPORT_PATH = ".artifacts/release/latest.json";
export const BROWSER_QA_REPORT_PATH = "artifacts/browser-qa/latest.json";

export function isAllowedGateState(name, state) {
  return GATE_RULES[name]?.includes(state) ?? false;
}

export function hasClosedGateSchema(gates) {
  if (!gates || typeof gates !== "object") return false;
  const names = Object.keys(gates).sort();
  return names.length === REQUIRED_GATE_NAMES.length
    && names.every((name, index) => name === [...REQUIRED_GATE_NAMES].sort()[index])
    && REQUIRED_GATE_NAMES.every((name) => isAllowedGateState(name, gates[name]?.status));
}

export function isSyntheticApiReport(report) {
  return report?.synthetic === true
    || report?.isSynthetic === true
    || String(report?.dataSource ?? report?.environment ?? "").toLowerCase() === "synthetic";
}

export function deriveLiveApiGate(report, artifact = API_REPORT_PATH) {
  const reported = report?.overallVerdict ?? report?.verdict?.overall ?? report?.overall ?? report?.status;
  const componentStates = {
    access: report?.serviceAccess ?? null,
    envelope: report?.envelopeContract ?? null,
    quality: report?.quality?.verdict ?? null,
    freshness: report?.quality?.freshness?.verdict ?? null,
    linkage: report?.linkage?.verdict ?? null,
  };
  let status = "UNKNOWN";
  if (!isSyntheticApiReport(report)) {
    if (reported === "BLOCKED" || componentStates.access === "BLOCKED") status = "BLOCKED";
    else if (Object.values(componentStates).includes("FAIL")) status = "FAIL";
    else if (Object.values(componentStates).every((value) => value === "PASS")) status = "PASS";
  }
  return {
    status,
    evidence: {
      artifact,
      reportedStatus: reported ?? null,
      synthetic: isSyntheticApiReport(report),
      components: componentStates,
    },
    requirementTraceIds: ["OPEN-LIVE-API-001", "REQ-DATA-001", "REQ-DATA-002"],
  };
}

export function deriveProductionReady(gates) {
  const productionReady = REQUIRED_GATE_NAMES.every((name) => gates[name]?.status === "PASS");
  return {
    productionReady,
    productionReadyReason: productionReady
      ? "All required release gates are PASS."
      : `Production readiness requires all gates PASS; non-PASS: ${REQUIRED_GATE_NAMES.filter((name) => gates[name]?.status !== "PASS").join(", ")}.`,
  };
}

export function deriveLiveApiExecutionGate(report,run) {
  const gate=deriveLiveApiGate(report);
  if(run?.code!==0&&gate.status==='PASS')return {...gate,status:'UNKNOWN',evidence:{...gate.evidence,reason:'CURRENT_API_EXECUTION_NOT_SUCCESSFUL'}};
  if(gate.status==='PASS'){
    const generated=typeof report?.generatedAt==='string'?Date.parse(report.generatedAt):NaN;
    const fresh=Number.isSafeInteger(run?.startedAt)&&Number.isSafeInteger(run?.finishedAt)&&run.finishedAt>=run.startedAt&&Number.isFinite(generated)&&generated>=run.startedAt&&generated<=run.finishedAt;
    if(!fresh)return {...gate,status:'UNKNOWN',evidence:{...gate.evidence,reason:'API_REPORT_NOT_FROM_CURRENT_EXECUTION'}};
  }
  return gate;
}

export function hasHonestExternalGates(gates) {
  const liveApi = gates.live_api;
  return gates.deployment?.status !== "PASS"
    && gates.uat?.status !== "PASS"
    && !(liveApi?.status === "PASS" && liveApi.evidence?.synthetic === true);
}

export function validateReleaseReport(report) {
  if (!report || typeof report !== "object") return false;
  if (report.schemaVersion !== "1.0.0" || typeof report.generatedAt !== "string") return false;
  if (!hasClosedGateSchema(report.gates)) return false;
  if (typeof report.productionReady !== "boolean" || typeof report.productionReadyReason !== "string") return false;
  return report.productionReady === deriveProductionReady(report.gates).productionReady;
}

export async function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function atomicWriteJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

export function runLocalCommand(command, args, cwd) {
  if (args.includes('--test')) assertBulkTestEnvironment(process.env);
  return new Promise((resolve) => {
    const env = {...process.env};
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-65536); });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolve({ code: 1, stderr: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stderr, stdout }));
  });
}

// Legacy integration suites can reset configured schemas. Bulk discovery must
// never opt into them through ambient DB configuration; run owned QA suites separately.
export function assertBulkTestEnvironment(env) {
  if (Object.entries(env).some(([key, value]) => value !== undefined && value !== ''
    && (/^PG/.test(key) || /(?:^|_)DATABASE_URL$/.test(key) || /_PG_TEST$/.test(key)))) {
    throw new Error('BULK_TEST_DATABASE_ENV_FORBIDDEN');
  }
}

export function testCompletion(result) {
  const text=typeof result?.stdout==='string'?result.stdout:'';
  const match=text.match(/(?:^|\n)# tests (\d+)\r?\n# suites (\d+)\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)\r?\n# duration_ms [\d.]+\s*$/);
  if(!match)return {status:'UNKNOWN',reason:'TEST_SUMMARY_MISSING'};
  const [tests,suites,pass,fail,cancelled,skipped,todo]=match.slice(1).map(Number);
  const counts={tests,suites,pass,fail,cancelled,skipped,todo};
  if(!Object.values(counts).every(Number.isSafeInteger)||tests!==pass+fail+cancelled+skipped+todo)return {status:'UNKNOWN',reason:'TEST_SUMMARY_INVALID'};
  const reason = tests===0
    ? 'NO_TESTS'
    : fail || cancelled || result.code !== 0
      ? 'TEST_EXECUTION_FAILED'
      : skipped || todo
        ? 'TESTS_NOT_EXECUTED'
        : null;
  return {...counts,status:result.code===0&&tests>0&&pass===tests?'PASS':'FAIL',reason};
}

async function testFiles(cwd) {
  const files = [];
  for (const directory of ["scripts", "tests"]) {
    try {
      const entries = await readdir(path.join(cwd, directory));
      files.push(...entries.filter((entry) => entry.endsWith(".test.mjs")).map((entry) => path.join(directory, entry)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return files.sort();
}

export function hasTestEvidence(sources, pattern) {
  return sources.some((source) => pattern.test(source));
}

function commandEvidence(command, result, artifact) {
  return { command, exitCode: result.code, ...(artifact ? { artifact } : {}) };
}

export async function createReleaseReport({ cwd = process.cwd(), run = runLocalCommand, now = new Date() } = {}) {
  const baseline = await run(process.execPath, ["scripts/verify-baseline.mjs"], cwd);
  const files = await testFiles(cwd);
  const testResult = files.length > 0
    ? await run(process.execPath, ["--test", "--test-reporter=tap", ...files], cwd)
    : { code: 1, stderr: "No local node:test files found." };
  const testSources = await Promise.all(files.map((file) => readFile(path.join(cwd, file), "utf8")));

  const apiVerifierPresent = await pathExists(path.join(cwd, "scripts/verify-openapi.mjs"));
  const apiStartedAt=Date.now();
  const apiRun = !apiVerifierPresent
    ? { code: null, skipped: true }
    : await run(process.execPath, ["scripts/verify-openapi.mjs"], cwd);
  apiRun.startedAt=apiStartedAt;
  apiRun.finishedAt=Date.now();
  const apiReport = await readJsonIfPresent(path.join(cwd, API_REPORT_PATH));
  const browserQaReport = await readJsonIfPresent(path.join(cwd, BROWSER_QA_REPORT_PATH));

  const securityTestsPresent = hasTestEvidence(testSources, /(?:secret|redact|credential)/i);
  const aiSafetyTestsPresent = hasTestEvidence(testSources, /(?:ai[-_]?safety|prompt[ -]?injection|untrusted source)/i);
  const restartPersistenceTestsPresent = hasTestEvidence(testSources, /(?:restart|persist(?:ence|ed|s)?)/i);
  const completion = testCompletion(testResult);
  const allTestsPass = completion.status === 'PASS';
  const gates = {
    local_mvp: {
      status: baseline.code === 0 && allTestsPass ? "PASS" : "FAIL",
      evidence: {
        testCompletion: completion,
        automated: { commands: [commandEvidence("node scripts/verify-baseline.mjs", baseline), commandEvidence("node --test scripts/*.test.mjs tests/*.test.mjs", testResult)] },
        browserQa: { artifact: BROWSER_QA_REPORT_PATH, status: browserQaReport?.status ?? "NOT_RUN", generatedAt: browserQaReport?.generatedAt ?? null },
      },
      requirementTraceIds: ["G0", "ACCEPT-LOCAL-MVP"],
    },
    live_api: {
      ...deriveLiveApiExecutionGate(apiReport,apiRun),
      evidence: { ...deriveLiveApiExecutionGate(apiReport,apiRun).evidence, commands: [commandEvidence("node scripts/verify-openapi.mjs", apiRun, API_REPORT_PATH)] },
    },
    security: {
      status: allTestsPass && securityTestsPresent && aiSafetyTestsPresent ? "PARTIAL" : "FAIL",
      evidence: {
        commands: [commandEvidence("node --test scripts/*.test.mjs tests/*.test.mjs", testResult)],
        localControlsStatus: allTestsPass && securityTestsPresent && aiSafetyTestsPresent ? "PASS" : "FAIL",
        securityTestsPresent,
        aiSafetyTestsPresent,
        unexercised: ["authentication", "RBAC", "organization isolation", "production secret store"],
      },
      requirementTraceIds: ["REQ-SPIKE-SEC-001", "REQ-AI-001", "ACCEPT-AI-SAFETY"],
    },
    operations: {
      status: allTestsPass && restartPersistenceTestsPresent ? "PARTIAL" : "NOT_RUN",
      evidence: { commands: [commandEvidence("node --test scripts/*.test.mjs tests/*.test.mjs", testResult)], restartPersistenceTestsPresent, unexercised: ["observability", "RTO", "RPO"] },
      requirementTraceIds: ["REQ-OPS-001", "REQ-OPS-002"],
    },
    deployment: { status: "NOT_RUN", evidence: { commands: [], external: true }, requirementTraceIds: ["OPEN-DEPLOY-001"] },
    uat: { status: "NOT_RUN", evidence: { commands: [], external: true }, requirementTraceIds: ["OPEN-UAT-001"] },
  };
  const readiness = deriveProductionReady(gates);
  return {
    schemaVersion: "1.0.0",
    generatedAt: now.toISOString(),
    gates,
    ...readiness,
  };
}

export async function main({ cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr, buildReport = createReleaseReport, saveReport = atomicWriteJson, setExitCode = code => {process.exitCode=code;} } = {}) {
  try {
    const report = await buildReport({ cwd });
    if (!validateReleaseReport(report)) throw new Error("release report schema validation failed");
    await saveReport(path.join(cwd, RELEASE_REPORT_PATH), report);
    const honestExternalGates = hasHonestExternalGates(report.gates);
    if (report.gates.local_mvp.status === "PASS" && report.gates.security.evidence.localControlsStatus === "PASS" && honestExternalGates) {
      stdout.write("LOCAL_MVP_VERIFIED\n");
    } else {
      stderr.write('LOCAL_VERIFICATION_GATES_NOT_PASSED\n');
      setExitCode(1);
    }
    return report;
  } catch (error) {
    stderr.write(`RELEASE_VERIFICATION_FAILED: ${error.message}\n`);
    setExitCode(1);
    return null;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
