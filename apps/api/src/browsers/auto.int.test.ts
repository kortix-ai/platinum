// Mode "auto" against a REAL Postgres, through the guest routes the agent calls with its token
// (captcha.ts captchaGuestRoute), on the REAL egress path: setBrowserEgress → pushEffectivePolicy →
// host_commands, the host emulated by taking (or not taking) each egress command; real
// residentialGrants with sentinel provider logins, so what a grant would hand the host is read
// back. Only the exit check's network race is stubbed (checkExit's own race seam): which exit the
// race found is asserted against the grant. Security review of #4119: R1-R4 are its harness cases,
// kept as regressions.
//
// Run: `bun test src/browsers/auto.int.test.ts` (DATABASE_URL at a database with both migration lanes)
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeCreditAccount, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { applyCreditAdjustment } from '../credits';
import { K, loadConfig, setConfig } from '../config';
import { residentialGrants } from '../residentialGrants';
import { GUEST_PREFIX, captchaGuestRoute, mintCaptchaToken, __setCaptchaEventSinkForTests, __setCaptchaHoldForTests, __setCaptchaSleepForTests } from './captcha';
import { __setSolverFetchForTests } from './captchaSolver';
import { RESIDENTIAL_BUDGET_BYTES, __setAutoDepsForTests, autoCreateFields, autoDirectFor, autoStart, checkExit, type AutoState, type CheckedExit } from './auto';
import { browserNetworkUpdate, storedPolicy } from '../api/network';

const ACTOR = 'auto.int';
const pg = intPg(2);
const CFG_KEYS = [K.ORG_OVERRIDES, K.BROWSERS_ENABLED, K.BROWSER_AUTO_MODE_ENABLED, K.CAPTCHA_SOLVING_ENABLED, K.CAPTCHA_PRICES] as const;
let snapshot: Array<Record<string, unknown>> = [];
let ORG = '', HOST = '', TPL = '';
const env = { ...process.env };
const solverBodies: string[] = [];
const host = { takes: false };
const exits: Array<{ browserId: string; country: string; hostCommandsBefore: number }> = [];
const exitAnswer: { v: CheckedExit | null } = { v: null };
const exitDelay = { ms: 0 };
const spent = { bytes: 0 };
const events: Array<Record<string, unknown>> = [];
let emu: ReturnType<typeof setInterval> | null = null;

const start = (o: Partial<AutoState> = {}): AutoState => ({ ...autoStart('US', false), ...o });
// A session key as the race names one (16 hex characters).
const EXIT: CheckedExit = { key: 'ab'.repeat(8), provider: 'iproyal', ip: '203.0.113.7', country: 'US' };

async function grant(on: Record<string, boolean>) {
  const cur = ((await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`)[0]?.value ?? {}) as Record<string, unknown>;
  await setConfig(K.ORG_OVERRIDES, { ...cur, [ORG]: on }, ACTOR);
  await loadConfig();
}
type Fx = { id: string; sid: string; token: string };
async function browser(o: { auto?: AutoState | null; captcha?: object | null } = {}): Promise<Fx> {
  const sid = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  const id = `brw_${ulid()}`;
  // As the browsers service tags a browser's sandbox (a browser without a profile).
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: id })} WHERE id = ${sid}`;
  const cap = mintCaptchaToken(id);
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, captcha, auto, captcha_token_hash)
           VALUES (${id}, ${ORG}, ${sid}, now(), ${o.captcha ? pg.json(o.captcha as any) : null},
                   ${o.auto === null ? null : pg.json((o.auto ?? start()) as any)}, ${cap.hash})`;
  return { id, sid, token: cap.token };
}
const call = async (fx: Fx, path: string, body?: unknown, method = 'POST'): Promise<Response> => captchaGuestRoute.request(`${GUEST_PREFIX}${path}`, {
  method, headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});
const json = async (r: Response) => (await r.json()) as Record<string, any>;
const row = async (id: string) => (await pg`SELECT auto, proxy FROM browsers WHERE id = ${id}`)[0] as { auto: AutoState; proxy: any };
const meta = async (sid: string) => (await pg`SELECT metadata FROM sandboxes WHERE id = ${sid}`)[0]!.metadata as Record<string, any>;
const commands = async (sid: string) => [...await pg`SELECT op, status FROM host_commands WHERE sandbox_id = ${sid} ORDER BY created_at`] as Array<{ op: string; status: string }>;
const grantOf = async (sid: string) => {
  const g = await residentialGrants(HOST, [sid]);
  if (!g.length) return null;
  const pw = decodeURIComponent(new URL(g[0]!.url).password);
  return { session: /_session-([0-9a-z]{8})_/.exec(pw)?.[1] ?? null, country: /_country-([a-z]{2})/.exec(pw)?.[1] ?? null };
};
const routes = async () => [...await pg`SELECT host, egress, ok_count FROM browser_site_routes WHERE org_id = ${ORG} ORDER BY host`] as Array<Record<string, unknown>>;
const WALMART = 'https://www.walmart.com/search?q=usb+c+cable';

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = [...await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`];
  process.env.IPROYAL_PROXY_USERNAME = 'SENTINEL_USER';
  process.env.IPROYAL_PROXY_PASSWORD = 'SENTINEL_ACCOUNT_PASSWORD';
  process.env.PT_SECRETS_KEY ??= 'a'.repeat(64);
  process.env.PT_CAPTCHA_SOLVER_KEY = 'test-key-not-real';
  process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid';
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  await applyCreditAdjustment({ orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase', idempotencyKey: `purchase:auto.int:${ORG}`, actorType: 'stripe' });
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await setConfig(K.BROWSERS_ENABLED, true, ACTOR);
  await setConfig(K.BROWSER_AUTO_MODE_ENABLED, true, ACTOR);
  await setConfig(K.CAPTCHA_SOLVING_ENABLED, true, ACTOR);
  await setConfig(K.CAPTCHA_PRICES, { turnstile: 1200, aws_waf: 1200, cloudflare_challenge: 1200 }, ACTOR);
  await grant({ browserAuto: true, captchaSolving: true });
  __setAutoDepsForTests({
    // The race itself is the network's; what it is asked, and when, is recorded here.
    checkExit: async (_org, browserId, country) => {
      const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands hc JOIN browsers b ON b.sandbox_id = hc.sandbox_id WHERE b.id = ${browserId}`;
      exits.push({ browserId, country, hostCommandsBefore: n });
      // The answer as it is when the race starts; a slow race (exitDelay) answers it late.
      const v = exitAnswer.v, d = exitDelay.ms;
      exitDelay.ms = 0;
      if (d) await new Promise((r) => setTimeout(r, d));
      return v;
    },
    residentialBytes: async () => spent.bytes,
    emit: (_b, payload) => { events.push(payload); },
  });
  __setCaptchaHoldForTests(150);
  __setCaptchaSleepForTests((ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))));
  __setCaptchaEventSinkForTests(() => {});
  __setSolverFetchForTests((async (url: string, init?: { body?: string }) => {
    if (url.endsWith('/createTask')) { solverBodies.push(String(init?.body ?? '')); return new Response(JSON.stringify({ errorId: 0, taskId: 't1' })); }
    if (url.endsWith('/getTaskResult')) return new Response(JSON.stringify({ errorId: 0, status: 'ready', solution: { cookies: { cf_clearance: 'X' }, userAgent: 'UA' } }));
    return new Response(JSON.stringify({ errorId: 0, balance: 1 }));
  }) as any);
  // The host: takes every egress command at once while `takes`.
  emu = setInterval(() => {
    if (!host.takes) return;
    pg`UPDATE host_commands SET status = 'done' WHERE host_id = ${HOST} AND status = 'pending' AND op = 'sandbox.egress_policy'`.catch(() => {});
  }, 30);
});
beforeEach(() => { host.takes = true; exitAnswer.v = EXIT; exitDelay.ms = 0; spent.bytes = 0; exits.length = 0; events.length = 0; solverBodies.length = 0; });
afterAll(async () => {
  if (emu) clearInterval(emu);
  __setAutoDepsForTests(null); __setSolverFetchForTests(null); __setCaptchaHoldForTests(null); __setCaptchaSleepForTests(null); __setCaptchaEventSinkForTests(null);
  for (const k of ['IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD', 'PT_CAPTCHA_SOLVER_KEY', 'PT_CAPTCHA_SOLVER_URL']) {
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
  if (DB_READY) {
    await pg`DELETE FROM browser_captcha_solves WHERE org_id = ${ORG}`;
    await pg`DELETE FROM browser_site_routes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM browsers WHERE org_id = ${ORG}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
    for (const k of CFG_KEYS) await pg`DELETE FROM app_config WHERE key = ${k} AND updated_by = ${ACTOR}`;
    for (const r of snapshot) await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key as string}, ${pg.json(r.value as any)}, ${r.updated_by as string}, ${r.updated_at as string}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
  }
  await pg.end();
}, 60_000);

describe('A1: a move to the exit takes a checked exit first', () => {
  dbTest('the exit is checked before anything goes to the host; every grant of the sandbox then uses that exit', async () => {
    const b = await browser();
    const ans = await json(await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct', direct_ok: ['www.amazon.com'] }));
    expect(ans).toEqual({ action: 'reload', egress: 'residential', direct: ['google.com', '*.google.com', 'www.amazon.com'], changed: true, reset: true });
    // Checked before any command reached the host, in the browser's country.
    expect(exits).toEqual([{ browserId: b.id, country: 'US', hostCommandsBefore: 0 }]);
    expect((await commands(b.sid)).map((c) => c.op)).toEqual(['sandbox.egress_policy']);
    const m = await meta(b.sid);
    expect([m.residentialExitKey, m.residentialProvider, m.network?.residential?.country, m.network?.residential?.webOnly]).toEqual([EXIT.key, 'iproyal', 'us', true]);
    // The grant the host gets is the checked exit's session, in the country.
    expect(await grantOf(b.sid)).toEqual({ session: EXIT.key.slice(0, 8), country: 'us' });
    const r = await row(b.id);
    expect(r.proxy).toMatchObject({ type: 'managed', exit_ip: EXIT.ip, country: 'US' });
    expect([r.auto.egress, r.auto.exit, r.auto.changes]).toEqual(['residential', ['www.walmart.com'], 1]);
  });

  dbTest('R1 regression: no exit answering from the country: the browser stays direct, nothing goes to the host, the attempt counts', async () => {
    exitAnswer.v = null;
    const b = await browser();
    const ans = await json(await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }));
    expect(ans).toMatchObject({ action: 'none', code: 'no_exit_in_country', egress: 'direct' });
    expect(await commands(b.sid)).toEqual([]);
    expect((await meta(b.sid)).network).toBeUndefined();
    expect(await grantOf(b.sid)).toBeNull();
    expect([(await row(b.id)).auto.egress, (await row(b.id)).auto.changes, (await row(b.id)).proxy]).toEqual(['direct', 1, null]);
  });

  dbTest('the race keeps only an exit from the country, through the browser\'s own race keys', async () => {
    const asked: Array<{ keys: string[]; country: unknown }> = [];
    const fake = (win: { index: number; country: string } | null) => async (cands: Array<{ key: string; url: string }>, opts: { country?: string | null }) => {
      asked.push({ keys: cands.map((c) => c.key), country: opts.country });
      const w = win && cands[win.index]!;
      return { win: w ? { key: w.key, index: win!.index, ms: 300, ip: '198.51.100.9', country: win!.country, wrongCountry: win!.country !== 'US' } : null, tried: cands.length, seen: [], ms: 300 };
    };
    const id = `brw_${ulid()}`;
    const got = await checkExit(ORG, id, 'US', fake({ index: 1, country: 'US' }) as any);
    expect(got).toMatchObject({ provider: 'iproyal', ip: '198.51.100.9', country: 'US', key: asked[0]!.keys[1] });
    expect(asked[0]!.keys).toHaveLength(4);
    expect(await checkExit(ORG, id, 'US', fake({ index: 0, country: 'FR' }) as any)).toBeNull();
    expect(await checkExit(ORG, id, 'US', fake(null) as any)).toBeNull();
    expect(asked.every((a) => a.country === 'US' && a.keys.join() === asked[0]!.keys.join())).toBe(true);
  });

  dbTest('a browser created with proxy never changes egress; a profile browser is never auto', async () => {
    const fixed = await browser({ auto: start({ egress: 'fixed' }) });
    expect(await json(await call(fixed, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }))).toMatchObject({ action: 'none', code: 'egress_fixed' });
    expect(await commands(fixed.sid)).toEqual([]);
    const e = await autoCreateFields(ORG, { profileId: 'bpf_01M93AAAAAAAAAAAAAAAAAAAAA' }, true).catch((x) => x);
    expect([e.status, e.code]).toEqual([400, 'auto_mode_profile']);
  });
});

describe('A5: a change the host does not confirm is undone on the host too', () => {
  dbTest('R2 regression: the stored policy and the exit go back and are pushed again; no grant; the attempt counts', async () => {
    host.takes = false;
    const b = await browser();
    const ans = await json(await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }));
    expect(ans).toMatchObject({ action: 'none', code: 'egress_apply_failed', egress: 'direct' });
    const m = await meta(b.sid);
    expect(m.network ?? null).toBeNull();
    expect(m.residentialExitKey ?? null).toBeNull();
    // The residential command, then the restore: whichever the host takes last, it ends direct.
    const cmds = await commands(b.sid);
    expect(cmds.map((c) => c.op)).toEqual(['sandbox.egress_policy', 'sandbox.egress_policy']);
    expect(await grantOf(b.sid)).toBeNull();
    const r = await row(b.id);
    expect([r.auto.egress, r.auto.changes, r.proxy]).toEqual(['direct', 1, null]);
  }, 30_000);

  dbTest('failed attempts use up the cap: a host that never confirms cannot drive pushes without end', async () => {
    host.takes = false;
    const b = await browser({ auto: start({ changes: 5 }) });
    expect(await json(await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }))).toMatchObject({ code: 'egress_apply_failed' });
    expect(await json(await call(b, '/egress', { url: 'https://other.example/', signal: 'perimeterx', egress: 'direct' }))).toMatchObject({ code: 'egress_limit' });
    expect((await commands(b.sid)).length).toBe(2);
  }, 30_000);
});

describe('A0: a browser auto moved to the exit never hands the managed exit to the solver', () => {
  dbTest('R3 regression: a Cloudflare challenge after the move is refused needs_own_exit; no solver request carries a provider login', async () => {
    const b = await browser({ captcha: { solve: 'auto' } });
    await call(b, '/egress', { url: 'https://www.example-shop.com/', signal: 'perimeterx', egress: 'direct' });
    expect((await row(b.id)).proxy).toMatchObject({ type: 'managed' });
    const out = await json(await call(b, '/solves', { challenge: { type: 'cloudflare_challenge', url: 'https://www.example-shop.com/' } }));
    expect(out).toMatchObject({ code: 'needs_own_exit' });
    expect(solverBodies.some((s) => s.includes('SENTINEL_ACCOUNT_PASSWORD') || s.includes('SENTINEL_USER'))).toBe(false);
  });
});

describe('A3: a page cannot steer the bypass list or the memory', () => {
  dbTest('a host blocked on the exit goes direct only on a second block, within the per-site cap', async () => {
    const b = await browser({ auto: start({ egress: 'residential', kept: ['google.com', '*.google.com'], exit: ['www.walmart.com'], changes: 1 }) });
    const s1 = 'https://a.shop.example/', s2 = 'https://b.shop.example/', s3 = 'https://c.shop.example/';
    expect(await json(await call(b, '/egress', { url: s1, signal: 'akamai', egress: 'residential' }))).toMatchObject({ action: 'none', code: 'counted' });
    expect(await commands(b.sid)).toEqual([]);
    expect(await json(await call(b, '/egress', { url: s1, signal: 'akamai', egress: 'residential' }))).toMatchObject({ action: 'reload', changed: true, reset: false });
    await call(b, '/egress', { url: s2, signal: 'akamai', egress: 'residential' });
    expect(await json(await call(b, '/egress', { url: s2, signal: 'akamai', egress: 'residential' }))).toMatchObject({ action: 'reload', changed: true });
    await call(b, '/egress', { url: s3, signal: 'akamai', egress: 'residential' });
    expect(await json(await call(b, '/egress', { url: s3, signal: 'akamai', egress: 'residential' }))).toMatchObject({ action: 'none', code: 'direct_cap' });
    expect((await meta(b.sid)).network.residential.bypass).toEqual(expect.arrayContaining(['google.com', 'a.shop.example', 'b.shop.example']));
    expect((await meta(b.sid)).network.residential.bypass).not.toContain('c.shop.example');
  });

  dbTest('R4 regression: /worked writes memory only for a host the browser was moved for, only as residential, only with the grant', async () => {
    const idle = await browser();
    expect((await call(idle, '/egress/worked', { url: 'https://victim.example/' })).status).toBe(409);
    const moved = await browser();
    await call(moved, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' });
    expect((await call(moved, '/egress/worked', { url: 'https://victim.example/' })).status).toBe(409);
    expect((await call(moved, '/egress/worked', { url: WALMART, signal: 'perimeterx' })).status).toBe(200);
    expect(await routes()).toEqual([{ host: 'www.walmart.com', egress: 'residential', ok_count: 1 }]);
    await grant({ captchaSolving: true });
    expect((await call(moved, '/egress/worked', { url: WALMART })).status).toBe(409);
    expect((await routes())[0]).toMatchObject({ ok_count: 1 });
    await grant({ browserAuto: true, captchaSolving: true });
  });
});

describe('A4: one false block does not bill a whole session', () => {
  dbTest('5 clean loads on the exit of hosts that never needed it take the browser back to direct; remembered hosts do not count', async () => {
    const b = await browser();
    await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' });
    await call(b, '/egress/worked', { url: WALMART, signal: 'perimeterx' });
    await pg`INSERT INTO browser_site_routes (org_id, host, egress, country, expires_at) VALUES (${ORG}, 'www.booking.com', 'residential', 'US', now() + interval '1 day') ON CONFLICT DO NOTHING`;
    const stays = await json(await call(b, '/egress/clean', { hosts: ['www.booking.com', 'www.booking.com', 'www.walmart.com', 'a.example', 'b.example'] }));
    expect(stays).toMatchObject({ action: 'none', code: 'stays_on_exit' });
    const back = await json(await call(b, '/egress/clean', { hosts: ['a.example', 'b.example', 'a.example', 'c.example', 'd.example'] }));
    expect(back).toEqual({ action: 'reload', egress: 'direct', direct: [], changed: true, reset: true });
    const m = await meta(b.sid);
    expect(m.network?.residential).toBeUndefined();
    expect(await grantOf(b.sid)).toBeNull();
    const r = await row(b.id);
    expect([r.auto.egress, r.auto.changes, r.proxy]).toEqual(['direct', 2, null]);
    expect(events.map((e) => [e.from, e.to])).toEqual([['direct', 'residential'], ['residential', 'direct']]);
  });
});

describe('A7 and the reports\' bookkeeping', () => {
  dbTest('an agent reads the egress the browser has now, not the one its config was written with', async () => {
    const b = await browser();
    await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' });
    expect(await json(await call(b, '/egress', undefined, 'GET'))).toEqual({ egress: 'residential', country: 'US', direct: ['google.com', '*.google.com'], changes: 1 });
  });

  dbTest('two tabs blocked on the datacenter address at once make one move; the other page is loaded again on the exit', async () => {
    const b = await browser();
    const [x, y] = await Promise.all([
      call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }).then(json),
      call(b, '/egress', { url: 'https://www.bestbuy.com/', signal: 'geo_wall', egress: 'direct' }).then(json),
    ]);
    expect([x.action, y.action]).toEqual(['reload', 'reload']);
    expect([x.changed, y.changed].sort()).toEqual([false, true]);
    expect(exits).toHaveLength(1);
    expect((await row(b.id)).auto.changes).toBe(1);
  });

  dbTest('the token of a browser that is not auto gets no egress; bad input is refused', async () => {
    const captchaOnly = await browser({ auto: null, captcha: { solve: 'auto' } });
    expect((await call(captchaOnly, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' })).status).toBe(409);
    const b = await browser();
    expect((await call(b, '/egress', { url: 'ftp://x', signal: 'perimeterx', egress: 'direct' })).status).toBe(400);
    expect((await call(b, '/egress', { url: WALMART, signal: 'http_403', egress: 'direct' })).status).toBe(400);
  });
});

describe('re-verify findings (reviews/4119.md RE-VERIFY)', () => {
  dbTest('N1 (V3): a change that outlives its fence while a second report fails: the row follows the sandbox onto the exit', async () => {
    const b = await browser();
    exitDelay.ms = 13_000; // the first report's race (a slow race and a wait for the lock stand for it)
    const first = call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }).then(json);
    await new Promise((r) => setTimeout(r, 12_400));
    exitAnswer.v = null; // the second report's race finds no exit in the country
    const second = await json(await call(b, '/egress', { url: 'https://www.bestbuy.com/', signal: 'geo_wall', egress: 'direct' }));
    expect(second).toMatchObject({ action: 'none', code: 'no_exit_in_country' });
    const a = await first;
    expect(a).toMatchObject({ action: 'reload', egress: 'residential' });
    const r = await row(b.id);
    // Before: row {egress: direct, proxy: null} while the sandbox had the residential policy and a grant.
    expect((await meta(b.sid)).network?.residential).toBeTruthy();
    expect(r.auto.egress).toBe('residential');
    expect(r.proxy).toMatchObject({ type: 'managed' });
    expect(r.auto.pending ?? null).toBeNull();
  }, 40_000);

  dbTest('N2: past its residential budget a browser on the exit goes back to direct when the agent asks, and moves no more', async () => {
    const b = await browser();
    expect(await json(await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }))).toMatchObject({ action: 'reload', egress: 'residential' });
    spent.bytes = RESIDENTIAL_BUDGET_BYTES;
    const now = await json(await call(b, '/egress', undefined, 'GET'));
    expect(now).toMatchObject({ egress: 'direct' });
    expect((await meta(b.sid)).network?.residential ?? null).toBeNull();
    expect(events.at(-1)).toMatchObject({ signal: 'byte_budget', from: 'residential', to: 'direct' });
    expect(await json(await call(b, '/egress', { url: 'https://www.bestbuy.com/', signal: 'geo_wall', egress: 'direct' }))).toMatchObject({ action: 'none', code: 'byte_budget' });
    expect(await grantOf(b.sid)).toBeNull();
  });

  dbTest('N5: one org\'s browsers blocked by the same site at once are each moved, one after another, none shed', async () => {
    const fleet = await Promise.all([browser(), browser(), browser()]);
    const answers = await Promise.all(fleet.map((b) => call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct' }).then(json)));
    // Before: the org's one exit-move slot shed the others at once (egress_apply_failed, an attempt spent).
    expect(answers.map((a) => [a.action, a.egress])).toEqual(fleet.map(() => ['reload', 'residential']));
    for (const b of fleet) expect((await row(b.id)).auto.egress).toBe('residential');
  }, 40_000);

  dbTest('N6: a client\'s own network update of an auto browser on the exit keeps the hosts auto keeps direct', async () => {
    const b = await browser();
    await call(b, '/egress', { url: WALMART, signal: 'perimeterx', egress: 'direct', direct_ok: ['www.nytimes.com'] });
    const direct = await autoDirectFor(b.id);
    expect(direct).toEqual(expect.arrayContaining(['google.com', 'www.nytimes.com']));
    const m = await meta(b.sid);
    const upd = browserNetworkUpdate({ ...storedPolicy({ metadata: m } as any)!, residential: { country: 'us', bypass: [] } }, storedPolicy({ metadata: m } as any), direct);
    // Before: the bypass went back to the API host alone, and auto's direct hosts went through the exit.
    expect('policy' in upd && upd.policy.residential?.bypass).toEqual(expect.arrayContaining(['google.com', 'www.nytimes.com']));
  });
});
