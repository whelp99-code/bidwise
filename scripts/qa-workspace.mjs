import {createPostgresSavedFilterRepository} from '../src/server/db/postgres-saved-filters.mjs';
/* Test-only H-02 launcher. Primary owns invoking it after this worker releases E. */
import crypto,{randomBytes} from "node:crypto";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import { createAppServer } from "../src/server.mjs";
import { createAuthKernel } from "../src/server/auth/kernel.mjs";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkspaceRepository } from "../src/server/db/postgres-workspace.mjs";
import { createPostgresWorkflowRepository } from "../src/server/db/postgres-workflow.mjs";
import { createSessionHttp } from "../src/server/session-http.mjs";
import { createWorkspaceHttp } from "../src/server/workspace-http.mjs";
import {createPostgresUserManagementRepository} from '../src/server/db/postgres-user-management.mjs';
import {createPostgresInvitationRepository} from '../src/server/db/postgres-invitations.mjs';
import { hashPassword } from "../src/server/auth/password.mjs";
import { symmetricDecrypt } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import {createDocumentReviewReader} from '../src/server/document-review.mjs';
import {createPostgresDocumentDecisionRepository} from '../src/server/db/postgres-document-decisions.mjs';
import {createDocumentRedactionService} from '../src/server/document-redaction-service.mjs';
import {createGenerativeBatchPlanService} from '../src/server/generative-batch-plan-service.mjs';
import {createPostgresCompanyProfileRepository} from '../src/server/db/postgres-company-profile.mjs';
import {createPostgresTenderConditionsRepository} from '../src/server/db/postgres-tender-conditions.mjs';
import {createPostgresSubmissionScopeRepository} from '../src/server/db/postgres-submission-scope.mjs';
import {createPostgresContractLinkRepository} from '../src/server/db/postgres-contract-links.mjs';
import {createPostgresFinalWinnerRefreshRepository} from '../src/server/db/postgres-final-winner-refresh.mjs';
import {qaWorkspaceRole,qaCredentialRoot,createDisposableQaDatabase} from './lib/qa-workspace-guard.mjs';

const target = { host: "/tmp/bidwise-pg-live03-socket", port: "55437", database: "bidwise_product01_test" };
const origin = "http://127.0.0.1:3409";
const organizationId = "11111111-1111-4111-8111-111111111111";
const failed = { value: false };
let pool; let anchorPool; let disposable; let outer; let inner; let temporary; let credential; let userId; let email; let password; let secret; let source; let before;
let stop; let stopRequested = false; let pendingWork = Promise.resolve(); let inputLines;

function fail() { failed.value = true; }
function recovery(error){if(error?.recovery?.created===true&&/^bidwise_qa_[a-f0-9]{32}$/.test(error.recovery.database))console.error(JSON.stringify({status:'QA_DATABASE_RECOVERY_REQUIRED',database:error.recovery.database,created:true}));}
function requestStop() { stopRequested = true; stop?.(); }
function checkpoint() { if (stopRequested) throw Object.assign(new Error("STOPPED"), { code: "QA_STOPPED" }); }
function queue(work) { pendingWork = pendingWork.then(work).catch(() => { fail(); requestStop(); }); return pendingWork; }
async function closeServer() { if (!outer) return; outer.closeAllConnections(); if (outer.listening) await new Promise((resolve, reject) => outer.close((error) => error ? reject(error) : resolve())); }
async function cleanup() {
  const steps = [
    closeServer,
    async () => { if (pool && userId) await pool.query("UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2", [organizationId, userId]); },
    async () => {
      if (pool && userId) await pool.query(`DELETE FROM workflow_member AS member
        WHERE member.organization_id=$1 AND member.actor_id=$2
        AND NOT EXISTS (SELECT 1 FROM workflow_event AS event
          WHERE event.organization_id=member.organization_id AND event.actor_id=member.actor_id)
        AND NOT EXISTS (SELECT 1 FROM document_decision d WHERE d.organization_id=member.organization_id AND d.actor_id=member.actor_id)
        AND NOT EXISTS (SELECT 1 FROM document_redaction d WHERE d.organization_id=member.organization_id AND d.actor_id=member.actor_id)
        AND NOT EXISTS (SELECT 1 FROM saved_filter_revision s WHERE s.organization_id=member.organization_id AND s.actor_id=member.actor_id)
        AND NOT EXISTS (SELECT 1 FROM user_management_revision u WHERE u.organization_id=member.organization_id AND (u.actor_id=member.actor_id OR u.target_id=member.actor_id))
        AND NOT EXISTS (SELECT 1 FROM invitation_record i WHERE i.organization_id=member.organization_id AND i.created_by=member.actor_id)
        AND NOT EXISTS (SELECT 1 FROM invitation_event e WHERE e.organization_id=member.organization_id AND e.actor_id=member.actor_id)`, [organizationId, userId]);
    },
    async () => { if (pool && userId) await pool.query("DELETE FROM auth_user WHERE id=$1", [userId]); },
    async () => { if (pool) await pool.end(); },
    async () => { if(disposable)await disposable.drop(); },
    async () => { if(anchorPool)await anchorPool.end(); },
    async () => { if (temporary) await rm(temporary, { recursive: true, force: true }); },
    async () => { if (!source || !before) return; const after = crypto.createHash("sha256").update(await readFile(source)).digest("hex"); if (after !== before) throw new Error("SOURCE_CHANGED"); },
  ];
  let clean = true; for (const step of steps) { try { await step(); } catch(error) { clean = false;recovery(error); } } return clean;
}
async function writeOtp() {
  if (stopRequested) return;
  const encrypted = (await pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1', [userId])).rows[0]?.secret;
  if (stopRequested || !encrypted) return;
  const code = await createOTP(await symmetricDecrypt({ key: secret, data: encrypted })).totp();
  if (stopRequested) return;
  await writeFile(credential, JSON.stringify({ email, password, code }), { mode: 0o600 });
}
async function main() {
  const role=qaWorkspaceRole(process.env),credentialRoot=await qaCredentialRoot(process.env.QA_CREDENTIAL_DIR);checkpoint();
  source = new URL("../.runtime/live/ingestion.json", import.meta.url);
  before = crypto.createHash("sha256").update(await readFile(source)).digest("hex");
  const importState = JSON.parse(await readFile(source, "utf8")); checkpoint();
  outer = http.createServer((req, res) => { if (!inner) { res.statusCode = 503; res.end(); return; } inner.emit("request", req, res); });
  await new Promise((resolve, reject) => outer.once("error", reject).listen(3409, "127.0.0.1", resolve)); checkpoint();
  const { Pool } = await import("pg"); checkpoint(); anchorPool = new Pool({ host: target.host, port: Number(target.port), database: target.database,connectionTimeoutMillis:5000,query_timeout:5000 });
  disposable=await createDisposableQaDatabase(anchorPool);checkpoint();
  pool = new Pool({ host: target.host, port: Number(target.port), database: disposable.name,connectionTimeoutMillis:5000,query_timeout:5000 });
  checkpoint(); const live = createPostgresLiveRepository({ pool }); await live.migrate(); checkpoint(); await live.importState(importState); checkpoint();
  temporary = await mkdtemp(path.join(credentialRoot, "workspace-")); checkpoint(); credential = path.join(temporary, "credential.json"); email = `${crypto.randomUUID()}@example.invalid`; password = crypto.randomBytes(24).toString("base64url");
  await writeFile(credential, JSON.stringify({ email, password }), { mode: 0o600 }); checkpoint();
  secret = crypto.randomBytes(32).toString("hex"); const kernel = createAuthKernel({ pool, secret, baseURL: origin, organizationId, allowInsecureLocalhost: true });
  await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'qa-workspace','QA Workspace')", [organizationId]); checkpoint();
  const context = await kernel.auth.$context; checkpoint(); const user = await context.internalAdapter.createUser({ name: "QA Workspace", email, emailVerified: true }); userId = user.id; checkpoint();
  await context.internalAdapter.createAccount({ userId, accountId: userId, providerId: "credential", password: await hashPassword(password) }); checkpoint();
  await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,true)", [organizationId, userId,role]); checkpoint();
  const documentRedactionService=createDocumentRedactionService({pool,documentReviewReader:createDocumentReviewReader({cwd:fileURLToPath(new URL('..',import.meta.url))})});
  const invitationKeyring={activeKeyId:'qa1',encryptionKeys:[{id:'qa1',key:randomBytes(32).toString('base64url')}],auditKey:randomBytes(32).toString('base64url')};
  const workspace = createWorkspaceHttp({ kernel,invitationRepository:createPostgresInvitationRepository({pool,keyring:invitationKeyring,allowedDomains:['example.invalid']}),userManagementRepository:createPostgresUserManagementRepository({pool:pool}),savedFilterRepository:createPostgresSavedFilterRepository({pool:pool}),contractLinkRepository:createPostgresContractLinkRepository({pool}),documentRedactionService,generativeBatchPlanService:createGenerativeBatchPlanService({pool,documentReviewReader:createDocumentReviewReader({cwd:fileURLToPath(new URL("..",import.meta.url))})}),documentDecisionRepository:createPostgresDocumentDecisionRepository({pool,documentReviewReader:createDocumentReviewReader({cwd:fileURLToPath(new URL("..",import.meta.url))})}), readRepository: createPostgresWorkspaceRepository({ pool,documentReviewReader:createDocumentReviewReader({cwd:fileURLToPath(new URL('..',import.meta.url))}) }), workflowRepository: createPostgresWorkflowRepository({ pool }),profileRepository:createPostgresCompanyProfileRepository({pool,identitySecret:secret}),conditionsRepository:createPostgresTenderConditionsRepository({pool}),submissionScopeRepository:createPostgresSubmissionScopeRepository({pool}),finalWinnerRefreshRepository:createPostgresFinalWinnerRefreshRepository({pool,identitySecret:secret,enabled:false}), origin, csrfSecret: secret });
  const session = createSessionHttp({ kernel, pool, origin, organizationId, workspaceHttp: workspace });
  inner = await createAppServer({ authMode: "SESSION", dataMode: "LIVE", liveRepository: live, sessionHttp: session }); checkpoint();
  const runtime = await fetch(`${origin}/api/runtime`, { headers: { host: "127.0.0.1:3409" } }); checkpoint(); const initial = await fetch(`${origin}/api/session`, { headers: { host: "127.0.0.1:3409" } }); checkpoint();
  if (!runtime.ok || (await runtime.json()).workspaceReady !== true || !initial.ok || (await initial.json()).state !== "SIGN_IN") throw new Error("READINESS_FAILED");
  console.log(`QA_READY ${origin} ${credential}`);
  await new Promise((resolve) => { stop = resolve;inputLines=createInterface({input:process.stdin,crlfDelay:Infinity});inputLines.on('line',command=>{if(!command)return;if(command==='otp')queue(writeOtp);else if(['viewer','reviewer'].includes(command))queue(async()=>{await pool.query('UPDATE workflow_member SET role=$3 WHERE organization_id=$1 AND actor_id=$2',[organizationId,userId,command==='viewer'?'Viewer':'Reviewer']);console.log('QA_ROLE_CHANGED');});else requestStop();}).once('close',requestStop);if(stopRequested)resolve(); });
}

const signalStop = () => requestStop();
process.on("SIGINT", signalStop); process.on("SIGTERM", signalStop);
try { await main(); } catch (error) { if (error?.code !== "QA_STOPPED") {fail();recovery(error);} }
finally {
  inputLines?.close();
  process.stdin.pause();
  await pendingWork;
  const clean = await cleanup();
  process.removeListener("SIGINT", signalStop); process.removeListener("SIGTERM", signalStop);
  if (clean && !failed.value) console.log("QA_STOPPED_CLEAN");
  else { console.error("QA_FAILED"); process.exitCode = 1; }
}
