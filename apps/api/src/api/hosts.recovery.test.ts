// The three CP-side feeds a host-agent's RESTART RECOVERY depends on.
//
//   1. POST /internal/hosts/:id/egress-policies — the canonical egress policy
//      for the VMs the agent just recovered from disk. Until a sandbox is
//      answered for it stays unhydrated and every substituting request for it
//      fails closed, so a missing/misshaped answer is a silent, permanent
//      degradation on a host that looks healthy.
//   2. The lease response's re-arm window, so an `unchanged` verdict is
//      something the host can actually arm against.
//   3. The heartbeat's `secretsEpochs`, so the host stops asking the CP about
//      every sandbox it holds every 15s.
//
// Run per-file:  bun test src/api/hosts.recovery.test.ts
//
// These drive the REAL hostsRoute over an in-memory drizzle fake that
// INTERPRETS the where-clause AST (eq / and / isNull / inArray) into a
// predicate over plain rows — the same technique as secrets.route.test.ts and
// for the same reason. "a sandbox on another host is never answered for" is a
// statement about a real WHERE clause; against a stub that answers every query
// with [] it would pass vacuously, which is the exact failure this file exists
// to rule out.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL, Param, getTableColumns, getTableName } from 'drizzle-orm';
import { sandboxes, hosts, orgSuspensions } from '../db/schema';
import { orgSecrets, sandboxSecretBindings } from '../orgSecrets/schema';

// A live keyring, set BEFORE ./hosts is imported: the lease route 503s without
// one and the window assertions below would never be reached.
process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'a'.repeat(64);
// Keep the heartbeat's chunk-warmer feed out of the way (it is gated on this).
delete process.env.PT_S3_BUCKET;
// The recovery limiter is a real in-memory token bucket shared across this
// file, so the default burst would make later tests depend on how many earlier
// ones fired. Widened here and narrowed back inside the one test that proves
// the limiter is actually wired.
process.env.PT_EGRESS_POLICY_RATE_PER_S = '100000';
process.env.PT_EGRESS_POLICY_BURST = '100000';

// ---------------------------------------------------------------------------
// The fake: an in-memory store + a drizzle-AST predicate evaluator
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
const TABLES = [sandboxes, hosts, orgSuspensions, sandboxSecretBindings, orgSecrets];
const store: Record<string, Row[]> = {
  sandboxes: [], hosts: [], org_suspensions: [], sandbox_secret_bindings: [], org_secrets: [],
};

const COLKEY = new Map<any, string>();
for (const t of TABLES) for (const [k, col] of Object.entries(getTableColumns(t))) COLKEY.set(col, k);
const isColumn = (n: any) => !!n && typeof n === 'object' && COLKEY.has(n);

const chunkText = (c: any) => (Array.isArray(c?.value) ? c.value.join('') : String(c?.value ?? ''));

/** Evaluate a drizzle where-clause against one row. */
function evalWhere(node: any, row: Row): boolean {
  if (!node) return true;
  // .flat(): inArray() nests its values as ONE array chunk of Params rather
  // than as sibling chunks, so an unflattened scan finds no parameters and
  // silently matches nothing — i.e. every inArray test would pass vacuously.
  const chunks: any[] = (node.queryChunks ?? []).flat();
  const subs = chunks.filter((c) => c instanceof SQL);
  const text = chunks
    .filter((c) => !(c instanceof SQL) && !(c instanceof Param) && !isColumn(c))
    .map(chunkText).join('');
  if (subs.length) {
    return / or /.test(text) ? subs.some((s) => evalWhere(s, row)) : subs.every((s) => evalWhere(s, row));
  }
  const col = chunks.find(isColumn);
  if (!col) throw new Error(`fake db: predicate with no known column: ${JSON.stringify(text)}`);
  const v = row[COLKEY.get(col)!];
  const params = chunks.filter((c) => c instanceof Param).map((c: any) => c.value);
  if (/is not null/.test(text)) return v !== null && v !== undefined;
  if (/is null/.test(text)) return v === null || v === undefined;
  if (/ in /.test(text)) return params.includes(v);
  if (/</.test(text)) return v < params[0];
  if (/>/.test(text)) return v > params[0];
  if (/=/.test(text)) return v === params[0];
  throw new Error(`fake db: unsupported predicate ${JSON.stringify(text)}`);
}

/** Every builder SELECT the handlers issued, so a test can prove which table
 *  was consulted (and, for the epoch feed, that the cheap path short-circuits). */
const selects: Array<{ table: string }> = [];
/** Every db.update() a request issues, in order. Cleared per test. */
const updates: Array<{ table: any; values: any; clause: any }> = [];

function makeHandle() {
  const select = (proj?: any) => {
    const st: any = { proj, table: null, where: null, limit: Infinity };
    const run = async () => {
      const name = getTableName(st.table);
      selects.push({ table: name });
      let rows = (store[name] ?? []).filter((r) => evalWhere(st.where, r));
      if (st.limit !== Infinity) rows = rows.slice(0, st.limit);
      if (!st.proj) return rows.map((r) => ({ ...r }));
      return rows.map((r) => {
        const o: Row = {};
        for (const [k, col] of Object.entries(st.proj)) o[k] = r[COLKEY.get(col as any)!];
        return o;
      });
    };
    const b: any = {
      from(t: any) { st.table = t; return b; },
      where(w: any) { st.where = w; return b; },
      limit(n: number) { st.limit = n; return b; },
      orderBy() { return b; },
      then(res: any, rej: any) { return run().then(res, rej); },
    };
    return b;
  };

  return {
    select,
    insert: () => ({ values: () => Promise.resolve(undefined) }),
    // Records rather than swallowing: the ONE thing a heartbeat has to get
    // right for org secrets is the value it writes to hosts.secret_policy_v,
    // and the only way to see it is to capture the call.
    update: (table: any) => ({
      set: (values: any) => ({ where: async (clause: any) => { updates.push({ table, values, clause }); } }),
    }),
    // Everything raw in the heartbeat (stale / phantoms / reapDisk / template
    // feeds) answers empty. None of it is under test here and none of it can
    // reach the epoch feed, which is builder-only on purpose.
    execute: async () => [],
    transaction: async (fn: any) => fn(makeHandle()),
  };
}

const dbFake = makeHandle();
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => undefined }));

const { hostsRoute } = await import('./hosts');
const { egressPayload } = await import('./network');
const { isHostRouteAllowed } = await import('../hostConfinement');

// ---------------------------------------------------------------------------
// App + fixtures
// ---------------------------------------------------------------------------

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
// Mirrors server.ts's ZodError branch, so an over-cap body is graded 400 here
// exactly as it is in production rather than surfacing as an opaque throw.
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: err.issues?.[0]?.message ?? 'bad', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err) }, 500);
});
app.route('/', hostsRoute);

const HOST_A = { orgId: 'org_admin', apiKeyId: 'key_a', role: 'host', hostId: 'host_A', scopes: ['host:*'] };
const HOST_B = { ...HOST_A, apiKeyId: 'key_b', hostId: 'host_B' };
const ADMIN = { orgId: 'org_admin', apiKeyId: null, role: 'admin' };
const ORG_KEY = { orgId: 'org_1', apiKeyId: 'key_o', role: 'org', scopes: ['*'] };

const as = (auth: any) => { currentAuth = auth; };
const post = (path: string, body?: any) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const jsonOf = async (r: Response) => (await r.json()) as any;

/** A canonical v2 policy exactly as POST /:id/network persists it. */
const DENY_ALL_WITH_DOMAINS = {
  v: 2,
  allow: ['10.0.0.0/8'],
  deny: ['0.0.0.0/0'],
  domains: ['api.stripe.com'],
  allowDns: ['1.1.1.1/32', '8.8.8.8/32'],
  rules: [{ host: 'api.stripe.com', headers: { 'x-pt': '1' } }],
  proxy: true,
};

function sbx(over: Row = {}): Row {
  return {
    id: 'sbx_X', orgId: 'org_1', hostId: 'host_A', state: 'running',
    deletedAt: null, secretsEpoch: 0, metadata: {}, ...over,
  };
}

function reset() {
  for (const k of Object.keys(store)) store[k] = [];
  selects.length = 0;
  updates.length = 0;
  store.hosts.push({
    id: 'host_A', state: 'ready', region: 'eu-west', metadata: {},
    lastHeartbeat: new Date(), sealingState: 'trusted',
    sealingPubkey: null, sealingKid: null, sealingTrustedAt: null,
    // The org-secret datapath version the agent advertises (`secretsV` on every
    // heartbeat). The lease gate refuses a host that advertises less than the
    // CP's own wire version, so a fixture without it answers 423 and never
    // reaches the window assertions below.
    secretPolicyV: 2,
  });
  currentAuth = HOST_A;
}
beforeEach(reset);

// ===========================================================================
// 1. POST /:id/egress-policies — the restart-recovery feed
// ===========================================================================

describe('egress-policies: the authz chain fails closed at every step', () => {
  test('the route is on the host-confinement allowlist (without it the global middleware 403s recovery)', () => {
    expect(isHostRouteAllowed('POST', '/internal/hosts/host_A/egress-policies')).toBe(true);
    // ...and only as an exact POST on a single host segment.
    expect(isHostRouteAllowed('GET', '/internal/hosts/host_A/egress-policies')).toBe(false);
    expect(isHostRouteAllowed('POST', '/internal/hosts/host_A/egress-policies/extra')).toBe(false);
    expect(isHostRouteAllowed('POST', '/internal/hosts/egress-policies')).toBe(false);
  });

  test('step 1 — a non-host role is 403, even ADMIN_TOKEN', async () => {
    store.sandboxes.push(sbx());
    as(ADMIN);
    expect((await post('/host_A/egress-policies', { sandboxIds: ['sbx_X'] })).status).toBe(403);
    as(ORG_KEY);
    expect((await post('/host_A/egress-policies', { sandboxIds: ['sbx_X'] })).status).toBe(403);
    as(undefined);
    expect((await post('/host_A/egress-policies', { sandboxIds: ['sbx_X'] })).status).toBe(403);
  });

  test('step 2 — hostSelfGuard: host B may not ask about host A', async () => {
    store.sandboxes.push(sbx());
    as(HOST_B);
    const r = await post('/host_A/egress-policies', { sandboxIds: ['sbx_X'] });
    expect(r.status).toBe(403);
    // And nothing leaked in the refusal.
    expect(await r.text()).not.toContain('sbx_X');
  });

  test('step 3 — a sandbox on ANOTHER host is omitted, not errored', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_mine' }), sbx({ id: 'sbx_theirs', hostId: 'host_B' }));
    as(HOST_A);
    const r = await post('/host_A/egress-policies', { sandboxIds: ['sbx_mine', 'sbx_theirs'] });
    expect(r.status).toBe(200);
    const body = await jsonOf(r);
    expect(body.policies.map((p: any) => p.sandboxId)).toEqual(['sbx_mine']);
  });

  test('step 3 — an unplaced (host_id null) or soft-deleted sandbox is omitted', async () => {
    store.sandboxes.push(
      sbx({ id: 'sbx_live' }),
      sbx({ id: 'sbx_nowhere', hostId: null }),
      sbx({ id: 'sbx_gone', deletedAt: new Date() }),
    );
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', {
      sandboxIds: ['sbx_live', 'sbx_nowhere', 'sbx_gone'],
    }));
    expect(body.policies.map((p: any) => p.sandboxId)).toEqual(['sbx_live']);
  });

  test('an unknown id is omitted with NO reason — no fleet-wide existence oracle', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_mine' }), sbx({ id: 'sbx_elsewhere', hostId: 'host_B' }));
    as(HOST_A);
    const r = await post('/host_A/egress-policies', {
      sandboxIds: ['sbx_mine', 'sbx_elsewhere', 'sbx_never_existed'],
    });
    expect(r.status).toBe(200);
    const raw = await r.text();
    const body = JSON.parse(raw);
    expect(body.policies.map((p: any) => p.sandboxId)).toEqual(['sbx_mine']);
    // The two omitted ids must be INDISTINGUISHABLE: "exists on another host"
    // and "does not exist anywhere" are the same absence, with no reason,
    // status or count that separates them.
    expect(raw).not.toContain('sbx_elsewhere');
    expect(raw).not.toContain('sbx_never_existed');
    expect(Object.keys(body)).toEqual(['policies']);
  });
});

describe('egress-policies: null and absent are DIFFERENT instructions', () => {
  test('no policy on the row ⇒ egress:null (an explicit CLEAR), not an omitted id', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_bare', metadata: {} }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', { sandboxIds: ['sbx_bare'] }));
    expect(body.policies).toEqual([{ sandboxId: 'sbx_bare', egress: null }]);
    // The key must be PRESENT and null. `undefined` would be erased by JSON and
    // the host would read the item as having no egress field at all.
    expect('egress' in body.policies[0]).toBe(true);
  });

  test('the three outcomes are all distinguishable in one response', async () => {
    store.sandboxes.push(
      sbx({ id: 'sbx_policy', metadata: { network: DENY_ALL_WITH_DOMAINS } }),
      sbx({ id: 'sbx_bare', metadata: {} }),
      sbx({ id: 'sbx_other', hostId: 'host_B' }),
    );
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', {
      sandboxIds: ['sbx_policy', 'sbx_bare', 'sbx_other'],
    }));
    const byId = new Map(body.policies.map((p: any) => [p.sandboxId, p]));
    expect((byId.get('sbx_policy') as any).egress).toBeTruthy();   // apply
    expect((byId.get('sbx_bare') as any).egress).toBeNull();       // clear
    expect(byId.has('sbx_other')).toBe(false);                     // do not touch
  });

  test('a metadata with no network AND no egress key still answers null', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_meta', metadata: { name: 'x', foo: { bar: 1 } } }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', { sandboxIds: ['sbx_meta'] }));
    expect(body.policies[0].egress).toBeNull();
  });
});

describe('egress-policies: ANTI-DRIFT — the payload is egressPayload() verbatim', () => {
  // This is the test that matters most. The host applies this answer to the
  // same nft chain a fresh-TAP command applies `egressPayload()` to. If the two
  // shapes drift, restart recovery re-applies something subtly different from
  // what start/resume/migrate applied — silently, and only on hosts that
  // rebooted.
  const CASES: Array<[string, Row]> = [
    ['v2 default-deny with domains + a transform', { network: DENY_ALL_WITH_DOMAINS }],
    ['v2 default-allow with a deny cidr', {
      network: { v: 2, allow: [], deny: ['1.2.3.0/24'], domains: [], allowDns: [], rules: [], proxy: false },
    }],
    ['legacy {mode,cidrs} that predates the v2 shape', { egress: { mode: 'deny', cidrs: ['10.0.0.0/8'] } }],
    ['legacy allow-mode', { egress: { mode: 'allow', cidrs: ['8.8.8.8/32'] } }],
    ['no policy at all', {}],
  ];

  for (const [label, metadata] of CASES) {
    test(`byte-identical for: ${label}`, async () => {
      const row = sbx({ id: 'sbx_drift', metadata });
      store.sandboxes.push(row);
      as(HOST_A);
      const body = await jsonOf(await post('/host_A/egress-policies', { sandboxIds: ['sbx_drift'] }));
      const wantFragment = await egressPayload('sbx_drift', row, dbFake);
      const want = wantFragment.egress ?? null;
      // Byte-for-byte, INCLUDING key order — a re-derived object with the same
      // keys in a different order is exactly the kind of drift that reads as
      // equal here and diverges the moment anything hashes or compares it.
      expect(JSON.stringify(body.policies[0].egress)).toBe(JSON.stringify(want));
    });
  }

  test('a bound sandbox recovers WITH its binding-derived transform rule', async () => {
    // The rules that carry an org secret's placeholder are derived from the rows
    // at push time and stored nowhere (api/network.ts). This endpoint is one of
    // the three push paths, and the one that is easiest to forget: a host that
    // recovered its fleet and got the STORED policy back would have no rule for
    // a bound credential, refuse to arm it (secretsPolicySupportsArming), and
    // every credential on that host would go dark after a restart — silently,
    // because the sandboxes keep running.
    store.sandboxes.push(sbx({
      id: 'sbx_bound',
      metadata: { network: { ...DENY_ALL_WITH_DOMAINS, rules: [], proxy: false } },
    }));
    store.sandbox_secret_bindings.push({
      id: 'sb_1', sandboxId: 'sbx_bound', orgId: 'org_1', secretId: 'sec_1',
      envName: 'STRIPE_KEY', placeholder: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123', revokedAt: null,
    });
    store.org_secrets.push({
      id: 'sec_1', orgId: 'org_1', name: 'stripe', currentGen: 1,
      allow: ['api.stripe.com'], headers: ['authorization'], onEcho: 'block', deletedAt: null,
    });
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', { sandboxIds: ['sbx_bound'] }));
    expect(body.policies[0].egress.rules).toEqual([
      { host: 'api.stripe.com', headers: { authorization: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123' } },
    ]);
    expect(body.policies[0].egress.proxy).toBe(true);
  });

  test('the wire shape is the full fresh-TAP fragment (legacy view + v2 policy + sandboxId)', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_shape', metadata: { network: DENY_ALL_WITH_DOMAINS } }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', { sandboxIds: ['sbx_shape'] }));
    // Pinned explicitly so a change to toHostPayload has to be made here too,
    // rather than the anti-drift test above tracking both sides into a hole.
    expect(Object.keys(body.policies[0].egress)).toEqual([
      'sandboxId', 'mode', 'cidrs', 'v', 'allow', 'deny', 'domains', 'allowDns', 'rules', 'proxy', 'upstream', 'bypass',
    ]);
    expect(body.policies[0].egress).toMatchObject({
      sandboxId: 'sbx_shape', mode: 'deny', cidrs: ['10.0.0.0/8'],
      domains: ['api.stripe.com'], proxy: true,
    });
  });
});

describe('egress-policies: the batch bound', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `sbx_${String(i).padStart(4, '0')}`);

  test('256 ids are accepted — the host pages at exactly this size', async () => {
    for (const id of ids(256)) store.sandboxes.push(sbx({ id }));
    as(HOST_A);
    const r = await post('/host_A/egress-policies', { sandboxIds: ids(256) });
    expect(r.status).toBe(200);
    expect((await jsonOf(r)).policies.length).toBe(256);
  });

  test('257 ids are refused with a 400, not silently truncated', async () => {
    as(HOST_A);
    const r = await post('/host_A/egress-policies', { sandboxIds: ids(257) });
    expect(r.status).toBe(400);
  });

  test('an empty batch is refused', async () => {
    as(HOST_A);
    expect((await post('/host_A/egress-policies', { sandboxIds: [] })).status).toBe(400);
  });

  test('the limiter is wired, and it is applied AFTER the caller is pinned to its own host', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_rl' }));
    const rate = process.env.PT_EGRESS_POLICY_RATE_PER_S;
    const burst = process.env.PT_EGRESS_POLICY_BURST;
    process.env.PT_EGRESS_POLICY_RATE_PER_S = '0';
    process.env.PT_EGRESS_POLICY_BURST = '1';
    try {
      as(HOST_A);
      expect((await post('/host_rl_a/egress-policies', { sandboxIds: ['sbx_rl'] })).status).toBe(403);
      as({ ...HOST_A, hostId: 'host_rl_a' });
      expect((await post('/host_rl_a/egress-policies', { sandboxIds: ['sbx_rl'] })).status).toBe(200);
      // The bucket is per host id, so the second call from the SAME host is the
      // one that is shed — an unauthenticated caller never got to spend a token.
      expect((await post('/host_rl_a/egress-policies', { sandboxIds: ['sbx_rl'] })).status).toBe(429);
    } finally {
      process.env.PT_EGRESS_POLICY_RATE_PER_S = rate;
      process.env.PT_EGRESS_POLICY_BURST = burst;
    }
  });

  test('duplicates are deduped and the answer keeps request order', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_b' }), sbx({ id: 'sbx_a' }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/egress-policies', {
      sandboxIds: ['sbx_b', 'sbx_a', 'sbx_b'],
    }));
    expect(body.policies.map((p: any) => p.sandboxId)).toEqual(['sbx_b', 'sbx_a']);
  });
});

// ===========================================================================
// 2. The lease re-arm window
// ===========================================================================

describe('lease: the response carries a re-arm window', () => {
  // A sealing identity the route will accept: trusted, out of its soak, with a
  // real 32-byte X25519 public key.
  function armSealing() {
    const { generateKeyPairSync, createPublicKey } = require('node:crypto');
    const { rawFromX25519PublicKey, sealingKidFor } = require('../orgSecrets/sealing');
    const kp = generateKeyPairSync('x25519');
    const pub = rawFromX25519PublicKey(createPublicKey(kp.privateKey)) as Buffer;
    const h = store.hosts[0];
    h.sealingPubkey = pub.toString('base64');
    // The REAL kid, not a label. The lease route re-derives sha256(pub) and
    // refuses a row whose two sealing columns disagree, because that row is
    // either a partially applied UPDATE or a partially restored backup — see
    // the re-validation block in hosts.ts.
    h.sealingKid = sealingKidFor(pub);
    h.sealingState = 'trusted';
    h.sealingTrustedAt = new Date(Date.now() - 24 * 3600 * 1000);
    h.lastHeartbeat = new Date();
  }

  test('response level carries BOTH notAfter and ttlSeconds', async () => {
    armSealing();
    store.sandboxes.push(sbx({ id: 'sbx_L1', secretsEpoch: 5 }));
    as(HOST_A);
    const r = await post('/host_A/secrets/lease', { sandboxIds: ['sbx_L1'] });
    expect(r.status).toBe(200);
    const body = await jsonOf(r);
    expect(typeof body.ttlSeconds).toBe('number');
    expect(body.ttlSeconds).toBeGreaterThan(0);
    expect(Date.parse(body.notAfter)).toBeGreaterThan(Date.now());
    // The two must agree: notAfter ≈ issuedAt + ttlSeconds. A host refuses a
    // window whose halves imply more than 60s of skew, so a CP that emitted
    // disagreeing halves would have every lease refused.
    const implied = (Date.parse(body.notAfter) - Date.parse(body.issuedAt)) / 1000;
    expect(Math.abs(implied - body.ttlSeconds)).toBeLessThanOrEqual(1);
  });

  test('an UNCHANGED item carries the window on the item too — otherwise there is nothing to re-arm', async () => {
    armSealing();
    store.sandboxes.push(sbx({ id: 'sbx_L2', secretsEpoch: 9 }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/secrets/lease', {
      sandboxIds: ['sbx_L2'], have: { sbx_L2: 9 },
    }));
    expect(body.items[0]).toMatchObject({
      sandboxId: 'sbx_L2', status: 'unchanged', epoch: 9,
      notAfter: body.notAfter, ttlSeconds: body.ttlSeconds,
    });
  });

  test('an OK item carries the window inside the bundle, where the AAD binds it', async () => {
    armSealing();
    store.sandboxes.push(sbx({ id: 'sbx_L3', secretsEpoch: 2 }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/secrets/lease', { sandboxIds: ['sbx_L3'] }));
    expect(body.items[0].status).toBe('ok');
    expect(body.items[0].bundle.notAfter).toBe(body.notAfter);
    expect(body.items[0].bundle.ttlSeconds).toBe(body.ttlSeconds);
  });

  test('a DENIED item carries no window — it is being zeroized, not armed', async () => {
    armSealing();
    store.sandboxes.push(sbx({ id: 'sbx_theirs', hostId: 'host_B' }));
    as(HOST_A);
    const body = await jsonOf(await post('/host_A/secrets/lease', { sandboxIds: ['sbx_theirs'] }));
    expect(body.items[0]).toEqual({ sandboxId: 'sbx_theirs', status: 'denied', reason: 'not-entitled' });
  });
});

// ===========================================================================
// 3. Heartbeat secretsEpochs
// ===========================================================================

const heartbeat = (hostId: string, body: any) => post(`/${hostId}/heartbeat`, body);

// ===========================================================================
// 2b. the heartbeat records the org-secret datapath capability
// ===========================================================================
//
// hosts.secret_policy_v is what every gate reads to decide whether a
// credential-bearing sandbox may live on a host. netPolicyV cannot answer that
// question: a transform rule is a v2 policy feature, so every host in the fleet
// already advertises netPolicyV >= 2 — including one whose binary has no
// substitution layer and would put the literal `pt_secret_…` on the wire.
//
// The property that makes it a COLUMN and not a metadata key is that it must be
// able to FALL. A host rolled back to a binary without the datapath sends no
// `secretsV` at all, and every merging write (jsonb ||, read-modify-write)
// would preserve the stale value and keep the scheduler placing credentials on
// it. So: written on EVERY beat, absent ⇒ 0, one beat to take it away.
describe('heartbeat: the secrets capability', () => {
  const capWrites = () => updates
    .filter((u) => getTableName(u.table) === getTableName(hosts)
      && u.values.secretPolicyV !== undefined)
    .map((u) => u.values.secretPolicyV);

  test('an advertising beat records the version', async () => {
    expect((await heartbeat('host_A', { ownedSandboxes: [], secretsV: 1 })).status).toBe(200);
    expect(capWrites()).toEqual([1]);
  });

  test('ROLLBACK: a beat with no secretsV takes the capability away, on that beat', async () => {
    // The host row starts at 1 (reset()). One beat from a binary that does not
    // know the field is enough to make the fleet stop placing credentials here.
    expect((await heartbeat('host_A', { ownedSandboxes: [] })).status).toBe(200);
    expect(capWrites()).toEqual([0]);
  });

  test('every beat carries it, not just the ones that also carry metadata', async () => {
    // The metadata read-modify-write below it is conditional (cpuUsedPct,
    // templatePresence, …). If the capability rode along inside that branch, a
    // beat that carried nothing else would leave a rolled-back host advertising
    // a datapath it no longer has.
    await heartbeat('host_A', {});
    await heartbeat('host_A', { ownedSandboxes: [], cpuUsedPct: 12.5, secretsV: 1 });
    expect(capWrites()).toEqual([0, 1]);
  });
});

describe('heartbeat: the secrets epoch feed', () => {
  test('only sandboxes with a LIVE binding appear', async () => {
    store.sandboxes.push(
      sbx({ id: 'sbx_bound', secretsEpoch: 7 }),
      sbx({ id: 'sbx_unbound', secretsEpoch: 3 }),
      sbx({ id: 'sbx_revoked', secretsEpoch: 4 }),
    );
    store.sandbox_secret_bindings.push(
      { id: 'sb_1', sandboxId: 'sbx_bound', orgId: 'org_1', secretId: 'sec_1', envName: 'A', placeholder: 'p1', revokedAt: null },
      { id: 'sb_2', sandboxId: 'sbx_revoked', orgId: 'org_1', secretId: 'sec_1', envName: 'B', placeholder: 'p2', revokedAt: new Date() },
    );
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', {
      ownedSandboxes: ['sbx_bound', 'sbx_unbound', 'sbx_revoked'],
    }));
    expect(body.secretsEpochs).toEqual({ sbx_bound: 7 });
    expect(body.secretsEpochsTruncated).toBe(false);
  });

  test('a sandbox on ANOTHER host never appears, even when this host names it', async () => {
    // The exact shape a stale host-agent produces after a migration: it still
    // has the VM in vms[] and reports it, but the row moved.
    store.sandboxes.push(sbx({ id: 'sbx_moved', hostId: 'host_B', secretsEpoch: 11 }));
    store.sandbox_secret_bindings.push(
      { id: 'sb_1', sandboxId: 'sbx_moved', orgId: 'org_1', secretId: 'sec_1', envName: 'A', placeholder: 'p1', revokedAt: null },
    );
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: ['sbx_moved'] }));
    expect(body.secretsEpochs).toEqual({});
  });

  test('a soft-deleted sandbox never appears', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_dead', deletedAt: new Date(), secretsEpoch: 6 }));
    store.sandbox_secret_bindings.push(
      { id: 'sb_1', sandboxId: 'sbx_dead', orgId: 'org_1', secretId: 'sec_1', envName: 'A', placeholder: 'p1', revokedAt: null },
    );
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: ['sbx_dead'] }));
    expect(body.secretsEpochs).toEqual({});
  });

  test('a host with nothing bound gets an empty map — a POSITIVE "nothing here"', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_plain' }));
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: ['sbx_plain'] }));
    expect(body.secretsEpochs).toEqual({});
    expect(body.secretsEpochsTruncated).toBe(false);
    // Cheap path: with no live binding the sandboxes table is never consulted
    // for the feed at all (only the bindings index is probed).
    expect(selects.filter((s) => s.table === 'sandbox_secret_bindings').length).toBe(1);
  });

  test('over 512 entries: capped AND flagged, so the host re-leases everything', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => `sbx_${String(i).padStart(4, '0')}`);
    for (const [i, id] of ids.entries()) {
      store.sandboxes.push(sbx({ id, secretsEpoch: i }));
      store.sandbox_secret_bindings.push({
        id: `sb_${i}`, sandboxId: id, orgId: 'org_1', secretId: 'sec_1',
        envName: 'A', placeholder: `p${i}`, revokedAt: null,
      });
    }
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: ids }));
    expect(Object.keys(body.secretsEpochs).length).toBe(512);
    expect(body.secretsEpochsTruncated).toBe(true);
    // Deterministic: the same 512 every beat, lowest ids first.
    expect(Object.keys(body.secretsEpochs)[0]).toBe('sbx_0000');
    expect(body.secretsEpochs.sbx_0511).toBe(511);
    expect(body.secretsEpochs.sbx_0512).toBeUndefined();
  });

  test('exactly 512 is not flagged', async () => {
    const ids = Array.from({ length: 512 }, (_, i) => `sbx_${String(i).padStart(4, '0')}`);
    for (const [i, id] of ids.entries()) {
      store.sandboxes.push(sbx({ id, secretsEpoch: i }));
      store.sandbox_secret_bindings.push({
        id: `sb_${i}`, sandboxId: id, orgId: 'org_1', secretId: 'sec_1',
        envName: 'A', placeholder: `p${i}`, revokedAt: null,
      });
    }
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: ids }));
    expect(Object.keys(body.secretsEpochs).length).toBe(512);
    expect(body.secretsEpochsTruncated).toBe(false);
  });

  test('a host-agent that sends no ownedSandboxes gets NO field — fail open, ask about everything', async () => {
    store.sandboxes.push(sbx({ id: 'sbx_bound', secretsEpoch: 7 }));
    store.sandbox_secret_bindings.push(
      { id: 'sb_1', sandboxId: 'sbx_bound', orgId: 'org_1', secretId: 'sec_1', envName: 'A', placeholder: 'p1', revokedAt: null },
    );
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', {}));
    expect('secretsEpochs' in body).toBe(false);
    expect('secretsEpochsTruncated' in body).toBe(false);
  });

  test('the heartbeat still answers everything else it used to', async () => {
    as(HOST_A);
    const body = await jsonOf(await heartbeat('host_A', { ownedSandboxes: [] }));
    expect(body).toMatchObject({ ok: true });
    for (const k of ['stale', 'reapDisk', 'reapTemplates', 'warm', 'keepSnapshots', 'templateManifests']) {
      expect(k in body).toBe(true);
    }
  });

  test('hostSelfGuard still pins the heartbeat, so the feed cannot be read for another host', async () => {
    as(HOST_B);
    expect((await heartbeat('host_A', { ownedSandboxes: ['sbx_x'] })).status).toBe(403);
  });
});
