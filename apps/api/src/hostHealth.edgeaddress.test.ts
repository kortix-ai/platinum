// The edge probe and the :18048 probe must not disagree about which address to
// use.
//
// probeHostProxy (invmAgent.ts) PREFERS internal_ip, because the public address
// is not always a path the control plane has. The edge probe only ever tried
// public_ip, so a host whose edge process was perfectly healthy — but which
// this control plane reaches over a private/tailnet path — failed it, was
// cordoned `edge_down`, was dropped by hostHealthGate, and produced exactly one
// symptom anywhere: {"error":"no capacity"}.
//
// Run: `bun test src/hostHealth.edgeaddress.test.ts`
import { test, expect, describe } from 'bun:test';
import { probeHostEdgeAddresses, edgeViaTransition, edgeAnswerIsAlive, __resetProxyDebounce } from './hostHealth';

const probeThatAnswers = (...alive: string[]) =>
  async (address: string) => alive.includes(address);

describe('edge probe address selection', () => {
  test('a live edge on the public address is still reported as public', async () => {
    const seen: string[] = [];
    const verdict = await probeHostEdgeAddresses('203.0.113.10', '100.84.113.65', 100, async (a) => {
      seen.push(a); return a === '203.0.113.10';
    });
    expect(verdict).toEqual({ ok: true, via: 'public' });
    // The public address is tried FIRST and the private one is not even dialled.
    expect(seen).toEqual(['203.0.113.10']);
  });

  test('an edge reachable only on the private path is not a dead edge', async () => {
    const verdict = await probeHostEdgeAddresses('203.0.113.10', '100.84.113.65', 100,
      probeThatAnswers('100.84.113.65'));
    expect(verdict).toEqual({ ok: true, via: 'internal' });
  });

  test('an edge that answers nowhere is still down', async () => {
    const verdict = await probeHostEdgeAddresses('203.0.113.10', '100.84.113.65', 100,
      probeThatAnswers());
    expect(verdict).toEqual({ ok: false, via: null });
  });

  test('a host with no private address behaves exactly as before', async () => {
    expect(await probeHostEdgeAddresses('203.0.113.10', null, 100, probeThatAnswers('203.0.113.10')))
      .toEqual({ ok: true, via: 'public' });
    expect(await probeHostEdgeAddresses('203.0.113.10', null, 100, probeThatAnswers()))
      .toEqual({ ok: false, via: null });
  });

  test('the same address registered twice is dialled once', async () => {
    const seen: string[] = [];
    await probeHostEdgeAddresses('203.0.113.10', '203.0.113.10', 100, async (a) => { seen.push(a); return false; });
    expect(seen).toEqual(['203.0.113.10']);
  });
});

// An edge that refuses this control plane (EDGE_PEER_GATE=enforce without this
// CP in EDGE_TRUSTED_PEERS) refuses every preview proxied from here, so it is
// down, not "answering 404". Every other answer, 404 included, stays alive.
describe('edge refusing this control plane is a dead edge', () => {
  test('the verdict decides, not the status', () => {
    expect(edgeAnswerIsAlive(404, 'peer-not-trusted')).toBe(false);
    expect(edgeAnswerIsAlive(404, 'host-format')).toBe(true);
    expect(edgeAnswerIsAlive(404, 'token-required')).toBe(true);
    expect(edgeAnswerIsAlive(404, null)).toBe(true);
    expect(edgeAnswerIsAlive(502, null)).toBe(true);
    expect(edgeAnswerIsAlive(0, null)).toBe(false);
  });

  test('a real edge answering peer-not-trusted fails the probe; a routed 404 passes', async () => {
    let verdict = 'peer-not-trusted';
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1',
      fetch: () => new Response('404', { status: 404, headers: { 'x-pt-edge-verdict': verdict } }) });
    try {
      const at = `127.0.0.1:${srv.port}`;
      expect(await probeHostEdgeAddresses(at, null, 2000)).toEqual({ ok: false, via: null });
      verdict = 'host-format';
      expect(await probeHostEdgeAddresses(at, null, 2000)).toEqual({ ok: true, via: 'public' });
    } finally {
      srv.stop(true);
    }
  });
});

// The private-address fallback is a CONDITION, not an event. A host whose
// public address is firewalled from this control plane answers on the private
// one every cycle, and the warning printed once per host per 30s for as long as
// that stayed true — which is how an operator learns to filter the channel that
// carries real datapath faults.
describe('edge fallback is reported on the transition, not on every probe', () => {
  test('the fallback announces once and the return to public announces once', () => {
    __resetProxyDebounce();
    expect(edgeViaTransition('host_a', 'public')).toBe(null);
    expect(edgeViaTransition('host_a', 'internal')).toBe('entered');
    // The condition persisting is not news, however long it lasts.
    for (let i = 0; i < 100; i++) expect(edgeViaTransition('host_a', 'internal')).toBe(null);
    // The recovery IS news, and the unconditional version never printed it:
    // a healthy cycle looked exactly like every quiet cycle before the fault.
    expect(edgeViaTransition('host_a', 'public')).toBe('recovered');
    expect(edgeViaTransition('host_a', 'public')).toBe(null);
  });

  test('an edge that goes dark is neither a recovery nor a re-announcement', () => {
    __resetProxyDebounce();
    expect(edgeViaTransition('host_b', 'internal')).toBe('entered');
    // via null is a dead edge: a different fault, with its own cordon path.
    // Calling it recovery would print "reachable again" for a host that just
    // went dark; forgetting the fallback would re-announce it on the way back.
    expect(edgeViaTransition('host_b', null)).toBe(null);
    expect(edgeViaTransition('host_b', null)).toBe(null);
    expect(edgeViaTransition('host_b', 'internal')).toBe(null);
    expect(edgeViaTransition('host_b', 'public')).toBe('recovered');
  });

  test('hosts are tracked independently', () => {
    __resetProxyDebounce();
    expect(edgeViaTransition('host_c', 'internal')).toBe('entered');
    expect(edgeViaTransition('host_d', 'internal')).toBe('entered');
    expect(edgeViaTransition('host_c', 'internal')).toBe(null);
    expect(edgeViaTransition('host_d', 'public')).toBe('recovered');
    expect(edgeViaTransition('host_c', 'internal')).toBe(null);
  });
});
