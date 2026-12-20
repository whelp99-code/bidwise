const STATUSES = new Set(["NEW", "REVIEWING", "INTERESTED", "HOLD", "PARTICIPATING", "EXCLUDED", "SUBMITTED", "WON", "LOST", "CANCELLED"]);
const ROLES = ["Viewer", "Analyst", "Reviewer", "Admin", "System"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TYPES = ["START_REVIEW","MARK_INTERESTED","HOLD","EXCLUDE","APPROVE_PARTICIPATION","MARK_SUBMITTED","CONFIRM_WIN","CONFIRM_LOSS","SOURCE_CANCELLED","REOPEN","ASSIGN","SET_FAVORITE","ADD_NOTE","DELETE_NOTE","ADD_CHECKLIST","UPDATE_CHECKLIST","DELETE_CHECKLIST"];

export class WorkflowError extends Error { constructor(code) { super(code); this.code = code; this.status = ({ VALIDATION_ERROR: 400, NOT_FOUND: 404, FORBIDDEN: 403, STATE_INVALID: 503, DB_UNAVAILABLE: 503, INVITATIONS_NOT_CONFIGURED: 503, EVIDENCE_UNAVAILABLE: 503 })[code] ?? 409; } }
const fail = (code) => { throw new WorkflowError(code); };
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const uuid = (v) => typeof v === "string" && UUID.test(v);
const iso = (v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const clone = (v) => structuredClone(v);
function text(v, max, code = "VALIDATION_ERROR") { if (typeof v !== "string") fail(code); const out = v.trim(); if (!out || out.length > max) fail(code); return out; }
function optionalText(v, max, code = "VALIDATION_ERROR") { return v === null ? null : text(v, max, code); }
function allowed(s, type) {
  const open = ["NEW", "REVIEWING", "INTERESTED", "HOLD", "PARTICIPATING"];
  if (["SET_FAVORITE", "ADD_NOTE", "DELETE_NOTE"].includes(type)) return true;
  if (type === "ASSIGN") return !["EXCLUDED", "WON", "LOST", "CANCELLED"].includes(s.status);
  if (["ADD_CHECKLIST", "UPDATE_CHECKLIST", "DELETE_CHECKLIST"].includes(type)) return open.includes(s.status);
  if (type === "START_REVIEW") return s.status === "NEW";
  if (type === "MARK_INTERESTED") return ["NEW", "REVIEWING"].includes(s.status);
  if (type === "HOLD") return ["NEW", "REVIEWING", "INTERESTED"].includes(s.status);
  if (type === "EXCLUDE") return ["NEW", "REVIEWING", "INTERESTED", "HOLD"].includes(s.status);
  if (type === "APPROVE_PARTICIPATION") return ["REVIEWING", "INTERESTED", "HOLD"].includes(s.status);
  if (type === "MARK_SUBMITTED") return s.status === "PARTICIPATING";
  if (["CONFIRM_WIN", "CONFIRM_LOSS"].includes(type)) return s.status === "SUBMITTED";
  if (type === "SOURCE_CANCELLED") return ["NEW", "REVIEWING", "INTERESTED", "HOLD", "PARTICIPATING", "SUBMITTED"].includes(s.status);
  return type === "REOPEN" && ["EXCLUDED", "HOLD", "SUBMITTED", "WON", "LOST"].includes(s.status);
}
export function requiredWorkflowRole(type, fromStatus = null) {
  if (!TYPES.includes(type)) fail("VALIDATION_ERROR");
  if (type === "SOURCE_CANCELLED") return "System";
  if (["EXCLUDE","APPROVE_PARTICIPATION","MARK_SUBMITTED","CONFIRM_WIN","CONFIRM_LOSS"].includes(type)) return "Reviewer";
  if (type === "REOPEN") return ["SUBMITTED","WON","LOST"].includes(fromStatus) ? "Admin" : "Reviewer";
  return "Analyst";
}
function roleFor(type, state) { return requiredWorkflowRole(type, state.status); }
function permitted(role, needed) { return role !== "System" && ROLES.indexOf(role) >= ROLES.indexOf(needed); }

export function initialWorkflow() { return { status: "NEW", version: 1, favorite: false, assigneeId: null, internalDeadline: null, reason: null, reasonCode: null, notes: [], checklist: [], submission: null, outcome: null, cancellation: null }; }
export function validateWorkflowState(s) {
  const keys = ["status","version","favorite","assigneeId","internalDeadline","reason","reasonCode","notes","checklist","submission","outcome","cancellation"];
  if (!exact(s, keys) || !STATUSES.has(s.status) || !Number.isInteger(s.version) || s.version < 1 || s.version > 2147483647 || typeof s.favorite !== "boolean" || (s.assigneeId !== null && !uuid(s.assigneeId)) || (s.internalDeadline !== null && !iso(s.internalDeadline)) || (s.reason !== null && (s.reason !== text(s.reason, 2000, "STATE_INVALID"))) || (s.reasonCode !== null && (s.reasonCode !== text(s.reasonCode, 64, "STATE_INVALID"))) || !Array.isArray(s.notes) || s.notes.length > 1000 || !Array.isArray(s.checklist) || s.checklist.length > 100) fail("STATE_INVALID");
  const notes = new Set(), items = new Set();
  for (const n of s.notes) { if (!exact(n,["id","text","actorId","createdAt"]) || !uuid(n.id) || n.text !== text(n.text,2000,"STATE_INVALID") || !uuid(n.actorId) || !iso(n.createdAt) || notes.has(n.id)) fail("STATE_INVALID"); notes.add(n.id); }
  for (const i of s.checklist) { if (!exact(i,["id","title","required","completed","evidence"]) || !uuid(i.id) || i.title !== text(i.title,200,"STATE_INVALID") || typeof i.required !== "boolean" || typeof i.completed !== "boolean" || (i.evidence !== null && i.evidence !== text(i.evidence,2000,"STATE_INVALID")) || (i.completed && i.evidence === null) || items.has(i.id)) fail("STATE_INVALID"); items.add(i.id); }
  if (s.submission !== null && (!exact(s.submission,["submittedAt","confirmerId","waiverReason"]) || !iso(s.submission.submittedAt) || !uuid(s.submission.confirmerId) || (s.submission.waiverReason !== null && s.submission.waiverReason !== text(s.submission.waiverReason,2000,"STATE_INVALID")))) fail("STATE_INVALID");
  if (s.outcome !== null && (!exact(s.outcome,["kind","awardId","reason"]) || !["WON","LOST"].includes(s.outcome.kind) || (s.outcome.awardId !== null && s.outcome.awardId !== text(s.outcome.awardId,200,"STATE_INVALID")) || s.outcome.reason !== text(s.outcome.reason,2000,"STATE_INVALID"))) fail("STATE_INVALID");
  if (s.cancellation !== null && (!exact(s.cancellation,["sourceRecordId","revisionId"]) || s.cancellation.sourceRecordId !== text(s.cancellation.sourceRecordId,200,"STATE_INVALID") || s.cancellation.revisionId !== text(s.cancellation.revisionId,200,"STATE_INVALID"))) fail("STATE_INVALID");
  return s;
}
export function workflowActions(state, role) { validateWorkflowState(clone(state)); if (!ROLES.includes(role)) return []; return TYPES.filter((type) => allowed(state,type) && (type === "SOURCE_CANCELLED" ? role === "System" : role !== "System" && permitted(role, roleFor(type,state)))); }
export function validateWorkflowCommandForExecution({ state, command, actor, now }) {
  validateWorkflowState(clone(state));
  if (!exact(command,["type","payload","expectedVersion","requestId"]) || !TYPES.includes(command.type) || !object(command.payload) || !Number.isInteger(command.expectedVersion) || command.expectedVersion < 1 || command.expectedVersion > 2147483646 || !uuid(command.requestId) || !exact(actor,["id","role"]) || !uuid(actor.id) || !ROLES.includes(actor.role) || !iso(now)) fail("VALIDATION_ERROR");
  const requiredRole = requiredWorkflowRole(command.type,state.status);
  if (command.type === "SOURCE_CANCELLED" ? actor.role !== "System" : !permitted(actor.role,requiredRole)) fail("FORBIDDEN");
  if (!allowed(state,command.type)) fail("INVALID_TRANSITION");
  if (command.type === "REOPEN" && state.cancellation !== null) fail("STATE_INVALID");
  const p = command.payload;
  if (["START_REVIEW","MARK_INTERESTED"].includes(command.type)) { if (!exact(p,[])) fail("VALIDATION_ERROR"); }
  else if (command.type === "HOLD" || command.type === "REOPEN") { if (!exact(p,["reason"])) fail("VALIDATION_ERROR"); text(p.reason,2000); }
  else if (command.type === "EXCLUDE") { if (!exact(p,["reasonCode","reason"])) fail("VALIDATION_ERROR"); text(p.reasonCode,64); text(p.reason,2000); }
  else if (command.type === "APPROVE_PARTICIPATION") { const keys=Object.hasOwn(p,"acknowledgeUnknown")?["reason","assigneeId","acknowledgeUnknown"]:["reason","assigneeId"]; if(!exact(p,keys)||!uuid(p.assigneeId)||(Object.hasOwn(p,"acknowledgeUnknown")&&typeof p.acknowledgeUnknown!=="boolean"))fail("VALIDATION_ERROR"); text(p.reason,2000); }
  else if (command.type === "MARK_SUBMITTED") { const keys=Object.hasOwn(p,"waiverReason")?["submittedAt","waiverReason"]:["submittedAt"]; if(!exact(p,keys)||!iso(p.submittedAt)||p.submittedAt>now)fail("VALIDATION_ERROR"); const waiver=Object.hasOwn(p,"waiverReason")?text(p.waiverReason,2000):null; if(state.checklist.some(i=>i.required&&!i.completed)&&waiver===null)fail("CHECKLIST_INCOMPLETE"); }
  else if (command.type === "CONFIRM_WIN" || command.type === "CONFIRM_LOSS") { const keys=command.type==="CONFIRM_LOSS"?(Object.hasOwn(p,"awardId")?["awardId","reason"]:["reason"]):["awardId","reason"]; if(!exact(p,keys)||!Object.hasOwn(p,"reason")||(Object.hasOwn(p,"awardId")&&p.awardId!==null&&typeof p.awardId!=="string"))fail("VALIDATION_ERROR"); if(command.type==="CONFIRM_WIN"&&p.awardId===null)fail("VALIDATION_ERROR"); if(p.awardId!==undefined&&p.awardId!==null)text(p.awardId,200); text(p.reason,2000); }
  else if (command.type === "SOURCE_CANCELLED") { if(!exact(p,["sourceRecordId"]))fail("VALIDATION_ERROR"); text(p.sourceRecordId,200); }
  else if (command.type === "ASSIGN") { if(!exact(p,["assigneeId","internalDeadline"])||(p.assigneeId!==null&&!uuid(p.assigneeId))||(p.internalDeadline!==null&&!iso(p.internalDeadline)))fail("VALIDATION_ERROR"); }
  else if (command.type === "SET_FAVORITE") { if(!exact(p,["favorite"])||typeof p.favorite!=="boolean")fail("VALIDATION_ERROR"); }
  else if (command.type === "ADD_NOTE") { if(!exact(p,["text"])||state.notes.length>=1000)fail("VALIDATION_ERROR"); text(p.text,2000); }
  else if (command.type === "DELETE_NOTE") { if(!exact(p,["noteId"])||!uuid(p.noteId))fail("VALIDATION_ERROR"); const note=state.notes.find(n=>n.id===p.noteId); if(!note)fail("NOT_FOUND"); if(note.actorId!==actor.id&&!permitted(actor.role,"Reviewer"))fail("FORBIDDEN"); }
  else if (command.type === "ADD_CHECKLIST") { if(!exact(p,["title","required"])||typeof p.required!=="boolean"||state.checklist.length>=100)fail("VALIDATION_ERROR"); text(p.title,200); }
  else if (command.type === "UPDATE_CHECKLIST") { if(!exact(p,["itemId","completed","evidence"])||!uuid(p.itemId)||typeof p.completed!=="boolean"||(p.evidence!==null&&typeof p.evidence!=="string"))fail("VALIDATION_ERROR"); if(!state.checklist.some(i=>i.id===p.itemId))fail("NOT_FOUND"); if(p.evidence!==null)text(p.evidence,2000); if(p.completed&&p.evidence===null)fail("VALIDATION_ERROR"); }
  else if (command.type === "DELETE_CHECKLIST") { if(!exact(p,["itemId"])||!uuid(p.itemId))fail("VALIDATION_ERROR"); if(!state.checklist.some(i=>i.id===p.itemId))fail("NOT_FOUND"); }
  return undefined;
}
function snapshot(e, acknowledgeUnknown = false) { return { revisionId:e.revisionId, eligibility:e.eligibility, award:{ status:e.award.status, awardId:e.award.awardId, awardRevisionId:e.award.awardRevisionId, dbLinkVerified:e.award.dbLinkVerified }, cancel:{ status:e.cancel.status, sourceRecordId:e.cancel.sourceRecordId, dbLinkVerified:e.cancel.dbLinkVerified }, acknowledgeUnknown }; }
function validEvidence(e) { if (!exact(e,["revisionId","eligibility","award","cancel"]) || typeof e.revisionId !== "string" || !["PASS","FAIL","UNKNOWN"].includes(e.eligibility) || !exact(e.award,["status","awardId","awardRevisionId","dbLinkVerified"]) || !["VERIFIED","UNKNOWN"].includes(e.award.status) || (e.award.awardId !== null && typeof e.award.awardId !== "string") || (e.award.awardRevisionId !== null && typeof e.award.awardRevisionId !== "string") || typeof e.award.dbLinkVerified !== "boolean" || !exact(e.cancel,["status","sourceRecordId","dbLinkVerified"]) || !["VERIFIED","UNKNOWN"].includes(e.cancel.status) || (e.cancel.sourceRecordId !== null && typeof e.cancel.sourceRecordId !== "string") || typeof e.cancel.dbLinkVerified !== "boolean") fail("STALE_SOURCE"); }

export function applyWorkflowCommand({ state, command, actor, evidence, now, generatedId = null }) {
  validateWorkflowCommandForExecution({state,command,actor,now});
  const type = command.type, p = command.payload, requiredRole = roleFor(type,state);
  if (type === "SOURCE_CANCELLED" ? actor.role !== "System" : !permitted(actor.role,requiredRole)) fail("FORBIDDEN");
  if (!allowed(state,type)) fail("INVALID_TRANSITION");
  const next = clone(state), detail = { fromStatus:state.status,toStatus:state.status,changedFields:[],reason:null,reasonCode:null,noteId:null,itemId:null,authorization:{requiredRole,noteAuthorId:null},previousSubmission:null,previousOutcome:null,evidence:null };
  const change = (...f) => detail.changedFields.push(...f), status = (v) => { next.status=v; detail.toStatus=v; change("status"); }, decision=(r,c=null)=>{next.reason=r;next.reasonCode=c;detail.reason=r;detail.reasonCode=c;change("reason","reasonCode");}, evidenceRequired=()=>{validEvidence(evidence);return evidence;};
  if (type === "START_REVIEW" || type === "MARK_INTERESTED") { if (!exact(p,[])) fail("VALIDATION_ERROR"); status(type === "START_REVIEW" ? "REVIEWING" : "INTERESTED"); decision(null); }
  else if (type === "HOLD") { if (!exact(p,["reason"])) fail("VALIDATION_ERROR"); status("HOLD"); decision(text(p.reason,2000)); }
  else if (type === "EXCLUDE") { if (!exact(p,["reasonCode","reason"])) fail("VALIDATION_ERROR"); status("EXCLUDED"); decision(text(p.reason,2000),text(p.reasonCode,64)); }
  else if (type === "APPROVE_PARTICIPATION") { const keys=Object.hasOwn(p,"acknowledgeUnknown")?["reason","assigneeId","acknowledgeUnknown"]:["reason","assigneeId"]; if (!exact(p,keys)||!uuid(p.assigneeId)||(p.acknowledgeUnknown!==undefined&&typeof p.acknowledgeUnknown!=="boolean")) fail("VALIDATION_ERROR"); const e=evidenceRequired(); if(e.eligibility==="FAIL")fail("ELIGIBILITY_FAILED");if(e.eligibility==="UNKNOWN"&&p.acknowledgeUnknown!==true)fail("UNKNOWN_ACK_REQUIRED");status("PARTICIPATING");next.assigneeId=p.assigneeId;change("assigneeId");decision(text(p.reason,2000));detail.evidence=snapshot(e,p.acknowledgeUnknown===true); }
  else if (type === "MARK_SUBMITTED") { const keys=Object.hasOwn(p,"waiverReason")?["submittedAt","waiverReason"]:["submittedAt"];if(!exact(p,keys)||!iso(p.submittedAt)||p.submittedAt>now)fail("VALIDATION_ERROR");const waiver=p.waiverReason===undefined?null:text(p.waiverReason,2000);if(next.checklist.some(i=>i.required&&!i.completed)&&waiver===null)fail("CHECKLIST_INCOMPLETE");status("SUBMITTED");next.submission={submittedAt:p.submittedAt,confirmerId:actor.id,waiverReason:waiver};change("submission"); }
  else if (type === "CONFIRM_WIN" || type === "CONFIRM_LOSS") { const lossKeys=Object.hasOwn(p,"awardId")?["awardId","reason"]:["reason"];if(!(type==="CONFIRM_LOSS"?exact(p,lossKeys):exact(p,["awardId","reason"])) || (p.awardId!==undefined&&p.awardId!==null&&typeof p.awardId!=="string"))fail("VALIDATION_ERROR");const awardId=p.awardId??null,reason=text(p.reason,2000);if(type==="CONFIRM_WIN"&&awardId===null)fail("VALIDATION_ERROR");if(awardId!==null){text(awardId,200);const e=evidenceRequired();if(e.award.status!=="VERIFIED"||e.award.awardId!==awardId||!e.award.dbLinkVerified)fail("LINK_UNCERTAIN");detail.evidence=snapshot(e);}status(type === "CONFIRM_WIN" ? "WON" : "LOST");next.outcome={kind:next.status,awardId,reason};change("outcome");decision(reason); }
  else if (type === "SOURCE_CANCELLED") { if(!exact(p,["sourceRecordId"]))fail("VALIDATION_ERROR");const id=text(p.sourceRecordId,200),e=evidenceRequired();if(e.cancel.status!=="VERIFIED"||e.cancel.sourceRecordId!==id||!e.cancel.dbLinkVerified)fail("LINK_UNCERTAIN");status("CANCELLED");next.cancellation={sourceRecordId:id,revisionId:e.revisionId};change("cancellation");detail.evidence=snapshot(e); }
  else if (type === "REOPEN") { if(!exact(p,["reason"]))fail("VALIDATION_ERROR");detail.previousSubmission=clone(next.submission);detail.previousOutcome=clone(next.outcome);status("REVIEWING");next.submission=null;next.outcome=null;change("submission","outcome");decision(text(p.reason,2000)); }
  else if (type === "ASSIGN") { if(!exact(p,["assigneeId","internalDeadline"])||(p.assigneeId!==null&&!uuid(p.assigneeId))||(p.internalDeadline!==null&&!iso(p.internalDeadline)))fail("VALIDATION_ERROR");next.assigneeId=p.assigneeId;next.internalDeadline=p.internalDeadline;change("assigneeId","internalDeadline"); }
  else if (type === "SET_FAVORITE") { if(!exact(p,["favorite"])||typeof p.favorite!=="boolean")fail("VALIDATION_ERROR");next.favorite=p.favorite;change("favorite"); }
  else if (type === "ADD_NOTE") { if(!exact(p,["text"])||!V4.test(generatedId??""))fail("VALIDATION_ERROR");if(next.notes.length>=1000||next.notes.some((note)=>note.id===generatedId))fail("VALIDATION_ERROR");next.notes.push({id:generatedId,text:text(p.text,2000),actorId:actor.id,createdAt:now});detail.noteId=generatedId;change("notes"); }
  else if (type === "DELETE_NOTE") { if(!exact(p,["noteId"])||!uuid(p.noteId))fail("VALIDATION_ERROR");const note=next.notes.find(n=>n.id===p.noteId);if(!note)fail("NOT_FOUND");detail.authorization.noteAuthorId=note.actorId;if(note.actorId!==actor.id&&!permitted(actor.role,"Reviewer"))fail("FORBIDDEN");next.notes=next.notes.filter(n=>n.id!==p.noteId);detail.noteId=p.noteId;change("notes"); }
  else if (type === "ADD_CHECKLIST") { if(!exact(p,["title","required"])||typeof p.required!=="boolean"||!V4.test(generatedId??""))fail("VALIDATION_ERROR");if(next.checklist.length>=100||next.checklist.some((item)=>item.id===generatedId))fail("VALIDATION_ERROR");next.checklist.push({id:generatedId,title:text(p.title,200),required:p.required,completed:false,evidence:null});detail.itemId=generatedId;change("checklist"); }
  else if (type === "UPDATE_CHECKLIST") { if(!exact(p,["itemId","completed","evidence"])||!uuid(p.itemId)||typeof p.completed!=="boolean"||(p.evidence!==null&&typeof p.evidence!=="string"))fail("VALIDATION_ERROR");const item=next.checklist.find(i=>i.id===p.itemId);if(!item)fail("NOT_FOUND");if(p.completed&&p.evidence===null)fail("VALIDATION_ERROR");item.completed=p.completed;item.evidence=optionalText(p.evidence,2000);detail.itemId=p.itemId;change("checklist"); }
  else if (type === "DELETE_CHECKLIST") { if(!exact(p,["itemId"])||!uuid(p.itemId))fail("VALIDATION_ERROR");if(!next.checklist.some(i=>i.id===p.itemId))fail("NOT_FOUND");next.checklist=next.checklist.filter(i=>i.id!==p.itemId);detail.itemId=p.itemId;change("checklist"); }
  return { state:next, detail };
}
