import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const STATUSES = Object.freeze(["NEW", "REVIEW", "INTERESTED", "HOLD", "PARTICIPATING", "EXCLUDED", "COMPLETED"]);
const TRANSITIONS = Object.freeze({
  NEW: ["REVIEW", "HOLD", "EXCLUDED"], REVIEW: ["INTERESTED", "HOLD", "EXCLUDED"],
  INTERESTED: ["REVIEW", "HOLD", "PARTICIPATING", "EXCLUDED"], HOLD: ["REVIEW", "INTERESTED", "EXCLUDED"],
  PARTICIPATING: ["COMPLETED", "HOLD"], EXCLUDED: ["REVIEW"], COMPLETED: ["REVIEW"],
});
export const allowedTransitions = (status) => clone(TRANSITIONS[status] ?? []);

export class StoreError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clone = (value) => structuredClone(value);
const iso = (now) => new Date(typeof now === "function" ? now() : now).toISOString();

export class WorkflowStore {
  constructor({ fixturePath, statePath, tenders, now = () => new Date(), dataMode = "SYNTHETIC", companyProfile = {}, provenance = {} }) {
    if (!["SYNTHETIC", "LIVE"].includes(dataMode)) throw new StoreError("Invalid data mode.", 500);
    this.fixturePath = fixturePath;
    this.statePath = statePath;
    this.now = now;
    this.tenders = tenders ?? [];
    this.dataMode = dataMode;
    this.companyProfile = clone(companyProfile);
    this.provenance = clone(provenance);
    this.state = { version: 1, tenders: {}, auditEvents: [] };
    this.writeQueue = Promise.resolve();
  }

  async init() {
    if (this.dataMode === "SYNTHETIC") {
      const fixture = JSON.parse(await readFile(this.fixturePath, "utf8"));
      if (!this.tenders.length) this.tenders = Array.isArray(fixture) ? fixture : fixture.tenders;
      this.companyProfile = clone(Array.isArray(fixture) ? this.companyProfile : fixture.companyProfile ?? this.companyProfile);
      this.provenance = clone(Array.isArray(fixture) ? this.provenance : fixture.provenance ?? this.provenance);
    }
    if (!Array.isArray(this.tenders) || !this.tenders.every((tender) => tender?.id)) {
      throw new StoreError("Invalid synthetic tender fixture.", 500);
    }
    try {
      const saved = JSON.parse(await readFile(this.statePath, "utf8"));
      if (saved.dataMode !== this.dataMode && (this.dataMode === "LIVE" || saved.dataMode)) throw new StoreError("Workflow state data mode mismatch.", 500);
      this.state = { version: 1, dataMode: this.dataMode, tenders: saved.tenders ?? {}, auditEvents: saved.auditEvents ?? [] };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return this;
  }

  list() { return this.tenders.map((tender) => this.get(tender.id)); }
  replaceTenders(tenders) {
    if (!Array.isArray(tenders) || !tenders.every((tender) => tender?.id)) throw new StoreError("Invalid tender replacement.", 500);
    this.tenders = clone(tenders);
  }
  getCompanyProfile() { return clone(this.companyProfile); }
  getProvenance() { return clone(this.provenance); }
  allowedTransitions(id) { return this.get(id) ? allowedTransitions(this.get(id).status) : []; }
  get(id) {
    const tender = this.tenders.find((item) => item.id === id);
    if (!tender) return null;
    const saved = this.state.tenders[id] ?? {};
    return clone({ ...tender, status: saved.status ?? "NEW", statusReason: saved.statusReason ?? null, favorite: saved.favorite ?? false, memos: saved.memos ?? [], version: saved.version ?? 1, organization: "synthetic-org", sourceClass: this.dataMode === "LIVE" ? "DATA_GO_KR" : "SYNTHETIC_FIXTURE", isSynthetic: this.dataMode !== "LIVE", dataMode: this.dataMode });
  }
  events() { return clone(this.state.auditEvents); }

  async updateStatus(id, status, reason, expectedVersion) {
    if (!STATUSES.includes(status)) throw new StoreError("Invalid status.");
    if (!this.get(id)) throw new StoreError("Tender not found.", 404);
    const cleanedReason = reason == null ? "" : String(reason).trim();
    if (["HOLD", "EXCLUDED"].includes(status) && !cleanedReason) throw new StoreError("A nonblank reason is required.");
    let from;
    return this.#mutate(id, "STATUS_CHANGED", (record) => {
      from = record.status ?? "NEW";
      if (!TRANSITIONS[from].includes(status)) throw new StoreError("Invalid status transition.", 409);
      record.status = status; record.statusReason = cleanedReason || null;
    }, () => ({ from, to: status, reason: cleanedReason || null }), expectedVersion);
  }
  async setFavorite(id, favorite, expectedVersion) {
    if (typeof favorite !== "boolean") throw new StoreError("favorite must be boolean.");
    if (!this.get(id)) throw new StoreError("Tender not found.", 404);
    return this.#mutate(id, "FAVORITE_UPDATED", (record) => { record.favorite = favorite; }, { favorite }, expectedVersion);
  }
  async addMemo(id, text, expectedVersion) {
    const cleaned = typeof text === "string" ? text.trim() : "";
    if (!cleaned || cleaned.length > 2000) throw new StoreError("Memo text must be 1 to 2000 characters.");
    if (!this.get(id)) throw new StoreError("Tender not found.", 404);
    const memo = { id: crypto.randomUUID(), text: cleaned, createdAt: iso(this.now) };
    return this.#mutate(id, "MEMO_CREATED", (record) => { (record.memos ??= []).push(memo); }, { memoId: memo.id }, expectedVersion);
  }
  async deleteMemo(id, memoId, expectedVersion) {
    const current = this.get(id); if (!current) throw new StoreError("Tender not found.", 404);
    if (!current.memos.some((memo) => memo.id === memoId)) throw new StoreError("Memo not found.", 404);
    return this.#mutate(id, "MEMO_DELETED", (record) => { record.memos = (record.memos ?? []).filter((memo) => memo.id !== memoId); }, { memoId }, expectedVersion);
  }
  async #mutate(id, type, apply, detail, expectedVersion) {
    const operation = this.writeQueue.then(async () => {
      const next = clone(this.state);
      const record = (next.tenders[id] ??= { memos: [], organization: "synthetic-org" });
      if ((record.organization ?? "synthetic-org") !== "synthetic-org") throw new StoreError("Tender not found.", 404);
      record.organization = "synthetic-org";
      const currentVersion = record.version ?? 1;
      if (!Number.isInteger(expectedVersion) || expectedVersion !== currentVersion) throw new StoreError("Workflow record version conflict.", 409);
      apply(record);
      record.version = currentVersion + 1;
      next.dataMode = this.dataMode;
      next.auditEvents.push({ id: crypto.randomUUID(), type, tenderId: id, organization: "synthetic-org", detail: typeof detail === "function" ? detail() : detail, occurredAt: iso(this.now), dataMode: this.dataMode });
      await this.#persist(next);
      this.state = next;
      return this.get(id);
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }
  async #persist(state) {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state)}\n`, "utf8");
    await rename(temporary, this.statePath);
  }
}
