import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { backupState, restoreState } from "../src/server/state-backup.mjs";
test("state backup roundtrips state audit and cursor and corrupt backup fails closed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "procurement-backup-")); const statePath = path.join(dir, "state.json"); const backupPath = path.join(dir, "backup.json");
  const state = { state: { id: 1 }, audit: [{ event: "review" }], cursor: { tenders: "c1" } };
  await writeFile(statePath, JSON.stringify(state)); await backupState({ statePath, backupPath }); await writeFile(statePath, "{}"); await restoreState({ statePath, backupPath });
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), state);
  await writeFile(backupPath, JSON.stringify({ schemaVersion: 1, checksum: "bad", state }));
  await assert.rejects(restoreState({ statePath, backupPath }), /checksum/);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), state);
});
