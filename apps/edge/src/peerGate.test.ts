// peerGate.ts: who may use the edge's :80. The edge-level proof (the real
// server.ts refusing an outside peer before any route lookup) is in
// server.direct.test.ts; these pin the parsing and the rollout modes.
import { test, expect } from 'bun:test';
import { isLoopbackPeer, makePeerGate, normalizePeerAddress, parsePeerGateMode, parseTrustedPeers } from './peerGate';

const CP = '51.158.243.127';

test('a dual-stack socket reports an IPv4 peer as ::ffff:a.b.c.d; it is judged as the IPv4 address', () => {
  expect(normalizePeerAddress('::ffff:51.158.243.127')).toBe(CP);
  expect(normalizePeerAddress('::FFFF:51.158.243.127')).toBe(CP);
  expect(normalizePeerAddress('[2001:db8::1]')).toBe('2001:db8::1');
  expect(normalizePeerAddress('fe80::1%eth0')).toBe('fe80::1');
  for (const bad of ['', null, undefined, 'localhost', '1.2.3', '51.158.243.127:80']) expect(normalizePeerAddress(bad)).toBeNull();
});

test('loopback is 127/8 and ::1, in either spelling — the deploy and restart probes curl 127.0.0.1', () => {
  for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) expect(isLoopbackPeer(a)).toBe(true);
  for (const a of ['10.42.0.1', CP, '::2', '0.0.0.0', null]) expect(isLoopbackPeer(a)).toBe(false);
});

test('EDGE_TRUSTED_PEERS: addresses and CIDRs, commas or spaces; junk and /0 are skipped, never widened', () => {
  const p = parseTrustedPeers(` ${CP}, 23.227.187.215  2001:db8::/32,10.0.0.0/8 bogus 1.2.3.4/33 0.0.0.0/0 ::/0 5.6.7.8/24/1`);
  expect(p.entries).toEqual([CP, '23.227.187.215', '2001:db8::/32', '10.0.0.0/8']);
  expect(p.skipped).toEqual(['bogus', '1.2.3.4/33', '0.0.0.0/0', '::/0', '5.6.7.8/24/1']);
  expect(p.list.check(CP, 'ipv4')).toBe(true);
  expect(p.list.check('10.9.9.9', 'ipv4')).toBe(true);
  expect(p.list.check('2001:db8:5::1', 'ipv6')).toBe(true);
  expect(p.list.check('51.158.243.128', 'ipv4')).toBe(false);
  expect(parseTrustedPeers(undefined).entries).toEqual([]);
});

test('EDGE_PEER_GATE: unset is off; a typo is audit (flagged), never off and never enforce', () => {
  expect(parsePeerGateMode(undefined)).toEqual({ mode: 'off', ok: true });
  expect(parsePeerGateMode(' ')).toEqual({ mode: 'off', ok: true });
  expect(parsePeerGateMode('AUDIT')).toEqual({ mode: 'audit', ok: true });
  expect(parsePeerGateMode('enforce')).toEqual({ mode: 'enforce', ok: true });
  expect(parsePeerGateMode('enforcee')).toEqual({ mode: 'audit', ok: false });
  expect(parsePeerGateMode('1')).toEqual({ mode: 'audit', ok: false });
});

test('enforce: the CP and loopback pass, the internet is refused', () => {
  const lines: string[] = [];
  const g = makePeerGate({ mode: 'enforce', trusted: CP, log: (l) => lines.push(l) });
  expect(g.mode).toBe('enforce');
  expect(g.check(`::ffff:${CP}`, 'h')).toBe('pass');
  expect(g.check('127.0.0.1', 'h')).toBe('pass');
  expect(g.check('::1', 'h')).toBe('pass');
  expect(g.check('178.128.204.221', '8080-x.sbx')).toBe('refuse');
  // A guest hairpinning to its host's public :80 is not the CP either.
  expect(g.check('10.42.1.110', 'h')).toBe('refuse');
  // No address at all (not a TCP peer we can name) is not trusted.
  expect(g.check(null, 'h')).toBe('refuse');
  expect(lines[0]).toBe('[edge-peer] untrusted peer 178.128.204.221 → 8080-x.sbx: refused');
});

test('audit: everything is served, each untrusted peer is logged — once a window, with a count', () => {
  let t = 0;
  const lines: string[] = [];
  const g = makePeerGate({ mode: 'audit', trusted: CP, log: (l) => lines.push(l), now: () => t, logEveryMs: 60_000 });
  for (let i = 0; i < 5; i++) expect(g.check('203.0.113.9', 'h')).toBe('pass');
  expect(g.check(CP, 'h')).toBe('pass');
  expect(lines).toEqual(['[edge-peer] untrusted peer 203.0.113.9 → h: served (EDGE_PEER_GATE=audit)']);
  t = 60_000;
  g.check('203.0.113.9', 'h2');
  expect(lines[1]).toBe('[edge-peer] untrusted peer 203.0.113.9 → h2 (5 since the last line): served (EDGE_PEER_GATE=audit)');
});

test('the per-peer log memory is bounded: a scan of many addresses cannot grow it', () => {
  const g = makePeerGate({ mode: 'audit', trusted: CP, log: () => {}, maxTrackedPeers: 3 });
  for (let i = 0; i < 1000; i++) g.check(`198.51.100.${i % 250}`, 'h');
  expect(g.trackedPeers()).toBe(3);
  expect(g.check(CP, 'h')).toBe('pass');
});

test('off: no check and no log, whatever the peer — today\'s behaviour until a lane opts in', () => {
  const lines: string[] = [];
  const g = makePeerGate({ mode: undefined, trusted: CP, log: (l) => lines.push(l) });
  expect(g.mode).toBe('off');
  expect(g.check('178.128.204.221', 'h')).toBe('pass');
  expect(lines).toEqual([]);
  expect(g.summary).toContain('off');
});

test('enforce with no usable trusted address would refuse the CP itself: it runs as audit and says why', () => {
  for (const trusted of [undefined, '', 'cp.example.com', '0.0.0.0/0']) {
    const g = makePeerGate({ mode: 'enforce', trusted, log: () => {} });
    expect(g.mode).toBe('audit');
    expect(g.check('51.158.243.127', 'h')).toBe('pass');
    expect(g.problems.join('\n')).toContain('would refuse the control plane');
  }
});

test('the startup summary names what is trusted', () => {
  expect(makePeerGate({ mode: 'enforce', trusted: `${CP} 23.227.187.215` }).summary).toBe(`ENFORCED: loopback + ${CP} 23.227.187.215`);
  expect(makePeerGate({ mode: 'audit', trusted: CP }).summary).toBe(`audit (logged, not refused): loopback + ${CP}`);
});
