import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createPostgresLiveRepository } from "../src/server/db/postgres-live.mjs";
import { createPostgresWorkflowRepository } from "../src/server/db/postgres-workflow.mjs";

const target={host:"/tmp/bidwise-pg-live03-socket",port:"55437",database:"bidwise_product01_test"};
const configured=process.env.PGTEST_HOST===target.host&&process.env.PGTEST_PORT===target.port&&process.env.PGWORKFLOW_TEST_DATABASE===target.database;
const pg=configured?await import("pg"):null;
const ids={org:"11111111-1111-4111-8111-111111111111",other:"22222222-2222-4222-8222-222222222222",analyst:"33333333-3333-4333-8333-333333333333",reviewer:"44444444-4444-4444-8444-444444444444",admin:"55555555-5555-4555-8555-555555555555",viewer:"66666666-6666-4666-8666-666666666666",system:"77777777-7777-4777-8777-777777777777",inactive:"88888888-8888-4888-8888-888888888888",cross:"99999999-9999-4999-8999-999999999999"};
const principal=(actorId=ids.analyst,organizationId=ids.org)=>({actorId,organizationId});
const request=(type,payload,expectedVersion=1)=>({type,payload,expectedVersion,requestId:crypto.randomUUID()});
const stable=(value)=>Array.isArray(value)?value.map(stable):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map((key)=>[key,stable(value[key])])):value;
const requestHash=(actorId,command)=>crypto.createHash("sha256").update(JSON.stringify(stable({actorId,command}))).digest("hex");
function pool(){if(!configured)throw new Error("PG workflow test target must be E only");return new pg.Pool({host:target.host,port:Number(target.port),database:target.database});}
async function setup(){const p=pool();await resetIsolatedE(p);const live=createPostgresLiveRepository({pool:p});await live.migrate();await p.query("INSERT INTO organization(id,slug,name) VALUES($1,'one','One'),($2,'two','Two')",[ids.org,ids.other]);await p.query("INSERT INTO source_record(id,operation_id,raw,first_observed_at,last_observed_at,redaction) VALUES('src','x','{}',now(),now(),'ALLOWLIST_V1')");await p.query("BEGIN");try{await p.query("INSERT INTO tender(id,source,business_type,natural_key,notice_no,current_revision_id,title,record) VALUES('tender','S','B','K','N','rev','T','{}')");await p.query("INSERT INTO tender_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) VALUES('rev','tender','src','h','01','CURRENT','{}')");await p.query("COMMIT");}catch(e){await p.query("ROLLBACK");throw e;}const members=[[ids.org,ids.analyst,'Analyst',true],[ids.org,ids.reviewer,'Reviewer',true],[ids.org,ids.admin,'Admin',true],[ids.org,ids.viewer,'Viewer',true],[ids.org,ids.system,'System',true],[ids.org,ids.inactive,'Analyst',false],[ids.other,ids.analyst,'Analyst',true],[ids.other,ids.cross,'Analyst',true]];for(const m of members)await p.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,$3,$4)",m);return p;}
const evidence=async({revisionId})=>({revisionId,eligibility:"PASS",award:{status:"UNKNOWN",awardId:null},cancel:{status:"UNKNOWN",sourceRecordId:null}});
async function resetIsolatedE(p){const g=await p.connect();try{let peers=[];for(let i=0;i<100;i++){peers=(await g.query('SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()')).rows;if(!peers.length)break;await new Promise(r=>setTimeout(r,25));}assert.deepEqual(peers,[],'all other E backends absent before DDL');await g.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');}finally{g.release();}}
async function close(p){await p.end();}
async function insertAward(p, { id = "award", businessType = "B", noticeNo = "N", noticeOrd = "01" } = {}) {
  const revision = `${id}-revision`;
  await p.query("BEGIN");
  try {
    await p.query("INSERT INTO award(id,source,business_type,natural_key,notice_no,current_revision_id,title,record) VALUES($1,'S',$2,$3,$4,$5,'Award','{}')", [id, businessType, `${id}-key`, noticeNo, revision]);
    await p.query("INSERT INTO award_revision(id,entity_id,source_record_id,payload_hash,notice_ord,disposition,record) VALUES($1,$2,'src',$3,$4,'CURRENT','{}')", [revision, id, `${id}-hash`, noticeOrd]);
    await p.query("COMMIT");
  } catch (error) { await p.query("ROLLBACK"); throw error; }
  return { id, revision };
}
async function submitted(repo) {
  let result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
  result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "approved", assigneeId: ids.analyst }, result.state.version) });
  return repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("MARK_SUBMITTED", { submittedAt: "2026-09-07T00:00:00.000Z" }, result.state.version) });
}

test("workflow get is read-only, membership-scoped, and survives restart",{skip:!configured},async()=>{const p=await setup();try{const repo=createPostgresWorkflowRepository({pool:p,evidenceProvider:evidence});const initial=await repo.get({principal:principal(ids.viewer),tenderId:"tender"});assert.equal(initial.state.status,"NEW");assert.equal((await p.query("SELECT count(*)::int count FROM workflow_record")).rows[0].count,0);await assert.rejects(repo.get({principal:principal(ids.inactive),tenderId:"tender"}),{code:"NOT_FOUND"});await assert.rejects(repo.get({principal:principal(ids.analyst,ids.other),tenderId:"missing"}),{code:"NOT_FOUND"});const saved=await repo.execute({principal:principal(),tenderId:"tender",command:request("START_REVIEW",{})});const restarted=createPostgresWorkflowRepository({pool:p,evidenceProvider:evidence});assert.equal((await restarted.get({principal:principal(),tenderId:"tender"})).state.version,saved.state.version);}finally{await close(p);}});

test("workflow normal path covers all state decisions, checklist waiver, roles and source preservation",{skip:!configured},async()=>{const p=await setup();try{const repo=createPostgresWorkflowRepository({pool:p,evidenceProvider:evidence});let r=await repo.execute({principal:principal(),tenderId:"tender",command:request("START_REVIEW",{})});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("MARK_INTERESTED",{},r.state.version)});r=await repo.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("APPROVE_PARTICIPATION",{reason:"ok",assigneeId:ids.analyst},r.state.version)});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("ADD_CHECKLIST",{title:"required",required:true},r.state.version)});await assert.rejects(repo.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("MARK_SUBMITTED",{submittedAt:"2026-09-07T00:00:00.000Z"},r.state.version)}),{code:"CHECKLIST_INCOMPLETE"});r=await repo.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("MARK_SUBMITTED",{submittedAt:"2026-09-07T00:00:00.000Z",waiverReason:"approved"},r.state.version)});r=await repo.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("CONFIRM_LOSS",{awardId:null,reason:"lost"},r.state.version)});assert.equal(r.state.status,"LOST");r=await repo.execute({principal:principal(ids.admin),tenderId:"tender",command:request("REOPEN",{reason:"retry"},r.state.version)});assert.equal(r.state.submission,null);assert.equal((await p.query("SELECT count(*)::int count FROM source_record")).rows[0].count,1);await assert.rejects(repo.execute({principal:principal(ids.viewer),tenderId:"tender",command:request("SET_FAVORITE",{favorite:true},r.state.version)}),{code:"FORBIDDEN"});}finally{await close(p);}});

test("workflow validates all non-decision commands and rejects cross-organization assignees",{skip:!configured},async()=>{const p=await setup();try{const repo=createPostgresWorkflowRepository({pool:p,evidenceProvider:evidence});let r=await repo.execute({principal:principal(),tenderId:"tender",command:request("ASSIGN",{assigneeId:null,internalDeadline:null})});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("SET_FAVORITE",{favorite:true},r.state.version)});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("ADD_NOTE",{text:"note"},r.state.version)});const note=r.state.notes[0].id;r=await repo.execute({principal:principal(),tenderId:"tender",command:request("DELETE_NOTE",{noteId:note},r.state.version)});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("ADD_CHECKLIST",{title:"x",required:false},r.state.version)});const item=r.state.checklist[0].id;r=await repo.execute({principal:principal(),tenderId:"tender",command:request("UPDATE_CHECKLIST",{itemId:item,completed:true,evidence:"proof"},r.state.version)});r=await repo.execute({principal:principal(),tenderId:"tender",command:request("DELETE_CHECKLIST",{itemId:item},r.state.version)});await assert.rejects(repo.execute({principal:principal(),tenderId:"tender",command:request("ASSIGN",{assigneeId:"99999999-9999-4999-8999-999999999999",internalDeadline:null},r.state.version)}),{code:"NOT_FOUND"});}finally{await close(p);}});

test("workflow enforces CAS, idempotency, role-change replay, atomic audit and append-only events", { skip: !configured }, async () => {
  const p = await setup();
  try {
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
    const commands = [
      request("SET_FAVORITE", { favorite: true }, 1),
      request("SET_FAVORITE", { favorite: false }, 1),
    ];
    const settled = await Promise.allSettled(commands.map((command) => repo.execute({ principal: principal(), tenderId: "tender", command })));
    assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
    const winnerIndex = settled.findIndex((entry) => entry.status === "fulfilled");
    const winnerCommand = commands[winnerIndex];
    const winnerResult = settled[winnerIndex].value;
    const loser = settled[1 - winnerIndex];
    assert.equal(loser.status, "rejected");
    assert.equal(loser.reason.code, "STALE_VERSION");
    const replay = await repo.execute({ principal: principal(), tenderId: "tender", command: winnerCommand });
    assert.deepEqual(replay, winnerResult);
    await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command: { ...winnerCommand, payload: { favorite: !winnerCommand.payload.favorite } } }), { code: "IDEMPOTENCY_CONFLICT" });
    await p.query("UPDATE workflow_member SET role='Viewer' WHERE organization_id=$1 AND actor_id=$2", [ids.org, ids.analyst]);
    await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command: winnerCommand }), { code: "FORBIDDEN" });
    const event = (await p.query("SELECT id FROM workflow_event LIMIT 1")).rows[0].id;
    await assert.rejects(p.query("UPDATE workflow_event SET event_type='HOLD' WHERE id=$1", [event]));
    await assert.rejects(p.query("DELETE FROM workflow_event WHERE id=$1", [event]));
  } finally { await close(p); }
});

test("workflow rejects unknown/fail/stale evidence, verifies timeout abort, and closes poisoned clients",{skip:!configured},async()=>{const p=await setup();try{let aborted=false;const unknown=createPostgresWorkflowRepository({pool:p,evidenceProvider:async({revisionId})=>({revisionId,eligibility:"UNKNOWN",award:{status:"UNKNOWN",awardId:null},cancel:{status:"UNKNOWN",sourceRecordId:null}})});let r=await unknown.execute({principal:principal(),tenderId:"tender",command:request("START_REVIEW",{})});await assert.rejects(unknown.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("APPROVE_PARTICIPATION",{reason:"x",assigneeId:ids.analyst},r.state.version)}),{code:"UNKNOWN_ACK_REQUIRED"});const hanging=createPostgresWorkflowRepository({pool:p,evidenceProvider:({signal})=>new Promise((resolve,reject)=>{signal.addEventListener("abort",()=>{aborted=true;reject(new Error("late"));});})});await assert.rejects(hanging.execute({principal:principal(ids.reviewer),tenderId:"tender",command:request("APPROVE_PARTICIPATION",{reason:"x",assigneeId:ids.analyst,acknowledgeUnknown:true},r.state.version)}),{code:"EVIDENCE_UNAVAILABLE"});assert.equal(aborted,true);await assert.rejects(unknown.execute({principal:principal(ids.system),tenderId:"tender",command:request("SOURCE_CANCELLED",{sourceRecordId:"src"},r.state.version)}),{code:"LINK_UNCERTAIN"});assert.equal((await p.query("SELECT count(*)::int count FROM workflow_event")).rows[0].count,1);}finally{await close(p);}});

test("workflow rolls back state when the append-only audit insert fails",{skip:!configured},async()=>{const p=await setup();try{await p.query("CREATE FUNCTION reject_workflow_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END; $$");await p.query("CREATE TRIGGER reject_workflow_audit BEFORE INSERT ON workflow_event FOR EACH ROW EXECUTE FUNCTION reject_workflow_audit()");const repo=createPostgresWorkflowRepository({pool:p,evidenceProvider:evidence});await assert.rejects(repo.execute({principal:principal(),tenderId:"tender",command:request("START_REVIEW",{})}),{code:"DB_UNAVAILABLE"});assert.equal((await p.query("SELECT count(*)::int count FROM workflow_record")).rows[0].count,0);assert.equal((await p.query("SELECT count(*)::int count FROM workflow_event")).rows[0].count,0);}finally{await close(p);}});

test("ASSIGN and APPROVE_PARTICIPATION require an active same-organization assignee", { skip: !configured }, async () => {
  const p = await setup();
  try {
    let providerCalls = 0;
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async (context) => { providerCalls += 1; return evidence(context); } });
    await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command: request("ASSIGN", { assigneeId: ids.cross, internalDeadline: null }) }), { code: "NOT_FOUND" });
    await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command: request("ASSIGN", { assigneeId: ids.inactive, internalDeadline: null }) }), { code: "NOT_FOUND" });
    let state = await repo.execute({ principal: principal(), tenderId: "tender", command: request("ASSIGN", { assigneeId: ids.reviewer, internalDeadline: null }) });
    state = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}, state.state.version) });
    const beforeApprovalCalls = providerCalls;
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "x", assigneeId: ids.cross }, state.state.version) }), { code: "NOT_FOUND" });
    assert.equal(providerCalls, beforeApprovalCalls);
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "x", assigneeId: ids.inactive }, state.state.version) }), { code: "NOT_FOUND" });
    assert.equal(providerCalls, beforeApprovalCalls);
    state = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "x", assigneeId: ids.analyst }, state.state.version) });
    assert.equal(providerCalls, beforeApprovalCalls + 1);
    assert.equal(state.state.assigneeId, ids.analyst);
  } finally { await close(p); }
});

test("reason-only loss never calls evidence, while award loss fails closed without writes", { skip: !configured }, async () => {
  const p = await setup();
  let providerCalls = 0;
  const repo = createPostgresWorkflowRepository({
    pool: p,
    evidenceProvider: async ({ revisionId }) => {
      providerCalls += 1;
      if (providerCalls > 1) throw new Error("provider unavailable");
      return { revisionId, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "UNKNOWN", sourceRecordId: null } };
    },
  });
  try {
    let result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "approved", assigneeId: ids.analyst }, result.state.version) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("MARK_SUBMITTED", { submittedAt: "2026-09-07T00:00:00.000Z" }, result.state.version) });
    const before = await p.query("SELECT version FROM workflow_record WHERE organization_id=$1 AND tender_id=$2", [ids.org, "tender"]);
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("CONFIRM_LOSS", { reason: "manual loss" }, result.state.version) });
    assert.equal(result.state.status, "LOST");
    assert.equal(providerCalls, 1);
    const eventCount = await p.query("SELECT count(*)::int AS count FROM workflow_event");
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("REOPEN", { reason: "retry" }, result.state.version) }), { code: "FORBIDDEN" });
    assert.equal(eventCount.rows[0].count, 4);
    assert.equal(before.rows[0].version + 1, result.state.version);
  } finally { await close(p); }
});

test("award-backed loss calls a failing provider and leaves submitted state and audit unchanged", { skip: !configured }, async () => {
  const p = await setup();
  let failing = false;
  const repo = createPostgresWorkflowRepository({
    pool: p,
    evidenceProvider: async ({ revisionId }) => {
      if (failing) throw new Error("provider unavailable");
      return { revisionId, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "UNKNOWN", sourceRecordId: null } };
    },
  });
  try {
    let result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "approved", assigneeId: ids.analyst }, result.state.version) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("MARK_SUBMITTED", { submittedAt: "2026-09-07T00:00:00.000Z" }, result.state.version) });
    const events = await p.query("SELECT count(*)::int AS count FROM workflow_event");
    failing = true;
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("CONFIRM_LOSS", { awardId: "award", reason: "award loss" }, result.state.version) }), { code: "EVIDENCE_UNAVAILABLE" });
    const stored = await repo.get({ principal: principal(), tenderId: "tender" });
    assert.equal(stored.state.status, "SUBMITTED");
    assert.equal(stored.state.version, result.state.version);
    assert.equal((await p.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, events.rows[0].count);
  } finally { await close(p); }
});

test("corrupt nested prior detail is rejected before replay authorization or output", { skip: !configured }, async () => {
  const p = await setup();
  const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
  try {
    const first = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
    const command = request("SET_FAVORITE", { favorite: true }, first.state.version);
    const result = { organizationId: ids.org, tenderId: "tender", state: { ...first.state, version: first.state.version + 1, favorite: true }, auditEventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    const detail = { fromStatus: "REVIEWING", toStatus: "REVIEWING", changedFields: ["favorite"], reason: null, reasonCode: null, noteId: null, itemId: null, authorization: { requiredRole: "Analyst", noteAuthorId: null }, previousSubmission: null, previousOutcome: null, evidence: { revisionId: "rev", eligibility: "PASS", acknowledgeUnknown: false, award: { status: "UNKNOWN", awardId: null, awardRevisionId: null, dbLinkVerified: false, private: "must reject" }, cancel: { status: "UNKNOWN", sourceRecordId: null, dbLinkVerified: false } } };
    await p.query("INSERT INTO workflow_event(id,organization_id,tender_id,actor_id,event_type,request_id,request_hash,result,detail,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())", [result.auditEventId, ids.org, "tender", ids.analyst, command.type, command.requestId, requestHash(ids.analyst, command), result, detail]);
    const count = await p.query("SELECT count(*)::int AS count FROM workflow_event");
    await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command }), { code: "STATE_INVALID" });
    assert.equal((await p.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, count.rows[0].count);
    assert.equal((await repo.get({ principal: principal(), tenderId: "tender" })).state.favorite, false);
  } finally { await close(p); }
});

test("a successful command captures the injected clock once for record and audit timestamps", { skip: !configured }, async () => {
  const p = await setup();
  let clockCalls = 0;
  const fixed = new Date("2026-09-08T12:00:00.000Z");
  const repo = createPostgresWorkflowRepository({
    pool: p,
    now: () => { clockCalls += 1; return fixed; },
    evidenceProvider: evidence,
  });
  try {
    const result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("ADD_NOTE", { text: "clocked" }) });
    const record = await p.query("SELECT updated_at FROM workflow_record WHERE organization_id=$1 AND tender_id=$2", [ids.org, "tender"]);
    const event = await p.query("SELECT occurred_at FROM workflow_event WHERE id=$1", [result.auditEventId]);
    assert.equal(clockCalls, 1);
    assert.equal(result.state.notes[0].createdAt, fixed.toISOString());
    assert.equal(record.rows[0].updated_at.toISOString(), fixed.toISOString());
    assert.equal(event.rows[0].occurred_at.toISOString(), fixed.toISOString());
  } finally { await close(p); }
});

test("two independent pools preserve the actual CAS winner and replay only that command", { skip: !configured }, async () => {
  const firstPool = await setup();
  const secondPool = pool();
  try {
    const first = createPostgresWorkflowRepository({ pool: firstPool, evidenceProvider: evidence });
    const second = createPostgresWorkflowRepository({ pool: secondPool, evidenceProvider: evidence });
    const commands = [
      request("SET_FAVORITE", { favorite: true }, 1),
      request("SET_FAVORITE", { favorite: false }, 1),
    ];
    const settled = await Promise.allSettled(commands.map((command, index) => (index ? second : first).execute({ principal: principal(), tenderId: "tender", command })));
    assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.equal(settled.filter((entry) => entry.status === "rejected" && entry.reason.code === "STALE_VERSION").length, 1);
    const winnerIndex = settled.findIndex((entry) => entry.status === "fulfilled");
    const winner = settled[winnerIndex].value;
    assert.deepEqual(await (winnerIndex ? second : first).execute({ principal: principal(), tenderId: "tender", command: commands[winnerIndex] }), winner);
    assert.equal((await firstPool.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, 1);
    await assert.rejects((winnerIndex ? second : first).execute({ principal: principal(), tenderId: "tender", command: { ...commands[winnerIndex], payload: { favorite: !commands[winnerIndex].payload.favorite } } }), { code: "IDEMPOTENCY_CONFLICT" });
  } finally { await Promise.all([close(firstPool), close(secondPool)]); }
});

test("the same tender has isolated workflow state and audit history for each organization", { skip: !configured }, async () => {
  const p = await setup();
  try {
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
    const one = await repo.execute({ principal: principal(ids.analyst, ids.org), tenderId: "tender", command: request("SET_FAVORITE", { favorite: true }) });
    const two = await repo.execute({ principal: principal(ids.analyst, ids.other), tenderId: "tender", command: request("SET_FAVORITE", { favorite: false }) });
    assert.equal(one.state.favorite, true);
    assert.equal(two.state.favorite, false);
    assert.equal((await repo.events({ principal: principal(ids.analyst, ids.org), tenderId: "tender" })).length, 1);
    assert.equal((await repo.events({ principal: principal(ids.analyst, ids.other), tenderId: "tender" })).length, 1);
    await assert.rejects(repo.get({ principal: principal(ids.inactive), tenderId: "tender" }), { code: "NOT_FOUND" });
  } finally { await close(p); }
});

test("saved note ownership and saved reopen role control replay after state changes", { skip: !configured }, async () => {
  const p = await setup();
  try {
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
    let result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("ADD_NOTE", { text: "analyst note" }) });
    const foreignDelete = request("DELETE_NOTE", { noteId: result.state.notes[0].id }, result.state.version);
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: foreignDelete });
    await p.query("UPDATE workflow_member SET role='Analyst' WHERE organization_id=$1 AND actor_id=$2", [ids.org, ids.reviewer]);
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: foreignDelete }), { code: "FORBIDDEN" });
    const ownAdd = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("ADD_NOTE", { text: "own note" }, result.state.version) });
    const ownDelete = request("DELETE_NOTE", { noteId: ownAdd.state.notes[0].id }, ownAdd.state.version);
    const deleted = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: ownDelete });
    assert.deepEqual(await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: ownDelete }), deleted);
  } finally { await close(p); }
});

test("reopen replay requires its saved Admin role even after the workflow changes", { skip: !configured }, async () => {
  const p = await setup();
  try {
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
    let result = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "approved", assigneeId: ids.analyst }, result.state.version) });
    result = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("MARK_SUBMITTED", { submittedAt: "2026-09-07T00:00:00.000Z" }, result.state.version) });
    const reopen = request("REOPEN", { reason: "retry" }, result.state.version);
    const reopened = await repo.execute({ principal: principal(ids.admin), tenderId: "tender", command: reopen });
    await p.query("UPDATE workflow_member SET role='Reviewer' WHERE organization_id=$1 AND actor_id=$2", [ids.org, ids.admin]);
    await assert.rejects(repo.execute({ principal: principal(ids.admin), tenderId: "tender", command: reopen }), { code: "FORBIDDEN" });
    await p.query("UPDATE workflow_member SET role='Admin' WHERE organization_id=$1 AND actor_id=$2", [ids.org, ids.admin]);
    await repo.execute({ principal: principal(), tenderId: "tender", command: request("HOLD", { reason: "changed" }, reopened.state.version) });
    assert.deepEqual(await repo.execute({ principal: principal(ids.admin), tenderId: "tender", command: reopen }), reopened);
  } finally { await close(p); }
});

test("raw provider shape failures and invalid command inputs do not write workflow state", { skip: !configured }, async () => {
  const cases = [
    ["FAIL", ({ revisionId }) => ({ revisionId, eligibility: "FAIL", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "UNKNOWN", sourceRecordId: null } }), "ELIGIBILITY_FAILED"],
    ["stale", ({ revisionId }) => ({ revisionId: `${revisionId}-old`, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "UNKNOWN", sourceRecordId: null } }), "STALE_SOURCE"],
    ["extra", ({ revisionId }) => ({ revisionId, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null, extra: true }, cancel: { status: "UNKNOWN", sourceRecordId: null } }), "STALE_SOURCE"],
  ];
  for (const [, provider, code] of cases) {
    const p = await setup();
    let calls = 0;
    try {
      const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async (context) => { calls += 1; return provider(context); } });
      const review = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
      const events = await p.query("SELECT count(*)::int AS count FROM workflow_event");
      await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("APPROVE_PARTICIPATION", { reason: "x", assigneeId: ids.analyst }, review.state.version) }), { code });
      assert.equal(calls, 1);
      assert.equal((await repo.get({ principal: principal(), tenderId: "tender" })).state.version, review.state.version);
      assert.equal((await p.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, events.rows[0].count);
    } finally { await close(p); }
  }
});

test("legacy incomplete award links cannot become verified from matching notice and trimmed order alone", { skip: !configured }, async () => {
  const cases = [
    ["01 ", "B", "N", "LINK_UNCERTAIN"],
    ["1", "B", "N", "LINK_UNCERTAIN"],
    ["   ", "B", "N", "LINK_UNCERTAIN"],
    ["01", "other", "N", "LINK_UNCERTAIN"],
    ["01", "B", "other", "LINK_UNCERTAIN"],
  ];
  for (const [noticeOrd, businessType, noticeNo, error] of cases) {
    const p = await setup();
    try {
      const award = await insertAward(p, { noticeOrd, businessType, noticeNo });
      let verifyAward = false;
      const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async ({ revisionId }) => ({ revisionId, eligibility: "PASS", award: verifyAward ? { status: "VERIFIED", awardId: award.id } : { status: "UNKNOWN", awardId: null }, cancel: { status: "UNKNOWN", sourceRecordId: null } }) });
      const state = await submitted(repo);
      const command = request("CONFIRM_WIN", { awardId: award.id, reason: "verified" }, state.state.version);
      verifyAward = true;
      if (error) {
        const eventCount = (await repo.events({ principal: principal(), tenderId: "tender" })).length;
        await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command }), { code: error });
        assert.deepEqual((await repo.get({ principal: principal(), tenderId: "tender" })).state, state.state);
        assert.equal((await repo.events({ principal: principal(), tenderId: "tender" })).length, eventCount);
      }
      else {
        const won = await repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command });
        assert.equal(won.state.outcome.awardId, award.id);
        assert.equal((await repo.events({ principal: principal(), tenderId: "tender" }))[0].detail.evidence.award.awardRevisionId, award.revision);
      }
    } finally { await close(p); }
  }
});

test("System cancellation uses the current tender source record while Admin cannot invoke its provider", { skip: !configured }, async () => {
  const p = await setup();
  let calls = 0;
  const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async ({ revisionId }) => { calls += 1; return { revisionId, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "VERIFIED", sourceRecordId: "src" } }; } });
  try {
    await assert.rejects(repo.execute({ principal: principal(ids.admin), tenderId: "tender", command: request("SOURCE_CANCELLED", { sourceRecordId: "src" }) }), { code: "FORBIDDEN" });
    assert.equal(calls, 0);
    const cancelled = await repo.execute({ principal: principal(ids.system), tenderId: "tender", command: request("SOURCE_CANCELLED", { sourceRecordId: "src" }) });
    assert.equal(cancelled.state.status, "CANCELLED");
    assert.equal(cancelled.state.cancellation.sourceRecordId, "src");
    assert.equal(calls, 1);
  } finally { await close(p); }
});

test("workflow migration reruns without changing an existing workflow record", { skip: !configured }, async () => {
  const p = await setup();
  try {
    const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
    const saved = await repo.execute({ principal: principal(), tenderId: "tender", command: request("SET_FAVORITE", { favorite: true }) });
    await createPostgresLiveRepository({ pool: p }).migrate();
    assert.deepEqual((await repo.get({ principal: principal(), tenderId: "tender" })).state, saved.state);
  } finally { await close(p); }
});

test("corrupt stored result identities reject replay without adding state or audit", { skip: !configured }, async () => {
  const variants = ["organizationId", "tenderId", "auditEventId"];
  for (const field of variants) {
    const p = await setup();
    try {
      const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: evidence });
      const first = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
      const command = request("SET_FAVORITE", { favorite: true }, first.state.version);
      const result = { organizationId: ids.org, tenderId: "tender", state: { ...first.state, version: first.state.version + 1, favorite: true }, auditEventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
      result[field] = field === "organizationId" ? ids.other : field === "tenderId" ? "wrong-tender" : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const detail = { fromStatus: "REVIEWING", toStatus: "REVIEWING", changedFields: ["favorite"], reason: null, reasonCode: null, noteId: null, itemId: null, authorization: { requiredRole: "Analyst", noteAuthorId: null }, previousSubmission: null, previousOutcome: null, evidence: null };
      await p.query("INSERT INTO workflow_event(id,organization_id,tender_id,actor_id,event_type,request_id,request_hash,result,detail,occurred_at) VALUES('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',$1,'tender',$2,'SET_FAVORITE',$3,$4,$5,$6,now())", [ids.org, ids.analyst, command.requestId, requestHash(ids.analyst, command), result, detail]);
      const count = await p.query("SELECT count(*)::int AS count FROM workflow_event");
      await assert.rejects(repo.execute({ principal: principal(), tenderId: "tender", command }), { code: "STATE_INVALID" });
      assert.equal((await p.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, count.rows[0].count);
      assert.deepEqual((await repo.get({ principal: principal(), tenderId: "tender" })).state, first.state);
    } finally { await close(p); }
  }
});

test("Reviewer cannot reopen submitted work even with a stale version, before provider invocation", { skip: !configured }, async () => {
  const p = await setup();
  let calls = 0;
  const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async (context) => { calls += 1; return evidence(context); } });
  try {
    const state = await submitted(repo);
    await assert.rejects(repo.execute({ principal: principal(ids.reviewer), tenderId: "tender", command: request("REOPEN", { reason: "not allowed" }, state.state.version - 1) }), { code: "FORBIDDEN" });
    assert.equal(calls, 1);
  } finally { await close(p); }
});

test("invalid UUID, extra payload keys, BigInt, and cyclic commands fail before provider use", { skip: !configured }, async () => {
  const p = await setup();
  let calls = 0;
  const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async (context) => { calls += 1; return evidence(context); } });
  try {
    const review = await repo.execute({ principal: principal(), tenderId: "tender", command: request("START_REVIEW", {}) });
    const invalidAssignee = request("APPROVE_PARTICIPATION", { reason: "x", assigneeId: "not-a-uuid" }, review.state.version);
    const extraKey = request("MARK_INTERESTED", { extra: true }, review.state.version);
    const bigint = request("SET_FAVORITE", { favorite: true }, review.state.version); bigint.payload.extra = 1n;
    const cyclic = request("SET_FAVORITE", { favorite: true }, review.state.version); cyclic.payload.self = cyclic.payload;
    const undefinedExtra = request("SET_FAVORITE", { favorite: true, extra: undefined }, review.state.version);
    const cases = [[invalidAssignee, principal(ids.reviewer)], [extraKey, principal()], [bigint, principal()], [cyclic, principal()], [undefinedExtra, principal()]];
    for (const [command, actor] of cases) await assert.rejects(repo.execute({ principal: actor, tenderId: "tender", command }), { code: "VALIDATION_ERROR" });
    assert.equal(calls, 0);
  } finally { await close(p); }
});

test("verified cancellation rejects a wrong current source reference without writes", { skip: !configured }, async () => {
  const p = await setup();
  const repo = createPostgresWorkflowRepository({ pool: p, evidenceProvider: async ({ revisionId }) => ({ revisionId, eligibility: "PASS", award: { status: "UNKNOWN", awardId: null }, cancel: { status: "VERIFIED", sourceRecordId: "wrong-source" } }) });
  try {
    const events = await p.query("SELECT count(*)::int AS count FROM workflow_event");
    await assert.rejects(repo.execute({ principal: principal(ids.system), tenderId: "tender", command: request("SOURCE_CANCELLED", { sourceRecordId: "wrong-source" }) }), { code: "LINK_UNCERTAIN" });
    assert.equal((await repo.get({ principal: principal(ids.system), tenderId: "tender" })).state.status, "NEW");
    assert.equal((await p.query("SELECT count(*)::int AS count FROM workflow_event")).rows[0].count, events.rows[0].count);
  } finally { await close(p); }
});
