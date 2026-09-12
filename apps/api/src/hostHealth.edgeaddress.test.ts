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
import { probeHostEdgeAddresses } from './hostHealth';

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
