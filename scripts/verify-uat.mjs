import { readFile } from "node:fs/promises";
const fixture = JSON.parse(await readFile("data/fixtures/uat-scenarios.json", "utf8"));
if (fixture.status !== "NOT_RUN" || !Array.isArray(fixture.scenarios) || fixture.scenarios.length !== 20 || new Set(fixture.scenarios).size !== 20) throw new Error("UAT fixture contract failed");
console.log("UAT_SYNTHETIC_ACCEPTANCE_OK status=NOT_RUN scenarios=20");
