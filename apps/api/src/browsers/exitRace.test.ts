// The exit race (exitRace.ts): the probe makes the smallest real request a page would through a
// residential exit (a CONNECT, TLS with the target over it, one GET of the trace that names the
// exit's IP and country), and the race keeps the first session that answers from the asked
// country, hedging with more sessions when the first ones are slow, all within its budget.
// Driven here through local stand-ins: HTTP CONNECT proxies with a chosen delay or answer, in
// front of real TLS servers that answer a trace for a chosen country.
//
// Run: cd apps/api && bun test src/browsers/exitRace.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import net from 'node:net';
import tls from 'node:tls';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXIT_RACE_BUDGET_MS, EXIT_RACE_CANDIDATES, EXIT_RACE_HOLD_MS, EXIT_RACE_LOOKUP_TARGET, EXIT_RACE_TARGET, EXIT_RACE_ZONE_MS, parseTrace, probeExit, raceExits, refusedOutright, startExitRace,
  type ExitAnswer, type ExitRaceOutcome, type ExitTarget,
} from './exitRace';
import { exitRaceSessionKey } from '../residentialProxy';

let dir = '', ca = '', key: Buffer;
const servers = new Map<string, { srv: tls.Server; port: number }>();
const target: ExitTarget = { host: 'localhost', port: 443, path: '/cdn-cgi/trace' };

/** A TLS server that answers every GET with a trace from `country` ('' = no ip line, 'http500' = a 500),
 *  or, for a `country` that is a JSON object, with that object as a lookup's JSON (ipinfo.io's /json). */
async function exitSite(country: string): Promise<number> {
  const had = servers.get(country);
  if (had) return had.port;
  const srv = tls.createServer({ key, cert: ca }, (s) => {
    s.on('error', () => {});
    s.once('data', () => {
      if (country === 'http500') return void s.end('HTTP/1.1 500 No\r\nContent-Length: 0\r\n\r\n');
      if (country.startsWith('{')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${country.length}\r\n\r\n${country}`);
      const body = country ? `fl=1\nh=www.cloudflare.com\nip=203.0.113.${country.charCodeAt(0)}\nts=1\nloc=${country}\ntls=TLSv1.3\n` : 'fl=1\nloc=US\n';
      s.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  servers.set(country, { srv, port });
  return port;
}

type Proxy = { url: string; heads: string[]; closed: number; open: number; close: () => void };
/** A CONNECT proxy that answers `answer` after `delayMs` (or never, with 'stall'), then relays to
 *  the exit site of `country`. */
async function proxy(delayMs: number, answer: 200 | 407 | 502 | 503 | 'stall' = 200, auth = 'u:p', country = 'US'): Promise<Proxy> {
  const p: Proxy = { url: '', heads: [], closed: 0, open: 0, close: () => {} };
  const sitePort = await exitSite(country);
  const srv = net.createServer((c) => {
    p.open++;
    c.on('close', () => { p.closed++; });
    c.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      c.off('data', onData);
      p.heads.push(buf.subarray(0, end).toString());
      if (answer === 'stall') return;
      setTimeout(() => {
        if (c.destroyed) return;
        if (answer !== 200) { c.end(`HTTP/1.1 ${answer} No\r\nContent-Length: 0\r\n\r\n`); return; }
        const up = net.connect({ host: '127.0.0.1', port: sitePort }, () => {
          c.write('HTTP/1.1 200 Connection established\r\n\r\n');
          c.pipe(up); up.pipe(c);
        });
        up.on('error', () => c.destroy());
        c.on('close', () => up.destroy());
      }, delayMs);
    };
    c.on('data', onData);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const at = auth.indexOf(':'), user = auth.slice(0, at), pass = auth.slice(at + 1);
  p.url = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  p.close = () => srv.close();
  return p;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'exit-race-'));
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')]);
  if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
  ca = readFileSync(join(dir, 'cert.pem'), 'utf8');
  key = readFileSync(join(dir, 'key.pem'));
});
afterAll(() => { for (const { srv } of servers.values()) srv.close(); rmSync(dir, { recursive: true, force: true }); });

const trust = () => ({ ca });
const probe = (u: string, t: ExitTarget, ms: number, sig: AbortSignal) => probeExit(u, t, ms, sig, trust());
const cand = (i: number, p: Proxy) => ({ key: String.fromCharCode(97 + i).repeat(16), url: p.url });

test('parseTrace: the exit IP and its country from Cloudflare\'s trace; no IP is no answer', () => {
  expect(parseTrace('fl=1\nip=93.87.1.2\nloc=RS\n')).toEqual({ ip: '93.87.1.2', country: 'RS' });
  expect(parseTrace('ip=2001:db8::1\nloc=XX\n')).toEqual({ ip: '2001:db8::1', country: null });
  expect(parseTrace('ip=1.2.3.4\n')).toEqual({ ip: '1.2.3.4', country: null });
  expect(parseTrace('loc=US\n')).toBeNull();
  expect(parseTrace('ip=<script>\n')).toBeNull();
});

describe('probeExit', () => {
  test('a CONNECT with the grant\'s credentials, a checked TLS handshake and one GET: resolves its time, the exit IP and country', async () => {
    const p = await proxy(50, 200, 'us@r:p:ss/w', 'BA');
    const a = await probeExit(p.url, target, 5000, undefined, trust());
    expect(a.ms).toBeGreaterThanOrEqual(45);
    expect(a.ms).toBeLessThan(3000);
    expect(a).toMatchObject({ ip: `203.0.113.${'B'.charCodeAt(0)}`, country: 'BA' });
    expect(p.heads[0]).toStartWith('CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n');
    expect(p.heads[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from('us@r:p:ss/w').toString('base64')}`);
    p.close();
  });

  test('a refused CONNECT, an untrusted certificate, a 500, an answer with no IP, a stall and an abort each reject, and close', async () => {
    const refused = await proxy(0, 502);
    await expect(probeExit(refused.url, target, 5000, undefined, trust())).rejects.toThrow(/answered 502/);
    const auth = await proxy(0, 407);
    await expect(probeExit(auth.url, target, 5000, undefined, trust())).rejects.toThrow(/answered 407/);
    const ok = await proxy(0);
    await expect(probeExit(ok.url, target, 5000)).rejects.toThrow(); // no test CA: the certificate is checked
    const five = await proxy(0, 200, 'u:p', 'http500');
    await expect(probeExit(five.url, target, 5000, undefined, trust())).rejects.toThrow(/answered 500/);
    const noIp = await proxy(0, 200, 'u:p', '');
    await expect(probeExit(noIp.url, target, 5000, undefined, trust())).rejects.toThrow(/no exit IP/);
    const stall = await proxy(0, 'stall');
    const t0 = Date.now();
    await expect(probeExit(stall.url, target, 300, undefined, trust())).rejects.toThrow(/no answer within 300 ms/);
    expect(Date.now() - t0).toBeLessThan(2000);
    const ac = new AbortController();
    const pending = probeExit(stall.url, target, 10_000, ac.signal, trust());
    setTimeout(() => ac.abort(), 100);
    await expect(pending).rejects.toThrow(/aborted/);
    await Bun.sleep(100);
    expect(stall.closed).toBe(stall.open);
    for (const p of [refused, auth, ok, five, noIp, stall]) p.close();
  });

  test('a URL that is not http://host:port is refused before any dial', async () => {
    await expect(probeExit('socks5://127.0.0.1:1', target, 1000)).rejects.toThrow(/unusable/);
    await expect(probeExit('not a url', target, 1000)).rejects.toThrow(/unusable/);
  });
});

describe('raceExits', () => {
  test('the first answer from the asked country wins at that moment, and the slower one is closed', async () => {
    const slow = await proxy(1200, 200, 'u:p', 'BA'), fast = await proxy(30, 200, 'u:p', 'BA');
    const t0 = Date.now();
    const o = await raceExits([cand(0, slow), cand(1, fast)], { target, budgetMs: 5000, hedgeMs: 3000, country: 'ba', probe });
    expect(o.win).toMatchObject({ key: 'b'.repeat(16), index: 1, country: 'BA', wrongCountry: false });
    expect(o.tried).toBe(2);
    expect(Date.now() - t0).toBeLessThan(1000);
    await Bun.sleep(100);
    expect(slow.closed).toBe(slow.open); // aborted when the other won, not left to finish
    slow.close(); fast.close();
  });

  test('an exit from another country does not win while one from the asked country may still answer', async () => {
    const wrong = await proxy(20, 200, 'u:p', 'DE'), right = await proxy(400, 200, 'u:p', 'MK');
    const o = await raceExits([cand(0, wrong), cand(1, right)], { target, budgetMs: 5000, hedgeMs: 3000, country: 'MK', probe });
    expect(o.win).toMatchObject({ index: 1, country: 'MK', wrongCountry: false });
    wrong.close(); right.close();
  });

  test('only exits from another country: the first of them, marked, once every try is over', async () => {
    const a = await proxy(20, 200, 'u:p', 'DE'), b = await proxy(60, 200, 'u:p', 'AT');
    const o = await raceExits([cand(0, a), cand(1, b)], { target, budgetMs: 5000, hedgeMs: 3000, country: 'ME', probe });
    expect(o.win).toMatchObject({ index: 0, country: 'DE', wrongCountry: true });
    expect(o.seen).toHaveLength(2);
    a.close(); b.close();
  });

  test('the hedge: slow first sessions get two more beside them at hedgeMs, and the fastest of all wins', async () => {
    const s1 = await proxy(0, 'stall'), s2 = await proxy(0, 'stall'), h1 = await proxy(50, 200, 'u:p', 'AL'), h2 = await proxy(2000, 200, 'u:p', 'AL');
    const t0 = Date.now();
    const o = await raceExits([cand(0, s1), cand(1, s2), cand(2, h1), cand(3, h2)], { target, budgetMs: 4000, hedgeMs: 300, country: 'AL', probe });
    const took = Date.now() - t0;
    expect(o.win).toMatchObject({ index: 2, country: 'AL' });
    expect(o.tried).toBe(4);
    expect(took).toBeGreaterThanOrEqual(300);
    expect(took).toBeLessThan(1500);
    await Bun.sleep(100);
    for (const p of [s1, s2, h2]) expect(p.closed).toBe(p.open);
    for (const p of [s1, s2, h1, h2]) p.close();
  });

  test('first sessions that fail at once start the rest before the hedge', async () => {
    const r1 = await proxy(0, 502), r2 = await proxy(0, 502), good = await proxy(30, 200, 'u:p', 'RS');
    const t0 = Date.now();
    const o = await raceExits([cand(0, r1), cand(1, r2), cand(2, good)], { target, budgetMs: 4000, hedgeMs: 2500, country: 'RS', probe });
    expect(o.win).toMatchObject({ index: 2, country: 'RS' });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(o.seen[0]).toMatch(/answered 502/);
    for (const p of [r1, r2, good]) p.close();
  });

  test('a target the provider refuses on every session at once: no winner, each try its status, the refusal read back', async () => {
    // IPRoyal `_city-newyork` on Dev 2026-12-06: 503 within ~80 ms on every session.
    const ps = await Promise.all([0, 1, 2, 3].map(() => proxy(0, 503)));
    const t0 = Date.now();
    const o = await raceExits(ps.map((p, i) => cand(i, p)), { target, budgetMs: 4000, hedgeMs: 2500, country: 'RS', probe });
    expect(o.win).toBeNull();
    expect(o.tried).toBe(4);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(refusedOutright(o.seen)).toBe(503);
    for (const p of ps) p.close();
  });

  test('refusedOutright: only when every try was an error status from the proxy', () => {
    expect(refusedOutright(['the proxy answered 503 after 79 ms', 'the proxy answered 503 after 33 ms'])).toBe(503);
    expect(refusedOutright(['the proxy answered 502 after 900 ms', 'no answer within 4000 ms after 4000 ms'])).toBeNull();
    expect(refusedOutright(['the proxy answered 503 after 79 ms', 'ipinfo.io answered 429 after 300 ms'])).toBeNull();
    expect(refusedOutright([])).toBeNull();
    // A try never started leaves a hole: the started ones decide.
    const holes: string[] = [];
    holes[1] = 'the proxy answered 407 after 12 ms';
    expect(refusedOutright(holes)).toBe(407);
  });

  test('the worst case is the budget: every session stalls, the race ends with no winner within it, all closed', async () => {
    const ps = await Promise.all([0, 1, 2, 3].map(() => proxy(0, 'stall')));
    const t0 = Date.now();
    const o: ExitRaceOutcome = await raceExits(ps.map((p, i) => cand(i, p)), { target, budgetMs: 800, hedgeMs: 200, country: 'BA', probe });
    const took = Date.now() - t0;
    expect(o.win).toBeNull();
    expect(o.tried).toBe(4);
    expect(took).toBeGreaterThanOrEqual(780);
    expect(took).toBeLessThan(1300);
    await Bun.sleep(100);
    for (const p of ps) { expect(p.closed).toBe(p.open); p.close(); }
  });

  test('a failed candidate is passed over; none at all is no winner, at once', async () => {
    const bad = await proxy(0, 502), good = await proxy(200);
    expect((await raceExits([cand(0, bad), cand(1, good)], { target, budgetMs: 5000, probe })).win?.key).toBe('b'.repeat(16));
    const t0 = Date.now();
    const o = await raceExits([cand(0, bad)], { target, budgetMs: 5000, probe });
    expect(o.win).toBeNull();
    expect(o.tried).toBe(1);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await raceExits([], { target, probe })).toEqual({ win: null, tried: 0, seen: [], ms: 0, missed: [] });
    for (const p of [bad, good]) p.close();
  });
});

describe('startExitRace', () => {
  const BRW = 'brw_01KZ00000000000000000000AA';
  const on = () => true;
  const yes = async () => true;
  const plan = (_org: string, _country: unknown, keys: string[]) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) });
  const won = (c: Array<{ key: string }>, i: number): ExitRaceOutcome => ({
    win: { key: c[i]!.key, index: i, ms: 321, ip: '198.51.100.9', country: 'US', wrongCountry: false }, tried: 2, seen: ['x', 'y'], ms: 321,
  });

  test('only a managed-proxy browser without a profile, of an org that has the race', () => {
    expect(startExitRace('org_a', BRW, { country: 'US' }, null, { enabled: () => false, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, null, null, { enabled: on, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, { country: 'US' }, 'bpf_01KZ00000000000000000000AA', { enabled: on, candidates: plan })).toBeNull();
    expect(startExitRace('org_a', BRW, { country: 'US' }, null, { enabled: on, candidates: () => null })).toBeNull();
  });

  test('races the browser\'s own candidate sessions in the proxy\'s country, records the winner with its provider, and answers it', async () => {
    let asked: { country: unknown; keys: string[] } | null = null;
    let raceCountry: string | null | undefined;
    const recorded: unknown[] = [];
    const race = startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, now: () => 1_000,
      candidates: (o, country, keys) => { asked = { country, keys }; return plan(o, country, keys); },
      race: async (c, opts) => { raceCountry = opts?.country; return won(c, 1); },
      record: async (sid, w) => { recorded.push([sid, w]); return true; },
    })!;
    expect(race.until).toBe(1_000 + EXIT_RACE_HOLD_MS);
    expect(EXIT_RACE_HOLD_MS).toBeGreaterThan(EXIT_RACE_BUDGET_MS);
    expect(asked!.country).toBe('us');
    expect(asked!.keys).toEqual(Array.from({ length: EXIT_RACE_CANDIDATES }, (_, i) => exitRaceSessionKey(BRW, i)));
    expect(new Set(asked!.keys).size).toBe(EXIT_RACE_CANDIDATES);
    const s = await race.settle('sbx_a');
    expect(raceCountry).toBe('us');
    expect(recorded).toEqual([['sbx_a', { key: exitRaceSessionKey(BRW, 1), provider: 'iproyal' }]]);
    expect(s).toMatchObject({ kept: true, tried: 2, country: 'US', win: { ip: '198.51.100.9', country: 'US', provider: 'iproyal' } });
  });

  test('a winner the sandbox could not keep is answered as not kept', async () => {
    const s = await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async (c) => won(c, 0), record: async () => false,
    })!.settle('sbx_a');
    expect(s.kept).toBe(false);
    expect(s.win?.ip).toBe('198.51.100.9');
  });

  test('an org the residential gates refuse races nothing: no winner and nothing tried', async () => {
    let raced = 0;
    const recorded: unknown[] = [];
    const s = await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: async () => false, candidates: plan,
      race: async () => { raced++; return { win: null, tried: 0, seen: [], ms: 0 }; }, record: async (sid, w) => { recorded.push([sid, w]); return true; },
    })!.settle('sbx_a');
    expect(raced).toBe(0);
    expect(recorded).toEqual([['sbx_a', null]]);
    expect(s).toMatchObject({ win: null, kept: false, tried: 0 });
  });

  test('no winner records the end of the race only and answers what was tried; a race that throws counts as nothing tried', async () => {
    const recorded: unknown[] = [];
    const record = async (sid: string, w: unknown) => { recorded.push([sid, w]); return true; };
    const none = await startExitRace('org_a', BRW, { country: 'BA' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async () => ({ win: null, tried: 4, seen: ['a', 'b', 'c', 'd'], ms: 4000 }), record,
    })!.settle('sbx_a');
    const threw = await startExitRace('org_a', BRW, { country: null }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async () => { throw new Error('x'); }, record,
    })!.settle('sbx_b');
    expect(recorded).toEqual([['sbx_a', null], ['sbx_b', null]]);
    expect(none).toMatchObject({ win: null, tried: 4, country: 'BA' });
    expect(threw).toMatchObject({ win: null, tried: 0 });
  });
});

// Dev 2026-12-06 (managed US): with the race the page's zone matched the exit 4 of 11 times, without it 11 of
// 11. An untargeted race reads Cloudflare's trace, which names no zone, so the browser kept the zone drawn at the
// create. The winner's zone now comes from one lookup through its own session, started as it wins.
describe('the winner\'s zone', () => {
  const BRW = 'brw_01KZ00000000000000000000AA';
  const on = () => true;
  const yes = async () => true;
  const plan = (_org: string, _country: unknown, keys: string[]) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) });
  const won = (c: Array<{ key: string }>, i: number, extra: object = {}): ExitRaceOutcome => ({
    win: { key: c[i]!.key, index: i, ms: 321, ip: '198.51.100.9', country: 'US', wrongCountry: false, ...extra }, tried: 2, seen: ['x', 'y'], ms: 321,
  });
  const answer = (o: Partial<ExitAnswer>): ExitAnswer => ({ ms: 90, ip: '198.51.100.9', country: 'US', ...o });

  test('an untargeted winner gets its zone, city, region and AS number from one lookup through its own session; its record does not wait', async () => {
    const asked: string[] = [];
    const recorded: unknown[] = [];
    let release = (_a: ExitAnswer) => {};
    const race = startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async (c) => won(c, 1),
      record: async (sid, w) => { recorded.push([sid, w]); return true; },
      zone: (url) => { asked.push(url); return new Promise((r) => { release = r; }); },
    })!;
    const settled = race.settle('sbx_a');
    await Bun.sleep(20);
    // Recorded on the sandbox while the lookup is still out: a grant's wait is not stretched by it.
    expect(recorded).toEqual([['sbx_a', { key: exitRaceSessionKey(BRW, 1), provider: 'iproyal' }]]);
    expect(asked).toEqual([`http://u:p@127.0.0.1:1/${exitRaceSessionKey(BRW, 1)}`]);
    release(answer({ timezone: 'America/Chicago', city: 'Chicago', region: 'Illinois', asn: 7922 }));
    const s = await settled;
    expect(s.win).toMatchObject({ ip: '198.51.100.9', country: 'US', timezone: 'America/Chicago', city: 'Chicago', region: 'Illinois', asn: 7922 });
    expect(EXIT_RACE_ZONE_MS).toBeLessThan(EXIT_RACE_BUDGET_MS);
    // The default lookup is the guest's own exit check's: the JSON lookup (ipinfo), not the trace.
    expect(EXIT_RACE_LOOKUP_TARGET).toMatchObject({ host: 'ipinfo.io', format: 'json' });
  });

  test('a lookup that left through another exit, failed or named no zone leaves the zone unknown; the winner stands', async () => {
    for (const zone of [async () => answer({ ip: '203.0.113.7', timezone: 'America/Denver' }), async () => { throw new Error('504'); }, async () => answer({})]) {
      const s = await startExitRace('org_a', BRW, { country: 'US' }, null, {
        enabled: on, allowed: yes, candidates: plan, race: async (c) => won(c, 0), record: async () => true, zone,
      })!.settle('sbx_a');
      expect(s.win).toMatchObject({ ip: '198.51.100.9', country: 'US' });
      expect(s.win?.timezone ?? null).toBeNull();
      expect(s.kept).toBe(true);
    }
  });

  test('no lookup for a winner that named its zone (a targeted race), one from another country, or no winner', async () => {
    let lookups = 0;
    const zone = async () => { lookups++; return answer({ timezone: 'America/Denver' }); };
    const named = await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async (c) => won(c, 0, { timezone: 'America/Los_Angeles' }), record: async () => true, zone,
    })!.settle('sbx_a');
    expect(named.win?.timezone).toBe('America/Los_Angeles');
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async (c) => won(c, 0, { country: 'CA', wrongCountry: true }), record: async () => true, zone,
    })!.settle('sbx_a');
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: on, allowed: yes, candidates: plan, race: async () => ({ win: null, tried: 4, seen: [], ms: 4000 }), record: async () => true, zone,
    })!.settle('sbx_a');
    expect(lookups).toBe(0);
  });
});

// Targeting (#4052) on the race: a targeted proxy (a state, city, ASN or the mobile pool) races the
// targeted session, looks each exit up in full with the same one GET, and passes over an exit outside
// the target inside the same budget, as one from another country. Nothing is added to an untargeted race.
describe('a targeted race', () => {
  const lookup = (o: Record<string, unknown>) => JSON.stringify({ ip: '198.51.100.7', city: 'Los Angeles', region: 'California', country: 'US', timezone: 'America/Los_Angeles', ...o });
  const jsonTarget: ExitTarget = { host: 'localhost', port: 443, path: '/json', format: 'json' };

  test('the lookup the guest\'s check makes, through the exit: its IP, country, zone, city, region and AS number', async () => {
    expect(EXIT_RACE_LOOKUP_TARGET).toMatchObject({ host: 'ipinfo.io', port: 443, path: '/json', format: 'json' });
    const p = await proxy(10, 200, 'u:p', lookup({ org: 'AS7922 Comcast Cable Communications, LLC' }));
    const a = await probeExit(p.url, jsonTarget, 5000, undefined, trust());
    expect(a).toMatchObject({ ip: '198.51.100.7', country: 'US', timezone: 'America/Los_Angeles', city: 'Los Angeles', region: 'California', asn: 7922 });
    // A lookup that names no IP is no answer.
    const none = await proxy(10, 200, 'u:p', JSON.stringify({ country: 'US' }));
    await expect(probeExit(none.url, jsonTarget, 5000, undefined, trust())).rejects.toThrow(/no exit IP/);
    p.close(); none.close();
  });

  test('an exit in the country but outside the target is passed over for one inside it; with none inside, no winner and why', async () => {
    const outside = await proxy(10, 200, 'u:p', lookup({ ip: '198.51.100.1', org: 'AS701 Verizon' }));
    const inside = await proxy(250, 200, 'u:p', lookup({ ip: '198.51.100.2', org: 'AS7922 Comcast' }));
    const accept = (a: ExitAnswer) => (a.asn === 7922 ? null : { code: 'proxy_exit_asn_mismatch' as const, message: `AS${a.asn}` });
    const o = await raceExits([cand(0, outside), cand(1, inside)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, accept });
    expect(o.win).toMatchObject({ index: 1, ip: '198.51.100.2', asn: 7922, wrongCountry: false });
    expect(o.missed).toEqual([{ code: 'proxy_exit_asn_mismatch', message: 'AS701' }]);
    expect(o.seen[0]).toContain('AS701 (proxy_exit_asn_mismatch)');
    // Every exit outside: the race ends as soon as every try answered, not at the budget, and keeps none.
    const t0 = Date.now();
    const all = await raceExits([cand(0, outside)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, accept });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect([all.win, all.missed?.length]).toEqual([null, 1]);
    outside.close(); inside.close();
  });

  const BRW = 'brw_01KZ00000000000000000000AB';
  const won = (c: Array<{ key: string }>): ExitRaceOutcome => ({
    win: { key: c[0]!.key, index: 0, ms: 300, ip: '198.51.100.2', country: 'US', timezone: 'America/Los_Angeles', city: 'Los Angeles', region: 'California', asn: 7922, wrongCountry: false },
    tried: 2, seen: ['198.51.100.1 US AS701 (proxy_exit_asn_mismatch) in 120 ms', '198.51.100.2 US AS7922 in 300 ms'], ms: 300,
    missed: [{ code: 'proxy_exit_asn_mismatch', message: 'AS701' }],
  });

  test('startExitRace hands the candidates the whole target, races the lookup with the target\'s own check, and answers the exit in full', async () => {
    let asked: unknown;
    let raceOpts: Parameters<typeof raceExits>[1];
    const race = startExitRace('org_a', BRW, { country: 'US', target: { state: 'US-CA', asn: 7922, strict_target: true } }, null, {
      enabled: () => true, allowed: async () => true,
      candidates: (_o, t, keys) => { asked = t; return { provider: 'brightdata', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }; },
      race: async (c, o) => { raceOpts = o; return won(c); },
      record: async () => true,
    })!;
    const s = await race.settle('sbx_t');
    expect(asked).toEqual({ country: 'us', state: 'US-CA', asn: 7922, strict_target: true });
    expect(raceOpts!.target).toBe(EXIT_RACE_LOOKUP_TARGET);
    // The check is the exit check's own (exitTargetRefusal): AS701 is refused, AS7922 in Los Angeles passes,
    // and with strict_target an exit placed in another state is refused.
    const a = (o: Partial<ExitAnswer>): ExitAnswer => ({ ms: 1, ip: '198.51.100.9', country: 'US', ...o });
    expect(raceOpts!.accept!(a({ asn: 701, region: 'California' }))?.code).toBe('proxy_exit_asn_mismatch');
    expect(raceOpts!.accept!(a({ asn: 7922, region: 'California', city: 'Los Angeles' }))).toBeNull();
    expect(raceOpts!.accept!(a({ asn: 7922, region: 'Texas', city: 'Austin' }))?.code).toBe('proxy_exit_outside_target');
    expect(s).toMatchObject({ kept: true, missed: [{ code: 'proxy_exit_asn_mismatch' }], win: { ip: '198.51.100.2', asn: 7922, city: 'Los Angeles', region: 'California', timezone: 'America/Los_Angeles' } });
  });

  test('the quality filter: a hosting network\'s exit is held back for a consumer line answering later, and taken only when nothing else answered', async () => {
    const hosting = await proxy(10, 200, 'u:p', lookup({ ip: '154.6.49.203', org: 'AS21743 Atlas Networks Corporation' }));
    const consumer = await proxy(250, 200, 'u:p', lookup({ ip: '76.89.108.134', org: 'AS20001 Charter Communications Inc' }));
    const prefer = (a: ExitAnswer) => (a.asn === 21743 ? 'hosting' : null);
    const o = await raceExits([cand(0, hosting), cand(1, consumer)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, prefer });
    expect(o.win).toMatchObject({ index: 1, ip: '76.89.108.134', asn: 20001 });
    expect(o.win!.soft).toBeUndefined();
    expect(o.seen[0]).toContain('(held back: hosting)');
    // Only the hosting exit answers: it wins, marked, once every try is over (never no winner for it).
    const only = await raceExits([cand(0, hosting)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, prefer });
    expect(only.win).toMatchObject({ index: 0, ip: '154.6.49.203', soft: 'hosting', wrongCountry: false });
    expect(only.missed).toEqual([]);
    hosting.close(); consumer.close();
  });

  test('startExitRace with the quality filter: an untargeted race reads the lookup (AS number) instead of the trace and holds hosting exits back', async () => {
    let raceOpts: Parameters<typeof raceExits>[1];
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: () => true, allowed: async () => true, hosting: () => true,
      candidates: (_o, _t, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }),
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true,
    })!.settle('sbx_h');
    expect(raceOpts!.target).toBe(EXIT_RACE_LOOKUP_TARGET);
    expect(raceOpts!.accept).toBeUndefined();
    const a = (asn: number): ExitAnswer => ({ ms: 1, ip: '198.51.100.9', country: 'US', asn });
    expect(raceOpts!.prefer!(a(62816))).toContain('AS62816');
    expect(raceOpts!.prefer!(a(7922))).toBeNull();
  });

  test('the zone preference: an exit outside the country\'s preferred zones is held back for one in them answering later, and taken only when nothing else answered', async () => {
    const west = await proxy(10, 200, 'u:p', lookup({ ip: '174.67.158.168', timezone: 'America/Los_Angeles', org: 'AS22773 Cox Communications Inc.' }));
    const east = await proxy(250, 200, 'u:p', lookup({ ip: '24.0.101.62', timezone: 'America/New_York', city: 'Hightstown', region: 'New Jersey', org: 'AS7922 Comcast Cable Communications, LLC' }));
    let raceOpts: Parameters<typeof raceExits>[1];
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: () => true, allowed: async () => true, hosting: () => false, zones: () => new Set(['America/New_York', 'America/Chicago']),
      candidates: (_o, _t, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }),
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true,
    })!.settle('sbx_z');
    expect(raceOpts!.target).toBe(EXIT_RACE_LOOKUP_TARGET);
    const o = await raceExits([cand(0, west), cand(1, east)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, prefer: raceOpts!.prefer });
    expect(o.win).toMatchObject({ index: 1, ip: '24.0.101.62', timezone: 'America/New_York' });
    expect(o.win!.soft).toBeUndefined();
    expect(o.seen[0]).toContain('(held back: zone America/Los_Angeles is not preferred)');
    // Only the West-coast exit answers: it wins, marked, once every try is over (never no exit for it).
    const only = await raceExits([cand(0, west)], { target: jsonTarget, country: 'us', budgetMs: 3000, probe, prefer: raceOpts!.prefer });
    expect(only.win).toMatchObject({ index: 0, ip: '174.67.158.168', soft: 'zone America/Los_Angeles is not preferred', wrongCountry: false });
    west.close(); east.close();
  });

  test('the zone preference with the quality filter: either one holds an exit back; an answer that names no zone is not held back', async () => {
    let raceOpts: Parameters<typeof raceExits>[1];
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: () => true, allowed: async () => true, hosting: () => true, zones: () => new Set(['America/New_York']),
      candidates: (_o, _t, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }),
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true,
    })!.settle('sbx_zh');
    const a = (asn: number, timezone?: string): ExitAnswer => ({ ms: 1, ip: '198.51.100.9', country: 'US', asn, ...(timezone ? { timezone } : {}) });
    expect(raceOpts!.prefer!(a(7922, 'America/New_York'))).toBeNull();
    expect(raceOpts!.prefer!(a(7922, 'America/Denver'))).toBe('zone America/Denver is not preferred');
    expect(raceOpts!.prefer!(a(21743, 'America/New_York'))).toContain('AS21743');
    expect(raceOpts!.prefer!(a(7922))).toBeNull();
  });

  test('the zone preference never holds back a targeted race\'s exit (the client named the place), and is off with no zones', async () => {
    let asked = 0;
    let raceOpts: Parameters<typeof raceExits>[1];
    await startExitRace('org_a', BRW, { country: 'US', target: { state: 'US-CA' } }, null, {
      enabled: () => true, allowed: async () => true, hosting: () => false, zones: () => { asked++; return new Set(['America/New_York']); },
      candidates: (_o, _t, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }),
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true,
    })!.settle('sbx_zt');
    expect(asked).toBe(0);
    expect(raceOpts!.prefer).toBeUndefined();
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: () => true, allowed: async () => true, hosting: () => false, zones: () => null,
      candidates: (_o, _t, keys) => ({ provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }),
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true,
    })!.settle('sbx_z0');
    expect(raceOpts).toEqual({ country: 'us' });
  });

  test('an untargeted race is #4106\'s: the country alone to the candidates, Cloudflare\'s trace, no target check', async () => {
    let asked: unknown;
    let raceOpts: Parameters<typeof raceExits>[1];
    await startExitRace('org_a', BRW, { country: 'US' }, null, {
      enabled: () => true, allowed: async () => true,
      candidates: (_o, t, keys) => { asked = t; return { provider: 'iproyal', candidates: keys.map((key) => ({ key, url: `http://u:p@127.0.0.1:1/${key}` })) }; },
      race: async (c, o) => { raceOpts = o; return won(c); }, record: async () => true, hosting: () => false,
    })!.settle('sbx_u');
    expect(asked).toBe('us');
    expect(raceOpts).toEqual({ country: 'us' });
    expect(EXIT_RACE_TARGET.path).toBe('/cdn-cgi/trace');
  });
});
