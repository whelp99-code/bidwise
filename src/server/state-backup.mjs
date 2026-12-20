import crypto from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
async function atomic(file, body) { await mkdir(path.dirname(file), { recursive: true }); const temp = `${file}.${process.pid}.tmp`; await writeFile(temp, body, "utf8"); await rename(temp, file); }
export async function backupState({ statePath, backupPath }) { const body = await readFile(statePath, "utf8"); const backup = { schemaVersion: 1, checksum: digest(body), state: JSON.parse(body) }; await atomic(backupPath, `${JSON.stringify(backup)}\n`); return { checksum: backup.checksum }; }
export async function restoreState({ statePath, backupPath }) { const backup = JSON.parse(await readFile(backupPath, "utf8")); const body = JSON.stringify(backup.state); if (backup?.schemaVersion !== 1 || !backup.checksum || digest(body) !== backup.checksum) throw new Error("Backup checksum validation failed."); await atomic(statePath, `${body}\n`); return { checksum: backup.checksum }; }
