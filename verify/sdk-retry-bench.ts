// How many SDK file calls surface an error while a sandbox's volume is being
// pulled or its host agent restarts. A local server answers the file routes
// exactly as the control plane does in those windows (409 volume_busy, or 503
// unavailable, both retryable with Retry-After: 2); calls start at random
// times across a cycle that holds one such window.
//
//   bun verify/sdk-retry-bench.ts <path to packages/sdk-ts/src/index.ts> [n=200] [window_s=3] [kind=busy|restart]
//
// Run it once with an SDK that predates retries and once with this one.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const [sdkPath, nArg, winArg, kindArg] = process.argv.slice(2);
if (!sdkPath) throw new Error('usage: bun verify/sdk-retry-bench.ts <sdk index.ts> [n] [window_s] [busy|restart]');
const { Platinum } = await import(pathToFileURL(resolve(sdkPath)).href);
const n = Number(nArg ?? 200);
const windowMs = Number(winArg ?? 3) * 1000;
const kind = kindArg ?? 'busy';
const cycleMs = 10_000;

const t0 = Date.now() + 200;
const inWindow = () => { const t = Date.now() - t0; return t >= 0 && t < windowMs; };
const refusal = () => kind === 'busy'
  ? Response.json({ error: 'the volume at /data is being pulled', code: 'volume_busy', retryable: true, retry_after: 2 },
      { status: 409, headers: { 'retry-after': '2', 'should-retry': 'true' } })
  : Response.json({ error: "the sandbox's host did not answer", code: 'unavailable', retryable: true, retry_after: 2 },
      { status: 503, headers: { 'retry-after': '2', 'should-retry': 'true' } });

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (req.method === 'PUT') await req.arrayBuffer();
    if (inWindow()) return refusal();
    return req.method === 'PUT' ? Response.json({ ok: true }) : Response.json({ size: 5, mode: 420, is_dir: false });
  },
});

const pt = new Platinum({ apiUrl: `http://127.0.0.1:${server.port}`, token: 't' });
const results = await Promise.all(Array.from({ length: n }, async (_, i) => {
  await Bun.sleep(t0 - Date.now() + Math.random() * cycleMs);
  const start = Date.now();
  try {
    if (i % 2) await pt.request('PUT', '/v1/sandboxes/sbx_1/files', undefined, { query: { path: '/data/f' }, rawBody: 'hello' });
    else await pt.request('GET', '/v1/sandboxes/sbx_1/files/stat', undefined, { query: { path: '/data/f' } });
    return { ok: true, ms: Date.now() - start };
  } catch {
    return { ok: false, ms: Date.now() - start };
  }
}));
server.stop(true);

const failed = results.filter((r) => !r.ok).length;
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
console.log(JSON.stringify({ kind, n, window_s: windowMs / 1000, cycle_s: cycleMs / 1000,
  error_share_pct: +(100 * failed / n).toFixed(1), failed, p50_ms: ms[n >> 1], max_ms: ms[n - 1] }));
