import test from "node:test";
import assert from "node:assert/strict";
import { REQUIRED_OPERATIONS, validateOperationContract } from "./verify-operation-contract.mjs";

test("all three public data services expose the twelve configured business operations", () => {
  const result = validateOperationContract();
  assert.equal(result.valid, true, result.errors.join("; "));
  assert.equal(result.expected, 12);
  assert.deepEqual([...REQUIRED_OPERATIONS].sort(), [...new Set(REQUIRED_OPERATIONS)].sort());
});

test("operation contract rejects an unregistered or non-official endpoint", () => {
  const endpoints = { "tender-service": { service: "tender", businessType: "service", url: "http://example.invalid" } };
  const result = validateOperationContract({ endpoints, operationIds: ["tender-service"] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("non-official")));
  assert.ok(result.errors.some((error) => error.includes("missing from")));
});
