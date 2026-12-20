import { access, readFile } from "node:fs/promises";
import path from "node:path";
const root = path.resolve("docs/release"); const files = ["QA-REPORT.md", "READINESS-CHECKLIST.md", "RELEASE-EVIDENCE.md", "KNOWN-ISSUES.md", "USER-MANUAL.md", "ADMIN-MANUAL.md"];
for (const file of files) { const text = await readFile(path.join(root, file), "utf8"); for (const match of text.matchAll(/\]\(([^)#]+)(?:#[^)]+)?\)/g)) await access(path.resolve(root, match[1])); }
console.log(`DOCUMENT_LINKS_OK files=${files.length}`);
