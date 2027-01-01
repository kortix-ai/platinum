// The live per-org lever on the /v1 volume file API (limits.vol_file_org_rate).
import { describe, expect, mock, test } from 'bun:test';

let rates: Record<string, number> = {};
const realConfig = { ...(await import('../config')) };
mock.module('../config', () => ({
  ...realConfig,
  cfgJson: (k: string) => (k === 'limits.vol_file_org_rate' ? rates : realConfig.cfgJson(k)),
}));
const { takeVolumeFileToken } = await import('./fileRate');

describe('takeVolumeFileToken', () => {
  test('no rate configured: every request passes', () => {
    rates = {};
    for (let i = 0; i < 1000; i++) expect(takeVolumeFileToken('org_a', 0).ok).toBe(true);
  });

  test('a listed org gets a burst of 2 s of rate, then 429 with Retry-After, then refills', () => {
    rates = { org_flood: 2 };
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) expect(takeVolumeFileToken('org_flood', t0).ok).toBe(true);
    const refused = takeVolumeFileToken('org_flood', t0);
    expect(refused).toEqual({ ok: false, retryAfterS: 1, rate: 2 });
    expect(takeVolumeFileToken('org_flood', t0 + 500).ok).toBe(true);   // 0.5 s at 2/s = one token
    expect(takeVolumeFileToken('org_other', t0).ok).toBe(true);          // other orgs are untouched
  });

  test('"*" applies to orgs not listed; an explicit 0 exempts an org', () => {
    rates = { '*': 1, org_exempt: 0 };
    const t0 = 2_000_000;
    expect(takeVolumeFileToken('org_x', t0).ok).toBe(true);
    expect(takeVolumeFileToken('org_x', t0).ok).toBe(true);
    expect(takeVolumeFileToken('org_x', t0).ok).toBe(false);
    for (let i = 0; i < 50; i++) expect(takeVolumeFileToken('org_exempt', t0).ok).toBe(true);
  });

  test('changing the rate takes effect on the next request', () => {
    rates = { org_live: 1 };
    const t0 = 3_000_000;
    takeVolumeFileToken('org_live', t0); takeVolumeFileToken('org_live', t0);
    expect(takeVolumeFileToken('org_live', t0).ok).toBe(false);
    rates = {};
    expect(takeVolumeFileToken('org_live', t0).ok).toBe(true);
  });
});

// The gate is mounted once, at `/:v/files/*`, which Hono also matches for the
// bare `/:v/files` list: a second mount charged list calls twice (Dev proof,
// 2026-10-30: 1/s let one call through instead of the burst of two).
test('the file API takes one token per request, the list call included', async () => {
  const { Hono } = await import('hono');
  const src = await Bun.file(new URL('../api/volumes.ts', import.meta.url)).text();
  expect(src.match(/\.use\('[^']*files[^']*', fileRateGate\)/g)).toEqual([".use('/:v/files/*', fileRateGate)"]);
  let hits = 0;
  const app = new Hono().use('/:v/files/*', async (_c, next) => { hits++; await next(); })
    .get('/:v/files', (c) => c.text('list')).get('/:v/files/content', (c) => c.text('content'));
  await app.request('/v1/files'); await app.request('/v1/files/content');
  expect(hits).toBe(2);
});
