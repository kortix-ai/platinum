// /health and /health/deep cache their database probe (server.ts). They were
// cached but not single-flight: while a probe was pending, every hit saw an
// expired cache and ran its own query, each holding a pool connection, on the
// two endpoints exempt from the pre-auth gate.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cachedProbe } from './probeCache';

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
}

test('100 concurrent hits while the probe is pending run it once', async () => {
  let runs = 0;
  const g = gate();
  const probe = cachedProbe(500, async () => { runs++; await g.p; return { ok: true }; });
  const all = Array.from({ length: 100 }, () => probe());
  expect(runs).toBe(1);
  g.open();
  const answers = await Promise.all(all);
  expect(new Set(answers).size).toBe(1);
  expect(runs).toBe(1);
});

test('the answer is reused for the TTL, then probed again', async () => {
  let t = 1_000, runs = 0;
  const probe = cachedProbe(500, async () => ++runs, () => t);
  expect(await probe()).toBe(1);
  t += 499;
  expect(await probe()).toBe(1);
  t += 1;
  expect(await probe()).toBe(2);
});

test('a rejection reaches every waiter, is not cached, and does not wedge the next probe', async () => {
  let runs = 0;
  const probe = cachedProbe(10_000, async () => { runs++; if (runs === 1) throw new Error('db down'); return 'ok'; });
  const [a, b] = await Promise.allSettled([probe(), probe()]);
  expect(a.status).toBe('rejected');
  expect(b.status).toBe('rejected');
  expect(await probe()).toBe('ok');
  expect(runs).toBe(2);
  // A probe that throws synchronously is a rejection too, not a stuck flight.
  let syncRuns = 0;
  const sync = cachedProbe(0, (() => { syncRuns++; throw new Error('sync'); }) as any);
  await expect(sync()).rejects.toThrow('sync');
  await expect(sync()).rejects.toThrow('sync');
  expect(syncRuns).toBe(2);
});

test('server.ts answers /health and /health/deep through it', () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const handler = (path: string) => {
    const at = src.indexOf(`app.get('${path}', async (c) => {`);
    expect(at).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf('\n});', at));
  };
  expect(src).toContain("app.get('/health', healthHandler(healthProbe, ");
  expect(handler('/health/deep')).toContain('await deepProbe()');
  expect(src).toMatch(/const healthProbe = cachedProbe\(HEALTH_TTL_MS,/);
  expect(src).toMatch(/const deepProbe = cachedProbe\(HEALTH_DEEP_TTL_MS,/);
});
