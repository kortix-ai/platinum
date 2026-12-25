// The org-secret DELIVERY path, driven through the real hostsRoute.
//
// Four properties that only exist at the route level — each one is a statement
// about a WHERE clause, a stored column, or the shape of a real HTTP answer, so
// none of them is provable in the pure unit tests next to lease.ts:
//
//   1. the stored recipient key (hosts.sealing_pubkey) is RE-VALIDATED on read,
//      not trusted because the write path validated it;
//   2. the version join refuses a RETIRED row, so re-pointing current_gen is
//      not a one-UPDATE rotation rollback;
//   3. an absurd `seq` cannot ratchet a host out of ever advertising again;
//   4. the `unchanged` verdict carries an authenticator, so it is no longer the
//      one path in the response that fails open.
//
// Run per-file (mock.module leaks across a full-suite run):
//   bun test src/api/hosts.secrets-lease.test.ts
//
// Same in-memory drizzle fake as hosts.recovery.test.ts — one that INTERPRETS
// the where-clause AST rather than stubbing every query to [] — because "a
// retired version row is not selected" is a claim about a real ON clause and
// against a null stub it would pass vacuously. This one additionally
// understands innerJoin and column-to-column comparison, which the version join
// needs (`org_secret_versions.gen = org_secrets.current_gen`).

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL, Param, getTableColumns, getTableName } from 'drizzle-orm';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { sandboxes, hosts, orgSuspensions, orgTombstones } from '../db/schema';
import { orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../orgSecrets/schema';
import { SECRETS_UNSUPPORTED_HOST, SECRETS_WIRE_VERSION } from '../orgSecrets/lease';

// A live keyring, set BEFORE ./hosts is imported: the lease route 503s without
// one and nothing below would be reached.
process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'a'.repeat(64);
delete process.env.PT_S3_BUCKET;
// The advertisement limiter is 0.2/s with a burst of 5 in production, which is
// right for a real host and useless for a file that posts a dozen of them.
process.env.PT_SEALING_ADVERT_RATE_PER_S = '100000';
process.env.PT_SEALING_ADVERT_BURST = '100000';
process.env.PT_SECRET_LEASE_RATE_PER_S = '100000';
process.env.PT_SECRET_LEASE_BURST = '100000';

// ---------------------------------------------------------------------------
// The fake: an in-memory store + a drizzle-AST predicate evaluator
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
const TABLES = [sandboxes, hosts, orgSuspensions, orgTombstones, sandboxSecretBindings, orgSecrets, orgSecretVersions];
const store: Record<string, Row[]> = {
  sandboxes: [], hosts: [], org_suspensions: [], org_tombstones: [],
  sandbox_secret_bindings: [], org_secrets: [], org_secret_versions: [],
};

/** column object -> {table, key}. Per-table, so a join can resolve two
 *  same-named columns (created_at exists on both secret tables). */
const COLMETA = new Map<any, { table: string; key: string }>();
for (const t of TABLES) {
  const name = getTableName(t);
  for (const [k, col] of Object.entries(getTableColumns(t))) COLMETA.set(col, { table: name, key: k });
}
const isColumn = (n: any) => !!n && typeof n === 'object' && COLMETA.has(n);
const chunkText = (c: any) => (Array.isArray(c?.value) ? c.value.join('') : String(c?.value ?? ''));

/** A "record" is one row per participating table, so a joined predicate can
 *  read either side by column identity rather than by merged key. */
type Rec = Record<string, Row>;
const readCol = (rec: Rec, col: any): any => {
  if (col instanceof SQL) {
    const chunks: any[] = (col.queryChunks ?? []).flat();
    const c = chunks.find(isColumn);
    const text = chunks.filter((x) => !isColumn(x)).map(chunkText).join('');
    const m = /->>\s*'([^']+)'/.exec(text);
    if (c && m) return readCol(rec, c)?.[m[1]!] ?? null;
    return null;
  }
  const m = COLMETA.get(col)!;
  return rec[m.table]?.[m.key];
};

function evalWhere(node: any, rec: Rec): boolean {
  if (!node) return true;
  // .flat(): inArray() nests its values as ONE array chunk of Params rather
  // than as sibling chunks, so an unflattened scan finds no parameters and
  // silently matches nothing — every inArray assertion would pass vacuously.
  const chunks: any[] = (node.queryChunks ?? []).flat();
  const subs = chunks.filter((c) => c instanceof SQL);
  const text = chunks
    .filter((c) => !(c instanceof SQL) && !(c instanceof Param) && !isColumn(c))
    .map(chunkText).join('');
  if (subs.length) {
    return / or /.test(text) ? subs.some((s) => evalWhere(s, rec)) : subs.every((s) => evalWhere(s, rec));
  }
  const cols = chunks.filter(isColumn);
  if (!cols.length) throw new Error(`fake db: predicate with no known column: ${JSON.stringify(text)}`);
  const v = readCol(rec, cols[0]);
  const params = chunks.filter((c) => c instanceof Param).map((c: any) => c.value);
  if (/is not null/.test(text)) return v !== null && v !== undefined;
  if (/is null/.test(text)) return v === null || v === undefined;
  if (/ in /.test(text)) return params.includes(v);
  // Column-to-column comparison (the version join's `gen = current_gen`). A
  // params-only evaluator answers `v === undefined` here, i.e. false for every
  // row — which would make the join test pass for the wrong reason.
  const rhs = cols.length > 1 ? readCol(rec, cols[1]) : params[0];
  if (/</.test(text)) return v < rhs;
  if (/>/.test(text)) return v > rhs;
  if (/=/.test(text)) return v === rhs;
  throw new Error(`fake db: unsupported predicate ${JSON.stringify(text)}`);
}

// Every db.update() the route issues during one test, in order. Cleared in the
// shared beforeEach alongside `store`.
const updates: Array<{ table: any; values: any; clause: any }> = [];

function makeHandle() {
  const select = (proj?: any) => {
    const st: any = { proj, table: null, joins: [], where: null, limit: Infinity };
    const run = async () => {
      const base = getTableName(st.table);
      let recs: Rec[] = (store[base] ?? []).map((r) => ({ [base]: r }));
      for (const j of st.joins) {
        const jn = getTableName(j.table);
        const out: Rec[] = [];
        for (const rec of recs) {
          for (const row of store[jn] ?? []) {
            const cand = { ...rec, [jn]: row };
            if (evalWhere(j.on, cand)) out.push(cand);
          }
        }
        recs = out;
      }
      recs = recs.filter((r) => evalWhere(st.where, r));
      if (st.limit !== Infinity) recs = recs.slice(0, st.limit);
      if (!st.proj) return recs.map((r) => ({ ...r[base] }));
      return recs.map((rec) => {
        const o: Row = {};
        for (const [k, col] of Object.entries(st.proj)) o[k] = readCol(rec, col as any);
        return o;
      });
    };
    const b: any = {
      from(t: any) { st.table = t; return b; },
      innerJoin(t: any, on: any) { st.joins.push({ table: t, on }); return b; },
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
    // Records instead of swallowing: `last_used_at` is written through this
    // path and the only way to prove it fires — and that it binds the id list
    // as a real array rather than through a `sql`any(...)`` that matches
    // nothing — is to capture the call and inspect it.
    update: (table: any) => ({
      set: (values: any) => ({
        where: async (clause: any) => { updates.push({ table, values, clause }); },
      }),
    }),
    execute: async () => [],
    transaction: async (fn: any) => fn(makeHandle()),
  };
}

const dbFake = makeHandle();
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => undefined }));

const { hostsRoute } = await import('./hosts');
const { sealSecret } = await import('../orgSecrets/crypto');
const { rawFromX25519PublicKey, sealingKidFor, decodeSealingPubkey, sealingAdvertTuple } = await import('../orgSecrets/sealing');
const { openBundle, openUnchangedAuth } = await import('../orgSecrets/seal');

// ---------------------------------------------------------------------------
// App + fixtures
// ---------------------------------------------------------------------------

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: err.issues?.[0]?.message ?? 'bad', code: 'bad_request' }, 400);
  return c.json({ error: String(err?.message ?? err) }, 500);
});
app.route('/', hostsRoute);

const HOST_A = { orgId: 'org_admin', apiKeyId: 'key_a', role: 'host', hostId: 'host_A', scopes: ['host:*'] };
const as = (auth: any) => { currentAuth = auth; };
const post = (path: string, body?: any) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const jsonOf = async (r: Response) => (await r.json()) as any;

function hostKeypair(): { pub: Buffer; priv: Buffer } {
  const kp = generateKeyPairSync('x25519');
  const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  return {
    pub: rawFromX25519PublicKey(createPublicKey(kp.privateKey)) as Buffer,
    priv: Buffer.from(der.subarray(der.length - 32)),
  };
}

let HOST_PRIV: Buffer;

/** A host row the lease gate accepts: ready, fresh heartbeat, trusted, no soak. */
function armSealing(over: Row = {}) {
  const { pub, priv } = hostKeypair();
  HOST_PRIV = priv;
  Object.assign(store.hosts[0]!, {
    sealingPubkey: pub.toString('base64'),
    sealingKid: sealingKidFor(pub),
    sealingState: 'trusted',
    sealingTrustedAt: new Date(Date.now() - 24 * 3600 * 1000),
    sealingSoakUntil: null,
    lastHeartbeat: new Date(),
    ...over,
  });
}

const VALUE = 'sk-live-do-not-log-me';

/** A sandbox with one live binding to one secret at gen 3. */
function bindOneSecret(opts: { gen?: number; retiredAt?: Date | null; allow?: string[] } = {}) {
  const gen = opts.gen ?? 3;
  const allow = opts.allow ?? ['api.stripe.com'];
  store.sandboxes.push({
    id: 'sbx_1', orgId: 'org_1', hostId: 'host_A', state: 'running',
    deletedAt: null, secretsEpoch: 4, metadata: {},
  });
  store.sandbox_secret_bindings.push({
    id: 'sb_1', sandboxId: 'sbx_1', orgId: 'org_1', secretId: 'sec_1',
    envName: 'STRIPE_KEY', placeholder: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123', revokedAt: null,
  });
  store.org_secrets.push({
    id: 'sec_1', orgId: 'org_1', name: 'stripe', currentGen: gen,
    allow, headers: ['authorization'], onEcho: 'block', deletedAt: null,
  });
  store.org_secret_versions.push({
    secretId: 'sec_1', gen,
    valueEnc: sealSecret(VALUE, {
      purpose: 'org_secret.value', orgId: 'org_1', secretId: 'sec_1', gen,
      allow, headers: ['authorization'], onEcho: 'block',
    }),
    retiredAt: opts.retiredAt ?? null,
  });
}

function reset() {
  for (const k of Object.keys(store)) store[k] = [];
  updates.length = 0;
  store.hosts.push({
    id: 'host_A', state: 'ready', region: 'eu-west', metadata: {},
    publicIp: '10.0.0.1', internalIp: null,
    lastHeartbeat: new Date(), sealingState: 'none',
    sealingPubkey: null, sealingKid: null, sealingTrustedAt: null,
    sealingSoakUntil: null, sealingSeq: 0,
    // An agent that advertises the delivery datapath. The heartbeat writes this
    // column from `secretsV` on every beat; 0 is an un-upgraded host, and the
    // capability describe below is what proves the gate reads it.
    secretPolicyV: SECRETS_WIRE_VERSION,
  });
  currentAuth = HOST_A;
}
beforeEach(reset);

const lease = (body: any = { sandboxIds: ['sbx_1'] }) => post('/host_A/secrets/lease', body);

// ===========================================================================
// 1. hosts.sealing_pubkey is re-validated ON READ
// ===========================================================================
//
// crypto.ts declares the threat model as "an attacker with WRITE access to
// Postgres and no key", and the whole value-AAD design follows from it. The
// DELIVERY recipient had no equivalent protection: the advertisement path
// validated the key on the way IN and the lease path did
// `Buffer.from(host.sealingPubkey, 'base64')` with no checking at all on the
// way OUT — i.e. it trusted a column precisely because a validating path had
// once written it, which is the assumption the sibling module refuses to make.

describe('the stored recipient key is re-validated before anything is sealed', () => {
  test('a healthy row still leases — the check is not a blanket refusal', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const r = await lease();
    expect(r.status).toBe(200);
    const body = await jsonOf(r);
    expect(body.items[0].status).toBe('ok');
    // ...and it really is sealed to the key the row names.
    const pt = openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, HOST_PRIV);
    expect(JSON.parse(pt).bindings[0].value).toBe(VALUE);
  });

  test('a SMALL-ORDER pubkey written straight into the row is refused, cleanly', async () => {
    // A small-order recipient forces the X25519 shared secret to a predictable
    // value, so the HKDF output — AES key AND commitment — is derivable by
    // anyone and the bundle decrypts for the whole world while looking
    // well-formed. It must never reach sealBundle.
    armSealing({ sealingPubkey: Buffer.alloc(32).toString('base64') });
    store.hosts[0]!.sealingKid = sealingKidFor(Buffer.alloc(32));
    bindOneSecret();
    as(HOST_A);
    const r = await lease();
    expect(r.status).toBe(503);
    expect((await jsonOf(r)).error).toBe('host sealing key failed validation');
  });

  test('every entry of the known-bad list is refused, including the +p re-encodings', async () => {
    for (const hex of [
      '0100000000000000000000000000000000000000000000000000000000000000',
      'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
      'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
      'cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880',
      'daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    ]) {
      reset();
      const raw = Buffer.from(hex, 'hex');
      armSealing({ sealingPubkey: raw.toString('base64'), sealingKid: sealingKidFor(raw) });
      bindOneSecret();
      as(HOST_A);
      expect((await lease()).status).toBe(503);
    }
  });

  test('a wrong-length or non-canonical pubkey is refused rather than silently coerced', async () => {
    // ('' is not in the list: it is falsy, so hostLeaseGate answers 423 for it
    // one step earlier — "this host has no trusted sealing key" — which is the
    // right grading for a column that is simply not set.)
    for (const bad of [
      Buffer.alloc(16).toString('base64'),        // too short
      Buffer.alloc(33, 7).toString('base64'),     // too long
      'not-base64-at-all!!',                      // does not round-trip
    ]) {
      reset();
      armSealing({ sealingPubkey: bad, sealingKid: 'whatever' });
      bindOneSecret();
      as(HOST_A);
      expect((await lease()).status).toBe(503);
    }
  });

  test('sealing_kid disagreeing with sha256(sealing_pubkey) is refused', async () => {
    // The failure this closes is total and silent. With the columns
    // inconsistent, the old code answered 200 with bundles addressed to the key
    // in `sealing_pubkey` while reporting `kid` from the other column; the agent
    // refuses every one of them ("bundle is addressed to a different sealing
    // key") and every armed sandbox on the host fails closed, with nothing in
    // the CP logs to point at. An internally inconsistent row is a partially
    // applied UPDATE or a partially restored backup, and it is refused.
    armSealing();
    store.hosts[0]!.sealingKid = 'f'.repeat(64);
    bindOneSecret();
    as(HOST_A);
    const r = await lease();
    expect(r.status).toBe(503);
    expect((await jsonOf(r)).error).toBe('host sealing key failed validation');
  });

  test('the refusal is 503 and discloses nothing about the row', async () => {
    armSealing({ sealingPubkey: Buffer.alloc(32).toString('base64') });
    bindOneSecret();
    as(HOST_A);
    const r = await lease();
    const raw = await r.text();
    // 503, not 423: this is not a state the host can wait out.
    expect(r.status).toBe(503);
    expect(raw).not.toContain(VALUE);
    expect(raw).not.toContain('sec_1');
    expect(raw).not.toContain('pt_secret_');
  });

  test('the stored key really is what gets sealed to — not a cached or defaulted one', async () => {
    armSealing();
    bindOneSecret();
    const other = hostKeypair();
    as(HOST_A);
    const body = await jsonOf(await lease());
    expect(() => openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, other.priv))
      .toThrow(/key commitment/);
  });
});

// ===========================================================================
// 2. retired_at is READ — re-pointing current_gen is not a rotation rollback
// ===========================================================================
//
// The AAD's `gen` field closes a ciphertext SPLICE, not a POINTER rollback:
// `UPDATE org_secrets SET current_gen = 3` makes the CP read the gen-3 row and
// build its ctx with gen:3 from the same column, so the tag verifies and a
// rotated-out, presumed-compromised credential is re-leased to every bound
// sandbox. Nothing in the repo read `retired_at` at all.

describe('a retired version is never leased', () => {
  test('the live current-gen row is leased (the control)', async () => {
    armSealing();
    bindOneSecret({ gen: 3, retiredAt: null });
    as(HOST_A);
    const body = await jsonOf(await lease());
    const pt = JSON.parse(openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, HOST_PRIV));
    expect(pt.bindings).toHaveLength(1);
    expect(pt.bindings[0].value).toBe(VALUE);
    expect(pt.bindings[0].gen).toBe(3);
  });

  test('current_gen re-pointed at a RETIRED version leases nothing', async () => {
    // The one-UPDATE rollback, verbatim: gen 3 was superseded and retired, and
    // an attacker (or a half-applied rotation) points current_gen back at it.
    // Every other check passes — the envelope opens, the AAD matches, the org
    // triple-assert holds — so this predicate is the only thing standing
    // between that UPDATE and the old credential being re-delivered fleet-wide.
    armSealing();
    bindOneSecret({ gen: 3, retiredAt: new Date('2026-07-01T00:00:00Z') });
    as(HOST_A);
    const body = await jsonOf(await lease());
    expect(body.items[0].status).toBe('ok');
    const pt = JSON.parse(openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, HOST_PRIV));
    expect(pt.bindings).toHaveLength(0);
  });

  test('the retired value never appears anywhere in the response', async () => {
    armSealing();
    bindOneSecret({ gen: 3, retiredAt: new Date() });
    as(HOST_A);
    const raw = await (await lease()).text();
    expect(raw).not.toContain(VALUE);
  });

  test('a half-applied rotation (retire committed, pointer not advanced) also fails CLOSED', async () => {
    // Retiring gen 3 and inserting gen 4 without advancing current_gen. Serving
    // the retired gen-3 value here would be exactly as wrong as the rollback.
    armSealing();
    bindOneSecret({ gen: 3, retiredAt: new Date() });
    store.org_secret_versions.push({
      secretId: 'sec_1', gen: 4, retiredAt: null,
      valueEnc: sealSecret('the-new-value', {
        purpose: 'org_secret.value', orgId: 'org_1', secretId: 'sec_1', gen: 4,
        allow: ['api.stripe.com'], headers: ['authorization'], onEcho: 'block',
      }),
    });
    as(HOST_A);
    const body = await jsonOf(await lease());
    const pt = JSON.parse(openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, HOST_PRIV));
    expect(pt.bindings).toHaveLength(0);
    // ...and it did NOT quietly reach for the gen-4 row either. The join is
    // pinned to current_gen; picking "the newest live one" would be a second,
    // different way to serve a version nobody pointed at.
    expect(JSON.stringify(body)).not.toContain('the-new-value');
  });

  test('a dropped binding does not fail the sandbox or leak a reason to the host', async () => {
    // The per-item contract survives the new predicate: the sandbox still comes
    // back `ok` with a short set. That is deliberate — a host may not learn that
    // a secret exists but is broken — and it is why the CP-side log for this is
    // error-level with the kid in it.
    armSealing();
    bindOneSecret({ gen: 3, retiredAt: new Date() });
    as(HOST_A);
    const r = await lease();
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw).not.toContain('retired');
    expect(raw).not.toContain('sec_1');
  });
});

// ===========================================================================
// 2b. A deleted org's sandboxes lease nothing, as a suspended org's do not
// ===========================================================================
//
// The lease refused SUSPENDED orgs only. A soft-deleted org's still-running
// sandboxes kept leasing plaintext credentials until something stopped them.

describe('an org that is suspended or deleted leases nothing', () => {
  test('a live org leases (the control)', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const body = await jsonOf(await lease());
    expect(body.items[0].status).toBe('ok');
  });

  test('a suspended org is denied', async () => {
    armSealing();
    bindOneSecret();
    store.org_suspensions.push({ orgId: 'org_1', expiresAt: new Date(Date.now() + 3600_000) });
    as(HOST_A);
    const raw = await (await lease()).text();
    expect(JSON.parse(raw).items[0].status).toBe('denied');
    expect(raw).not.toContain(VALUE);
  });

  test('a tombstoned org is denied', async () => {
    armSealing();
    bindOneSecret();
    store.org_tombstones.push({ orgId: 'org_1', deletedAt: new Date() });
    as(HOST_A);
    const raw = await (await lease()).text();
    expect(JSON.parse(raw).items[0].status).toBe('denied');
    expect(raw).not.toContain(VALUE);
  });
});

// ===========================================================================
// 3. An absurd `seq` cannot lock a host out of advertising
// ===========================================================================

describe('sealing-key advertisement: the seq ratchet has an upper stop', () => {
  const advert = (over: Row = {}) => {
    const { pub } = hostKeypair();
    return post('/host_A/sealing-key', {
      pub: pub.toString('base64'),
      sig: Buffer.alloc(64, 1).toString('base64'),
      seq: Date.now(),
      notBefore: Math.floor(Date.now() / 1000),
      ...over,
    });
  };

  test('MAX_SAFE_INTEGER is a 400, and the counter is never touched', async () => {
    as(HOST_A);
    const r = await advert({ seq: Number.MAX_SAFE_INTEGER });
    expect(r.status).toBe(400);
    expect((await jsonOf(r)).error).toMatch(/implausibly far in the future/);
    // The store is unchanged: a value that never reached the UPDATE cannot have
    // ratcheted anything. This is the whole point — one accepted advert at 2^53-1
    // would 409 every legitimate one (a unix-millis counter, ~1.78e12) FOREVER,
    // recoverable only by hand-editing the hosts table.
    expect(store.hosts[0]!.sealingSeq).toBe(0);
  });

  test('the refusal happens BEFORE the host row is read or the CA bundle is opened', async () => {
    // Cheapest possible refusal for the cheapest possible attack. A host row
    // that does not exist would answer 404 if the check ran later.
    store.hosts.length = 0;
    as(HOST_A);
    expect((await advert({ seq: Number.MAX_SAFE_INTEGER })).status).toBe(400);
  });

  test('a real unix-millis seq is NOT refused by the ceiling', async () => {
    // The gate must not be tripped by the values the fleet actually sends. With
    // no host row this reaches the 404, i.e. it got past every 400.
    store.hosts.length = 0;
    as(HOST_A);
    for (const seq of [1, 1_785_000_000_000, Date.now(), Date.now() + 86_400_000]) {
      const r = await advert({ seq });
      expect(r.status).toBe(404);
    }
  });

  test('one year ahead passes, one millisecond past that does not', async () => {
    store.hosts.length = 0;
    as(HOST_A);
    const year = 365 * 24 * 60 * 60_000;
    expect((await advert({ seq: Date.now() + year - 60_000 })).status).toBe(404);
    expect((await advert({ seq: Date.now() + year + 60_000 })).status).toBe(400);
  });

  test('the strict-increase replay refusal is unaffected', async () => {
    // The ceiling refuses absurd values; the ordering rule is what closes
    // replay, and it still fires on its own — on a seq the ceiling is perfectly
    // happy with.
    const now = Date.now();
    store.hosts[0]!.sealingSeq = now;
    as(HOST_A);
    const r = await advert({ seq: now - 1000 });
    expect(r.status).toBe(409);
    expect((await jsonOf(r)).error).toMatch(/strictly exceed/);
  });
});

// ===========================================================================
// 4. The `unchanged` verdict is authenticated
// ===========================================================================
//
// `ok` is authenticated by its bundle's AAD and `denied` fails safe. `unchanged`
// was plain JSON that the host re-arms a held lease from — so anyone able to
// rewrite the CP→host response (a TLS-terminating proxy in front of the CP)
// could turn an `ok` that would have stripped a revoked credential into
// `{status:'unchanged', epoch:<the host's own assertion>, ttlSeconds:300}` and
// hold the revoked credential indefinitely, 15 seconds at a time.

describe('the unchanged verdict carries an authenticator', () => {
  test('an unchanged item ships `auth`, and it verifies under the host key', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const body = await jsonOf(await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } }));
    const it = body.items[0];
    expect(it.status).toBe('unchanged');
    expect(it.auth).toBeTruthy();
    expect(() => openUnchangedAuth(it.auth, {
      hostId: 'host_A', sandboxId: 'sbx_1', epoch: it.epoch,
      notAfter: it.notAfter, ttlSeconds: it.ttlSeconds,
    }, HOST_PRIV)).not.toThrow();
  });

  test('the authenticator covers the window the item actually carries', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const body = await jsonOf(await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } }));
    const it = body.items[0];
    expect(it.auth.epoch).toBe(it.epoch);
    expect(it.auth.notAfter).toBe(it.notAfter);
    expect(it.auth.ttlSeconds).toBe(it.ttlSeconds);
    // ...and the response-level default it was derived from.
    expect(it.notAfter).toBe(body.notAfter);
    expect(it.ttlSeconds).toBe(body.ttlSeconds);
  });

  test('editing the window in flight is refused', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const body = await jsonOf(await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } }));
    const it = body.items[0];
    const expected = (over: any = {}) => ({
      hostId: 'host_A', sandboxId: 'sbx_1', epoch: it.epoch,
      notAfter: it.notAfter, ttlSeconds: it.ttlSeconds, ...over,
    });
    expect(() => openUnchangedAuth(it.auth, expected({ ttlSeconds: 86_400 }), HOST_PRIV)).toThrow();
    expect(() => openUnchangedAuth(it.auth, expected({ notAfter: '2099-01-01T00:00:00.000Z' }), HOST_PRIV)).toThrow();
    expect(() => openUnchangedAuth(it.auth, expected({ epoch: it.epoch - 1 }), HOST_PRIV)).toThrow();
  });

  test('a fabricated unchanged item has nothing to present', async () => {
    // What an interceptor can actually build: the item, but not the
    // authenticator — the CP holds only the host's public half, so nobody who
    // is not the host can mint one.
    const { priv } = hostKeypair();
    expect(() => openUnchangedAuth(undefined as any, {
      hostId: 'host_A', sandboxId: 'sbx_1', epoch: 4, notAfter: new Date().toISOString(), ttlSeconds: 300,
    }, priv)).toThrow(/missing/);
  });

  test('the authenticator carries no credential', async () => {
    armSealing();
    bindOneSecret();
    as(HOST_A);
    const raw = await (await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } })).text();
    expect(raw).not.toContain(VALUE);
    expect(raw).not.toContain('pt_secret_');
  });

  test('a denied item still carries no window and no authenticator', async () => {
    armSealing();
    store.sandboxes.push({
      id: 'sbx_theirs', orgId: 'org_1', hostId: 'host_B', state: 'running',
      deletedAt: null, secretsEpoch: 1, metadata: {},
    });
    as(HOST_A);
    const body = await jsonOf(await lease({ sandboxIds: ['sbx_theirs'] }));
    expect(body.items[0]).toEqual({ sandboxId: 'sbx_theirs', status: 'denied', reason: 'not-entitled' });
  });
});

// ===========================================================================
// The canonical routing decision reaches the host (see lease.test.ts)
// ===========================================================================

describe('allow[] on the wire is canonical, end to end', () => {
  test('a BOM smuggled into the stored allow[] does not reach the host', async () => {
    // The AAD authenticates canonList(allow), and JS String.trim strips U+FEFF —
    // so this row opens with no alert at all. Shipping the raw column would hand
    // the host a hostname Go's NormalizeHost does not trim, the binding would
    // never match, and every credentialed request would fail closed with nothing
    // to diagnose it by.
    armSealing();
    bindOneSecret({ allow: ['﻿api.stripe.com'] });
    as(HOST_A);
    const body = await jsonOf(await lease());
    const pt = JSON.parse(openBundle(body.items[0].bundle, { hostId: 'host_A', sandboxId: 'sbx_1' }, HOST_PRIV));
    expect(pt.bindings[0].allow).toEqual(['api.stripe.com']);
    expect(JSON.stringify(pt.bindings[0].allow)).not.toContain('﻿');
  });
});

// A couple of shape assertions so an accidental import prune is caught here
// rather than at runtime on a host.
test('the decoder the read path uses is the same one the write path uses', () => {
  const { pub } = hostKeypair();
  expect(decodeSealingPubkey(pub.toString('base64')).equals(pub)).toBe(true);
  expect(() => decodeSealingPubkey(Buffer.alloc(32).toString('base64'))).toThrow(/small-order/);
  // and the tuple encoder is still reachable (the advertisement path's contract
  // with the Go half).
  expect(sealingAdvertTuple({ hostId: 'h', pub, seq: 1, notBefore: 2 }).length).toBeGreaterThan(32);
});

// ===========================================================================
// 5. a lease STAMPS org_secrets.last_used_at
// ===========================================================================
//
// The column was declared in the schema, projected by publicSecret, documented
// in the OpenAPI spec and rendered in the dashboard under a tooltip promising
// "stamped when a host leases the credential" — and written by nothing at all,
// so it read as a permanent dash however heavily a secret was used. It is the
// field an operator sorts by to find a credential nobody spends any more and
// retire it, so a dead one silently removes the rotation signal.
//
// These assert the write happens AND the shape of it, because the first attempt
// used `sql`id = any(${ids})``, which runs, matches nothing and reports success
// — indistinguishable from working unless the binding is inspected.
describe('last_used_at', () => {
  const stamps = () => updates.filter((u) => getTableName(u.table) === getTableName(orgSecrets));

  test('a lease that hands over a binding stamps the secret', async () => {
    armSealing();
    bindOneSecret();
    const res = await lease();
    expect(res.status).toBe(200);
    const s = stamps();
    expect(s.length).toBe(1);
    expect(s[0].values.lastUsedAt).toBeInstanceOf(Date);
  });

  test('the id list binds as a real array, not a sql any() that matches nothing', async () => {
    armSealing();
    bindOneSecret();
    await lease();
    // inArray renders the ids as bound Params. A `sql`any(${jsArray})` would put
    // the whole array in ONE param and silently match zero rows.
    const params: any[] = [];
    const seen = new Set<any>();               // the AST self-references; without this it never terminates
    const walk = (n: any) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (n instanceof Param) { params.push(n.value); return; }
      for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(walk) : walk(v);
    };
    walk(stamps()[0].clause);
    expect(params).toContain('sec_1');
    expect(params.some((p) => Array.isArray(p))).toBe(false);
  });

  test('a denied sandbox stamps nothing', async () => {
    armSealing();
    bindOneSecret();
    // Another host's sandbox: sandboxEntitled refuses it, so nothing is handed
    // over and nothing may be recorded as used.
    store.sandboxes[0].hostId = 'host_OTHER';
    const res = await lease();
    expect(res.status).toBe(200);
    expect(stamps().length).toBe(0);
  });
});

// ===========================================================================
// 6. a lease ACKNOWLEDGES the epoch it was handed — sandboxes.secrets_leased_epoch
// ===========================================================================
//
// secrets_epoch is what the control plane WANTS armed. This column is what the
// DATAPATH last asked for, and the gap between them is the only honest answer to
// the question a developer has after attaching a credential: "is it live yet?".
// Without it GET /v1/sandboxes/:id/secrets can only say "the control plane
// thinks so" — which is the same answer it would give for a sandbox whose host
// died an hour ago.
// It is the HOST'S acknowledgement, not ours. The column used to be advanced
// for every non-denied item — i.e. the moment the CP sealed a bundle. Sending is
// not holding: the host still has to open the bundle, verify its key
// commitment, refuse it on clock skew, prove its applied egress policy carries
// every placeholder, install it and drop the pre-arm connections, and it can
// fail or die at any of those. The endpoint reported `armed` while the
// credential was still answering 503 (observed live at +5 s and +8 s).
describe('secrets_leased_epoch', () => {
  const marks = () => updates.filter((u) => getTableName(u.table) === getTableName(sandboxes));

  test('REGRESSION: sealing a bundle acknowledges NOTHING', async () => {
    armSealing();
    bindOneSecret();                                     // secretsEpoch 4, host holds nothing
    const r = await lease();
    expect(r.status).toBe(200);
    // The bundle really was issued...
    expect((await jsonOf(r)).items[0].status).toBe('ok');
    // ...and the box is still `arming`, because nothing has said it is armed.
    // The old code wrote secretsLeasedEpoch=4 right here.
    expect(marks().length).toBe(0);
  });

  test('the host asserting the epoch it holds is what records it', async () => {
    armSealing();
    bindOneSecret();
    // `have` is built on the agent from the leases it has actually ARMED, and
    // the request carrying it is authenticated by the host credential and pinned
    // to this host id. That is the acknowledgement.
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } })).status).toBe(200);
    expect(marks()[0]?.values.secretsLeasedEpoch).toBe(4);
  });

  test('the steady state does not freeze one epoch behind', async () => {
    armSealing();
    bindOneSecret();
    store.sandboxes[0].secretsEpoch = 5;                 // a bind moved it
    store.sandboxes[0].secretsLeasedEpoch = 4;
    // Tick 1: the host still holds 4, so it is handed the 5 bundle and
    // acknowledges only the 4 it has. Nothing is written (4 is already the mark).
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } })).status).toBe(200);
    expect(marks().length).toBe(0);
    // Tick 2: it has armed 5 and says so.
    updates.length = 0;
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 5 } })).status).toBe(200);
    expect(marks()[0]?.values.secretsLeasedEpoch).toBe(5);
  });

  test('a host cannot assert an epoch the control plane never issued', async () => {
    armSealing();
    bindOneSecret();                                     // secretsEpoch 4
    // Clamping this to 4 would report `armed` for a set the host does not hold —
    // it is being handed it in this very response.
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 99 } })).status).toBe(200);
    expect(marks().length).toBe(0);
  });

  test('a steady-state re-lease writes NOTHING — the mark only moves when it changes', async () => {
    armSealing();
    bindOneSecret();
    store.sandboxes[0].secretsLeasedEpoch = 4;           // already acknowledged
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } })).status).toBe(200);
    // A host re-leases every sandbox it holds roughly every 15s. An
    // unconditional write here is a per-sandbox UPDATE storm on the hot path for
    // a column that moves once per bind.
    expect(marks().length).toBe(0);
  });

  test('a denied sandbox acknowledges nothing', async () => {
    armSealing();
    bindOneSecret();
    store.sandboxes[0].hostId = 'host_OTHER';
    expect((await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } })).status).toBe(200);
    expect(marks().length).toBe(0);
  });

  test('the WHERE keeps the mark monotone, so a stale lease cannot walk it backwards', async () => {
    armSealing();
    bindOneSecret();
    await lease({ sandboxIds: ['sbx_1'], have: { sbx_1: 4 } });
    const params: any[] = [];
    const seen = new Set<any>();
    const walk = (n: any) => {
      if (!n || typeof n !== 'object' || seen.has(n)) return;
      seen.add(n);
      if (n instanceof Param) { params.push(n.value); return; }
      for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(walk) : walk(v);
    };
    walk(marks()[0].clause);
    // The `<` predicate is in the statement, not only in the JS filter that
    // produced it: the filter read a snapshot, the predicate is evaluated by the
    // database at write time.
    expect(params).toContain('sbx_1');
    expect(params).toContain(4);
  });
});

// ===========================================================================
// 7. a host that cannot DELIVER a credential is never sealed one
// ===========================================================================
//
// The placement gate was netPolicyV >= 2 and nothing else, which every host in
// the fleet satisfies — a transform rule is a v2 policy feature. A host whose
// binary predates the secrets datapath therefore accepted a placeholder-bearing
// rule, applied it, reported success, and put the literal `pt_secret_…` on the
// wire. hosts.secret_policy_v is the separate advertisement that answers "can
// this host substitute at all", and the lease route is its last line.
describe('secrets capability', () => {
  test('an un-upgraded host is refused before anything is sealed', async () => {
    armSealing();
    bindOneSecret();
    store.hosts[0].secretPolicyV = 0;                    // an agent with no datapath
    const r = await lease();
    expect(r.status).toBe(423);
    const body = await jsonOf(r);
    expect(body.error).toMatch(/secretsV/);
    expect(body.code).toBe(SECRETS_UNSUPPORTED_HOST);    // the same code a refused create/bind answers
    expect(body.items).toBeUndefined();                  // no bundle, no unchanged, nothing
  });

  test('423 and not 403/410 — the agent zeroizes the whole host on those', async () => {
    armSealing();
    bindOneSecret();
    for (const v of [undefined, null, 0]) {
      store.hosts[0].secretPolicyV = v;
      const r = await lease();
      expect(r.status).toBe(423);
    }
  });

  test('an advertising host still leases — the gate is not a blanket refusal', async () => {
    armSealing();
    bindOneSecret();
    store.hosts[0].secretPolicyV = SECRETS_WIRE_VERSION;
    const r = await lease();
    expect(r.status).toBe(200);
    expect((await jsonOf(r)).items[0].status).toBe('ok');
  });
});
