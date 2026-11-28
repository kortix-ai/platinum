// CP->host :18048 falls back to the host's public address when the private path
// is down (prod us-east 2026-11-19: the CP's private NIC lost its address after a
// provider power cycle; every RPC and probe dialled only internal_ip, and a
// healthy host was unreachable for 3 h).
//
// Run: `bun test src/invmAgent.publicPathFallback.test.ts`
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  probeProxyAddresses, primeReadinessProxy, vsockProxyHostFor, __resetPublicPathForTest,
} from './invmAgent';

const PUB = '203.0.113.10';
const PRIV = '172.16.8.10';
const answers = (...alive: string[]) => {
  const seen: string[] = [];
  const dial = async (a: string) => { seen.push(a); return alive.includes(a) ? null : `no answer from ${a}`; };
  return { dial, seen };
};

describe('which :18048 address answers', () => {
  test('a working private path is used and the public one is never dialled', async () => {
    const { dial, seen } = answers(PRIV, PUB);
    expect(await probeProxyAddresses(PUB, PRIV, dial, true)).toEqual({ ok: true, via: 'internal', reason: null });
    expect(seen).toEqual([PRIV]);
  });

  test('THE INCIDENT: private path down, public answers — reachable via public', async () => {
    const { dial, seen } = answers(PUB);
    const v = await probeProxyAddresses(PUB, PRIV, dial, true);
    expect(v.ok).toBe(true);
    expect(v.via).toBe('public');
    expect(v.reason).toContain(PRIV);
    expect(seen).toEqual([PRIV, PUB]);
  });

  test('a host that does not admit the CP on its public address is unreachable, as before', async () => {
    const { dial } = answers();
    const v = await probeProxyAddresses(PUB, PRIV, dial, true);
    expect(v.ok).toBe(false);
    expect(v.via).toBeNull();
    expect(v.reason).toContain('internal');
    expect(v.reason).toContain('public');
  });

  test('the fallback switched off keeps the old behaviour', async () => {
    const { dial, seen } = answers(PUB);
    expect((await probeProxyAddresses(PUB, PRIV, dial, false)).ok).toBe(false);
    expect(seen).toEqual([PRIV]);
  });

  test('a host with no private address is probed on its public address only', async () => {
    const { dial, seen } = answers(PUB);
    expect(await probeProxyAddresses(PUB, null, dial, true)).toEqual({ ok: true, via: 'public', reason: null });
    expect(seen).toEqual([PUB]);
  });

  test('the same address registered twice is dialled once', async () => {
    const { dial, seen } = answers();
    await probeProxyAddresses(PUB, PUB, dial, true);
    expect(seen).toEqual([PUB]);
  });
});

describe('RPC follows the probe', () => {
  beforeEach(() => __resetPublicPathForTest());
  let n = 0;
  const sbx = () => `sbx_PUBFALLBACKTEST${n++}`;
  const row = (proxy_via: string | null) => ({ public_ip: PUB, internal_ip: PRIV, region: null, host_alive: true, proxy_via });

  test('the private address by default', async () => {
    const id = sbx();
    primeReadinessProxy(id, row(null));
    expect(await vsockProxyHostFor(id)).toBe(PRIV);
  });

  test('the public address while the leader recorded proxy_via=public (any CP process)', async () => {
    const id = sbx();
    primeReadinessProxy(id, row('public'));
    expect(await vsockProxyHostFor(id)).toBe(PUB);
  });

  test('a host without a private address is unaffected by proxy_via', async () => {
    const id = sbx();
    primeReadinessProxy(id, { public_ip: PUB, internal_ip: null, region: null, host_alive: true, proxy_via: 'public' });
    expect(await vsockProxyHostFor(id)).toBe(PUB);
  });
});
