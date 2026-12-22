// CP->host :18048 falls back to the host's public address when the private path
// is down (prod us-east 2026-11-19: the CP's private NIC lost its address after a
// provider power cycle; every RPC and probe dialled only internal_ip, and a
// healthy host was unreachable for 3 h).
//
// Run: `bun test src/invmAgent.publicPathFallback.test.ts`
import { test, expect, describe, beforeEach } from 'bun:test';
import {
  probeProxyAddresses, primeReadinessProxy, vsockProxyHostFor, __resetPublicPathForTest, proxyDialAddress,
  hostDialIp, privatePathDown, dialsPublic,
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

// us-east 2026-12-22: a second CP node (Ashburn) off the hosts' private VLAN. PT_VSOCK_DIAL_PUBLIC=1 on that node.
describe('a CP node that dials public', () => {
  const row = { public_ip: '23.29.127.142', internal_ip: '172.16.8.10', proxy_via: null };
  test('dials a host with a private address on its public one', () => {
    expect(proxyDialAddress(row, true, () => false)).toEqual({ hostIp: '23.29.127.142', viaPublic: true });
  });
  test('a node on the private network still dials private, as before', () => {
    expect(proxyDialAddress(row, false, () => false)).toEqual({ hostIp: '172.16.8.10', viaPublic: false });
  });
  test('the probe and proxy_via fallbacks are unchanged', () => {
    expect(proxyDialAddress(row, false, () => true).hostIp).toBe('23.29.127.142');
    expect(proxyDialAddress({ ...row, proxy_via: 'public' }, false, () => false).hostIp).toBe('23.29.127.142');
  });
  test('a host with only a public address is dialled there either way', () => {
    expect(proxyDialAddress({ public_ip: '40.160.19.203', internal_ip: null }, true, () => false)).toEqual({ hostIp: '40.160.19.203', viaPublic: false });
  });
});

// The setting as the node reads it (PT_VSOCK_DIAL_PUBLIC, per call), through the paths that dial: RPC (vsockProxyHostFor),
// the volume gateway (hostDialIp), and what the probe records about the private path.
describe('PT_VSOCK_DIAL_PUBLIC reaches every dial', () => {
  let n = 0;
  const sbx = () => `sbx_DIALPUBLICTEST${n++}`;
  const row = { public_ip: PUB, internal_ip: PRIV, region: null, host_alive: true, proxy_via: null };
  const withEnv = async (v: string | undefined, fn: () => Promise<void> | void) => {
    const old = process.env.PT_VSOCK_DIAL_PUBLIC;
    if (v === undefined) delete process.env.PT_VSOCK_DIAL_PUBLIC; else process.env.PT_VSOCK_DIAL_PUBLIC = v;
    try { await fn(); } finally { if (old === undefined) delete process.env.PT_VSOCK_DIAL_PUBLIC; else process.env.PT_VSOCK_DIAL_PUBLIC = old; }
  };
  beforeEach(() => __resetPublicPathForTest());

  test('RPC: set, a sandbox on a host with a private address is dialled on the public one; unset, on the private one', async () => {
    await withEnv('1', async () => { const id = sbx(); primeReadinessProxy(id, row); expect(dialsPublic()).toBe(true); expect(await vsockProxyHostFor(id)).toBe(PUB); });
    await withEnv(undefined, async () => { const id = sbx(); primeReadinessProxy(id, row); expect(dialsPublic()).toBe(false); expect(await vsockProxyHostFor(id)).toBe(PRIV); });
  });

  test('volume gateway: the same address as RPC, including proxy_via', async () => {
    await withEnv('1', () => { expect(hostDialIp(row)).toBe(PUB); });
    await withEnv(undefined, () => {
      expect(hostDialIp(row)).toBe(PRIV);
      expect(hostDialIp({ ...row, proxy_via: 'public' })).toBe(PUB);
      expect(hostDialIp({ public_ip: PUB, internal_ip: null })).toBe(PUB);
      expect(hostDialIp(undefined)).toBeUndefined();
    });
  });

  test("a node that dials public never says the private path is down (it never tried it)", () => {
    expect(privatePathDown(true, 'public', PUB, PRIV)).toBe(false);
    expect(privatePathDown(false, 'public', PUB, PRIV)).toBe(true);
    expect(privatePathDown(false, 'internal', PUB, PRIV)).toBe(false);
    expect(privatePathDown(false, 'public', PUB, PUB)).toBe(false);
    expect(privatePathDown(false, 'public', PUB, null)).toBe(false);
  });
});
