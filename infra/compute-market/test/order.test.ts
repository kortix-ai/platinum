// The money rule: nothing but an approved, matching plan can send a real order.
import { describe, expect, test } from 'bun:test';
import { approvalHash, buildOrder, sendOrder, type OrderPlan } from '../lib/order';
import type { Offer } from '../lib/types';

const auction: Offer = {
  source: 'hetzner-auction', id: '2999001', name: 'auction #2999001',
  cpu: { model: 'AMD EPYC 7502P', sockets: 1, cores: 32, threads: 64 }, ramGb: 256, ecc: true,
  disks: [{ kind: 'nvme', gb: 3840, count: 2 }], priceMonthlyEur: 201.7, setupEur: 0, priceCurrency: 'EUR',
  priceMonthlyOriginal: 200, fixedPrice: false, location: { dc: 'FSN1-DC14', country: 'DE', geo: 'eu' },
  availability: 'now', orderable: true, url: '', order: { kind: 'hetzner-market', product_id: 2999001, dist: 'Rescue system' }, notes: [],
};
const creds = { robotUser: '#ws+synthetic', robotPassword: 'synthetic-password' };
const KEY = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';

type Call = { url: string; body: string; auth: string | null };
function recorder() {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).Authorization ?? null });
    return new Response(JSON.stringify({ transaction: { id: 'B20261103-0000000-000000', status: 'in process' } }), { status: 201 });
  }) as unknown as typeof fetch;
  return { calls, f };
}

describe('Robot server market order', () => {
  const plan = buildOrder(auction, { sshKeyFingerprints: [KEY] });

  test('the default (test) mode sends test=true and the Robot fields', async () => {
    const { calls, f } = recorder();
    const r = await sendOrder(plan, { mode: 'test' }, creds, f);
    expect(r.sent).toBe(true);
    expect(calls).toHaveLength(1);
    const body = new URLSearchParams(calls[0].body);
    expect(calls[0].url).toBe('https://robot-ws.your-server.de/order/server_market/transaction');
    expect(body.get('test')).toBe('true');
    expect(body.get('product_id')).toBe('2999001');
    expect(body.get('dist')).toBe('Rescue system');
    expect(body.getAll('authorized_key[]')).toEqual([KEY]);
    expect(body.getAll('addon[]')).toEqual(['primary_ipv4']);
  });

  test('an order without approval never sends test=false', async () => {
    const { calls, f } = recorder();
    await expect(sendOrder(plan, { mode: 'real' }, creds, f)).rejects.toThrow(/needs --approve/);
    await expect(sendOrder(plan, { mode: 'real', approve: '000000000000' }, creds, f)).rejects.toThrow(/does not match/);
    // A body that smuggles test=false is overridden in test mode.
    const smuggled: OrderPlan = { ...plan, body: { ...plan.body, test: 'false' } };
    await sendOrder(smuggled, { mode: 'test' }, creds, f);
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(calls[0].body).get('test')).toBe('true');
  });

  test('the approval hash binds price, server and location', () => {
    const h = approvalHash(plan);
    expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(approvalHash(buildOrder({ ...auction, priceMonthlyEur: 199.7 }, { sshKeyFingerprints: [KEY] }))).not.toBe(h);
    expect(approvalHash(buildOrder({ ...auction, id: '2999002', order: { ...auction.order, product_id: 2999002 } }, { sshKeyFingerprints: [KEY] }))).not.toBe(h);
    expect(approvalHash(buildOrder({ ...auction, location: { ...auction.location, dc: 'HEL1-DC2' } }, { sshKeyFingerprints: [KEY] }))).not.toBe(h);
    expect(approvalHash(plan)).toBe(h); // deterministic
  });

  test('a matching approval sends test=false exactly once', async () => {
    const { calls, f } = recorder();
    await sendOrder(plan, { mode: 'real', approve: approvalHash(plan) }, creds, f);
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(calls[0].body).get('test')).toBe('false');
  });

  test('no webservice credentials or no SSH key: nothing is sent', async () => {
    const { calls, f } = recorder();
    expect((await sendOrder(plan, { mode: 'test' }, {}, f)).reason).toContain('webservice user');
    const noKey = buildOrder(auction, { sshKeyFingerprints: [] });
    expect((await sendOrder(noKey, { mode: 'test' }, creds, f)).reason).toContain('--ssh-key');
    expect(calls).toHaveLength(0);
  });

  test('credentials never appear in the plan or the approval input', () => {
    expect(JSON.stringify(plan)).not.toContain('synthetic-password');
  });
});

describe('Scaleway and OVH have no test mode: dry run', () => {
  const scw: Offer = { ...auction, source: 'scaleway', id: 'EM-I520E-NVME:monthly@fr-par-2',
    order: { kind: 'scaleway', zone: 'fr-par-2', offer_id: '00000000-0000-0000-0000-000000000000', subscription_period: 'monthly' } };
  const ovh: Offer = { ...auction, source: 'ovh-eu', id: '24adv05-v3.x.y@gra',
    order: { kind: 'ovh-eu', catalog: 'eco', planCode: '24adv05-v3', memory: 'm', storage: 's', datacenter: 'gra', subsidiary: 'FR' } };

  test('Scaleway test mode sends nothing and prints the request; a project must be named', async () => {
    const { calls, f } = recorder();
    const r = await sendOrder(buildOrder(scw, { sshKeyFingerprints: [], scwProjectId: 'p-synthetic' }), { mode: 'test' }, { scwSecretKey: 's' }, f);
    expect(r.sent).toBe(false);
    expect(r.request.url).toBe('https://api.scaleway.com/baremetal/v1/zones/fr-par-2/servers');
    expect(buildOrder(scw, { sshKeyFingerprints: [] }).blocker).toContain('--scw-project');
    expect(calls).toHaveLength(0);
  });

  test('OVH is never sendable (no API keys yet), even approved', async () => {
    const { calls, f } = recorder();
    const p = buildOrder(ovh, { sshKeyFingerprints: [] });
    const r = await sendOrder(p, { mode: 'real', approve: approvalHash(p) }, {}, f);
    expect(r.sent).toBe(false);
    expect(r.reason).toContain('OVH API');
    expect(calls).toHaveLength(0);
  });
});
