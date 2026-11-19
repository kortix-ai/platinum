// The docs build reads the live OpenAPI spec while Next collects page data
// (lib/source → /api/search, /docs/api/*). One stalled connection from the CI
// runner to the control plane failed the whole build: 2026-11-18 23:20Z the
// prod web deploy of promote-prod 44418807614 stopped on
// "Failed to collect configuration for /api/search … fetch failed ETIMEDOUT",
// leaving prod promoted but its web app unverified, while the API answered in
// 70 ms a minute later. Bound each attempt and retry the transient failures
// (network errors, timeouts, 5xx); a 4xx is an answer and fails at once.

class FinalAnswer extends Error {}

export type FetchLike = (url: string, init?: RequestInit & { next?: { revalidate?: number } }) => Promise<Response>;

export async function fetchJsonWithRetry(
  url: string,
  {
    attempts = 4,
    timeoutMs = 15_000,
    backoffMs = [1_000, 3_000, 9_000],
    fetchImpl = fetch as FetchLike,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    revalidate = 300,
  }: {
    attempts?: number;
    timeoutMs?: number;
    backoffMs?: number[];
    fetchImpl?: FetchLike;
    sleep?: (ms: number) => Promise<void>;
    revalidate?: number;
  } = {},
): Promise<any> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(backoffMs[Math.min(i - 1, backoffMs.length - 1)]);
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), next: { revalidate } });
      if (res.ok) return await res.json();
      if (res.status < 500) throw new FinalAnswer(`${url} answered ${res.status}`);
      last = new Error(`${url} answered ${res.status}`);
    } catch (err) {
      if (err instanceof FinalAnswer) throw err;
      last = err;
    }
  }
  throw new Error(`${url}: ${attempts} attempts failed; last: ${last instanceof Error ? last.message : String(last)}`, {
    cause: last,
  });
}
