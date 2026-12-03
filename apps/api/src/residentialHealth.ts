// Which residential proxy providers are healthy, as seen from this control-plane
// node. chooseResidentialProvider (residentialProxy.ts) skips an unhealthy one.
//
// ── The signal ──────────────────────────────────────────────────────────────
// The host tells the control plane nothing when a CONNECT fails. It fails that
// one connection closed and keeps its grant (upstream.go connectVia,
// upstreamStatusError; the 503/504 retry stays inside the host). What reaches
// the control plane is bytes (egressMetering.ts, a counter that also grows on a
// refused CONNECT) and grant requests (every upstreamCredTTL, whatever the
// provider answered). Neither says "the provider refused". So this node asks
// the providers itself: one CONNECT through each, the same request the host
// sends, to PROBE_TARGET. It reads the status line and closes; nothing goes
// through the tunnel, so a probe is a few hundred bytes.
//
// ── The rule ────────────────────────────────────────────────────────────────
// Anything but 200 is a failure: a 407 (a revoked credential, or an IPRoyal
// sub-user with no traffic left), a 5xx or a Massive 47x (no exit), a dial that
// is refused or times out. One failure is retried at once; a second failure
// marks the provider unhealthy for COOLDOWN_MS. Each later failure restarts the
// cooldown, so a provider comes back COOLDOWN_MS after its last failed probe
// and never sooner: a success during the cooldown does not end it.
//
// Two answers, two uses (residentialProxy.ts chooseResidentialProvider):
//   - healthy: not in a cooldown. Where a NEW session may go.
//   - down: failing on passes at least MOVE_AFTER_MS apart with no success in
//     between. Only then does a session that already has the provider move.
//     One bad pass (a blip, or this node's own network) keeps every session
//     where it is, so nodes that disagree for a pass do not move anyone.
//
// ── Exhausted is not unhealthy ──────────────────────────────────────────────
// An IPRoyal 407 is also what an EMPTY sub-user answers, and the sub-user goes
// empty when residentialRefill.ts stops moving traffic into it: the account hit
// residential.monthly_cap_gb, or the pool is empty because the auto top-up's
// payment failed. That is a spend limit, not an outage. Failing over from it
// would move every session to the next provider, which may be pay as you go
// with no cap. So on a 407 from IPRoyal the probe reads the sub-user's balance
// (residentialRefill.ts iproyalSubUserGb); empty marks the provider EXHAUSTED,
// which refuses its sessions instead of moving them, and a later 200 clears it.
// A balance it cannot read (no IPROYAL_API_TOKEN, the API failing) reads as an
// ordinary failure.
//
// Probes run only while two or more providers are configured. With one there
// is nothing to fail over to, and health never refuses a grant; an exhausted
// single provider answers the host 407 itself, which fails closed.
//
// The state is in memory, per node. Two nodes can disagree for up to one probe
// interval; the provider recorded per session (residentialGrants.ts), the
// down rule above and the move hold keep a session from bouncing between them.

import net from 'node:net';
import { captureMessage } from './observability';
import { configuredResidentialProviders, residentialProviderUrl } from './residentialProxy';
import { IPROYAL_EMPTY_GB, iproyalSubUserGb } from './residentialRefill';

export const PROBE_INTERVAL_MS = 60_000;
export const COOLDOWN_MS = 10 * 60_000;
/** A failure has to persist this long (two passes, four failed CONNECTs) before a
 *  session moves off the provider. */
export const MOVE_AFTER_MS = PROBE_INTERVAL_MS;
const PROBE_TIMEOUT_MS = 10_000;
/** A CONNECT target any residential exit can reach. Nothing is sent to it. */
const PROBE_TARGET = 'www.cloudflare.com:443';
/** A fixed session key for the probe: the same exit each time, no new session per probe. */
const PROBE_KEY = '70742d70726f6265'; // "pt-probe" in hex

export class ResidentialHealth {
  private readonly until = new Map<string, number>();
  /** The failure run in progress: its first and latest failed pass. A success ends it. */
  private readonly run = new Map<string, { first: number; last: number }>();
  private readonly out = new Map<string, string>();
  constructor(private readonly cooldownMs = COOLDOWN_MS, private readonly now: () => number = Date.now) {}

  /** Not inside a cooldown. A provider never probed is healthy. */
  readonly healthy = (name: string): boolean => (this.until.get(name) ?? 0) <= this.now();

  /** In a cooldown, and failing for at least MOVE_AFTER_MS with no success between:
   *  a session on it may move. */
  readonly down = (name: string): boolean => {
    const r = this.run.get(name);
    return !this.healthy(name) && !!r && r.last - r.first >= MOVE_AFTER_MS;
  };

  /** Out of traffic (see above): its sessions are refused, not moved. */
  readonly exhausted = (name: string): boolean => this.out.has(name);

  /** Starts (or restarts) the provider's cooldown, and extends its failure run. */
  markFailed(name: string): void {
    const now = this.now();
    this.until.set(name, now + this.cooldownMs);
    const r = this.run.get(name);
    this.run.set(name, { first: r?.first ?? now, last: now });
    this.out.delete(name);
  }

  /** A probe got a 200: ends the failure run and any exhaustion. The cooldown stays. */
  markOk(name: string): void {
    this.run.delete(name);
    this.out.delete(name);
  }

  /** Out of traffic, for `reason`. Not a failure: no cooldown, no move. */
  markExhausted(name: string, reason: string): void {
    this.out.set(name, reason);
    this.run.delete(name);
  }

  /** The providers in a cooldown now, each with the epoch ms it ends. */
  skipped(): Record<string, number> {
    const now = this.now();
    return Object.fromEntries([...this.until].filter(([, t]) => t > now));
  }

  /** The exhausted providers, each with why. */
  exhaustedNow(): Record<string, string> {
    return Object.fromEntries(this.out);
  }
}

/** This node's view, read by every grant (residentialGrants.ts). */
export const residentialHealth = new ResidentialHealth();

export type ProbeResult = { ok: true } | { ok: false; reason: string };

/**
 * One CONNECT through the proxy at `proxyUrl`. The reason it gives is a status
 * code, an errno code or a fixed phrase: never the URL, never its credential.
 */
export function probeResidentialProxy(proxyUrl: string, target = PROBE_TARGET, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  let host: string, port: number, auth: string;
  try {
    const u = new URL(proxyUrl);
    host = u.hostname;
    port = Number(u.port);
    auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    if (u.protocol !== 'http:' || !host || !port) throw new Error('unusable');
  } catch {
    // new URL()'s own message quotes its input, which is the credential.
    return Promise.resolve({ ok: false, reason: 'unusable proxy URL' });
  }
  return new Promise((resolve) => {
    let done = false;
    let head = '';
    // tcp4, like the host's dial (upstream.go connectVia).
    const sock = net.connect({ host, port, family: 4 });
    const finish = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `no answer within ${timeoutMs} ms` }), timeoutMs);
    sock.on('connect', () => {
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    sock.on('data', (d: Buffer) => {
      head += d.toString('latin1');
      const eol = head.indexOf('\r\n');
      if (eol < 0) {
        if (head.length > 4096) finish({ ok: false, reason: 'malformed answer' });
        return;
      }
      const status = /^HTTP\/1\.[01] (\d{3})\b/.exec(head.slice(0, eol))?.[1];
      if (!status) return finish({ ok: false, reason: 'malformed answer' });
      finish(status === '200' ? { ok: true } : { ok: false, reason: `CONNECT answered ${status}` });
    });
    sock.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, reason: `dial failed (${e.code ?? 'error'})` }));
    sock.on('close', () => finish({ ok: false, reason: 'closed before answering' }));
  });
}

export interface ProbeDeps {
  health: ResidentialHealth;
  probe: (proxyUrl: string) => Promise<ProbeResult>;
  /** After two failures: is the provider out of traffic rather than broken? A
   *  reason when it is, null when it is not or cannot tell. */
  exhausted: (name: string, failure: string) => Promise<string | null>;
  log: (line: string) => void;
  page: (line: string, alertKey: string) => void;
}

/** IPRoyal answers an empty sub-user with 407; its balance says whether that is the reason. */
async function iproyalExhausted(name: string, failure: string): Promise<string | null> {
  if (name !== 'iproyal' || failure !== 'CONNECT answered 407') return null;
  try {
    const gb = await iproyalSubUserGb();
    return gb <= IPROYAL_EMPTY_GB ? `the sub-user holds ${gb} GB (refill capped at residential.monthly_cap_gb, or the pool is empty)` : null;
  } catch {
    return null;
  }
}

const defaultDeps: ProbeDeps = {
  health: residentialHealth,
  probe: (u) => probeResidentialProxy(u),
  exhausted: iproyalExhausted,
  log: (line) => console.warn(line),
  page: (line, alertKey) => captureMessage(line, 'warning', { alertKey }),
};

/** One pass over every configured provider. Returns what each probe found. */
export async function probeResidentialProviders(deps: ProbeDeps = defaultDeps): Promise<Record<string, ProbeResult>> {
  const names = configuredResidentialProviders();
  if (names.length < 2) return {};
  const out: Record<string, ProbeResult> = {};
  await Promise.all(names.map(async (name) => {
    let url: string;
    try { url = residentialProviderUrl(name, { key: PROBE_KEY, country: null }); } catch { return; }
    let r = await deps.probe(url);
    if (!r.ok) r = await deps.probe(url);
    out[name] = r;
    if (r.ok) { deps.health.markOk(name); return; }
    const why = await deps.exhausted(name, r.reason);
    if (why) {
      const was = deps.health.exhausted(name);
      deps.health.markExhausted(name, why);
      const line = `[residential-health] ${name}: ${r.reason}; ${why}. Its sessions are refused (residential_provider_exhausted), not moved`;
      deps.log(line);
      if (!was) deps.page(line, `residential.provider_exhausted.${name}`);
      return;
    }
    const wasHealthy = deps.health.healthy(name);
    deps.health.markFailed(name);
    const line = `[residential-health] ${name}: ${r.reason}, twice in a row; grants skip it for ${COOLDOWN_MS / 60_000} min`;
    deps.log(line);
    if (wasHealthy) deps.page(line, `residential.provider_unhealthy.${name}`);
  }));
  return out;
}

let started = false;

/** Every node: each one serves grants from its own view. */
export function startResidentialHealthProbe(): void {
  if (started) return;
  started = true;
  const timer = setInterval(() => {
    probeResidentialProviders().catch((e) => console.warn(`[residential-health] pass failed: ${(e as Error)?.name ?? 'error'}`));
  }, PROBE_INTERVAL_MS);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref: () => void }).unref();
}
