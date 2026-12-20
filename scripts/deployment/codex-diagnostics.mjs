const patterns = [
  ['AUTH', /unauthorized|authentication|not logged in|\b401\b/i],
  ['LIMIT', /rate.limit|usage.limit|quota|\b429\b/i],
  ['MODEL', /model.*(?:not supported|unsupported|not found|unavailable)|unsupported.*model/i],
  ['CONFIG', /invalid.*config|unknown.*(?:field|variant)|configuration/i],
  ['NETWORK', /connection|timed out|network|stream disconnected/i],
];
export function createCodexDiagnosticCollector() {
  let tail = '';
  const categories = new Set();
  return {
    push(chunk) {
      // Retain only a bounded private tail, never expose it to callers.
      const value = tail + String(chunk);
      for (const code of classifyCodexDiagnostic(value)) {
        if (code !== 'UNCLASSIFIED') categories.add(code);
      }
      tail = value.slice(-512);
    },
    result() { return categories.size ? [...categories].sort() : ['UNCLASSIFIED']; },
    clear() { tail = ''; categories.clear(); },
  };
}
// Categories are hints, not proof of cause. Never return source strings.
export function classifyCodexDiagnostic(value) {
  let text;
  try { text = typeof value === 'string' ? value : JSON.stringify(value); }
  catch { return ['UNCLASSIFIED']; }
  if (typeof text !== 'string') return ['UNCLASSIFIED'];
  const result = patterns.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
  return result.length ? result.sort() : ['UNCLASSIFIED'];
}
