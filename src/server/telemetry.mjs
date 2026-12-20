export function createTelemetry() {
  const totals = { requests: 0, errors: 0, ingestionCollected: 0, ingestionProcessed: 0, routes: {} };
  return {
    recordRequest({ requestId, route, method, status, durationMs, count = 0 }) {
      totals.requests += 1; if (status >= 400) totals.errors += 1;
      const key = `${method} ${route}`; const row = totals.routes[key] ??= { requests: 0, errors: 0, durationMs: 0, count: 0 };
      row.requests += 1; row.errors += status >= 400 ? 1 : 0; row.durationMs += Math.max(0, Math.round(durationMs)); row.count += Number(count) || 0;
      return requestId;
    },
    recordIngestion({ collected = 0, processed = 0 }) { totals.ingestionCollected += collected; totals.ingestionProcessed += processed; },
    snapshot() { return structuredClone(totals); },
  };
}
