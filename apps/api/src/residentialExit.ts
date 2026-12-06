// The exit check of a sandbox's TARGETED residential proxy, run by the control plane.
//
// A managed browser checks its exit from inside its guest (browsers/proxy.ts applyProxy). A
// sandbox with network.residential_proxy has no such step: its guest is the tenant's. So for a
// targeted one (a state, city, ASN or the mobile pool, residentialTargeting.ts) the control plane
// asks the provider for the sandbox's own session, the provider and session key the host's grant
// carries (residentialGrants.ts residentialGrantFor), and looks the exit up through it
// (GEO_LOOKUP_URL). A provider keeps one exit per session key, so the exit looked up is the one
// the sandbox's :80/:443 leave from. The verdict is the browser's (residentialTargeting.ts
// exitTargetRefusal):
//   - an exit in another AS than the one asked for: 502 proxy_exit_asn_mismatch;
//   - strict_target and an exit placed outside the state or city: 502 proxy_exit_outside_target;
//   - otherwise it is reported (`residential_exit` on the answer), best effort: a lookup that
//     does not answer within LOOKUP_TIMEOUT_MS passes, as a browser's does.
// It runs before anything is made or applied: a create mints the sandbox's id first so its
// session is known (api/sandboxes.ts), POST /:id/network checks the sandbox's own.
//
// The lookup is one HTTPS request (~2 KB) through the platform's provider account: not the org's
// metered traffic. A residential proxy without targeting is not looked up: its create is as before.
// A browser's sandbox is not looked up here either: the browser checks its exit in its guest.

import net from 'node:net';
import tls from 'node:tls';
import { parseLookup } from './browsers/geo';
import { residentialGrantFor } from './residentialGrants';
import { exitInTarget, exitTargetRefusal, hasTargeting, targetOf, type ExitPlace, type ResidentialTarget } from './residentialTargeting';

/** The lookup host (browsers/proxy.ts GEO_LOOKUP_URL): its /json names the exit's ip, country,
 *  region, city and AS (`org`). */
export const EXIT_LOOKUP_HOST = 'ipinfo.io';
export const LOOKUP_TIMEOUT_MS = 8_000;
const MAX_ANSWER = 64 * 1024;

/** What a sandbox's targeted exit was seen as. */
export interface SandboxExit {
  ip: string | null;
  country: string | null;
  city: string | null;
  region: string | null;
  asn: number | null;
  /** Every targeted state, city and ASN matched; false: one did not; null: the lookup did not say. */
  in_target: boolean | null;
}

export type ExitRefusal = { code: 'proxy_exit_asn_mismatch' | 'proxy_exit_outside_target'; message: string };

/**
 * One GET https://ipinfo.io/json through the HTTP proxy at `proxyUrl` (CONNECT, then TLS to the
 * lookup host): its JSON body, or null for anything else (no answer in time, a refused CONNECT, a
 * non-200, a body that is not JSON). The credential is sent as the host sends it (decoded from the
 * URL's userinfo, upstream.go) and never logged or put in an error.
 */
export function lookupThroughProxy(
  proxyUrl: string, timeoutMs = LOOKUP_TIMEOUT_MS, tlsOptions: Omit<tls.ConnectionOptions, 'socket' | 'servername'> = {},
): Promise<unknown | null> {
  let host: string, port: number, auth: string;
  try {
    const u = new URL(proxyUrl);
    host = u.hostname;
    port = Number(u.port);
    auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    if (u.protocol !== 'http:' || !host || !port) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let done = false;
    let head = Buffer.alloc(0);
    let secure: tls.TLSSocket | null = null;
    const sock = net.connect({ host, port, family: 4 });
    const finish = (v: unknown | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      secure?.destroy();
      sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on('connect', () => {
      sock.write(`CONNECT ${EXIT_LOOKUP_HOST}:443 HTTP/1.1\r\nHost: ${EXIT_LOOKUP_HOST}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    const onConnectAnswer = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > 8192) finish(null);
        return;
      }
      if (!/^HTTP\/1\.[01] 200\b/.test(head.subarray(0, head.indexOf('\r\n')).toString('latin1'))) return finish(null);
      sock.off('data', onConnectAnswer);
      let answer = Buffer.alloc(0);
      secure = tls.connect({ ...tlsOptions, socket: sock, servername: EXIT_LOOKUP_HOST });
      secure.on('secureConnect', () => {
        // HTTP/1.0: no chunked body, the answer ends when the connection does.
        secure!.write(`GET /json HTTP/1.0\r\nHost: ${EXIT_LOOKUP_HOST}\r\nAccept: application/json\r\nUser-Agent: platinum-exit-check\r\n\r\n`);
      });
      secure.on('data', (b: Buffer) => {
        answer = Buffer.concat([answer, b]);
        if (answer.length > MAX_ANSWER) finish(null);
      });
      secure.on('end', () => {
        const text = answer.toString('utf8');
        const split = text.indexOf('\r\n\r\n');
        if (split < 0 || !/^HTTP\/1\.[01] 200\b/.test(text)) return finish(null);
        try { finish(JSON.parse(text.slice(split + 4))); } catch { finish(null); }
      });
      secure.on('error', () => finish(null));
    };
    sock.on('data', onConnectAnswer);
    sock.on('error', () => finish(null));
    sock.on('close', () => { if (!secure) finish(null); });
  });
}

export interface ExitCheckDeps {
  lookup: (proxyUrl: string) => Promise<unknown | null>;
  grant: typeof residentialGrantFor;
}
let lookupImpl: (proxyUrl: string) => Promise<unknown | null> = (u) => lookupThroughProxy(u);
const defaultDeps: ExitCheckDeps = { lookup: (u) => lookupImpl(u), grant: residentialGrantFor };

/** Tests only: what the lookup through a provider URL answers (null: the real one). */
export function __setExitLookupForTest(fn: ((proxyUrl: string) => Promise<unknown | null>) | null): void {
  lookupImpl = fn ?? ((u) => lookupThroughProxy(u));
}

/**
 * The exit check of sandbox `r`'s residential policy `res` (its stored form, api/network.ts):
 * null when there is nothing to check (no targeting, or no provider grants the session now: the
 * grant path refuses that itself); else what the lookup saw and the refusal, if the exit is not served.
 */
export async function checkResidentialExit(
  r: { id: string; orgId: string; metadata: unknown },
  res: unknown,
  deps: ExitCheckDeps = defaultDeps,
): Promise<{ exit: SandboxExit; refusal: ExitRefusal | null } | null> {
  if (!res || typeof res !== 'object') return null;
  const target: ResidentialTarget = targetOf(res as Record<string, unknown>);
  if (!hasTargeting(target)) return null;
  let url: string;
  try {
    const g = deps.grant(r, target);
    if ('refused' in g) return null;
    url = g.url;
  } catch {
    return null;
  }
  const body = await deps.lookup(url).catch(() => null);
  const seen = body ? parseLookup(body) : null;
  const place: ExitPlace | null = seen ? { city: seen.city ?? null, region: seen.region ?? null, asn: seen.asn ?? null } : null;
  return {
    exit: {
      ip: seen?.ip ?? null, country: seen?.country ?? null,
      city: place?.city ?? null, region: place?.region ?? null, asn: place?.asn ?? null,
      in_target: exitInTarget(target, place),
    },
    refusal: exitTargetRefusal(target, place),
  };
}
