import { readFile } from "node:fs/promises";

export const REQUIRED_ROUNDS = Object.freeze(Array.from({ length: 10 }, (_, i) => `R${i + 1}`));
export const REQUIRED_FIELDS = Object.freeze(["round", "sourceTitle", "sourceUrl", "license", "researchedAt", "finding", "approvedScope", "change", "beforeMeasure", "afterMeasure", "focusedVerify", "fullVerify", "reverify", "decision", "residualRisk"]);

export function validateEvolutionRows(rows) {
  const errors = [];
  if (!Array.isArray(rows)) return { valid: false, errors: ["rounds must be an array"] };
  if (rows.length !== REQUIRED_ROUNDS.length) errors.push(`expected ${REQUIRED_ROUNDS.length} rounds, got ${rows.length}`);
  const seen = new Set();
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== "object" || Array.isArray(row)) { errors.push(`row ${index + 1} is not an object`); continue; }
    for (const field of REQUIRED_FIELDS) if (typeof row[field] !== "string" || row[field].trim() === "") errors.push(`${row.round ?? `row ${index + 1}`} missing ${field}`);
    if (row.round !== REQUIRED_ROUNDS[index]) errors.push(`row ${index + 1} must be ${REQUIRED_ROUNDS[index]}`);
    if (seen.has(row.round)) errors.push(`duplicate round ${row.round}`);
    seen.add(row.round);
    if (!/^https?:\/\//.test(row.sourceUrl ?? "")) errors.push(`${row.round ?? `row ${index + 1}`} sourceUrl must be an http(s) URL`);
    if (!/^\d{4}-\d{2}-\d{2}/.test(row.researchedAt ?? "")) errors.push(`${row.round ?? `row ${index + 1}`} researchedAt must be ISO-date prefixed`);
    if (!/^(keep|revert|defer)$/i.test(row.decision ?? "")) errors.push(`${row.round ?? `row ${index + 1}`} decision must be keep/revert/defer`);
    if (/not (?:run|verified|measured)|unknown/i.test(`${row.focusedVerify} ${row.fullVerify} ${row.reverify}`)) errors.push(`${row.round ?? `row ${index + 1}`} verification contains an unverified marker`);
  }
  return { valid: errors.length === 0, errors };
}

export async function readEvolutionRows(file = "artifacts/evolution/rounds.jsonl") {
  const lines = (await readFile(file, "utf8")).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((line, index) => { try { return JSON.parse(line); } catch (error) { throw new Error(`invalid JSON at line ${index + 1}: ${error.message}`); } });
}

export async function main({ file = "artifacts/evolution/rounds.jsonl", stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const result = validateEvolutionRows(await readEvolutionRows(file));
    if (!result.valid) { stderr.write(`EVOLUTION_ROUNDS_NOT_QUALIFIED\n${result.errors.map((error) => `- ${error}`).join("\n")}\n`); return result; }
    stdout.write(`EVOLUTION_ROUNDS_OK count=${REQUIRED_ROUNDS.length}\n`); return result;
  } catch (error) { stderr.write(`EVOLUTION_ROUNDS_NOT_QUALIFIED\n- ${error.message}\n`); return { valid: false, errors: [error.message] }; }
}

if (process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url) { const result = await main(); process.exitCode = result.valid ? 0 : 1; }
