// WHO MAY TALK TO THIS EDGE'S :80 — the control plane, and this host itself.
//
// Every preview is meant to arrive one way (apps/api/src/sandboxProxy.ts):
//
//   client → Caddy on the CP (*.<region>.sbx.<dom>, TLS) → Bun CP → host public_ip:80 → guest
//
// The CP is where a preview request is metered (requestMeter), capped
// (proxyAdmission), stripped of the platform's cookies and stamped with a
// route hint. The sandbox wildcards resolve to the CP, never to a host. But the
// edge listens on `*:80` and the host's input chain accepts tcp/80 from
// anywhere, so the same request sent straight to a host's address skips all
// of that. Measured 2026-10-23 from a laptop, no CP in the path: every EU prod
// edge resolved a real running sandbox from its own Postgres (`port-not-exposed`
// for it, `no-such-sandbox` for a made-up id), so a Host header is all a
// request needs to be served, unmetered. Who else uses :80 (same day): `ss` on
// every Dev, EU and US host showed only that lane's CP connected, and 15
// minutes of request capture on every EU and US prod host found no request
// from anyone but the CP except scanners (`/.env`, `phpunit`, Host = the bare
// IP). The only other legitimate users are loopback probes (deploy-hosts.sh
// and restart-edge-proxy.sh `curl http://127.0.0.1/`).
//
// So the edge checks the connection's peer address before anything else:
// loopback and EDGE_TRUSTED_PEERS (the lane's CP addresses) pass; anyone else
// is a 404 `peer-not-trusted`, judged before the route lookup, so it costs no
// database query and can never wake a sandbox. Direct TCP (directTcp.ts) has
// its own listeners, which are public by design, and is not affected.
//
// Rollout (OPS.md, host edge): EDGE_PEER_GATE unset is off, exactly today's
// behaviour. `audit` serves everything and logs each untrusted peer, so a lane
// can be watched with real traffic before anything is refused. `enforce`
// refuses. Enforce with no usable trusted address would refuse the CP itself
// and take every preview on the host down, so it runs as audit and says so.

import { BlockList, isIP } from 'node:net';

export type PeerGateMode = 'off' | 'audit' | 'enforce';

/** EDGE_PEER_GATE. A value that is not one of the three is audit, flagged:
 *  a typo must neither silently open (off) nor silently refuse the CP. */
export function parsePeerGateMode(raw: string | undefined): { mode: PeerGateMode; ok: boolean } {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off' || v === '0') return { mode: 'off', ok: true };
  if (v === 'audit' || v === 'enforce') return { mode: v, ok: true };
  return { mode: 'audit', ok: false };
}

/** The address as the gate judges it: an IPv4-mapped IPv6 address (how a
 *  dual-stack `*:80` socket reports an IPv4 peer, e.g. `::ffff:51.158.243.127`)
 *  is its IPv4 address; brackets and a zone id are dropped. Null when it is not
 *  an IP at all. */
export function normalizePeerAddress(addr: string | null | undefined): string | null {
  let a = (addr ?? '').trim().replace(/^\[|\]$/g, '');
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  if (mapped) a = mapped[1]!;
  return isIP(a) ? a.toLowerCase() : null;
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

export function isLoopbackPeer(addr: string | null | undefined): boolean {
  const a = normalizePeerAddress(addr);
  return !!a && LOOPBACK.check(a, isIP(a) === 4 ? 'ipv4' : 'ipv6');
}

/** EDGE_TRUSTED_PEERS: addresses and CIDRs, separated by commas or spaces.
 *  An entry that does not parse is skipped (and reported), never widened. */
export function parseTrustedPeers(raw: string | undefined): { list: BlockList; entries: string[]; skipped: string[] } {
  const list = new BlockList();
  const entries: string[] = [], skipped: string[] = [];
  for (const tok of (raw ?? '').split(/[\s,]+/)) {
    if (!tok) continue;
    const [ipRaw, bitsRaw, extra] = tok.split('/');
    const ip = normalizePeerAddress(ipRaw);
    const fam = ip ? isIP(ip) : 0;
    const max = fam === 4 ? 32 : 128;
    const bits = bitsRaw === undefined ? max : /^\d{1,3}$/.test(bitsRaw) ? Number(bitsRaw) : NaN;
    if (!ip || extra !== undefined || !(bits >= 0 && bits <= max)) { skipped.push(tok); continue; }
    // A /0 trusts the whole internet: that is "off", spelled dangerously.
    if (bits === 0) { skipped.push(tok); continue; }
    list.addSubnet(ip, bits, fam === 4 ? 'ipv4' : 'ipv6');
    entries.push(bits === max ? ip : `${ip}/${bits}`);
  }
  return { list, entries, skipped };
}

export type PeerGateOptions = {
  mode: string | undefined;
  trusted: string | undefined;
  log?: (line: string) => void;
  now?: () => number;
  /** One line per untrusted peer per window, with how many it sent since. */
  logEveryMs?: number;
  /** Distinct peers remembered for that rate limit; the oldest is forgotten. */
  maxTrackedPeers?: number;
};

export type PeerDecision = 'pass' | 'refuse';

export function makePeerGate(opts: PeerGateOptions) {
  const log = opts.log ?? ((l: string) => console.log(l));
  const now = opts.now ?? (() => Date.now());
  const every = opts.logEveryMs ?? 60_000;
  const maxTracked = opts.maxTrackedPeers ?? 4096;
  const { mode: asked, ok } = parsePeerGateMode(opts.mode);
  const { list, entries, skipped } = parseTrustedPeers(opts.trusted);
  const mode: PeerGateMode = asked === 'enforce' && entries.length === 0 ? 'audit' : asked;

  const problems: string[] = [];
  if (!ok) problems.push(`EDGE_PEER_GATE=${JSON.stringify(opts.mode)} is not off|audit|enforce: running as audit`);
  if (skipped.length) problems.push(`EDGE_TRUSTED_PEERS entries ignored: ${skipped.join(' ')}`);
  if (asked === 'enforce' && mode === 'audit') problems.push('EDGE_PEER_GATE=enforce with no usable EDGE_TRUSTED_PEERS would refuse the control plane: running as audit');
  const summary = mode === 'off'
    ? 'off (EDGE_PEER_GATE unset): any peer may reach :80'
    : `${mode === 'enforce' ? 'ENFORCED' : 'audit (logged, not refused)'}: loopback + ${entries.length ? entries.join(' ') : '(no EDGE_TRUSTED_PEERS)'}`;

  const seen = new Map<string, { at: number; count: number }>();
  const report = (peer: string, host: string) => {
    const t = now();
    const s = seen.get(peer);
    if (s && t - s.at < every) { s.count++; return; }
    const since = s ? ` (${s.count + 1} since the last line)` : '';
    seen.delete(peer);
    seen.set(peer, { at: t, count: 0 });
    while (seen.size > maxTracked) seen.delete(seen.keys().next().value!);
    log(`[edge-peer] untrusted peer ${peer} → ${host || '-'}${since}: ${mode === 'enforce' ? 'refused' : 'served (EDGE_PEER_GATE=audit)'}`);
  };

  /** pass, or refuse; in audit mode an untrusted peer passes and is logged. */
  function check(peerAddr: string | null | undefined, host: string): PeerDecision {
    if (mode === 'off') return 'pass';
    const peer = normalizePeerAddress(peerAddr);
    const fam = peer && isIP(peer) === 4 ? 'ipv4' : 'ipv6';
    if (peer && (LOOPBACK.check(peer, fam) || list.check(peer, fam))) return 'pass';
    // The Host is the outsider's to choose: bounded before it reaches the log.
    report(peer ?? String(peerAddr ?? 'unknown').slice(0, 64), host.slice(0, 200));
    return mode === 'enforce' ? 'refuse' : 'pass';
  }

  return { mode, entries, problems, summary, check, trackedPeers: () => seen.size };
}
