// The aggregator's contract: ask the others, merge, and never hide a region
// that did not answer.
import { test, expect, describe, beforeEach, afterEach, mock } from 'bun:test';

// RUN THIS FILE ON ITS OWN. The mock.module('./config') below is process-wide,
// and another test file in the same process that imports the real config wins
// the registry — `regionMap` is then never consulted, siblingRegions() answers
// [], and seven tests here fail for a reason that has nothing to do with them
// (try `bun test src/regionFanout.test.ts src/config.validate.test.ts`). CI is
// safe: quality.yml runs `bun test` once PER FILE, so each gets a fresh
// process. This note exists because the failure reads like a real regression.
//
// cpRegion reads PT_REGION at module load, and regions.ts reads cpRegion the
// same way — so this has to be set before anything imports either.
process.env.PT_REGION = 'eu-west';

const realConfig = await import('./config');
let regionMap: Record<string, any> = {};
let pickerFanout = true;
mock.module('./config', () => ({
  ...realConfig,
  cfgJson: (key: string) => (key === realConfig.K.REGIONS ? regionMap : (realConfig.cfgJson as any)(key)),
  orgMayUseRegion: (_orgId: string, region: string) => region === 'eu-west' || (pickerFanout && region === 'us-east'),
}));
const { siblingRegions, wantsAllRegions, fanOut, mergeRows, fanoutPossible, mergeSiblingRegions, __resetSiblingRegionsCacheForTests, SIBLING_REGIONS_FAIL_TTL_MS } = await import('./regionFanout');
const { PROXY_HEADER } = await import('./crossRegionProxy');

const ctx = (url: string, headers: Record<string, string> = {}) => ({
  req: {
    url,
    query: (k: string) => new URL(url).searchParams.get(k),
    header: (h: string) => headers[h.toLowerCase()],
  },
  get: (k: string) => (k === 'auth' ? { orgId: 'org_pilot', role: 'org' } : undefined),
}) as any;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  process.env.PT_REGIONAL_API = '1';
  process.env.PT_API_HOST = 'api.example.dev';
  regionMap = {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US', datacenters: ['us-east'] },
  };
});

describe('who gets asked', () => {
  test('every region except this one', () => {
    expect(siblingRegions()).toEqual(['us-east']);
    expect(fanoutPossible()).toBe(true);
  });

  test('a request that is itself a fan-out never fans out again', () => {
    expect(wantsAllRegions(ctx('https://x/v1/sandboxes?regions=all'))).toBe(true);
    expect(wantsAllRegions(ctx('https://x/v1/sandboxes?regions=all', { [PROXY_HEADER]: '1' }))).toBe(false);
    expect(wantsAllRegions(ctx('https://x/v1/sandboxes'))).toBe(false);
  });
});

describe('the fan-out call', () => {
  test('goes to the sibling origin, carries the caller credential, drops ?regions and marks itself', async () => {
    const seen: Array<{ url: string; headers: any }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      seen.push({ url: String(url), headers: init.headers });
      return new Response(JSON.stringify([{ id: 'sbx_us', created_at: '2026-01-02' }]), { status: 200 });
    }) as any;
    const replies = await fanOut(
      ctx('https://api.example.dev/v1/sandboxes?regions=all&limit=5', { authorization: 'Bearer tok' }),
      (b: any) => b,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://us-east.api.example.dev/v1/sandboxes?limit=5');
    expect(seen[0].headers.authorization).toBe('Bearer tok');
    expect(seen[0].headers[PROXY_HEADER]).toBe('1');
    expect(replies[0]).toMatchObject({ region: 'us-east', ok: true });
    expect(replies[0].rows).toHaveLength(1);
  });

  test('a region that errors is reported, not swallowed', async () => {
    globalThis.fetch = (async () => new Response('nope', { status: 503 })) as any;
    const replies = await fanOut(ctx('https://api.example.dev/v1/sandboxes?regions=all'), (b: any) => b);
    expect(replies[0]).toMatchObject({ region: 'us-east', ok: false, error: '503' });
    expect(replies[0].rows).toEqual([]);
  });

  test('a region that hangs is bounded by the timeout', async () => {
    process.env.PT_FANOUT_TIMEOUT_MS = '600';
    const mod = await import(`./regionFanout?t=${Date.now()}`);
    globalThis.fetch = ((_u: any, init: any) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })) as any;
    const t0 = performance.now();
    const replies = await mod.fanOut(ctx('https://api.example.dev/v1/sandboxes?regions=all'), (b: any) => b);
    const took = performance.now() - t0;
    expect(took).toBeGreaterThan(500);
    expect(took).toBeLessThan(2500);
    expect(replies[0].ok).toBe(false);
    expect(replies[0].error).toContain('no answer');
    delete process.env.PT_FANOUT_TIMEOUT_MS;
  });
});

describe('merging', () => {
  test('newest first, de-duplicated by id, trimmed to the page', () => {
    const local = [{ id: 'a', created_at: '2026-01-03' }, { id: 'b', created_at: '2026-01-01' }];
    const replies = [{ region: 'us-east', ok: true, rows: [
      { id: 'c', created_at: '2026-01-02' }, { id: 'a', created_at: '2026-01-03' },
    ] }];
    const { rows, unavailable } = mergeRows(local, replies as any, { limit: 2 });
    expect(rows.map((r: any) => r.id)).toEqual(['a', 'c']);
    expect(unavailable).toEqual([]);
  });

  test('an unreachable region ends up in `unavailable`, and its absence is visible', () => {
    const { rows, unavailable } = mergeRows(
      [{ id: 'a', created_at: '2026-01-03' }],
      [{ region: 'us-east', ok: false, rows: [], error: 'no answer in 3000ms' }] as any,
      {},
    );
    expect(rows.map((r: any) => r.id)).toEqual(['a']);
    expect(unavailable).toEqual([{ region: 'us-east', error: 'no answer in 3000ms' }]);
  });
});

// ── the region picker ──────────────────────────────────────────────────────
// `hosts` is regional, so each control plane can only count its OWN capacity
// and hides every other region as "nothing placeable". Left alone, GET
// /v1/regions offers whichever region the client happened to reach.
describe('the region picker shows the whole fleet', () => {
  beforeEach(() => { __resetSiblingRegionsCacheForTests(); pickerFanout = true; });

  const reply = (rows: any[], status = 200) => {
    globalThis.fetch = (async () => ({
      ok: status === 200, status, json: async () => rows,
    })) as any;
  };

  test("a sibling's regions are added to this one's", async () => {
    reply([{ region: 'us-east', label: 'US', gpuAvailable: true }]);
    const out = await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'),
      [{ region: 'eu-west', label: 'EU', gpuAvailable: false }]);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west', 'us-east']);
  });

  test('a region this one already reported is not duplicated', async () => {
    reply([{ region: 'eu-west', label: 'EU', gpuAvailable: false }]);
    const out = await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'),
      [{ region: 'eu-west', label: 'EU', gpuAvailable: false }]);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west']);
  });

  test('a sibling that refuses the credential costs the caller nothing', async () => {
    reply([], 401);
    const out = await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'),
      [{ region: 'eu-west', label: 'EU', gpuAvailable: false }]);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west']);
  });

  test('a refusal does not cost a dial per request', async () => {
    // It used to: only a good answer was cached, so a sibling that kept saying
    // 401 was re-dialled on every call — half a second of transatlantic round
    // trip added to a cheap endpoint, forever.
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return { ok: false, status: 401, json: async () => [] }; }) as any;
    await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    expect(calls).toBe(1);
  });

  test('a refusal is forgotten quickly, so a good credential recovers', async () => {
    reply([], 401);
    await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    await new Promise((r) => setTimeout(r, SIBLING_REGIONS_FAIL_TTL_MS + 50));
    reply([{ region: 'us-east', label: 'US', gpuAvailable: false }]);
    const out = await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west', 'us-east']);
  }, 10_000);

  test('a good answer IS cached — the hop is not paid per request', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return { ok: true, status: 200, json: async () => [{ region: 'us-east' }] }; }) as any;
    await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    expect(calls).toBe(1);
  });

  test('an org with no grant never leaves this control plane — the hop is not paid at all', async () => {
    // Checked BEFORE the hop. Fanning out and filtering the answer would send
    // this caller's own credential to a region their organisation has no grant
    // for, and pay a cross-region round trip to learn something already known
    // locally.
    pickerFanout = false;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return { ok: true, status: 200, json: async () => [{ region: 'us-east' }] }; }) as any;
    const out = await mergeSiblingRegions(ctx('https://api.example.dev/v1/regions'), [{ region: 'eu-west' }]);
    expect(calls).toBe(0);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west']);
  });

  test('a grant asks only entitled peers and never shares a partial cache with a different grant set', async () => {
    regionMap['ap-south'] = { label: 'AP', datacenters: ['ap-south'], api_origin: 'https://ap.example.dev' };
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return Response.json([{ region: url.includes('ap.example') ? 'ap-south' : 'us-east' }]);
    }) as any;
    const regular = ctx('https://api.example.dev/v1/regions');
    const own = await mergeSiblingRegions(regular, [{ region: 'eu-west' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('ap.example');
    expect(own.map((r: any) => r.region)).toEqual(['eu-west', 'us-east']);
    const admin = { ...regular, get: () => ({ role: 'admin' }) };
    const all = await mergeSiblingRegions(admin, [{ region: 'eu-west' }]);
    expect(calls).toHaveLength(3);
    expect(all.map((r: any) => r.region)).toEqual(['eu-west', 'us-east', 'ap-south']);
  });

  test('the fan-out target answers for itself and never fans out again', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return { ok: true, status: 200, json: async () => [] }; }) as any;
    const out = await mergeSiblingRegions(
      ctx('https://api.example.dev/v1/regions', { [PROXY_HEADER]: '1' }),
      [{ region: 'eu-west' }]);
    expect(calls).toBe(0);
    expect(out.map((r: any) => r.region)).toEqual(['eu-west']);
  });
});
