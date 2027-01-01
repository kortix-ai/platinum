// The money rule: nothing but an approved, matching plan can send a real order.
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalHash, buildOrder, sendOrder, type OrderPlan } from '../lib/order';

// A fresh order ledger per test: a real order never touches the home one.
const ledger = () => mkdtempSync(join(tmpdir(), 'cm-ledger-'));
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
    await sendOrder(plan, { mode: 'real', approve: approvalHash(plan), ledgerDir: ledger() }, creds, f);
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(calls[0].body).get('test')).toBe('false');
  });

  test('an approval sends ONE real order: a re-run with the same token is refused, even after a timeout', async () => {
    const dir = ledger();
    const h = approvalHash(plan);
    // The first POST times out: the order may have been placed.
    let posts = 0;
    const timedOut = (async () => { posts++; throw new DOMException('The operation timed out.', 'TimeoutError'); }) as unknown as typeof fetch;
    await expect(sendOrder(plan, { mode: 'real', approve: h, ledgerDir: dir }, creds, timedOut)).rejects.toThrow(/timed out/);
    const rec = JSON.parse(readFileSync(join(dir, `${h}.json`), 'utf8'));
    expect(rec.state).toBe('unknown');
    const { calls, f } = recorder();
    const again = await sendOrder(plan, { mode: 'real', approve: h, ledgerDir: dir }, creds, f);
    expect(again.sent).toBe(false);
    expect(again.reason).toContain(`approval ${h} was already used`);
    expect(calls).toHaveLength(0);
    expect(posts).toBe(1);
    // Test orders (Robot test=true) place nothing and are never blocked by it.
    expect((await sendOrder(plan, { mode: 'test', ledgerDir: dir }, creds, f)).sent).toBe(true);
  });

  test('an answered real order is recorded and refused on a re-send', async () => {
    const dir = ledger();
    const { calls, f } = recorder();
    expect((await sendOrder(plan, { mode: 'real', approve: approvalHash(plan), ledgerDir: dir }, creds, f)).sent).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, `${approvalHash(plan)}.json`), 'utf8'))).toMatchObject({ state: 'answered', status: 201, offerId: '2999001' });
    expect((await sendOrder(plan, { mode: 'real', approve: approvalHash(plan), ledgerDir: dir }, creds, f)).sent).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test('a ledger that cannot be written refuses the real order (fail closed)', async () => {
    const dir = ledger();
    chmodSync(dir, 0o500);
    const { calls, f } = recorder();
    const r = await sendOrder(plan, { mode: 'real', approve: approvalHash(plan), ledgerDir: join(dir, 'sub') }, creds, f);
    chmodSync(dir, 0o700);
    expect(r.sent).toBe(false);
    expect(r.reason).toContain('cannot be written');
    expect(calls).toHaveLength(0);
    expect(existsSync(join(dir, 'sub'))).toBe(false);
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

  // A fake Scaleway: GET lists the servers in `pending`, POST answers `postStatus`
  // and, like the real API on `No server available`, still creates a delivering server.
  function fakeScaleway(pending: string[], postStatus: number, status = 'delivering') {
    const servers = pending.map((id) => ({ id, name: 'pt-host-fr-par-2', status, project_id: 'p-synthetic' }));
    const methods: string[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      methods.push(init.method ?? 'GET');
      if (init.method === 'POST') {
        servers.push({ id: `srv-${servers.length + 1}`, name: 'pt-host-fr-par-2', status: 'delivering', project_id: 'p-synthetic' });
        return new Response(JSON.stringify({ message: 'No server available' }), { status: postStatus });
      }
      return new Response(JSON.stringify({ servers }), { status: 200 });
    }) as unknown as typeof fetch;
    return { methods, f };
  }

  test('Scaleway: a 400 that still created a server is reported, not hidden', async () => {
    const p = buildOrder(scw, { sshKeyFingerprints: [], scwProjectId: 'p-synthetic' });
    const { methods, f } = fakeScaleway([], 400);
    const r = await sendOrder(p, { mode: 'real', approve: approvalHash(p), ledgerDir: ledger() }, { scwSecretKey: 's' }, f);
    expect(r.status).toBe(400);
    expect(r.createdDespiteError).toEqual(['srv-1']);
    expect(methods).toEqual(['GET', 'POST', 'GET']);
  });

  test('Scaleway: refuses to order again while a server of that name exists, in any status', async () => {
    const p = buildOrder(scw, { sshKeyFingerprints: [], scwProjectId: 'p-synthetic' });
    for (const status of ['delivering', 'ordered', 'out_of_stock', 'ready']) {
      const { methods, f } = fakeScaleway(['srv-old'], 400, status);
      const dir = ledger();
      const r = await sendOrder(p, { mode: 'real', approve: approvalHash(p), ledgerDir: dir }, { scwSecretKey: 's' }, f);
      expect(r.sent, status).toBe(false);
      expect(r.reason, status).toContain(`srv-old: ${status}`);
      expect(methods, status).toEqual(['GET']);
      // Refused before the claim: the token is not spent.
      expect(existsSync(join(dir, `${approvalHash(p)}.json`)), status).toBe(false);
    }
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
