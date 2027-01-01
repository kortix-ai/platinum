// GET JSON with a timeout and bounded retries: 3 attempts, 1 s then 3 s apart,
// on network errors, 429 and 5xx. Every vendor feed is public or read-only, so
// a retry repeats nothing that costs money.

export class HttpError extends Error {
  constructor(public status: number, public url: string, body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
  }
}

export async function getJson<T = any>(url: string, init: RequestInit = {}, timeoutMs = 60_000): Promise<T> {
  const delays = [1000, 3000];
  let last: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text();
      if (r.ok) return JSON.parse(text) as T;
      const err = new HttpError(r.status, url, text);
      if (r.status !== 429 && r.status < 500) throw err;
      last = err;
    } catch (e) {
      if (e instanceof HttpError && e.status !== 429 && e.status < 500) throw e;
      last = e;
    }
    if (attempt < delays.length) await Bun.sleep(delays[attempt]);
  }
  throw last;
}

// Run fn over items with at most `limit` in flight (polite to vendor APIs).
export async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}
