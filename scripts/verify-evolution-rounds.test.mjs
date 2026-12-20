import test from "node:test";
import assert from "node:assert/strict";
import { REQUIRED_FIELDS, REQUIRED_ROUNDS, validateEvolutionRows } from "./verify-evolution-rounds.mjs";

const row = (round) => Object.fromEntries(REQUIRED_FIELDS.map((field) => [field, field === "round" ? round : field === "sourceUrl" ? "https://example.invalid/source" : field === "researchedAt" ? "2026-09-20T00:00:00Z" : field === "decision" ? "keep" : `verified-${field}`]));
test("evolution verifier requires all ten rounds and evidence fields", () => assert.equal(validateEvolutionRows(REQUIRED_ROUNDS.map(row)).valid, true));
test("evolution verifier rejects a legacy row without source and re-verification evidence", () => { const result = validateEvolutionRows([{ round: "R1", change: "keep" }]); assert.equal(result.valid, false); assert.ok(result.errors.some((error) => error.includes("sourceUrl"))); assert.ok(result.errors.some((error) => error.includes("reverify"))); });
