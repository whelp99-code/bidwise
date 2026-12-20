import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { validateWorkspaceList } from '../../public/workspace-dashboard.js';
import { recommendationScoreLabel } from '../../public/score-contract.js';
import {createReviewCues} from '../../public/workspace-review-cues.js';
import { validateWorkspaceDetail } from '../../public/workflow-detail.js';

const root = new URL("../..", import.meta.url);
const workspaceSource = await readFile(new URL("public/workspace.js", root), "utf8");
const sessionSource = await readFile(new URL("public/session.js", root), "utf8");

class Node {
  constructor(id = "", document = null, sinks = null) {
    this.id = id; this.ownerDocument = document; this.sinks = sinks;
    this.children = []; this.listeners = new Map(); this.style = {}; this.attributes = new Map();
    this.dataset = new Proxy({}, { set: (target, key, value) => { target[key] = String(value); return true; } });
    this.hidden = false; this.disabled = false; this.isConnected = true;
    this.classList = { add() {}, remove() {} };
  }
  append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parent = this; }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  after(node) { this.parent?.append(node); }
  before(node) { this.parent?.append(node); }
  remove() { this.isConnected = false; this.parent?.children.splice(this.parent.children.indexOf(this), 1); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); this[name] = String(value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(type, listener, options = {}) { this.listeners.set(type, listener); options.signal?.addEventListener("abort", () => this.listeners.delete(type), { once: true }); }
  async fire(type, event = {}) { return this.listeners.get(type)?.({ preventDefault() {}, ...event }); }
  focus() { if (this.ownerDocument && !this.disabled && !hiddenAncestor(this)) this.ownerDocument.activeElement = this; }
  querySelectorAll() { return descendants(this).filter((node) => node.type === "button" || node.type === "a"); }
  set innerHTML(value) { this.sinks.innerHTML += 1; throw new Error(`innerHTML sink: ${value}`); }
  set outerHTML(value) { this.sinks.outerHTML += 1; throw new Error(`outerHTML sink: ${value}`); }
  insertAdjacentHTML(...args) { this.sinks.insertAdjacentHTML += 1; throw new Error(`insertAdjacentHTML sink: ${args[1]}`); }
}

function hiddenAncestor(node) {
  for (let current = node; current; current = current.parent) if (current.hidden) return true;
  return false;
}
function descendants(node) { return node.children.flatMap((child) => [child, ...descendants(child)]); }
function textOf(nodes) { return nodes.flatMap((node) => [node, ...descendants(node)]).map((node) => node.textContent ?? "").join(" "); }
function response(status, body = {}) { return { ok: status >= 200 && status < 300, status, async json() { return body; } }; }
export const ok = (body) => response(200, body);
export const fail = (status, message = "failure") => response(status, { error: { message } });
export const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
export async function tick() { await Promise.resolve(); await new Promise(setImmediate); }

function dom() {
  const ids = {}, created = [], sinks = { innerHTML: 0, outerHTML: 0, insertAdjacentHTML: 0 };
  const document = {
    body: null, activeElement: null,
    createElement(type) { const node = new Node("", document, sinks); node.type = type; created.push(node); return node; },
    createTextNode(value) { const node = new Node("", document, sinks); node.textContent = String(value); return node; },
  };
  document.body = new Node("body", document, sinks);
  const add = (id) => (ids[id] = new Node(id, document, sinks));
  for (const id of ["workspace-dashboard", "main-content", "tenders", "company-profile", "tableState", "tenderRows", "detailDrawer", "drawerBackdrop", "drawerContent", "tenders-heading", "drawerTitle", "resultCount", "toast", "dataProvenance", "todayText", "sourceTiming", "sourceHealth", "mobileHealth", "refreshButton", "closeDrawer", "resetFilters", "sessionGate"]) add(id);
  const filter = add("filterForm"), favorite = new Node("favorite", document, sinks);
  favorite.name = "favorite"; favorite.value = ""; filter.elements = [favorite]; filter.elements.favorite = favorite;
  const saved = new Node("saved", document, sinks); saved.href = "#saved";
  const shell = new Node("shell", document, sinks); shell.hidden = true;
  document.body.append(shell, ids.sessionGate, ids.drawerBackdrop);
  shell.append(ids["tenders-heading"], ids.tenderRows, ids.detailDrawer, ids.refreshButton, filter, ids.resetFilters);
  ids.detailDrawer.append(ids.closeDrawer, ids.drawerContent);
  document.getElementById = (id) => ids[id];
  document.querySelector = (selector) => selector.startsWith("#") ? ids[selector.slice(1)] ?? null : selector === ".app-shell" ? shell : selector === ".kpi-grid" || selector === ".content-grid" ? new Node(selector, document, sinks) : selector === '[href="#saved"]' ? saved : null;
  document.querySelectorAll = (selector) => selector === '[href="#dashboard"]' || selector === '[href="#memos"]' ? [] : [];
  document.addEventListener = () => {};
  return { ids, created, document, shell, saved, favorite, sinks };
}

function runner(source, context, name) { runInNewContext(source.replace(/^export (?=(?:async )?function )/gm, '') + `\nglobalThis.exported=${name};`, context); return context.exported; }
function storageProbe() {
  const attempts = { get: 0, set: 0, remove: 0, clear: 0, key: 0, propertyGet: 0, propertySet: 0 };
  const names = { getItem: "get", setItem: "set", removeItem: "remove", clear: "clear", key: "key" };
  const storage = new Proxy({}, {
    get(_, key) { const attempt = names[key]; if (attempt) { attempts[attempt] += 1; return () => { throw new Error(`storage ${key}`); }; } attempts.propertyGet += 1; return undefined; },
    set(_, key, value) { attempts.propertySet += 1; throw new Error(`storage property ${String(key)}=${value}`); },
  });
  return { storage, attempts };
}

export function workspaceHarness({ sourceOverride = workspaceSource, lateAfterAbort = false, navigationFactory, workflowModule = {mountWorkflowDetail:()=>({canLeave:()=>true,dispose(){}})}, invitationModule = { mountInvitations: () => ({dispose(){},canLogout:()=>true}) }, companyModule = { mountCompanyProfile: () => ({ canLeave: () => true, dispose() {} }) } } = {}) {
  const surface = dom(), requests = [], probe = storageProbe(); surface.shell.hidden = false;
  const context = {
    AbortController, URL, URLSearchParams, TextDecoder, crypto: crypto.webcrypto, document: surface.document,
    localStorage: probe.storage, sessionStorage: probe.storage, setTimeout, console,
    // Workspace regression isolates the profile component; its actual DOM is browser-tested separately.
    mountCompanyProfile: companyModule.mountCompanyProfile,
    mountUserManagement: () => ({dispose(){},canLeave:()=>true,canLogout:()=>true}),
    mountInvitations: invitationModule.mountInvitations,
    mountSavedFilters: () => {const node=surface.document.createElement('details');node.id='saved-filters';surface.ids['saved-filters']=node;return {dispose(){node.remove();},canLeave:()=>true};},
    filterQuery: values => new URLSearchParams(values),
    mountTenderConditions: () => ({ canLeave: () => true, dispose() {} }),
    mountWorkflowDetail: workflowModule.mountWorkflowDetail,
    mountContractReferences: () => ({ updateTender() {}, dispose() {} }),
    mountContractLink: () => ({ canLeave:()=>true, updateTender() {}, dispose() {} }),
    mountGroundedAnalysis: () => ({ updateTender() {}, dispose() {} }),
    mountGenerativeReview: () => ({ refresh() {},updateTender() {},dispose() {} }),
    mountDocumentReview: () => ({ canLeave:()=>true,updateTender() {},dispose() {} }),
    validateWorkspaceDetail,
    recommendationScoreLabel, createReviewCues, mountRecommendationDetail: () => {},
    createSearchNavigation:navigationFactory??(()=>({read:()=>({query:new URLSearchParams({limit:'50'}),cursor:null}),write(){},dispose(){}})),
    mountWorkspaceDashboard: () => ({ refresh() {}, dispose() {} }), validateWorkspaceList, STATUS_LABELS: {},
    mountWorkspaceFilters: form => ({ read: () => new URLSearchParams({limit:'50',...(form.elements.favorite.value ? {favorite:form.elements.favorite.value}:{})}), markApplied(){}, choose: values => {form.elements.favorite.value=values.favorite??'';}, dispose() {} }),
    fetch(path, options) { const item = deferred(); requests.push({ path, options, ...item }); if (!lateAfterAbort) options.signal?.addEventListener("abort", () => item.reject(new Error("aborted")), { once: true }); return item.promise; },
  };
  const start = runner(sourceOverride.replace(/^import .* from '\.\/[^']+';\n/gm, ''), context, "startWorkspace");
  return { ...surface, requests, storageAttempts: probe.attempts, start, allText() { return textOf([...Object.values(surface.ids), ...surface.created]); }, liveText() { return textOf(Object.values(surface.ids)); }, allNodes() { return [...Object.values(surface.ids), ...surface.created, surface.document.body]; } };
}

export function sessionHarness(workspaceModule) {
  const surface = dom(), requests = [];
  const context = { URL, URLSearchParams, document: surface.document, location: { reload() {} }, console, fetch(path, options) { const item = deferred(); requests.push({ path, options, ...item }); return item.promise; }, workspaceModule: async () => workspaceModule };
  const boot = runner(sessionSource.replace('await import("./workspace.js")', "await globalThis.workspaceModule()"), context, "bootSession");
  return { ...surface, requests, boot, allText() { return textOf([...Object.values(surface.ids), ...surface.created]); }, liveText() { return textOf(Object.values(surface.ids)); } };
}

export function buttonWithId(id) { const node = new Node(); node.dataset.detailId = id; node.closest = () => node; return node; }
export { workspaceSource };
