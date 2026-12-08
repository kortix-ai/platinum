// flags.browser_fast_cdp_connect (server.ts, browsers/liveRelay.ts earlyCdpReads): how many sequential
// database round trips a CDP WebSocket upgrade to a browser waits for before its edge leg, against a REAL
// Postgres with every reply held back 10 ms (test/roundTrips.ts), driven as server.ts drives it (liveUpgrade,
// the early reads when the flag is on, resolveSandboxWebSocketUpgrade, tagCdpSocket); and that every verdict
// is the one the default order gives: a revoked token, a token for another sandbox, a forged token, a public
// port, and a handoff started just before the connection, which the connection's socket must know.
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { roundTrips } from './test/roundTrips';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const { resolveSandboxWebSocketUpgrade, forgetRoute } = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');
const { earlyCdpReads, liveUpgrade, tagCdpSocket, _test: relay } = await import('./browsers/liveRelay');
const { insertHandoff } = await import('./browsers/live');
const { BROWSER_PORT } = await import('./browsers/image');
const { K, __setConfigValueForTest, loadConfig } = await import('./config');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const SBXS: string[] = [];
const TOKENS: string[] = [];

/** A running browser sandbox with its CDP port exposed privately (generation 0), on a placed host. */
async function browserBox(isPublic = false): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: `sbx_${ulid()}`, state: 'running' });
  SBXS.push(id);
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ exposures: { [String(BROWSER_PORT)]: { public: isPublic, has_token: !isPublic, generation: 0 } } })},
            exposed_ports = ${pg!.json([BROWSER_PORT])}, internal_ip = '10.42.9.9' WHERE id = ${id}`;
  return id;
}
const cdpRequest = (id: string, token: string | null) => {
  const host = `${BROWSER_PORT}-${id.slice(4).toLowerCase()}.sbx.test`;
  return new Request(`http://${host}/devtools/browser/fastcdp${token ? `?t=${token}` : ''}`, { headers: { host, upgrade: 'websocket' } });
};

/** The upgrade as server.ts runs it up to the edge leg: its verdict, the data's slot released. */
async function upgrade(req: Request, fast: boolean): Promise<string> {
  const live = await liveUpgrade(req);
  if (live instanceof Response) return `${live.status} live`;
  const early = !live && fast ? await earlyCdpReads(req) : undefined;
  const r = await resolveSandboxWebSocketUpgrade(live?.req ?? req, early);
  if (r.kind === 'response') return `${r.response.status} ${r.response.headers.get('x-pt-edge-verdict') ?? (await r.response.text()).match(/(token-required|bad-token|port-not-exposed|no-such-sandbox)/)?.[1] ?? '?'}`;
  try {
    const no = await tagCdpSocket(r.data);
    return no ? `${no.status} tag` : 'upgrade';
  } finally { r.data.release?.(); }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  await loadConfig();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
beforeEach(() => { relay.reset(); });
afterAll(async () => {
  if (!pg) return;
  relay.reset();
  __setConfigValueForTest(K.BROWSER_FAST_CDP_CONNECT, undefined);
  try {
    for (const t of TOKENS) await pg`DELETE FROM token_revocations WHERE token = ${t}`;
    for (const id of SBXS) {
      await pg`DELETE FROM region_state WHERE key = ${`browser.handoff.${id}`}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally { await pg.end(); }
});

/** `n` upgrades, each to its own browser and with its own token, with every reply held back 10 ms. `cold`:
 *  as a connection after a second with no CDP socket open on the process (its route not cached, the last read
 *  of the handoffs over FRESH_MS old; `ackToo`: and this process's ack over its gap, so the poll writes one first).
 *  Hot: the route read and the handoffs read just before. The most round trips any one waited for. */
async function count(fast: boolean, opts: { cold: boolean; ackToo?: boolean }, n = 3) {
  let rt = 0, stmts: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await browserBox();
    const token = await mintHmacToken(id, BROWSER_PORT, 3600, 0);
    if (opts.cold) {
      forgetRoute(id);
      relay.setLastReadAt(0);
      if (opts.ackToo) relay.setAckSentAt(-Infinity);
    } else {
      expect(await upgrade(cdpRequest(id, token), false)).toBe('upgrade'); // the route cached
      relay.markFresh();
    }
    const r = await roundTrips(() => upgrade(cdpRequest(id, token), fast), 10);
    expect(r.result).toBe('upgrade');
    if (r.rt >= rt) { rt = r.rt; stmts = r.stmts.map((x) => `d${x.depth} ${x.sql.slice(0, 100)}`); }
  }
  return { rt, stmts };
}

describe('round trips to a CDP upgrade, 10 ms a reply, flag off then on', () => {
  for (const c of [
    { name: 'cold (no socket open for over 1 s): route, revocation, handoffs read and acked', cold: true, ackToo: false, fastMax: 2 },
    { name: 'cold, this process\'s ack over its gap: the poll writes its ack first', cold: true, ackToo: true, fastMax: 3 },
    { name: 'hot (route cached, handoffs fresh): the revocation read only', cold: false, ackToo: false, fastMax: 1 },
  ]) {
    dbTest(`${c.name}: at most ${c.fastMax} with the flag on`, async () => {
      const out: Record<string, { rt: number; stmts: string[] }> = {};
      for (const fast of [false, true]) {
        relay.reset();
        relay.setAcked(); // a process that has polled before
        out[fast ? 'on' : 'off'] = await count(fast, c);
        console.log(`[fast-cdp] ${c.name}, flag ${fast ? 'on' : 'off'}: ${out[fast ? 'on' : 'off']!.rt} round trips\n  ${out[fast ? 'on' : 'off']!.stmts.join('\n  ')}`);
      }
      expect(out.on!.rt).toBeLessThanOrEqual(c.fastMax);
      if (c.cold) expect(out.on!.rt).toBeLessThan(out.off!.rt);
      else expect(out.on!.rt).toBe(out.off!.rt);
    }, 60_000);
  }
});

describe('every verdict is the default order\'s', () => {
  dbTest('a revoked token is refused; a token for another sandbox and a forged one are refused, and start no read early; a public port upgrades', async () => {
    const a = await browserBox(), b = await browserBox(), pub = await browserBox(true);
    const tokenA = await mintHmacToken(a, BROWSER_PORT, 3600, 0);
    const revoked = await mintHmacToken(a, BROWSER_PORT, 3599, 0);
    TOKENS.push(revoked);
    await pg!`INSERT INTO token_revocations (token, revoked_at, reason) VALUES (${revoked}, now(), 'fast cdp test')`;
    const forged = `${tokenA.split('.')[0]}.${'A'.repeat(43)}`;
    const cases: Array<[string, () => Request]> = [
      ['revoked', () => cdpRequest(a, revoked)],
      ['other sandbox', () => cdpRequest(b, tokenA)],
      ['forged', () => cdpRequest(a, forged)],
      ['no token', () => cdpRequest(a, null)],
      ['public', () => cdpRequest(pub, null)],
      ['valid', () => cdpRequest(a, tokenA)],
    ];
    const seen: Record<string, string[]> = {};
    for (const fast of [false, true]) {
      for (const [name, req] of cases) {
        forgetRoute(a); forgetRoute(b); forgetRoute(pub);
        relay.markFresh();
        (seen[name] ??= []).push(await upgrade(req(), fast));
      }
    }
    expect(seen).toEqual({
      revoked: ['404 bad-token', '404 bad-token'],
      'other sandbox': ['404 bad-token', '404 bad-token'],
      forged: ['404 bad-token', '404 bad-token'],
      'no token': ['404 token-required', '404 token-required'],
      public: ['upgrade', 'upgrade'],
      valid: ['upgrade', 'upgrade'],
    });
    // Nobody without a token this CP signed for the Host's sandbox starts a read.
    for (const req of [cdpRequest(b, tokenA), cdpRequest(a, forged), cdpRequest(a, null)]) {
      relay.setLastReadAt(0);
      const r = await roundTrips(() => earlyCdpReads(req), 10);
      expect([r.result, r.stmts.length]).toEqual([undefined, 0]);
    }
  }, 60_000);

  dbTest('a handoff started just before the connection is known to its socket: flag off and on', async () => {
    for (const fast of [false, true]) {
      relay.reset();
      relay.setAcked();
      const id = await browserBox();
      const token = await mintHmacToken(id, BROWSER_PORT, 3600, 0);
      const now = Date.now();
      const rec = {
        id: `hof_${ulid()}`, browser_id: `brw_${ulid()}`, org_id: ORG, sandbox_id: id, status: 'active' as const, block: 'all' as const,
        instructions: null, link_id: `lnk_${ulid()}`, started_at: new Date(now).toISOString(), expires_at: new Date(now + 600_000).toISOString(),
        ended_at: null, note: null,
      };
      expect(await insertHandoff(rec as any)).toBe(true);
      forgetRoute(id);
      relay.setLastReadAt(0);
      expect(await upgrade(cdpRequest(id, token), fast)).toBe('upgrade');
      expect(relay.gates.get(id)?.id).toBe(rec.id);
    }
  }, 60_000);
});

describe('an early handoff poll whose upgrade is refused', () => {
  dbTest('leaves this process\'s ack row idle within a poll: a process that holds no CDP socket keeps no handoff waiting', async () => {
    relay.reset();
    relay.setAcked(); // a process that has polled before, its ack fresh
    const id = await browserBox();
    const revoked = await mintHmacToken(id, BROWSER_PORT, 3598, 0);
    TOKENS.push(revoked);
    await pg!`INSERT INTO token_revocations (token, revoked_at, reason) VALUES (${revoked}, now(), 'fast cdp idle test')`;
    forgetRoute(id);
    relay.setLastReadAt(0);
    // A token this CP signed: the early poll runs and writes this process's ack row active; the upgrade is then
    // refused, so no socket is tracked and no poll timer starts.
    expect(await upgrade(cdpRequest(id, revoked), true)).toBe('404 bad-token');
    const idleOf = async () => (await pg!`SELECT value->>'idle' AS idle FROM region_state WHERE key = ${relay.ackKey}`)[0]?.idle ?? null;
    const until = Date.now() + 5000;
    let idle = await idleOf();
    while (idle !== 'true' && Date.now() < until) { await new Promise((r) => setTimeout(r, 100)); idle = await idleOf(); }
    // Idle within about a poll (as after the last socket closes), not active until the row goes stale.
    expect(idle).toBe('true');
    expect([relay.sockets.size, relay.lastReadAt()]).toEqual([0, 0]);
  }, 30_000);
});
