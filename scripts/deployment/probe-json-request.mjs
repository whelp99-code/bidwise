// Bound both response headers and JSON body consumption. Errors deliberately
// omit URL, body, credentials and underlying transport details.
export async function probeJsonRequest(url, options, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw Error('PROBE_CONFIG_INVALID');
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...options, signal: controller.signal });
        const value = await response.json();
        return { response, value };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Error('PROBE_TIMEOUT'));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    throw Error(error?.message === 'PROBE_TIMEOUT' ? 'PROBE_TIMEOUT' : 'PROBE_REQUEST_FAILED');
  } finally { clearTimeout(timer); }
}
