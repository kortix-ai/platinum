// The exit race (flags.browser_exit_race, limits.org_overrides[org].browserExitRace).
//
// A managed-proxy browser leaves through one residential exit for its whole session: the
// provider keeps one exit per session key (residentialProxy.ts residentialSessionKey). How
// fast that exit is decides how fast every page is, and it differs a lot from one exit to
// the next. Measured on Dev, 2026-12-05 (managed US, 39 fresh browsers, one create at a
// time): Chromium's first connection, CONNECT + TLS through the exit, took 0.36-15.8 s,
// p50 0.87 s, p90 1.6 s; one round trip through it took 107-707 ms; and an exit that was
// slow for the first page was slow for the next one (round trips of the first and a later
// origin correlate at 0.70). The tail is the provider: a CONNECT answered 504 after seconds
// and was tried again (host-agent "residential proxy answered 504"), or the first page failed
// with ERR_CONNECTION_CLOSED. Keeping the faster of two exits (emulated with two browsers,
// n = 9-10 per arm) took the first navigation's commit from p50 1717 to 1165 ms headless and
// 2107 to 1152 ms headful, and its p90 from 9085 to 2153 ms headful.
//
// So a create with the race on asks the provider for fresh sessions from the control plane as
// soon as the create starts, and through each one makes the smallest real request a page would:
// a CONNECT to EXIT_RACE_TARGET, a TLS handshake (certificate checked), and one GET of
// Cloudflare's trace, which answers the exit's IP and country (`ip=`, `loc=`). Two sessions start
// at once; if neither has answered by EXIT_RACE_HEDGE_MS, two more start beside them. The first
// session that answers from the asked country is the browser's, at that moment, and every other
// connection is closed. A session that answers from another country is kept only as a last
// resort: when nothing from the asked country has answered by the end. The whole race ends
// within EXIT_RACE_BUDGET_MS. Its answer IS the create's exit check (proxy.ts applyProxy `exit`):
// the browser's exit IP and country come from it, and no lookup runs in the guest.
//
// The tail this bounds (Prod, 2026-12-05 13:00Z, managed BA): a create took 29.8 s, its exit IP
// unknown. One guest lookup through the exit (ipinfo.io) waited out its 15 s, then the check URL
// took the rest; the host's CONNECT through the provider may take 15 s and be tried once more.
// With the race on, a create that gets no exit from the asked country, nor any, within the budget
// gives the race up for one fresh session of the sandbox's own, checked in the guest (service.ts
// exitStep); with that one dead too it fails with proxy_exit_unreachable naming the country and what
// each try saw.
//
// The race runs beside the restore, so the create waits only for what is left of it once the
// guest is up; the host's first grant of the sandbox waits for the winner
// (residentialGrants.ts settleExitRaces), at most until EXIT_RACE_HOLD_MS after the create began.
//
// Not raced: a browser from a saved profile (its exit is the profile's, by design: its create
// runs the guest's lookup and check side by side instead, proxy.ts `parallel`), a custom proxy,
// any create while no provider would grant a new session, and an org that may not use the
// residential proxy (the grant's own gates: budget, credit, payment).

import net from 'node:net';
import tls from 'node:tls';
import { browserExitRaceEnabled, exitHostingFilterEnabled, exitPreferredZones } from '../config';
import { creditGateBlockReason } from '../billingGate';
import { exitRaceCandidates, recordExitRace, residentialBudgetRefusal, residentialProxyPaidFor } from '../residentialGrants';
import { exitRaceSessionKey } from '../residentialProxy';
import { exitTargetRefusal, hasTargeting, targetOf, type ResidentialTarget } from '../residentialTargeting';
import { parseLookup, parseTrace } from './geo';
import { hostingReason } from './exitQuality';

export { parseTrace };

/** How many sessions a create may race in all: the first wave, then the hedge. Each costs one
 *  CONNECT, one TLS handshake and one small GET (~7 KB through the provider). */
export const EXIT_RACE_CANDIDATES = 4;
/** How many start at once. The rest start at EXIT_RACE_HEDGE_MS, or as soon as these all failed. */
export const EXIT_RACE_FIRST_WAVE = 2;
export const EXIT_RACE_HEDGE_MS = 1_500;
/** What each candidate asks through its exit: Cloudflare's trace (not on the residential bypass
 *  list, so a browser's own requests to it leave through the same exit). */
export const EXIT_RACE_TARGET = { host: 'www.cloudflare.com', port: 443, path: '/cdn-cgi/trace' } as const;
/** What a TARGETED race asks instead (a state, city, ASN or the mobile pool): the lookup the guest's
 *  exit check makes (proxy.ts GEO_LOOKUP_URL, residentialExit.ts), whose JSON also names the exit's
 *  city, region, AS number and zone. The same one GET per candidate, so targeting adds no request and
 *  no step: an exit outside the ASN asked for, or with strict_target outside the state or city, is
 *  passed over inside the race's own budget, as one from another country is. */
export const EXIT_RACE_LOOKUP_TARGET = { host: 'ipinfo.io', port: 443, path: '/json', format: 'json' } as const;
/** The race is over by then, with or without a winner. */
export const EXIT_RACE_BUDGET_MS = 4_000;
/** An untargeted race reads Cloudflare's trace, which names no zone; without one the browser kept the
 *  zone drawn at the create (Dev 2026-12-06, managed US: the page's zone matched the exit 4 of 11 times with
 *  the race, 11 of 11 without). So the winner's zone comes from one lookup through its own session
 *  (EXIT_RACE_LOOKUP_TARGET, the same lookup the guest's exit check makes), started the moment it wins,
 *  beside the restore, and given at most this long. Its record on the sandbox does not wait for it. */
export const EXIT_RACE_ZONE_MS = 3_000;
/** The race's deadline as the sandbox records it: a grant waits for the winner until then. */
export const EXIT_RACE_HOLD_MS = 4_500;
/** The longest CONNECT answer head, and the longest trace answer, read from the far end. */
const MAX_HEAD = 8192;
const MAX_ANSWER = 16384;

/** `format`: how the answer's body names the exit: Cloudflare's trace lines (the default), or a lookup's JSON. */
export type ExitTarget = { host: string; port: number; path?: string; format?: 'trace' | 'json' };
/** What one exit answered: the time from the dial to the whole answer, its IP and country, and from
 *  a JSON lookup also its zone, city, region and AS number when the lookup named them. */
export type ExitAnswer = { ms: number; ip: string; country: string | null; timezone?: string | null; city?: string; region?: string; asn?: number };
/** Why an exit in the asked country is still not the browser's (residentialTargeting.ts exitTargetRefusal). */
export type ExitMiss = { code: 'proxy_exit_asn_mismatch' | 'proxy_exit_outside_target'; message: string };

/** The exit an answer's body names (`format`), or null when it names no IP. */
function exitOf(body: string, format: ExitTarget['format']): Omit<ExitAnswer, 'ms'> | null {
  if (format !== 'json') return parseTrace(body);
  let j: unknown;
  try { j = JSON.parse(body); } catch { return null; }
  const l = parseLookup(j);
  if (!l.ip) return null;
  return {
    ip: l.ip, country: l.country, timezone: l.timezone,
    ...(l.city ? { city: l.city } : {}), ...(l.region ? { region: l.region } : {}), ...(l.asn != null ? { asn: l.asn } : {}),
  };
}

/**
 * Opens a CONNECT tunnel through the HTTP proxy at `proxyUrl` (http://user:pass@host:port, the
 * shape every provider grant has) to `target`, a TLS handshake with the target over it
 * (certificate checked), and one HTTP/1.0 GET of `target.path`. Resolves the time from the dial to
 * the whole answer, with the exit's IP and country from it (parseTrace). Rejects on a refused
 * CONNECT, a failed handshake, an answer that is not 200 or names no IP, the timeout or the abort.
 * Always closes. `trust` adds certificate authorities (tests only).
 */
export function probeExit(
  proxyUrl: string, target: ExitTarget, timeoutMs: number, signal?: AbortSignal, trust?: { ca: string | Buffer },
): Promise<ExitAnswer> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try { u = new URL(proxyUrl); } catch { reject(new Error('unusable proxy URL')); return; }
    if (u.protocol !== 'http:' || !u.hostname || !u.port) { reject(new Error('unusable proxy URL')); return; }
    const t0 = performance.now();
    const raw = net.connect({ host: u.hostname, port: Number(u.port) });
    let sec: tls.TLSSocket | null = null;
    let settled = false;
    const done = (err: Error | null, a?: ExitAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      sec?.destroy();
      raw.destroy();
      if (err) reject(err); else resolve(a!);
    };
    const onAbort = () => done(new Error('aborted'));
    if (signal?.aborted) { done(new Error('aborted')); return; }
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => done(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    raw.on('error', (e) => done(e));
    raw.on('close', () => done(new Error('closed by the proxy')));
    raw.once('connect', () => {
      const authority = `${target.host}:${target.port}`;
      let head = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
      if (u.username) {
        let user: string, pass: string;
        try { user = decodeURIComponent(u.username); pass = decodeURIComponent(u.password); }
        catch { done(new Error('unusable proxy URL')); return; }
        head += `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n`;
      }
      raw.write(head + '\r\n');
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > MAX_HEAD) done(new Error('the proxy answer has no end'));
        return;
      }
      raw.off('data', onData);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.subarray(0, end).toString('latin1'))?.[1];
      if (status !== '200') { done(new Error(`the proxy answered ${status ?? 'something else'}`)); return; }
      const rest = buf.subarray(end + 4);
      if (rest.length) raw.unshift(rest);
      raw.removeAllListeners('close');
      sec = tls.connect({ socket: raw, servername: target.host, ALPNProtocols: ['http/1.1'], ...(trust ? { ca: trust.ca } : {}) });
      let answer = Buffer.alloc(0);
      sec.once('secureConnect', () => {
        // HTTP/1.0: the far end closes after one answer, with no chunked body to decode.
        sec!.write(`GET ${target.path ?? '/'} HTTP/1.0\r\nHost: ${target.host}\r\nUser-Agent: curl/8.5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
      });
      sec.on('data', (d: Buffer) => {
        answer = Buffer.concat([answer, d]);
        if (answer.length > MAX_ANSWER) done(new Error('the answer is too long'));
      });
      sec.once('error', (e) => done(e));
      sec.once('close', () => {
        const text = answer.toString('latin1');
        const st = /^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1];
        if (!st) { done(new Error(answer.length ? 'the answer is not HTTP' : 'closed with no answer')); return; }
        if (st !== '200') { done(new Error(`${target.host} answered ${st}`)); return; }
        const at = exitOf(text.slice(text.indexOf('\r\n\r\n') + 4), target.format);
        if (!at) { done(new Error(`${target.host} answered no exit IP`)); return; }
        done(null, { ms: Math.round(performance.now() - t0), ...at });
      });
    };
    raw.on('data', onData);
  });
}

export type ExitRaceWin = Omit<ExitAnswer, 'ms'> & {
  key: string; index: number;
  /** From the race's start to this exit's whole answer. */
  ms: number;
  /** No exit from the asked country answered in time: this one is from another. */
  wrongCountry: boolean;
  /** Held back by the exit quality filter and taken because nothing else from the country answered: why. */
  soft?: string;
};
/** A race's end: the winner (or none), how many sessions it tried, what each one did, and the exits
 *  in the asked country passed over for being outside the rest of the target (`accept`). */
export type ExitRaceOutcome = { win: ExitRaceWin | null; tried: number; seen: string[]; ms: number; missed?: ExitMiss[] };
type Probe = (url: string, target: ExitTarget, timeoutMs: number, signal: AbortSignal) => Promise<ExitAnswer>;

/**
 * Races the candidates (the file's top): EXIT_RACE_FIRST_WAVE at once, the rest at `hedgeMs` or
 * as soon as every started one failed. The first answer from `country` (any, when null) wins at
 * that moment and every other probe is aborted; an answer from another country is the winner only
 * when nothing from `country` answered by the end. Over within `budgetMs`.
 */
export function raceExits(
  candidates: Array<{ key: string; url: string }>,
  opts: {
    target?: ExitTarget; budgetMs?: number; hedgeMs?: number; firstWave?: number; country?: string | null; probe?: Probe;
    /** An answer from the asked country that is still not the browser's exit (a targeted ASN, or with
     *  strict_target a state or city, the answer placed it outside): why, else null. Such an exit is
     *  passed over like one from another country, inside the same budget, and never kept. */
    accept?: (a: ExitAnswer) => ExitMiss | null;
    /** A soft refusal (the exit quality filter, exitQuality.ts): why an answer from the asked country is not wanted,
     *  else null. Such an exit is held back and wins only when nothing else from the country answered by the end
     *  (`soft` on the win names why): never a refusal of the create. */
    prefer?: (a: ExitAnswer) => string | null;
  } = {},
): Promise<ExitRaceOutcome> {
  const target = opts.target ?? EXIT_RACE_TARGET, budgetMs = opts.budgetMs ?? EXIT_RACE_BUDGET_MS, probe = opts.probe ?? probeExit;
  const hedgeMs = opts.hedgeMs ?? EXIT_RACE_HEDGE_MS, firstWave = Math.max(1, opts.firstWave ?? EXIT_RACE_FIRST_WAVE);
  const want = opts.country ? opts.country.toUpperCase() : null;
  if (!candidates.length) return Promise.resolve({ win: null, tried: 0, seen: [], ms: 0, missed: [] });
  const ac = new AbortController();
  const t0 = performance.now();
  return new Promise((resolve) => {
    let started = 0, failed = 0, answered = 0, over = false;
    let fallback: ExitRaceWin | null = null;
    let held: ExitRaceWin | null = null; // the first answer from the country a soft refusal held back
    const seen: string[] = [];
    const missed: ExitMiss[] = [];
    const elapsed = () => Math.round(performance.now() - t0);
    const finish = (win: ExitRaceWin | null) => {
      if (over) return;
      over = true;
      clearTimeout(budget); clearTimeout(hedge);
      ac.abort();
      resolve({ win, tried: started, seen, ms: elapsed(), missed });
    };
    const settledAll = () => failed + answered === started;
    const next = () => {
      if (over || !settledAll()) return;
      if (started < candidates.length) wave(candidates.length - started);
      else finish(held ?? fallback);
    };
    const start = (index: number) => {
      started++;
      const c = candidates[index]!;
      probe(c.url, target, Math.max(1, budgetMs - elapsed()), ac.signal).then((a) => {
        if (over) return;
        answered++;
        const right = !want || a.country === want;
        const { ms: _ms, ...exit } = a;
        const w = { ...exit, key: c.key, index, ms: elapsed(), wrongCountry: !right };
        const miss = right && opts.accept ? opts.accept(a) : null;
        const soft = right && !miss && opts.prefer ? opts.prefer(a) : null;
        seen[index] = `${a.ip} ${a.country ?? '??'}${a.asn != null ? ` AS${a.asn}` : ''}${miss ? ` (${miss.code})` : soft ? ` (held back: ${soft})` : ''} in ${elapsed()} ms`;
        if (right && !miss && !soft) return finish(w);
        if (miss) missed.push(miss);
        else if (soft) { if (!held) held = { ...w, soft }; }
        else if (!fallback) fallback = w;
        next();
      }, (e: Error) => {
        if (over) return;
        failed++;
        seen[index] = `${String(e?.message ?? e).slice(0, 80)} after ${elapsed()} ms`;
        next();
      });
    };
    const wave = (n: number) => { const from = started; for (let i = from; i < Math.min(candidates.length, from + n); i++) start(i); };
    const budget = setTimeout(() => finish(held ?? fallback), budgetMs);
    const hedge = setTimeout(() => { if (!over && started < candidates.length) wave(candidates.length - started); }, hedgeMs);
    wave(firstWave);
  });
}

/**
 * The provider's answer when it refused every try outright: each CONNECT was answered with an error
 * status (`seen` as raceExits writes it: "the proxy answered 503 after 79 ms"), none timed out or got
 * as far as TLS. The first status, else null. A target the provider does not know by that name looks
 * like this (IPRoyal `_city-newyork`: 503 within ~80 ms on every session, Dev 2026-12-06), and no
 * budget helps it.
 */
export function refusedOutright(seen: readonly string[]): number | null {
  const tries = seen.filter(Boolean);
  if (!tries.length) return null;
  const codes = tries.map((s) => /^the proxy answered (\d{3}) after \d+ ms$/.exec(s)?.[1]);
  return codes.every(Boolean) ? Number(codes[0]) : null;
}

/** Whether the org may spend the provider's connections at all: what every grant of its sandboxes
 *  asks (residentialGrants.ts residentialGrants), so no race runs for a create that is refused. */
async function raceAllowed(orgId: string): Promise<boolean> {
  try {
    if (await residentialBudgetRefusal()) return false;
    if (await creditGateBlockReason(orgId)) return false;
    return await residentialProxyPaidFor(orgId);
  } catch { return false; }
}

/** What the create reads once the race is recorded on its sandbox. */
export type ExitRaceSettled = {
  /** The winner, or null: no exit answered within the budget (tried > 0), or no race ran (tried 0). */
  win: (ExitRaceWin & { provider: string }) | null;
  /** The winner is the sandbox's exit: written before any grant of the sandbox took its own session. */
  kept: boolean;
  tried: number;
  /** What each tried session did, for the create's error and the log line. */
  seen: string[];
  /** The managed proxy's country, upper case, or null for any. */
  country: string | null;
  /** Exits in the country passed over for the rest of the target (its ASN, or with strict_target its
   *  state or city): with no winner, the create fails with the first one's code, as the guest's check would. */
  missed: ExitMiss[];
};

export type ExitRace = {
  /** The sandbox's race deadline (epoch ms): residentialExitRaceUntil on the create. */
  until: number;
  /** Records the outcome on the sandbox once the race is over, and answers it. Never throws. */
  settle: (sandboxId: string) => Promise<ExitRaceSettled>;
  /** The race itself. */
  result: Promise<ExitRaceOutcome & { provider: string }>;
};

/** Test seams: what startExitRace uses when its caller passes none (the create passes none). */
export const exitRaceSeams: { candidates?: typeof exitRaceCandidates; allowed?: (orgId: string) => Promise<boolean>; race?: typeof raceExits; zone?: (url: string) => Promise<ExitAnswer> } = {};

/**
 * Starts a browser's exit race, or null when it does not apply: the org does not have it, the
 * browser has a profile or no managed proxy, or no provider would grant a new session (for a
 * targeted proxy: none that serves its targeting). `managed.country` is the managed proxy's (null =
 * any); `managed.target` its state, city, ASN, mobile pool and strict_target (proxy.ts ResolvedProxy).
 * A targeted race asks every candidate for its session WITH the targeting (the grant's own URL), looks
 * each exit up in full (EXIT_RACE_LOOKUP_TARGET) and passes over one outside the target as the exit
 * check would (residentialTargeting.ts exitTargetRefusal): the same requests, inside the same budget.
 */
export function startExitRace(
  orgId: string, browserId: string,
  managed: { country: string | null; target?: { state?: string; city?: string; asn?: number; network?: 'mobile'; strict_target?: true } } | null,
  profileId: string | null | undefined,
  deps: {
    enabled?: (orgId: string) => boolean; allowed?: (orgId: string) => Promise<boolean>; candidates?: typeof exitRaceCandidates;
    race?: typeof raceExits; record?: typeof recordExitRace; now?: () => number;
    /** The winner's zone lookup through its session's URL (EXIT_RACE_ZONE_MS). */
    zone?: (url: string) => Promise<ExitAnswer>;
    /** The exit quality filter for the org (exitHostingFilterEnabled). */
    hosting?: (orgId: string) => boolean;
    /** The zones the org's untargeted race prefers in the country, or null (exitPreferredZones). */
    zones?: (orgId: string, country: string | null) => ReadonlySet<string> | null;
  } = {},
): ExitRace | null {
  if (!managed || profileId || !(deps.enabled ?? browserExitRaceEnabled)(orgId)) return null;
  const country = managed.country ? managed.country.toLowerCase() : null;
  const target: ResidentialTarget = targetOf({ country, ...managed.target });
  const targeted = hasTargeting(target);
  const keys = Array.from({ length: EXIT_RACE_CANDIDATES }, (_, i) => exitRaceSessionKey(browserId, i));
  const plan = (deps.candidates ?? exitRaceSeams.candidates ?? exitRaceCandidates)(orgId, targeted ? target : country, keys);
  if (!plan) return null;
  const t0 = (deps.now ?? Date.now)();
  const race = deps.race ?? exitRaceSeams.race ?? raceExits;
  const none = { win: null, tried: 0, seen: [], ms: 0, missed: [] };
  // The exit quality filter: each candidate is looked up in full (the lookup a targeted race reads, inside the same
  // budget and one request each, as the trace is) so its AS number is known, and an exit from a hosting or proxy
  // network is held back rather than refused (exitQuality.ts).
  const hosting = (deps.hosting ?? exitHostingFilterEnabled)(orgId);
  // The zone preference (browsers.exit_zone_preference, browserExitZones): an untargeted exit outside the country's
  // preferred zones is held back the same way, so a first-page block's switch (which keeps the page's UTC offset)
  // finds other exits in its zone. Never for a targeted race: the client named the place.
  const zones = targeted ? null : (deps.zones ?? exitPreferredZones)(orgId, country);
  const zoneReason = (a: ExitAnswer) => (zones && a.timezone && !zones.has(a.timezone) ? `zone ${a.timezone} is not preferred` : null);
  const prefer = hosting || zones ? { prefer: (a: ExitAnswer) => (hosting ? hostingReason(a.asn) : null) ?? zoneReason(a) } : {};
  const raceOpts = targeted
    ? { country, target: EXIT_RACE_LOOKUP_TARGET, accept: (a: ExitAnswer) => exitTargetRefusal(target, { city: a.city ?? null, region: a.region ?? null, asn: a.asn ?? null }), ...prefer }
    : hosting || zones ? { country, target: EXIT_RACE_LOOKUP_TARGET, ...prefer } : { country };
  const result = (deps.allowed ?? exitRaceSeams.allowed ?? raceAllowed)(orgId)
    .then((ok) => (ok ? race(plan.candidates, raceOpts) : none))
    .then((o) => ({ ...o, provider: plan.provider }), (e) => ({ ...none, seen: [`the race failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`], provider: plan.provider }));
  const record = deps.record ?? recordExitRace;
  const cc = country ? country.toUpperCase() : null;
  // A winner from the asked country whose answer named no zone (an untargeted race's) is looked up through
  // its own session as soon as it wins. Only an answer from the same exit IP counts.
  const lookUp = deps.zone ?? exitRaceSeams.zone ?? ((url: string) => probeExit(url, EXIT_RACE_LOOKUP_TARGET, EXIT_RACE_ZONE_MS));
  type Zone = { found: Pick<ExitAnswer, 'timezone' | 'city' | 'region' | 'asn'> | null; why: string };
  const zone: Promise<Zone | null> = result.then((o) => {
    const w = o.win, c = w ? plan.candidates[w.index] : undefined;
    if (!w || w.wrongCountry || w.timezone || !c) return null;
    return lookUp(c.url).then(
      (a): Zone => (a.ip !== w.ip ? { found: null, why: `its zone lookup left through ${a.ip}` }
        : a.timezone ? { found: { timezone: a.timezone, ...(a.city ? { city: a.city } : {}), ...(a.region ? { region: a.region } : {}), ...(a.asn != null ? { asn: a.asn } : {}) }, why: a.timezone }
          : { found: null, why: 'its zone lookup named no zone' }),
      (e: Error): Zone => ({ found: null, why: `its zone lookup failed: ${String(e?.message ?? e).slice(0, 80)}` }));
  });
  return {
    until: t0 + EXIT_RACE_HOLD_MS,
    result,
    settle: async (sandboxId) => {
      const o = await result;
      // An exit from another country is never kept: the create's exit step moves it on (managedExit),
      // and the sandbox's key would hold the grant on the wrong one. It is one of the tries `seen` names.
      const won = o.win && !o.win.wrongCountry ? { ...o.win, provider: o.provider } : null;
      const kept = await record(sandboxId, won ? { key: won.key, provider: won.provider } : null).catch(() => false);
      const z = won ? await zone : null;
      const w = won && z?.found ? { ...won, ...z.found } : won;
      const tries = o.seen.map((x, i) => `#${i + 1} ${x}`).filter(Boolean).join('; ');
      console.log(w
        ? `[exit-race] ${browserId} ${sandboxId}: exit ${w.index + 1} of ${o.tried} tried won in ${w.ms} ms, ${w.ip} ${w.country ?? '??'}${z ? ` (zone: ${z.why})` : ''}${w.soft ? ` (kept, nothing else answered: ${w.soft})` : ''}`
          + `${w.wrongCountry ? ` (none from ${cc} answered)` : ''} (${o.provider})${kept ? '' : '; not kept: the sandbox was granted its own session first'} [${tries}]`
        : o.tried
          ? `[exit-race] ${browserId} ${sandboxId}: no exit${cc ? ` in ${cc}` : ''} answered within ${EXIT_RACE_BUDGET_MS} ms (${o.tried} tried) [${tries}]`
          : `[exit-race] ${browserId} ${sandboxId}: not raced${o.seen.length ? ` (${o.seen[0]})` : ' (the residential gates refused it)'}`);
      return { win: w, kept: !!w && kept, tried: o.tried, seen: o.seen, country: cc, missed: o.missed ?? [] };
    },
  };
}
