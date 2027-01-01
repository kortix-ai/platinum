// First-page block recovery against a REAL Postgres, through the guest's routes (POST
// /v1/browser-captcha/recover and .../recover/result) with the per-browser token: the browser's exit
// moves are counted on its row in one statement and stop at the cap, the switch is recorded on the
// row, the result is remembered per org and host in region_state (and read back by the next browser,
// whose switch looks at the remembered exit first), and nothing is done for a saved profile's browser,
// a browser without the grant, or a host it did not switch for. Only what leaves the control plane is
// stubbed: the race through the provider, the push to the host and the webhook.
//
// Run: `bun test src/browsers/blockRecovery.int.test.ts` (DATABASE_URL at a migrated database)
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, loadConfig, setConfig, __resetPolicyForTest } from '../config';
import { GUEST_PREFIX, captchaGuestRoute, mintCaptchaToken } from './captcha';
import { __setBlockRecoveryDepsForTests, exitsStateKey, routeStateKey } from './blockRecovery';
import type { ExitRaceOutcome } from './exitRace';
import { platformApiHost } from '../api/network';

const ACTOR = 'blockRecovery.int';
const pg = intPg(2);
const CFG_KEYS = [K.ORG_OVERRIDES, K.BROWSERS_ENABLED, K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER] as const;
let snapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
let templateId = '';
const orgs: string[] = [];

// ── what leaves the control plane ──
const net = { raced: [] as string[][], pushed: [] as Array<{ exit: { key: string } | null; bypass: string[] | undefined }>, events: [] as Array<Record<string, unknown>> };
const race = async (cands: Array<{ key: string; url: string }>, opts?: { accept?: (a: any) => unknown }): Promise<ExitRaceOutcome> => {
  net.raced.push(cands.map((c) => c.key));
  const a = { ms: 80, ip: `198.51.100.${net.raced.length}`, country: 'US', timezone: 'America/Chicago' };
  return opts?.accept?.(a) ? { win: null, tried: 1, seen: [], ms: 80, missed: [] }
    : { win: { ...a, key: cands[0]!.key, index: 0, ms: 80, wrongCountry: false }, tried: 1, seen: [], ms: 80, missed: [] };
};

type Fx = { orgId: string; browserId: string; sandboxId: string; token: string };
const API = platformApiHost() ?? 'api.platinum.dev';
const POLICY = { allow: [], domains: [], rules: [], allowDns: [], proxy: true, residential: { country: 'us', bypass: [API], webOnly: true } };
async function fixture(o: { orgId?: string; profile?: boolean; captcha?: boolean } = {}): Promise<Fx> {
  const orgId = o.orgId ?? await makeOrg(pg);
  if (!o.orgId) orgs.push(orgId);
  const sandboxId = await makeSandbox(pg, { orgId, templateId });
  const browserId = `brw_${ulid()}`;
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: browserId, ...(o.profile ? { browser_profile_id: `bpr_${ulid()}` } : {}), network: POLICY } as any)} WHERE id = ${sandboxId}`;
  const cap = mintCaptchaToken(browserId);
  const proxy = { type: 'managed', server: null, authenticated: false, exit_ip: '203.0.113.7', country: 'US', timezone: 'America/Chicago', locale: 'en-US' };
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, captcha, captcha_token_hash, proxy)
           VALUES (${browserId}, ${orgId}, ${sandboxId}, now(), ${o.captcha === false ? null : pg.json({ solve: 'auto' } as any)}, ${cap.hash}, ${pg.json(proxy as any)})`;
  return { orgId, browserId, sandboxId, token: cap.token };
}
async function grant(orgId: string, o: Record<string, unknown>) {
  const cur = ((await pg`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`)[0]?.value ?? {}) as Record<string, unknown>;
  await setConfig(K.ORG_OVERRIDES, { ...cur, [orgId]: o }, ACTOR);
  await loadConfig();
}
const api = (fx: Fx) => async (path: string, body: unknown) => {
  const r = await captchaGuestRoute.request(`${GUEST_PREFIX}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${fx.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as any };
};
const row = async (id: string) => (await pg`SELECT captcha, proxy FROM browsers WHERE id = ${id}`)[0] as { captcha: any; proxy: any };
const memory = async (orgId: string, host: string) => (await pg`SELECT value FROM region_state WHERE key = ${routeStateKey(orgId, host)}`)[0]?.value as any;
const YELP = 'https://www.yelp.com/search?find_desc=pizza';
const exitsOf = async (orgId: string, host: string) => (await pg`SELECT value FROM region_state WHERE key = ${exitsStateKey(orgId, host)}`)[0]?.value as any;

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  await setConfig(K.BROWSERS_ENABLED, true, ACTOR);
  await loadConfig();
  templateId = await makeTemplate(pg);
  __setBlockRecoveryDepsForTests({
    residentialAvailable: async () => true,
    candidates: (_org, _t, keys) => ({ provider: 'brightdata', candidates: keys.map((key) => ({ key, url: 'http://u:p@proxy.invalid:22225' })) }),
    race: race as never,
    setEgress: async (_sid, next, exit) => { net.pushed.push({ exit: exit as never, bypass: next(POLICY as never)?.residential?.bypass }); return true; },
    emit: (_b, p) => { net.events.push(p); },
  });
});
beforeEach(() => { net.raced = []; net.pushed = []; net.events = []; });
afterAll(async () => {
  __setBlockRecoveryDepsForTests(null);
  if (DB_READY) {
    for (const org of orgs) {
      for (const h of ['www.yelp.com', 'www.ebay.com']) await pg`DELETE FROM region_state WHERE key IN (${routeStateKey(org, h)}, ${exitsStateKey(org, h)})`;
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
    if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
    for (const k of CFG_KEYS) await pg`DELETE FROM app_config WHERE key = ${k} AND updated_by = ${ACTOR}`;
    for (const r of snapshot) await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by}, ${r.updated_at}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
    await loadConfig();
  }
  await pg.end();
});

describe('first-page block recovery, through the guest routes', () => {
  dbTest('off without the grant: nothing counted, raced or pushed', async () => {
    const fx = await fixture();
    const r = await api(fx)('/recover', { url: YELP, signal: 'datadome_banned', status: 403, whole: true });
    expect(r).toMatchObject({ status: 200, body: { action: 'none', code: 'recovery_off' } });
    expect((await row(fx.browserId)).captcha.exit_moves).toBeUndefined();
    expect(net.raced.length + net.pushed.length).toBe(0);
  });

  dbTest('a switch: counted and recorded on the row, the new exit pushed; the result remembered for the org and host; the next browser starts on it', async () => {
    const fx = await fixture();
    await grant(fx.orgId, { browserBlockRecovery: true });
    const r = await api(fx)('/recover', { url: YELP, signal: 'datadome_banned', status: 403, whole: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ action: 'reload', route: 'residential', exit_ip: '198.51.100.1', remembered: false });
    const key = net.raced[0]![0]!;
    expect(net.pushed).toEqual([{ exit: expect.objectContaining({ key, provider: 'brightdata' }), bypass: [API] }]);
    let b = await row(fx.browserId);
    expect(b.captcha.exit_moves).toBe(1);
    expect(b.captcha.recovery).toEqual({ host: 'www.yelp.com', route: 'residential', key, provider: 'brightdata' });
    expect(b.proxy.exit_ip).toBe('198.51.100.1');
    expect(net.events).toEqual([expect.objectContaining({ host: 'www.yelp.com', signal: 'datadome_banned', to: 'residential', trigger: 'block_recovery' })]);

    // A host it did not switch for is not remembered.
    expect((await api(fx)('/recover/result', { url: 'https://www.ebay.com/', ok: true })).status).toBe(409);
    const res = await api(fx)('/recover/result', { url: `${YELP}&page=2`, ok: true });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    const m = await memory(fx.orgId, 'www.yelp.com');
    expect(m).toMatchObject({ orgId: fx.orgId, host: 'www.yelp.com', route: 'residential', key, provider: 'brightdata', ok: true });
    expect(m.until).toBeGreaterThan(Date.now() + 50 * 60_000);
    b = await row(fx.browserId);
    expect(b.captcha.recovery).toBeNull();
    // Once: the record is gone.
    expect((await api(fx)('/recover/result', { url: YELP, ok: false })).status).toBe(409);

    // The org's next browser blocked on the same host: the remembered exit, looked at alone, first.
    const fx2 = await fixture({ orgId: fx.orgId });
    const r2 = await api(fx2)('/recover', { url: YELP, signal: 'datadome_challenge', status: 403, whole: true });
    expect(r2.body).toMatchObject({ action: 'reload', route: 'residential', remembered: true });
    expect(net.raced[1]).toEqual([key]);
  });

  dbTest('bounded by the browser\'s exit moves (the cap in one statement)', async () => {
    const fx = await fixture();
    await grant(fx.orgId, { browserBlockRecovery: true });
    await setConfig(K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER, 1, ACTOR); await loadConfig();
    try {
      // Two hosts at once (a repeat for one host answers the switch already made, without a move).
      const go = (host: string) => api(fx)('/recover', { url: `https://${host}/sch/i.html?_nkw=x`, signal: 'akamai_edge', status: 403, whole: true });
      const [a, b] = await Promise.all([go('www.ebay.com'), go('www.ebay.co.uk')]);
      expect([a.body.action, b.body.action].sort()).toEqual(['none', 'reload']);
      expect([a.body.code, b.body.code]).toContain('exit_move_limit');
      expect((await row(fx.browserId)).captcha.exit_moves).toBe(1);
      expect(net.pushed).toHaveLength(1);
    } finally {
      await pg`DELETE FROM app_config WHERE key = ${K.CAPTCHA_MAX_EXIT_MOVES_PER_BROWSER} AND updated_by = ${ACTOR}`; await loadConfig();
    }
  });

  dbTest('direct where the org allows it: the host joins the bypass, no race', async () => {
    const fx = await fixture();
    await grant(fx.orgId, { browserBlockRecovery: true, browserBlockDirect: true });
    const r = await api(fx)('/recover', { url: 'https://www.ebay.com/sch/i.html?_nkw=x', signal: 'akamai_edge', status: 403, whole: true });
    expect(r.body).toEqual({ action: 'reload', route: 'direct', remembered: false });
    expect(net.raced).toEqual([]);
    expect(net.pushed).toEqual([{ exit: null, bypass: [API, 'www.ebay.com'] }]);
    expect((await row(fx.browserId)).captcha.recovery).toEqual({ host: 'www.ebay.com', route: 'direct' });
  });

  dbTest('never a saved profile\'s browser; a browser without CAPTCHA settings has no route at all', async () => {
    const fx = await fixture({ profile: true });
    await grant(fx.orgId, { browserBlockRecovery: true });
    const r = await api(fx)('/recover', { url: YELP, signal: 'datadome_banned', status: 403, whole: true });
    expect(r.body).toMatchObject({ action: 'none', code: 'exit_move_profile' });
    expect((await row(fx.browserId)).captcha.exit_moves).toBeUndefined();
    const fx2 = await fixture({ orgId: fx.orgId, captcha: false });
    expect((await api(fx2)('/recover', { url: YELP, signal: 'datadome_banned', status: 403, whole: true })).status).toBe(401);
    expect(net.pushed).toEqual([]);
  });

  dbTest('the exit ladder: a rung per refusal, each recorded on the row; the refused addresses and the exit that passed kept per org and host; the org\'s next browser races that exit first, another org never sees it', async () => {
    const fx = await fixture();
    await grant(fx.orgId, { browserBlockRecovery: true, browserBlockLadder: true });
    const EBAY = 'https://www.ebay.com/sch/i.html?_nkw=x';
    const ask = (f: Fx, attempt: number) => api(f)('/recover', { url: EBAY, signal: 'akamai_edge', status: 403, whole: true, attempt, budget_ms: 8000 });
    const r1 = await ask(fx, 1);
    expect(r1.body).toEqual({ action: 'reload', route: 'residential', exit_ip: '198.51.100.1', remembered: false });
    const key1 = net.raced[0]![0]!;
    expect((await row(fx.browserId)).captcha.recovery).toEqual({ host: 'www.ebay.com', route: 'residential', key: key1, provider: 'brightdata', n: 1, open: true, ip: '198.51.100.1' });
    // The rung's own repeat (its answer cut by the push): the same switch, no second move.
    expect((await ask(fx, 1)).body).toEqual(r1.body);
    expect((await row(fx.browserId)).captcha.exit_moves).toBe(1);
    // Refused again: reported, then the next rung.
    expect((await api(fx)('/recover/result', { url: EBAY, ok: false })).status).toBe(200);
    expect((await row(fx.browserId)).captcha.recovery).toMatchObject({ n: 1, open: false });
    const r2 = await ask(fx, 2);
    expect(r2.body).toMatchObject({ action: 'reload', route: 'residential', remembered: false });
    const key2 = net.raced.at(-1)![0]!;
    expect((await row(fx.browserId)).captcha).toMatchObject({ exit_moves: 2, recovery: { n: 2, open: true, key: key2 } });
    // Every address the host refused, kept for the org and host: the browser's first exit and the first rung's.
    const ip2 = r2.body.exit_ip as string;
    expect((await exitsOf(fx.orgId, 'www.ebay.com')).failed.map((f: { ip: string }) => f.ip).sort()).toEqual(['198.51.100.1', '203.0.113.7']);
    expect((await api(fx)('/recover/result', { url: EBAY, ok: true })).status).toBe(200);
    const mem = await exitsOf(fx.orgId, 'www.ebay.com');
    expect(mem).toMatchObject({ orgId: fx.orgId, host: 'www.ebay.com', passed: [{ key: key2, provider: 'brightdata', ip: ip2 }] });
    expect(mem.passed[0].until).toBeGreaterThan(Date.now() + 50 * 60_000);
    // Once per rung: the closed record takes no second result.
    expect((await api(fx)('/recover/result', { url: EBAY, ok: true })).status).toBe(409);

    // The org's next browser refused by the same host: the exit that passed, raced first.
    const fx2 = await fixture({ orgId: fx.orgId });
    const before = net.raced.length;
    expect((await ask(fx2, 1)).body).toMatchObject({ action: 'reload', route: 'residential', remembered: true });
    expect(net.raced[before]).toEqual([key2]);
    // Another org with the ladder: nothing of it (fresh keys, its own memory).
    const fx3 = await fixture();
    await grant(fx3.orgId, { browserBlockRecovery: true, browserBlockLadder: true });
    const r3 = await ask(fx3, 1);
    expect(r3.body).toMatchObject({ action: 'reload', remembered: false });
    expect(net.raced.at(-1)).not.toContain(key2);
    expect(await exitsOf(fx3.orgId, 'www.ebay.com')).toMatchObject({ passed: [], failed: [{ ip: '203.0.113.7' }] });
  });

  dbTest('a body the agent could not have sent is refused', async () => {
    const fx = await fixture();
    await grant(fx.orgId, { browserBlockRecovery: true });
    expect((await api(fx)('/recover', { url: 'javascript:alert(1)', signal: 'datadome_banned', whole: true })).status).toBe(400);
    expect((await api(fx)('/recover', { url: YELP, signal: 'cloudflare_challenge', whole: true })).status).toBe(400);
    expect((await api(fx)('/recover', { url: YELP, signal: 'akamai_edge' })).status).toBe(400);
  });
});
