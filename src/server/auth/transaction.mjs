import { AsyncLocalStorage } from "node:async_hooks";
import { isAPIError } from "better-auth/api";

const CONTROL = /\b(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)\b/i;
const ACQUIRE_MS = 5000;
const TRANSACTION_MS = 20000;

function unavailable() { const error = new Error("AUTH_UNAVAILABLE"); error.code = error.message; return error; }
function apiFourxx(error) { const status = error?.statusCode ?? error?.status; return isAPIError(error) && Number.isInteger(status) && status >= 400 && status < 500; }
function responseFailure(value) { const status = value instanceof Response ? value.status : value?.status; return Number.isInteger(status) && status >= 500; }
function validQuery(text, values) { return typeof text === "string" && Array.isArray(values) && !CONTROL.test(text) && !text.includes(";"); }

// `start` is deliberately a thunk: check the deadline before dispatching SQL.
function within(scope, start) {
  const left = scope.deadline - Date.now();
  if (left <= 0) return Promise.reject(unavailable());
  let pending;
  try { pending = Promise.resolve(start()); } catch (error) { return Promise.reject(error); }
  pending.catch(() => undefined);
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(unavailable()), left); });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

export function createAuthTransactions(pool) {
  const storage = new AsyncLocalStorage();
  const fail = (scope) => { scope.failed = true; scope.destroy = true; };
  const scopedQuery = (scope, args) => {
    const [text, values] = args;
    if (args.length !== 2 || scope.phase !== "OPEN" || !validQuery(text, values) || Date.now() >= scope.deadline) {
      fail(scope); return Promise.reject(unavailable());
    }
    let pending;
    try { pending = Promise.resolve(scope.client.query(text, values)); } catch { fail(scope); return Promise.reject(unavailable()); }
    scope.pending.add(pending);
    pending.then(undefined, () => fail(scope)).finally(() => scope.pending.delete(pending));
    return within(scope, () => pending).catch(() => { throw unavailable(); });
  };
  const clientFacade = (scope) => new Proxy(scope.client, { get(target, key, receiver) {
    if (key === "query") return function query(...args) { return scopedQuery(scope, args); };
    if (key === "release") return () => undefined;
    return Reflect.get(target, key, receiver);
  } });
  const facade = {
    options: pool.options,
    end: async () => undefined,
    connect: async () => {
      const scope = storage.getStore();
      return scope ? clientFacade(scope) : pool.connect();
    },
    query(...args) {
      const scope = storage.getStore();
      if (scope) return scopedQuery(scope, args);
      const [text, values] = args;
      if (args.length !== 2 || !validQuery(text, values)) return Promise.reject(unavailable());
      try {
        return Promise.resolve(pool.query(text, values)).catch(() => { throw unavailable(); });
      } catch { return Promise.reject(unavailable()); }
    },
  };

  async function run(fn) {
    const nested = storage.getStore();
    if (nested) {
      if (typeof fn !== "function") { fail(nested); throw unavailable(); }
      try { const value = await fn(); if (responseFailure(value)) fail(nested); return value; }
      catch (error) { if (!apiFourxx(error)) fail(nested); throw error; }
    }
    if (typeof fn !== "function") throw unavailable();

    const started = Date.now();
    let client; let scope; let rethrow; let output; let committed = false; let onError; let acquireTimer;
    let acquireTimedOut = false;
    const acquire = Promise.resolve().then(() => pool.connect());
    acquire.then((late) => {
      if (!acquireTimedOut) return;
      try { late.release(unavailable()); } catch {}
    }, () => undefined);
    try {
      const acquireTimeout = new Promise((_, reject) => {
        acquireTimer = setTimeout(() => { acquireTimedOut = true; reject(unavailable()); }, ACQUIRE_MS);
      });
      client = await Promise.race([acquire, acquireTimeout]);
      clearTimeout(acquireTimer);
      scope = { client, failed: false, destroy: false, phase: "OPEN", pending: new Set(), deadline: started + TRANSACTION_MS, released: false };
      onError = () => fail(scope);
      client.on?.("error", onError);
      await within(scope, () => client.query("BEGIN", []));
      await within(scope, () => client.query("SET LOCAL statement_timeout='5s'", []));
      await within(scope, () => client.query("SET LOCAL lock_timeout='2s'", []));
      await within(scope, () => client.query("SET LOCAL idle_in_transaction_session_timeout='10s'", []));
      if (scope.failed) throw unavailable();
      try { output = await storage.run(scope, () => within(scope, fn)); }
      catch (error) { if (apiFourxx(error)) rethrow = error; else fail(scope); }
      scope.phase = "CLOSING";
      await within(scope, () => Promise.allSettled([...scope.pending]));
      if (scope.failed || responseFailure(output) || Date.now() >= scope.deadline) throw unavailable();
      const result = await within(scope, () => client.query("COMMIT", []));
      if (result?.command !== "COMMIT") throw unavailable();
      committed = true;
      // An error event may arrive while a successful COMMIT is in flight.
      if (scope.failed) throw unavailable();
    } catch {
      if (scope) { fail(scope); scope.phase = "CLOSING"; }
      if (client && scope && !committed && Date.now() < scope.deadline) {
        try { await within(scope, () => client.query("ROLLBACK", [])); } catch {}
      }
      throw unavailable();
    } finally {
      clearTimeout(acquireTimer);
      if (scope) scope.phase = "CLOSED";
      if (client && onError) client.removeListener?.("error", onError);
      if (client && !scope?.released) {
        if (scope) scope.released = true;
        try { client.release(!committed || scope?.destroy ? unavailable() : undefined); } catch { throw unavailable(); }
      }
    }
    if (rethrow) throw rethrow;
    return output;
  }
  return { pool: facade, run };
}
