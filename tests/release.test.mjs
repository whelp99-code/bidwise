import test from "node:test";
import assert from "node:assert/strict";

import {
  GATE_RULES,
  testCompletion,
  runLocalCommand,
  createReleaseReport,
  deriveLiveApiExecutionGate,
  main,
  deriveLiveApiGate,
  deriveProductionReady,
  hasHonestExternalGates,
  hasClosedGateSchema,
  hasTestEvidence,
  isAllowedGateState,
  validateReleaseReport,
} from "../scripts/verify-release.mjs";

test('zero exit cannot promote missing or skipped test evidence',async()=>{
  const summary=(pass,skipped=0,todo=0)=>`# tests ${pass+skipped+todo}\n# suites 0\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo ${todo}\n# duration_ms 1.0\n`;
  assert.equal(testCompletion({code:0}).status,'UNKNOWN');
  assert.equal(testCompletion({code:0,stdout:summary(0)}).status,'FAIL');
 assert.equal(testCompletion({code:0,stdout:summary(1,1)}).reason,'TESTS_NOT_EXECUTED');
 assert.equal(testCompletion({code:1,stdout:summary(2,1,1,0,1)}).reason,'TEST_EXECUTION_FAILED');
  assert.equal(testCompletion({code:0,stdout:summary(1,0,1)}).status,'FAIL');
  assert.equal(testCompletion({code:0,stdout:summary(2)}).status,'PASS');
  assert.equal(testCompletion({code:1,stdout:summary(2)}).status,'FAIL');
  assert.equal(testCompletion({code:0,stdout:summary(2).replace('# tests 2','# tests 3')}).status,'UNKNOWN');
  const actual=await runLocalCommand(process.execPath,['-e',"require('node:test')('disabled database',{skip:true},()=>{});"],process.cwd());
  assert.equal(actual.code,0);assert.equal(testCompletion(actual).skipped,1);assert.equal(testCompletion(actual).status,'FAIL');
});

function gates(overrides = {}) {
  return {
    local_mvp: { status: "PASS" },
    live_api: { status: "UNKNOWN" },
    security: { status: "PARTIAL" },
    operations: { status: "PARTIAL" },
    deployment: { status: "NOT_RUN" },
    uat: { status: "NOT_RUN" },
    ...overrides,
  };
}

test('failed or absent API execution cannot reuse an old PASS report',()=>{
 const report={serviceAccess:'PASS',envelopeContract:'PASS',quality:{verdict:'PASS',freshness:{verdict:'PASS'}},linkage:{verdict:'PASS'}};
 for(const run of [{code:1},{code:2},{code:null,skipped:true},undefined])assert.equal(deriveLiveApiExecutionGate(report,run).status,'UNKNOWN');
 assert.equal(deriveLiveApiExecutionGate(report,{code:0}).status,'UNKNOWN');
 const start=Date.parse('2026-09-10T00:00:00.000Z'),run={code:0,startedAt:start,finishedAt:start+1000};
 assert.equal(deriveLiveApiExecutionGate({...report,generatedAt:new Date(start+500).toISOString()},run).status,'PASS');
 for(const generatedAt of [undefined,'invalid',new Date(start-1).toISOString(),new Date(start+1001).toISOString()])assert.equal(deriveLiveApiExecutionGate({...report,generatedAt},run).status,'UNKNOWN');
});
test('CLI orchestration returns failure exit code for failed local gates and preserves report',async()=>{
 const report={schemaVersion:'1.0.0',generatedAt:new Date().toISOString(),gates:gates({local_mvp:{status:'FAIL'},security:{status:'FAIL',evidence:{localControlsStatus:'FAIL'}}}),productionReady:false,productionReadyReason:'incomplete'};
 const exits=[],output=[],errors=[],saved=[];
 const result=await main({buildReport:async()=>report,saveReport:async(_path,value)=>saved.push(value),setExitCode:code=>exits.push(code),stdout:{write:s=>output.push(s)},stderr:{write:s=>errors.push(s)}});
 assert.equal(result,report);assert.deepEqual(saved,[report]);assert.deepEqual(exits,[1]);assert.deepEqual(output,[]);assert.deepEqual(errors,['LOCAL_VERIFICATION_GATES_NOT_PASSED\n']);
});

test('release report refuses PASS for skipped tests even with all command exits zero',async()=>{
 const calls=[];
 const report=await createReleaseReport({run:async(_command,args)=>{calls.push(args);return {code:0,stdout:args.includes('--test')?'# tests 2\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1\n':''};}});
 assert.equal(report.gates.local_mvp.status,'FAIL');
 assert.equal(report.gates.local_mvp.evidence.testCompletion.skipped,1);
 assert.equal(report.gates.security.evidence.localControlsStatus,'FAIL');
 assert.equal(report.productionReady,false);
 assert(calls.find(args=>args.includes('--test')).includes('--test-reporter=tap'));
});

test("release gates use a closed per-gate status schema", () => {
  assert.equal(isAllowedGateState("local_mvp", "BLOCKED"), false);
  assert.equal(isAllowedGateState("live_api", "BLOCKED"), true);
  assert.equal(isAllowedGateState("operations", "UNKNOWN"), false);
  assert.equal(isAllowedGateState("security", "PARTIAL"), true);
  assert.equal(hasClosedGateSchema(gates()), true);
  assert.equal(hasClosedGateSchema({ ...gates(), extra: { status: "PASS" } }), false);
  assert.deepEqual(GATE_RULES.deployment, ["PASS", "FAIL", "NOT_RUN"]);
});

test("synthetic OpenAPI evidence cannot pass the live API gate", () => {
  assert.equal(deriveLiveApiGate({ overall: "PASS", synthetic: true }).status, "UNKNOWN");
  assert.equal(deriveLiveApiGate({ overallVerdict: "BLOCKED" }).status, "BLOCKED");
  assert.equal(deriveLiveApiGate({
    overall: "PASS",
    serviceAccess: "PASS",
    envelopeContract: "PASS",
    quality: { verdict: "UNKNOWN", freshness: { verdict: "UNKNOWN" } },
    linkage: { verdict: "UNKNOWN" },
  }).status, "UNKNOWN");
  assert.equal(deriveLiveApiGate({
    overall: "PASS",
    serviceAccess: "PASS",
    envelopeContract: "PASS",
    quality: { verdict: "PASS", freshness: { verdict: "PASS" } },
    linkage: { verdict: "PASS" },
  }).status, "PASS");
  assert.equal(deriveLiveApiGate({
    overall: "FAIL",
    serviceAccess: "FAIL",
    envelopeContract: "UNKNOWN",
    quality: { verdict: "UNKNOWN", freshness: { verdict: "UNKNOWN" } },
    linkage: { verdict: "UNKNOWN" },
  }).status, "FAIL");
  assert.equal(deriveLiveApiGate(null).status, "UNKNOWN");
});

test("gate evidence detects local secret, AI safety, and persistence tests by content", () => {
  assert.equal(hasTestEvidence(["redact local secret", "workflow state persists"], /secret|redact/i), true);
  assert.equal(hasTestEvidence(["prompt injection is untrusted source"], /ai[-_]?safety|prompt[ -]?injection|untrusted source/i), true);
  assert.equal(hasTestEvidence(["workflow state persists"], /restart|persist(?:ence|ed|s)?/i), true);
});

test("production readiness requires all six gates to pass", () => {
  const incomplete = deriveProductionReady(gates());
  assert.equal(incomplete.productionReady, false);
  assert.match(incomplete.productionReadyReason, /live_api/);
  assert.equal(deriveProductionReady(gates({ live_api: { status: "PASS" }, security: { status: "PASS" }, operations: { status: "PASS" }, deployment: { status: "PASS" }, uat: { status: "PASS" } })).productionReady, true);
});

test("external gate honesty permits real live evidence but rejects synthetic promotion", () => {
  assert.equal(hasHonestExternalGates(gates()), true);
  assert.equal(hasHonestExternalGates(gates({ live_api: { status: "PASS", evidence: { synthetic: true } } })), false);
  assert.equal(hasHonestExternalGates(gates({ live_api: { status: "PASS", evidence: { synthetic: false } } })), true);
});

test("release report validation requires schema metadata and a truthful readiness flag", () => {
  const report = {
    schemaVersion: "1.0.0",
    generatedAt: "2026-09-05T00:00:00.000Z",
    gates: gates(),
    productionReady: false,
    productionReadyReason: "Not all gates passed.",
  };
  assert.equal(validateReleaseReport(report), true);
  assert.equal(validateReleaseReport({ ...report, productionReady: true }), false);
});
