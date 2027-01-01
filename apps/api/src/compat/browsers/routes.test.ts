// Router behaviour the SDK contract test does not reach: reads that mint a credential are charged
// to the org's write budget, and a region refusal names the vendor's region beside Platinum's.

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { FakeBackend } from './fakeBackend.fixture';
import { BOOK } from './core/mapping';
import type { VendorDeps } from './core/vendorApp';
import { browserbaseRoutes } from './browserbase/router';
import { steelRoutes } from './steel/router';

function setup(over: { budget?: number; regions?: string[]; scopes?: string[]; regionForward?: VendorDeps['regionForward'] } = {}) {
  const fake = new FakeBackend({ orgId: 'org_r', regions: over.regions });
  let left = over.budget ?? Infinity;
  const charged: string[] = [];
  const deps: VendorDeps = {
    authenticate: async () => ({ orgId: 'org_r', apiKeyId: 'k', role: 'org', ...(over.scopes ? { scopes: over.scopes } : {}) }),
    backend: () => fake,
    chargeWrite: (_a, m) => { charged.push(m); return left-- > 0 ? null : 3; },
    regionForward: over.regionForward,
  };
  const app = new Hono();
  app.route('/compat/browserbase', browserbaseRoutes(deps));
  app.route('/compat/steel', steelRoutes(deps));
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, {
      method, headers: { 'x-bb-api-key': 'pt_live_x', 'steel-api-key': 'pt_live_x', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, headers: r.headers, body: await r.json() as any };
  };
  return { fake, call, charged, setBudget: (n: number) => { left = n; } };
}

describe('reads that mint a credential are charged', () => {
  test('Browserbase debug: one charge, and a 429 with Retry-After over budget', async () => {
    const { call, charged, setBudget } = setup();
    const s = (await call('POST', '/compat/browserbase/v1/sessions', {})).body;
    expect(charged).toEqual(['POST']);
    expect((await call('GET', `/compat/browserbase/v1/sessions/${s.id}/debug`)).status).toBe(200);
    expect(charged).toEqual(['POST', 'POST']);
    setBudget(0);
    const over = await call('GET', `/compat/browserbase/v1/sessions/${s.id}/debug`);
    expect([over.status, over.headers.get('retry-after'), over.body.code]).toEqual([429, '3', 'rate_limited']);
  });

  test('Browserbase retrieve over budget: the session without a connectUrl, not an error', async () => {
    const { call, setBudget } = setup();
    const s = (await call('POST', '/compat/browserbase/v1/sessions', {})).body;
    expect((await call('GET', `/compat/browserbase/v1/sessions/${s.id}`)).body.connectUrl).toBeTruthy();
    setBudget(0);
    const r = await call('GET', `/compat/browserbase/v1/sessions/${s.id}`);
    expect([r.status, r.body.status, r.body.connectUrl]).toEqual([200, 'RUNNING', undefined]);
  });

  test('Steel retrieve over budget: the session with empty URLs', async () => {
    const { call, setBudget } = setup();
    const s = (await call('POST', '/compat/steel/v1/sessions', {})).body;
    setBudget(0);
    const r = await call('GET', `/compat/steel/v1/sessions/${s.id}`);
    expect([r.status, r.body.status, r.body.websocketUrl, r.body.debugUrl]).toEqual([200, 'live', '', '']);
  });

  test('a list mints nothing and is not charged', async () => {
    const { call, charged } = setup();
    await call('GET', '/compat/browserbase/v1/sessions');
    await call('GET', '/compat/steel/v1/sessions');
    expect(charged).toEqual([]);
  });
});

describe('region refusals name both regions', () => {
  test('Browserbase', async () => {
    const { call } = setup({ regions: ['eu-west'] });
    const r = await call('POST', '/compat/browserbase/v1/sessions', { region: 'us-east-1' });
    expect([r.status, r.body.message]).toEqual([400, 'region "us-east-1" runs in Platinum region "us-east": unknown region \'us-east\'']);
  });

  test('Steel', async () => {
    const { call } = setup({ regions: ['eu-west'] });
    const r = await call('POST', '/compat/steel/v1/sessions', { region: 'lax' });
    expect([r.status, r.body.param, r.body.message]).toEqual([400, 'region', 'region "lax" runs in Platinum region "us-east": unknown region \'us-east\'']);
  });

  test('a Platinum region name is refused as itself', async () => {
    const { call } = setup({ regions: ['eu-west'] });
    const r = await call('POST', '/compat/steel/v1/sessions', { region: 'us-east' });
    expect(r.body.message).toBe('unknown region \'us-east\'');
  });
});

describe('L5: a key that may not mint does not spend the org\'s write budget', () => {
  test('browsers:read: retrieve answers without URLs and charges nothing; debug is 403 before any charge', async () => {
    const owner = setup();
    const s = (await owner.call('POST', '/compat/browserbase/v1/sessions', {})).body;
    const st = (await owner.call('POST', '/compat/steel/v1/sessions', {})).body;
    // The same sessions, read with a read-only key.
    const ro = setup({ scopes: ['browsers:read'] });
    for (const [id, b] of owner.fake.browsers) ro.fake.browsers.set(id, b);
    const bb = await ro.call('GET', `/compat/browserbase/v1/sessions/${s.id}`);
    expect([bb.status, bb.body.status, bb.body.connectUrl]).toEqual([200, 'RUNNING', undefined]);
    const steel = await ro.call('GET', `/compat/steel/v1/sessions/${st.id}`);
    expect([steel.status, steel.body.websocketUrl]).toEqual([200, '']);
    const dbg = await ro.call('GET', `/compat/browserbase/v1/sessions/${s.id}/debug`);
    expect([dbg.status, dbg.body.code]).toEqual([403, 'insufficient_scope']);
    expect(ro.charged).toEqual([]);
    expect(ro.fake.ops().filter((o) => o === 'cdpUrl' || o === 'liveUrl')).toEqual([]);
  });
});

describe('L3: list walks and release-all are charged', () => {
  test('a Browserbase list over 200 sessions charges each native page past the first', async () => {
    const { fake, call, charged } = setup();
    for (let i = 0; i < 450; i++) await fake.create({});
    const r = await call('GET', '/compat/browserbase/v1/sessions');
    expect([r.status, r.body.length, charged.length]).toEqual([200, 450, 2]);
  });

  test('Steel release-all charges every session past the first and stops with a 429 when the budget runs out', async () => {
    const { call, charged, setBudget } = setup();
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push((await call('POST', '/compat/steel/v1/sessions', {})).body.id);
    charged.length = 0;
    setBudget(3);   // the call itself, then two more sessions
    const r = await call('POST', '/compat/steel/v1/sessions/release');
    expect([r.status, r.body.code, r.headers.get('retry-after'), r.body.message]).toEqual([429, 'rate_limited', '3',
      '3 of 4 sessions released before the organization\'s write budget ran out; call it again to release the rest']);
    setBudget(10);
    const again = await call('POST', '/compat/steel/v1/sessions/release');
    expect([again.status, again.body.message]).toEqual([200, '1 sessions released']);
  });
});

describe('a create naming another region is handed to that region\'s compat layer', () => {
  test('nothing is made here; the vendor request goes as sent', async () => {
    const seen: string[] = [];
    const { fake, call } = setup({
      regionForward: async (req, region, body) => {
        seen.push(`${region} ${new URL(req.url).pathname} ${body}`);
        return region === 'us-east' ? Response.json({ id: 'brw_there', status: 'RUNNING' }, { status: 201 }) : null;
      },
    });
    const r = await call('POST', '/compat/browserbase/v1/sessions', { region: 'us-west-2' });
    expect([r.status, r.body.id]).toEqual([201, 'brw_there']);
    expect(seen).toEqual(['us-east /compat/browserbase/v1/sessions {"region":"us-west-2"}']);
    expect(fake.creates.length).toBe(0);
    const here = await call('POST', '/compat/steel/v1/sessions', { region: 'eu-west' });
    expect([here.status, fake.creates.length]).toEqual([201, 1]);
  });
});

describe('an id that is not Platinum\'s is a 404 that reaches no backend', () => {
  test('sessions and contexts', async () => {
    const { fake, call } = setup();
    for (const [m, p] of [['GET', '/compat/browserbase/v1/sessions/not-an-id'], ['POST', '/compat/steel/v1/sessions/..%2Fprofiles/release'],
      ['GET', '/compat/browserbase/v1/contexts/brw_01M914X4TJMAVKE0YRJGQXQFEM'], ['GET', '/compat/steel/v1/sessions/bpf_01M914X4YQM3N2FZHBWRXN9PC8']] as const) {
      const r = await call(m, p);
      expect({ p, status: r.status }).toEqual({ p, status: 404 });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('a key without browsers:write cannot run a mutating vendor call', () => {
  test('403 in the vendor\'s shape before any charge, list or native call', async () => {
    const { fake, call, charged } = setup({ scopes: ['browsers:read'] });
    for (let i = 0; i < 3; i++) await fake.create({ metadata: { [BOOK.vendor]: 'steel' } });
    fake.calls.length = 0;
    for (const [m, p] of [['POST', '/compat/steel/v1/sessions/release'], ['POST', '/compat/steel/v1/sessions'],
      ['POST', '/compat/browserbase/v1/sessions'], ['POST', '/compat/browserbase/v1/contexts'],
      ['DELETE', '/compat/browserbase/v1/contexts/bpf_01M914X4YQM3N2FZHBWRXN9PC8']] as const) {
      const r = await call(m, p, m === 'POST' ? {} : undefined);
      expect({ p, status: r.status, code: r.body.code }).toEqual({ p, status: 403, code: 'insufficient_scope' });
    }
    expect(charged).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect((await call('GET', '/compat/steel/v1/sessions')).status).toBe(200);
  });
});

describe('a list walk inside a mutating call is charged per page too', () => {
  test('Steel release-all over 250 sessions: the call, its second native page, and every session past the first', async () => {
    const { fake, call, charged } = setup();
    for (let i = 0; i < 250; i++) await fake.create({ metadata: { [BOOK.vendor]: 'steel' } });
    const r = await call('POST', '/compat/steel/v1/sessions/release');
    expect([r.status, r.body.message]).toEqual([200, '250 sessions released']);
    expect(charged.length).toBe(1 + 1 + 249);
  });
});
