// A preview request earns a WAKE only after it has earned ACCESS, and only if
// the owner allows auto-resume. See previewGate.ts for why the order matters.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gatePreviewRequest, autoResumeAllowed } from './previewGate';
import type { ResumeRoute } from './autoResume';

const stopped = (over: Partial<ResumeRoute> = {}): ResumeRoute => ({
  fullId: 'sbx_A', internalIp: '10.42.0.9', ports: [8000], orgId: 'org', state: 'stopped', deleted: false,
  exposures: { '8000': { public: false, has_token: true } }, ...over,
});
const running = (over: Partial<ResumeRoute> = {}) => stopped({ state: 'running', ...over });

function harness(opts: { validToken?: string; wakeTo?: ResumeRoute | null } = {}) {
  const verified: Array<[string, string, number, number]> = [];
  const woken: string[] = [];
  return {
    verified, woken,
    verifyToken: async (token: string, id: string, port: number, gen: number) => {
      verified.push([token, id, port, gen]);
      return token === (opts.validToken ?? 'good');
    },
    wake: async (r: ResumeRoute) => {
      woken.push(r.fullId);
      return opts.wakeTo === undefined ? { ...r, state: 'running', internalIp: '10.42.0.9' } : opts.wakeTo;
    },
  };
}

test('a request with NO token never wakes a stopped sandbox', async () => {
  const h = harness();
  const r = await gatePreviewRequest({ route: stopped(), port: 8000, token: null, ...h });
  expect(r).toEqual({ ok: false, reason: 'token-required' });
  expect(h.woken).toEqual([]);
});

test('a request with a BAD token never wakes a stopped sandbox', async () => {
  const h = harness();
  const r = await gatePreviewRequest({ route: stopped(), port: 8000, token: 'forged', ...h });
  expect(r).toEqual({ ok: false, reason: 'bad-token' });
  expect(h.woken).toEqual([]);
});

test('auto_resume=false: a valid request is refused and the sandbox stays stopped', async () => {
  const h = harness();
  const r = await gatePreviewRequest({ route: stopped({ autoResume: false }), port: 8000, token: 'good', ...h });
  expect(r).toEqual({ ok: false, reason: 'auto-resume-disabled' });
  expect(h.woken).toEqual([]);
});

test('auto_resume=false does not affect a sandbox that is already running', async () => {
  const h = harness();
  const route = running({ autoResume: false });
  const r = await gatePreviewRequest({ route, port: 8000, token: 'good', ...h });
  expect(r).toEqual({ ok: true, route, justWoke: false });
  expect(h.woken).toEqual([]);
});

test('a valid request wakes a stopped sandbox when auto_resume is on — and when an older CP sent no setting', async () => {
  for (const autoResume of [true, undefined]) {
    const h = harness();
    const r = await gatePreviewRequest({ route: stopped({ autoResume }), port: 8000, token: 'good', ...h });
    expect(r.ok, String(autoResume)).toBe(true);
    if (r.ok) { expect(r.justWoke).toBe(true); expect(r.route.state).toBe('running'); }
    expect(h.woken).toEqual(['sbx_A']);
  }
});

test('a public port needs no token and still wakes (unless auto_resume=false)', async () => {
  const pub = { '8000': { public: true, has_token: false } };
  const h1 = harness();
  const r1 = await gatePreviewRequest({ route: stopped({ exposures: pub }), port: 8000, token: null, ...h1 });
  expect(r1.ok).toBe(true);
  expect(h1.verified).toEqual([]);
  expect(h1.woken).toEqual(['sbx_A']);
  const h2 = harness();
  const r2 = await gatePreviewRequest({ route: stopped({ exposures: pub, autoResume: false }), port: 8000, token: null, ...h2 });
  expect(r2).toEqual({ ok: false, reason: 'auto-resume-disabled' });
  expect(h2.woken).toEqual([]);
});

test('an unexposed port is refused before the token is even read', async () => {
  const h = harness();
  const r = await gatePreviewRequest({ route: stopped(), port: 3000, token: 'good', ...h });
  expect(r).toEqual({ ok: false, reason: 'port-not-exposed' });
  expect(h.verified).toEqual([]);
  expect(h.woken).toEqual([]);
});

test('the token is checked against the exposure generation (a revoked token cannot wake the box)', async () => {
  const h = harness();
  await gatePreviewRequest({
    route: stopped({ exposures: { '8000': { public: false, has_token: true, generation: 3 } as any } }),
    port: 8000, token: 'good', ...h,
  });
  expect(h.verified).toEqual([['good', 'sbx_A', 8000, 3]]);
});

test('a wake that does not reach running is not-running, not a forward', async () => {
  const h = harness({ wakeTo: null });
  expect(await gatePreviewRequest({ route: stopped(), port: 8000, token: 'good', ...h }))
    .toEqual({ ok: false, reason: 'not-running' });
  const h2 = harness({ wakeTo: stopped({ state: 'starting', internalIp: null }) });
  expect(await gatePreviewRequest({ route: stopped(), port: 8000, token: 'good', ...h2 }))
    .toEqual({ ok: false, reason: 'not-running' });
});

test('autoResumeAllowed: only an explicit false refuses', () => {
  expect(autoResumeAllowed({})).toBe(true);
  expect(autoResumeAllowed({ autoResume: true })).toBe(true);
  expect(autoResumeAllowed({ autoResume: false })).toBe(false);
});

test('server.ts wakes ONLY through the gate', () => {
  // The bug this file exists for was an ordering bug in server.ts. A second
  // call site that wakes before the token check would bring it back silently.
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const calls = src.split('\n').filter((l) => /wakeIfNeeded\(parsed/.test(l));
  expect(calls.length).toBe(1);
  expect(calls[0]).toContain('wake: (r) => wakeIfNeeded(parsed.shortId, r)');
  expect(src).toContain('gatePreviewRequest({');
});

test('a woken app keeps the public hostname its signed hint named', async () => {
  // The control plane's answer to the wake knows nothing of the app's hostname.
  const fromCp = running({ exposures: { '8000': { public: true, has_token: false } } });
  type AppRoute = ResumeRoute & { publicHost?: string };
  const app: AppRoute = { ...fromCp, state: 'stopped', publicHost: 'shop.apps.example.com' };
  const r = await gatePreviewRequest<AppRoute>({ route: app, port: 8000, token: null, verifyToken: async () => false, wake: async () => fromCp });
  expect(r.ok).toBe(true);
  if (r.ok) expect([r.justWoke, r.route.state, r.route.publicHost]).toEqual([true, 'running', 'shop.apps.example.com']);
});
