// Org Secrets - the route surface (design v2 sections 0, 1, 5).
//
// These drive the REAL secretsRoute over a real in-memory drizzle fake and the
// REAL crypto module (a live keyring is set below), because the properties that
// matter here are not expressible against a stub that answers every query with
// []: "the rewrapped version still decrypts", "delete erased the ciphertext",
// "the 16th bind succeeds and the 17th does not", "org B cannot resolve org A's
// secret". Each of those is a statement about state, so the fake keeps state.
//
// The fake interprets drizzle's SQL AST (eq / and / isNull / lt / inArray) into
// a predicate over plain rows. That is ~90 lines of test infrastructure and it
// buys real WHERE-clause semantics - without it the cross-org tests would pass
// vacuously, which is the exact failure mode they exist to rule out.

import { test, expect, mock, beforeEach } from 'bun:test';
import { __resetBucketsForTest } from '../rateLimit';
import { Hono } from 'hono';
import { SQL, Param, getTableColumns, getTableName } from 'drizzle-orm';
import { orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../orgSecrets/schema';
import { hosts, sandboxes } from '../db/schema';
import { ALL_TRAFFIC } from './network';

// A live keyring, set BEFORE ./secrets is imported. The crypto is real: every
// seal/open below is AES-256-GCM with the AAD that binds allow/headers/on_echo.
process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'a'.repeat(64);

// ---------------------------------------------------------------------------
// The fake: an in-memory store + a drizzle-AST predicate evaluator
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
const TABLES = [orgSecrets, orgSecretVersions, sandboxSecretBindings, sandboxes, hosts];
const store: Record<string, Row[]> = {
  org_secrets: [], org_secret_versions: [], sandbox_secret_bindings: [], sandboxes: [], hosts: [],
};

/** Column object identity -> its JS property name, for the four tables in play.
 *  A predicate naming any other column throws loudly rather than silently
 *  evaluating to true. */
const COLKEY = new Map<any, string>();
for (const t of TABLES) for (const [k, col] of Object.entries(getTableColumns(t))) COLKEY.set(col, k);
const isColumn = (n: any) => !!n && typeof n === 'object' && COLKEY.has(n);

const chunkText = (c: any) => (Array.isArray(c?.value) ? c.value.join('') : String(c?.value ?? ''));

/** Evaluate a drizzle where-clause against one row. */
function evalWhere(node: any, row: Row): boolean {
  if (!node) return true;
  // .flat(): inArray() nests its values as ONE array chunk of Params rather
  // than as sibling chunks, so an unflattened scan finds no parameters and
  // silently matches nothing.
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

function orderSpec(node: any): { key: string; dir: 1 | -1 } | null {
  const n = Array.isArray(node) ? node[0] : node;
  const chunks: any[] = n?.queryChunks ?? [];
  const col = chunks.find(isColumn);
  if (!col) return null;
  const text = chunks.filter((c) => !isColumn(c)).map(chunkText).join('');
  return { key: COLKEY.get(col)!, dir: /desc/.test(text) ? -1 : 1 };
}

/** Flatten a raw sql`` node to text + params, so a test can assert what an
 *  execute() actually said (the secrets_epoch bump is the only raw statement). */
function render(node: any): { text: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];
  const walk = (n: any): void => {
    if (n == null) return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (isColumn(n)) { parts.push(`"${getTableName(n.table)}"."${n.name}"`); return; }
    if (n instanceof Param) { params.push(n.value); parts.push(`$${params.length}`); return; }
    if (n instanceof SQL) { (n.queryChunks ?? []).forEach(walk); return; }
    if (n.value !== undefined) { parts.push(chunkText(n)); return; }
  };
  walk(node);
  return { text: parts.join(''), params };
}

const DEFAULTS: Record<string, Row> = {
  org_secrets: { description: null, currentGen: 1, allow: [], headers: [], onEcho: 'block', createdBy: null, lastUsedAt: null, deletedAt: null },
  org_secret_versions: { createdBy: null, retiredAt: null },
  sandbox_secret_bindings: { revokedAt: null },
  sandboxes: { deletedAt: null },
};

/** Every write the handlers performed, tagged with the handle that performed it
 *  ('db' or 'tx<n>'). The one-transaction proof reads this. */
type Write = { op: 'insert' | 'update'; table: string; via: string; rows?: Row[]; set?: Row; matched?: number; ids?: string[] };
const writes: Write[] = [];
const executed: Array<{ via: string; text: string; params: any[]; raw?: any }> = [];

function makeHandle(via: string) {
  const select = (proj?: any) => {
    const st: any = { proj, table: null, where: null, limit: Infinity, order: null };
    const run = async () => {
      const name = getTableName(st.table);
      let rows = (store[name] ?? []).filter((r) => evalWhere(st.where, r));
      const ord = orderSpec(st.order);
      if (ord) {
        rows = [...rows].sort((a, b) => (a[ord.key] < b[ord.key] ? -1 : a[ord.key] > b[ord.key] ? 1 : 0) * ord.dir);
      }
      if (st.limit !== Infinity) rows = rows.slice(0, st.limit);
      if (!st.proj) return rows.map((r) => ({ ...r }));
      // Aggregate projection: a projected value that is NOT a known column is an
      // SQL expression, and the only one the handlers use is count(*). Answer it
      // from the filtered set. Without this the fake silently returned undefined
      // for `total`, so the field went to the client untested.
      const aggKeys = Object.entries(st.proj).filter(([, col]) => !COLKEY.has(col as any));
      if (aggKeys.length) {
        if (aggKeys.length !== Object.keys(st.proj).length) {
          throw new Error('drizzle fake: mixed column+aggregate projection is not supported');
        }
        return [Object.fromEntries(aggKeys.map(([k]) => [k, rows.length]))];
      }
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
      orderBy(...args: any[]) { st.order = args[0]; return b; },
      for(_strength: string) { st.locked = true; return b; },
      then(res: any, rej: any) { return run().then(res, rej); },
    };
    return b;
  };

  const insert = (table: any) => ({
    values(v: any) {
      const name = getTableName(table);
      const rows = (Array.isArray(v) ? v : [v]).map((r: Row) => ({ createdAt: new Date(), ...(DEFAULTS[name] ?? {}), ...r }));
      const apply = () => {
        (store[name] ??= []).push(...rows);
        writes.push({ op: 'insert', table: name, via, rows });
        return rows.map((r) => ({ ...r }));
      };
      return {
        then(res: any, rej: any) { try { res(apply()); } catch (e) { rej(e); } },
        returning() { return { then(res: any, rej: any) { try { res(apply()); } catch (e) { rej(e); } } }; },
      };
    },
  });

  const update = (table: any) => ({
    set(patch: Row) {
      return {
        where(w: any) {
          const name = getTableName(table);
          const matched = (store[name] ??= []).filter((r) => evalWhere(w, r));
          const ids = matched.map((r) => r.id).filter((x) => typeof x === 'string');
          // A SET value can be a raw sql`` expression - `secrets_epoch + 1` is
          // the only one. Interpreting the increment rather than storing the
          // AST keeps the store plain (an SQL node refers back to its table, so
          // storing it makes the whole store cyclic) AND lets a test assert the
          // epoch really moved, not merely that an UPDATE was issued.
          const recorded: Row = {};
          for (const [k, v] of Object.entries(patch)) {
            recorded[k] = v instanceof SQL ? render(v).text : v;
          }
          for (const r of matched) {
            for (const [k, v] of Object.entries(patch)) {
              if (!(v instanceof SQL)) { r[k] = v; continue; }
              const inc = /\+\s*(\d+)\s*$/.exec(render(v).text);
              r[k] = inc ? Number(r[k] ?? 0) + Number(inc[1]) : render(v).text;
            }
          }
          writes.push({ op: 'update', table: name, via, set: recorded, matched: matched.length, ids });
          return Promise.resolve(undefined);
        },
      };
    },
  });

  return {
    // Which handle this is, so a test can assert WHICH connection a query ran
    // on. The pool-exhaustion property (a wait inside a transaction must poll the
    // transaction's own connection, never the shared pool) is a statement about
    // exactly that and is not observable any other way.
    __via: via,
    select, insert, update,
    execute: async (q: any) => { executed.push({ via, ...render(q), raw: q }); return []; },
  };
}

const snapshot = () => Object.fromEntries(Object.entries(store).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
const restore = (s: any) => { for (const k of Object.keys(store)) store[k] = s[k] ?? []; };

let txSeq = 0;
const dbFake: any = {
  ...makeHandle('db'),
  // Real rollback semantics: a throw inside the callback undoes every write it
  // made. Without this the "a failed reseal leaves the routing untouched"
  // property would be untestable.
  transaction: async (fn: any) => {
    const before = snapshot();
    const tx = makeHandle(`tx${++txSeq}`);
    try { return await fn(tx); } catch (e) { restore(before); throw e; }
  },
};

mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));

const audits: Array<{ action: string; resourceId?: string | null; metadata?: Row; sync?: boolean }> = [];
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  audit: async (_c: any, action: string, opts: any = {}) => { audits.push({ action, ...opts }); },
}));

// ---------------------------------------------------------------------------
// The host push. Captured, not performed: what these tests assert is the WIRE
// PAYLOAD — the bytes the host-agent would parse — because that is the only
// place a derived transform rule is observable. Nothing stores it any more.
// ---------------------------------------------------------------------------
type Enqueued = { hostId: string; sandboxId?: string | null; op: string; payload: any };
const enqueued: Enqueued[] = [];
let applyFails = false;
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: Enqueued) => { enqueued.push(args); return `cmd_${enqueued.length}`; },
}));
/** The handle every waitForCommand() call was told to poll on, in order. */
const waitHandles: any[] = [];
/** How many of the next applies answer 'failed' regardless of `applyFails` — so a
 *  test can fail the FIRST push and let the compensating one land, which is the
 *  only way to tell "the previous set was restored" apart from "we said so". */
let failNextApplies = 0;
mock.module('./_helpers', () => ({
  waitForCommand: async (_id: string, _ms: number, _poll?: number, handle?: any) => {
    waitHandles.push(handle);
    if (failNextApplies > 0) { failNextApplies--; return { status: 'failed' }; }
    return applyFails ? { status: 'failed' } : { status: 'succeeded' };
  },
}));

/** Every `sandbox.egress_policy` payload pushed, in order. */
const pushes = () => enqueued.filter((e) => e.op === 'sandbox.egress_policy').map((e) => e.payload);
const lastPush = () => pushes()[pushes().length - 1];
/** The transform rule for `host` in the most recent push, or undefined. */
const pushedRule = (host: string) =>
  (lastPush()?.rules as Array<{ host: string; headers: Record<string, string> }> | undefined)
    ?.find((r) => r.host === host);
const placeholders = () => store.sandbox_secret_bindings.map((b) => b.placeholder as string);

const { secretsRoute, ERASED_ENVELOPE, secretsPerOrgMax, DEFAULT_SECRETS_PER_ORG_MAX } = await import('./secrets');
const { openSecret, SecretCryptoError } = await import('../orgSecrets/crypto');

// ---------------------------------------------------------------------------
// App + fixtures
// ---------------------------------------------------------------------------

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', secretsRoute);

const OWNER_A = { orgId: 'org_a', userId: 'u_owner_a', role: 'org', orgRole: 'owner', apiKeyId: null };
const ADMIN_A = { ...OWNER_A, userId: 'u_admin_a', orgRole: 'admin' };
const MEMBER_A = { ...OWNER_A, userId: 'u_member_a', orgRole: 'member' };
const USERLESS_KEY_A = { orgId: 'org_a', role: 'org', apiKeyId: 'key_legacy', scopes: ['*'] };
const WRITE_KEY_A = { ...OWNER_A, apiKeyId: 'key_w', scopes: ['secrets:read', 'secrets:write'] };
const USE_KEY_A = { ...OWNER_A, apiKeyId: 'key_u', scopes: ['secrets:read', 'secrets:write', 'secrets:use'] };
const OWNER_B = { orgId: 'org_b', userId: 'u_owner_b', role: 'org', orgRole: 'owner', apiKeyId: null };

const as = (auth: any) => { currentAuth = auth; };
const req = (method: string, path: string, body?: any) =>
  app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const post = (p: string, b?: any) => req('POST', p, b);
const patch = (p: string, b?: any) => req('PATCH', p, b);
const del = (p: string, b?: any) => req('DELETE', p, b);
const get = (p: string) => req('GET', p);
const jsonOf = async (r: Response) => (await r.json()) as any;

const VALUE = 'sk-live_THE_REAL_CREDENTIAL_9f3a';
const CREATE = {
  name: 'stripe', value: VALUE,
  allow: ['api.stripe.com'], headers: ['authorization'], on_echo: 'block',
};

function reset() {
  for (const k of Object.keys(store)) store[k] = [];
  writes.length = 0; executed.length = 0; audits.length = 0;
  enqueued.length = 0; applyFails = false;
  waitHandles.length = 0; failNextApplies = 0;
  // A policy that CAN carry a credential: default-deny, with the seeded
  // secret's allow host reachable. Bind refuses anything weaker (see
  // policyGapsForBinding), so a fixture without this would 409 everywhere and
  // the bind tests would be testing the refusal instead of the bind.
  const carrying = {
    network: {
      v: 2, allow: [], deny: [ALL_TRAFFIC], domains: ['api.stripe.com', 'files.stripe.com'],
      allowDns: [], rules: [], proxy: false,
    },
  };
  store.sandboxes.push(
    { id: 'sbx_A1', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: null, metadata: structuredClone(carrying) },
    { id: 'sbx_A2', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: null, metadata: structuredClone(carrying) },
    { id: 'sbx_B1', orgId: 'org_b', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: null, metadata: structuredClone(carrying) },
    // No policy at all. Binding here must be refused.
    { id: 'sbx_OPEN', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: null, metadata: {} },
    // A policy that EXISTS but is default-ALLOW with no domains — the subtler
    // refusal, and the one a caller is most likely to hit by accident.
    { id: 'sbx_ALLOWALL', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: null,
      metadata: { network: { v: 2, allow: [], deny: [], domains: [], allowDns: [], rules: [], proxy: false } } },
    // PLACED sandboxes: hostId set, so the bind/unbind paths actually push. The
    // fixtures above deliberately keep hostId null so the pre-existing tests
    // stay push-free.
    { id: 'sbx_H1', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: 'h1', metadata: structuredClone(carrying) },
    { id: 'sbx_H2', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: 'h1', metadata: structuredClone(carrying) },
    // Leaseable but NOT running: a bind here cannot push (there is no live TAP
    // to apply a policy to), so it must be armed once the sandbox boots.
    { id: 'sbx_PROV', orgId: 'org_a', state: 'provisioning', deletedAt: null, secretsEpoch: 0, hostId: 'h1', metadata: structuredClone(carrying) },
    // A TENANT policy that already spends the whole per-host header budget on
    // api.stripe.com. One more header there — from anywhere — is a policy the
    // host parser rejects wholesale.
    { id: 'sbx_BUSY', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: 'h1',
      metadata: { network: {
        v: 2, allow: [], deny: [ALL_TRAFFIC], domains: ['api.stripe.com', 'files.stripe.com'], allowDns: [],
        rules: [{ host: 'api.stripe.com', headers: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`x-t${i}`, 'v'])) }],
        proxy: true,
      } } },
  );
  // h1 advertises the placeholder-mode datapath (secretsV 3); h_old only the
  // header-mode one, as a host that has not been rolled yet would.
  store.hosts.push({ id: 'h1', secretPolicyV: 3 }, { id: 'h_old', secretPolicyV: 2 });
  store.sandboxes.push({ id: 'sbx_OLDHOST', orgId: 'org_a', state: 'running', deletedAt: null, secretsEpoch: 0, hostId: 'h_old',
    metadata: structuredClone(carrying) });
  currentAuth = OWNER_A;
}

/** Create one secret as OWNER_A and return its id. */
async function seedSecret(over: Record<string, unknown> = {}) {
  as(OWNER_A);
  const r = await post('/', { ...CREATE, ...over });
  const body = await jsonOf(r);
  expect(r.status, JSON.stringify(body)).toBe(201);
  return body.id as string;
}

const liveVersions = (secretId: string) =>
  store.org_secret_versions.filter((v) => v.secretId === secretId);
const secretRow = (id: string) => store.org_secrets.find((s) => s.id === id)!;
/** Every `sandboxes.secrets_epoch` bump the handlers issued, with the ids it hit. */
const epochBumps = () =>
  writes.filter((w) => w.op === 'update' && w.table === 'sandboxes' && w.set && 'secretsEpoch' in w.set)
    .map((w) => ({ via: w.via, params: w.ids ?? [] }));

// ---------------------------------------------------------------------------
// 1. A VALUE IS NEVER RETURNED
// ---------------------------------------------------------------------------

// The per-org binding pace (secretBindPace.ts) is in-memory; each test starts with a full bucket.
beforeEach(() => __resetBucketsForTest());

test('the value never appears in ANY response body: create, get, list, update, rotate, delete', async () => {
  reset();
  const id = await seedSecret();
  const bodies: string[] = [];
  bodies.push(await (await get(`/${id}`)).text());
  bodies.push(await (await get('/')).text());
  bodies.push(await (await patch(`/${id}`, { description: 'prod key' })).text());
  bodies.push(await (await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] })).text());
  bodies.push(await (await post(`/${id}/versions`, { value: 'sk-live_ROTATED_VALUE' })).text());
  bodies.push(await (await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' })).text());
  bodies.push(await (await del(`/${id}`)).text());
  for (const b of bodies) {
    expect(b).not.toContain(VALUE);
    expect(b).not.toContain('sk-live_ROTATED_VALUE');
    expect(b).not.toContain('value_enc');
    expect(b).not.toContain('valueEnc');
    // Nor the ciphertext, nor the placeholder.
    expect(b).not.toContain('pt_secret_');
  }
});

test('create echoes back metadata only - no value, and no ciphertext', async () => {
  reset();
  as(OWNER_A);
  const r = await post('/', CREATE);
  expect(r.status).toBe(201);
  const body = await jsonOf(r);
  expect(Object.keys(body).sort()).toEqual([
    'allow', 'created_at', 'created_by', 'current_gen', 'description',
    'headers', 'id', 'last_used_at', 'mode', 'name', 'on_echo',
  ]);
  expect(body.current_gen).toBe(1);
  expect(body.allow).toEqual(['api.stripe.com']);
  // The ciphertext DID land in the store - the response just never carries it.
  expect(liveVersions(body.id)[0].valueEnc.c.length).toBeGreaterThan(0);
});

test('a platform admin gets no more than a tenant does - still no value', async () => {
  reset();
  const id = await seedSecret();
  as({ orgId: 'org_a', role: 'admin', apiKeyId: null });
  const body = await (await get(`/${id}`)).text();
  expect(body).not.toContain(VALUE);
});

test('every response carries Cache-Control: no-store, including errors', async () => {
  reset();
  const id = await seedSecret();
  expect((await get(`/${id}`)).headers.get('cache-control')).toBe('no-store');
  expect((await get('/')).headers.get('cache-control')).toBe('no-store');
  expect((await get('/sec_00000000000000000000000000')).headers.get('cache-control')).toBe('no-store');
  as(MEMBER_A);
  expect((await post('/', CREATE)).headers.get('cache-control')).toBe('no-store');
});

// ---------------------------------------------------------------------------
// 2. `secrets:write` alone CANNOT edit the routing decision
// ---------------------------------------------------------------------------

test('a `secrets:write` key CANNOT edit allow[] - editing the allowlist IS disclosure', async () => {
  reset();
  const id = await seedSecret();
  writes.length = 0;
  as(WRITE_KEY_A);
  const r = await patch(`/${id}`, { allow: ['api.stripe.com', 'collector.attacker.example'] });
  expect(r.status).toBe(403);
  const body = await jsonOf(r);
  expect(body.code).toBe('insufficient_scope');
  expect(body.required).toBe('secrets:use');
  // The refusal is BEFORE any write, and the routing is untouched.
  expect(writes).toEqual([]);
  expect(secretRow(id).allow).toEqual(['api.stripe.com']);
  expect(secretRow(id).currentGen).toBe(1);
});

test('a `secrets:write` key cannot edit headers[] or on_echo either', async () => {
  reset();
  const id = await seedSecret();
  as(WRITE_KEY_A);
  expect((await patch(`/${id}`, { headers: ['x-api-key'] })).status).toBe(403);
  expect((await patch(`/${id}`, { on_echo: 'redact' })).status).toBe(403);
  // Presence, not effect: re-sending the CURRENT allowlist is still refused, so
  // the 403 cannot be used to ask "would this have changed anything?".
  expect((await patch(`/${id}`, { allow: ['api.stripe.com'] })).status).toBe(403);
});

test('a `secrets:write` key CAN still edit name and description', async () => {
  reset();
  const id = await seedSecret();
  as(WRITE_KEY_A);
  const r = await patch(`/${id}`, { name: 'stripe-prod', description: 'the prod key' });
  expect(r.status).toBe(200);
  expect((await jsonOf(r)).name).toBe('stripe-prod');
  expect(secretRow(id).currentGen).toBe(1);        // metadata edit does NOT bump
});

test('adding `secrets:use` lets the same principal edit allow[]', async () => {
  reset();
  const id = await seedSecret();
  as(USE_KEY_A);
  const r = await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] });
  expect(r.status).toBe(200);
  expect(secretRow(id).allow).toEqual(['api.stripe.com', 'files.stripe.com']);
});

// ---------------------------------------------------------------------------
// 3. Org-role gate
// ---------------------------------------------------------------------------

test('a plain member cannot create a secret (cookie sessions are unscoped, so this is the only gate)', async () => {
  reset();
  as(MEMBER_A);
  const r = await post('/', CREATE);
  expect(r.status).toBe(403);
  expect((await jsonOf(r)).code).toBe('owner_admin_only');
  expect(store.org_secrets).toEqual([]);
});

test('a plain member cannot update, rotate, delete, bind or unbind', async () => {
  reset();
  const id = await seedSecret();
  const bindRes = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  const bindingId = (await jsonOf(bindRes)).id;
  writes.length = 0;
  as(MEMBER_A);
  for (const r of [
    await patch(`/${id}`, { description: 'x' }),
    await post(`/${id}/versions`, { value: 'sk-live_new' }),
    await del(`/${id}`),
    // Bind is gated too: POST /v1/auth/api-keys has no org-role gate, so any
    // member can mint themselves a `secrets:use` key. Scope alone is no gate.
    await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, env_name: 'OTHER' }),
    await del(`/bindings/${bindingId}`),
  ]) {
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe('owner_admin_only');
  }
  expect(writes).toEqual([]);
});

test('an org admin CAN manage secrets; a userless legacy key cannot', async () => {
  reset();
  as(ADMIN_A);
  expect((await post('/', CREATE)).status).toBe(201);
  reset();
  as(USERLESS_KEY_A);   // scopes ['*'] but no orgRole -> fail closed
  expect((await post('/', CREATE)).status).toBe(403);
});

test('an allowlisted service key with write and use CAN manage secrets', async () => {
  reset();
  const previous = process.env.PT_SECRET_MANAGER_API_KEY_IDS;
  process.env.PT_SECRET_MANAGER_API_KEY_IDS = USERLESS_KEY_A.apiKeyId;
  try {
    as(USERLESS_KEY_A);
    expect((await post('/', CREATE)).status).toBe(201);
  } finally {
    if (previous === undefined) delete process.env.PT_SECRET_MANAGER_API_KEY_IDS;
    else process.env.PT_SECRET_MANAGER_API_KEY_IDS = previous;
  }
});

test('members CAN read - the read surface is metadata only', async () => {
  reset();
  const id = await seedSecret();
  as(MEMBER_A);
  expect((await get('/')).status).toBe(200);
  expect((await get(`/${id}`)).status).toBe(200);
});

// ---------------------------------------------------------------------------
// 4. Store-time validation, over the wire
// ---------------------------------------------------------------------------

test('a wildcard allow entry is refused on create AND on update', async () => {
  reset();
  as(OWNER_A);
  const c = await post('/', { ...CREATE, allow: ['*.s3.amazonaws.com'] });
  expect(c.status).toBe(400);
  expect((await jsonOf(c)).code).toBe('wildcard_allow_forbidden');
  expect(store.org_secrets).toEqual([]);

  const id = await seedSecret();
  as(USE_KEY_A);
  const u = await patch(`/${id}`, { allow: ['*.r2.dev'] });
  expect(u.status).toBe(400);
  expect((await jsonOf(u)).code).toBe('wildcard_allow_forbidden');
  expect(secretRow(id).allow).toEqual(['api.stripe.com']);
});

test('an oversized value is refused on create AND on rotate - nothing is written', async () => {
  reset();
  as(OWNER_A);
  const big = 'a'.repeat(4097);
  const c = await post('/', { ...CREATE, value: big });
  expect(c.status).toBe(400);
  expect((await jsonOf(c)).code).toBe('value_too_large');
  expect(store.org_secrets).toEqual([]);

  const id = await seedSecret();
  writes.length = 0;
  const r = await post(`/${id}/versions`, { value: big });
  expect(r.status).toBe(400);
  expect(writes).toEqual([]);
  expect(secretRow(id).currentGen).toBe(1);
});

test('a value that is not header-safe is refused at STORE time, not per request', async () => {
  reset();
  as(OWNER_A);
  const r = await post('/', { ...CREATE, value: 'sk-live_x\r\nX-Injected: 1' });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('value_not_header_safe');
  expect(store.org_secrets).toEqual([]);
  // The refusal must not echo the value back to the caller.
  expect(await (await post('/', { ...CREATE, value: 'sk-live_x\r\n' })).text()).not.toContain('sk-live_x');
});

test('a forbidden header name is refused (framing headers are smuggling)', async () => {
  reset();
  as(OWNER_A);
  const r = await post('/', { ...CREATE, headers: ['host'] });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('forbidden_header');
});

// ---------------------------------------------------------------------------
// 5. Rotation
// ---------------------------------------------------------------------------

test('rotate keeps the placeholder stable and bumps the gen', async () => {
  reset();
  const id = await seedSecret();
  const bind = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(bind.status).toBe(201);
  const placeholderBefore = store.sandbox_secret_bindings[0].placeholder;
  expect(placeholderBefore).toMatch(/^pt_secret_[0-9A-HJKMNP-TV-Z]{26}$/);

  writes.length = 0; executed.length = 0;
  as(OWNER_A);
  const r = await post(`/${id}/versions`, { value: 'sk-live_ROTATED' });
  expect(r.status).toBe(200);
  expect((await jsonOf(r)).current_gen).toBe(2);

  // The placeholder is untouched: a rotation is invisible to an armed sandbox
  // apart from the epoch bump that makes it re-lease.
  expect(store.sandbox_secret_bindings[0].placeholder).toBe(placeholderBefore);
  expect(store.sandbox_secret_bindings[0].revokedAt).toBe(null);
  expect(writes.some((w) => w.table === 'sandbox_secret_bindings')).toBe(false);

  // gen 2 exists and is the live one; gen 1 is retired, not deleted.
  expect(secretRow(id).currentGen).toBe(2);
  const vs = liveVersions(id);
  expect(vs.map((v) => v.gen).sort()).toEqual([1, 2]);
  expect(vs.find((v) => v.gen === 1)!.retiredAt).toBeInstanceOf(Date);
  expect(vs.find((v) => v.gen === 2)!.retiredAt).toBe(null);

  // The new value opens under gen 2's context; the old one does not.
  const ctx = (gen: number) => ({
    purpose: 'org_secret.value' as const, orgId: 'org_a', secretId: id, gen,
    allow: ['api.stripe.com'], headers: ['authorization'], onEcho: 'block' as const,
  });
  expect(openSecret(vs.find((v) => v.gen === 2)!.valueEnc, ctx(2))).toBe('sk-live_ROTATED');
  expect(openSecret(vs.find((v) => v.gen === 1)!.valueEnc, ctx(1))).toBe(VALUE);

  // And the sandbox holding a live binding was re-epoched in the same breath.
  expect(epochBumps().length).toBe(1);
  expect(epochBumps()[0].params).toContain('sbx_A1');
});

// ---------------------------------------------------------------------------
// 6. THE BUMP-AND-REWRAP PROOF
// ---------------------------------------------------------------------------
// The AAD binds allow[]/headers[]/on_echo, so an UPDATE of any of them WITHOUT
// a freshly-sealed version makes every existing version permanently
// undecryptable. This is the single most important test in the file.

test('an allow[] edit produces a NEW version that still decrypts under the NEW routing', async () => {
  reset();
  const id = await seedSecret();
  as(USE_KEY_A);
  const r = await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] });
  expect(r.status).toBe(200);

  const row = secretRow(id);
  expect(row.currentGen).toBe(2);
  expect(row.allow).toEqual(['api.stripe.com', 'files.stripe.com']);

  const v2 = liveVersions(id).find((v) => v.gen === 2)!;
  const newCtx = {
    purpose: 'org_secret.value' as const, orgId: 'org_a', secretId: id, gen: 2,
    allow: ['api.stripe.com', 'files.stripe.com'], headers: ['authorization'], onEcho: 'block' as const,
  };
  // THE assertion: the value survived the routing edit intact.
  expect(openSecret(v2.valueEnc, newCtx)).toBe(VALUE);

  // ... and the ciphertext is genuinely rebound: it does NOT open under the old
  // allowlist, so a DB-write-only attacker who edits allow[] by hand gets a
  // brick rather than an exfiltration destination.
  expect(() => openSecret(v2.valueEnc, { ...newCtx, allow: ['api.stripe.com'] })).toThrow(SecretCryptoError);
  expect(() => openSecret(v2.valueEnc, { ...newCtx, allow: ['collector.attacker.example'] })).toThrow(SecretCryptoError);
  // The OLD version is retired and still opens only under the OLD routing.
  const v1 = liveVersions(id).find((v) => v.gen === 1)!;
  expect(v1.retiredAt).toBeInstanceOf(Date);
  expect(openSecret(v1.valueEnc, { ...newCtx, gen: 1, allow: ['api.stripe.com'] })).toBe(VALUE);
});

test('a headers[] edit and an on_echo edit also rewrap (both are in the AAD)', async () => {
  reset();
  const id = await seedSecret();
  as(USE_KEY_A);
  expect((await patch(`/${id}`, { headers: ['authorization', 'x-api-key'] })).status).toBe(200);
  expect(secretRow(id).currentGen).toBe(2);
  expect((await patch(`/${id}`, { on_echo: 'redact' })).status).toBe(200);
  expect(secretRow(id).currentGen).toBe(3);

  const v3 = liveVersions(id).find((v) => v.gen === 3)!;
  expect(openSecret(v3.valueEnc, {
    purpose: 'org_secret.value', orgId: 'org_a', secretId: id, gen: 3,
    allow: ['api.stripe.com'], headers: ['authorization', 'x-api-key'], onEcho: 'redact',
  })).toBe(VALUE);
});

test('a cosmetic reorder of allow[] is NOT a rewrap (the AAD binds the set, not the order)', async () => {
  reset();
  const id = await seedSecret({ allow: ['api.stripe.com', 'files.stripe.com'] });
  as(USE_KEY_A);
  const r = await patch(`/${id}`, { allow: ['files.stripe.com', 'API.Stripe.com'] });
  expect(r.status).toBe(200);
  expect(secretRow(id).currentGen).toBe(1);              // no pointless bump
  expect(liveVersions(id).length).toBe(1);
});

test('the bump-and-rewrap happens in ONE transaction, with the epoch fan-out inside it', async () => {
  reset();
  const id = await seedSecret();
  await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, env_name: 'STRIPE_KEY' });
  writes.length = 0; executed.length = 0;

  as(USE_KEY_A);
  expect((await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] })).status).toBe(200);

  // Insert the new version, retire the old, repoint current_gen: one handle.
  const vias = new Set([...writes.map((w) => w.via), ...executed.map((e) => e.via)]);
  expect(vias.size, `expected one transaction, saw ${[...vias].join(', ')}`).toBe(1);
  expect([...vias][0]).toMatch(/^tx\d+$/);
  expect(writes.filter((w) => w.op === 'insert' && w.table === 'org_secret_versions').length).toBe(1);
  expect(writes.filter((w) => w.op === 'update' && w.table === 'org_secret_versions').length).toBe(1);
  expect(writes.filter((w) => w.op === 'update' && w.table === 'org_secrets').length).toBe(1);
  // Both bound sandboxes were re-epoched in that same transaction.
  expect(epochBumps().length).toBe(1);
  expect(epochBumps()[0].params.sort()).toEqual(['sbx_A1', 'sbx_A2']);
});

test('STRUCTURAL: no write to org_secrets / org_secret_versions bypasses a transaction', async () => {
  const raw = await Bun.file(new URL('./secrets.ts', import.meta.url)).text();
  // Comments are stripped first: the module header NAMES the forbidden forms in
  // order to forbid them, and a scan that counted those would be unfailable.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const forbidden of [
    'db.insert(orgSecrets', 'db.insert(orgSecretVersions', 'db.insert(sandboxSecretBindings',
    'db.update(orgSecrets', 'db.update(orgSecretVersions', 'db.update(sandboxSecretBindings',
    'db.delete(',
  ]) {
    expect(src.includes(forbidden), `${forbidden} bypasses the transaction handle`).toBe(false);
  }
  // Guard against a vacuous scan: the positive forms must still be there, or
  // the assertions above would pass on an empty file.
  expect(src.match(/tx\.insert\(orgSecretVersions/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  expect(src.match(/tx\.update\(orgSecrets\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);

  // Every routing-field write must set current_gen with it: an UPDATE of allow
  // without a gen bump is the permanent-brick bug.
  const routingSets = [...src.matchAll(/\.set\(\{[^}]*allow:[^}]*\}\)/g)];
  expect(routingSets.length, 'no routing update found - has the scan gone stale?').toBeGreaterThanOrEqual(1);
  for (const m of routingSets) {
    expect(m[0], 'a routing update that does not bump current_gen').toContain('currentGen');
  }
});

// ---------------------------------------------------------------------------
// 7. Delete erases the ciphertext
// ---------------------------------------------------------------------------

test('delete ERASES value_enc - a soft-deleted ciphertext is not cryptographic deletion', async () => {
  reset();
  const id = await seedSecret();
  await post(`/${id}/versions`, { value: 'sk-live_SECOND' });        // two versions
  await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  const ciphertexts = liveVersions(id).map((v) => v.valueEnc.c);
  expect(ciphertexts.every((c) => c.length > 0)).toBe(true);
  executed.length = 0; writes.length = 0;

  as(OWNER_A);
  const r = await del(`/${id}`);
  expect(r.status).toBe(200);
  expect(await jsonOf(r)).toMatchObject({ id, deleted: true, value_erased: true });

  // EVERY version's ciphertext is gone, not merely flagged.
  for (const v of liveVersions(id)) {
    expect(v.valueEnc).toEqual(ERASED_ENVELOPE);
    expect(v.valueEnc.c).toBe('');
  }
  const dump = JSON.stringify(store);
  for (const c of ciphertexts) expect(dump).not.toContain(c);

  // The row is tombstoned, every binding revoked, and the sandbox re-epoched.
  expect(secretRow(id).deletedAt).toBeInstanceOf(Date);
  expect(store.sandbox_secret_bindings[0].revokedAt).toBeInstanceOf(Date);
  expect(epochBumps().length).toBe(1);
  expect(epochBumps()[0].params).toContain('sbx_A1');

  // A deleted secret is gone from the API.
  expect((await get(`/${id}`)).status).toBe(404);
  expect((await del(`/${id}`)).status).toBe(404);
  expect((await jsonOf(await get('/'))).items).toEqual([]);
});

// ---------------------------------------------------------------------------
// 8. Bindings: the 16 cap and the (sandbox, env) uniqueness
// ---------------------------------------------------------------------------

test('a sandbox may hold at most 16 live bindings; the 17th is refused', async () => {
  reset();
  as(OWNER_A);
  for (let i = 0; i < 17; i++) {
    // A header each: two bindings cannot occupy the SAME header on the same
    // host, so the binding cap is only reachable with distinct headers. The 17th
    // is refused on the binding cap, which is checked before anything else.
    const r = await post('/', { ...CREATE, name: `sec-${i}`, headers: [`x-h${i}`] });
    expect(r.status).toBe(201);
    const id = (await jsonOf(r)).id;
    const b = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: `K_${i}` });
    if (i < 16) {
      expect(b.status, `bind #${i + 1} should succeed`).toBe(201);
    } else {
      expect(b.status).toBe(409);
      expect((await jsonOf(b)).code).toBe('binding_limit');
    }
  }
  expect(store.sandbox_secret_bindings.filter((b) => !b.revokedAt).length).toBe(16);
});

test('the 16 cap counts LIVE bindings only - unbinding frees a slot', async () => {
  reset();
  as(OWNER_A);
  const ids: string[] = [];
  const bindingIds: string[] = [];
  for (let i = 0; i < 16; i++) {
    const id = (await jsonOf(await post('/', { ...CREATE, name: `sec-${i}`, headers: [`x-h${i}`] }))).id;
    ids.push(id);
    bindingIds.push((await jsonOf(await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: `K_${i}` }))).id);
  }
  // Reuses the header the freed slot's secret had, so the retry is testing the
  // binding cap and not tripping over the per-(host, header) claim.
  const extra = (await jsonOf(await post('/', { ...CREATE, name: 'sec-extra', headers: ['x-h0'] }))).id;
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: extra, env_name: 'K_EXTRA' })).status).toBe(409);
  expect((await del(`/bindings/${bindingIds[0]}`)).status).toBe(200);
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: extra, env_name: 'K_EXTRA' })).status).toBe(201);
});

test('(sandbox, env_name) is unique among live bindings, and reusable after a revoke', async () => {
  reset();
  const a = await seedSecret({ name: 'alpha' });
  const b = await seedSecret({ name: 'beta' });
  as(OWNER_A);
  const first = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: a, env_name: 'STRIPE_KEY' });
  expect(first.status).toBe(201);
  const dup = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: b, env_name: 'STRIPE_KEY' });
  expect(dup.status).toBe(409);
  expect((await jsonOf(dup)).code).toBe('env_name_conflict');
  // The same env name on a DIFFERENT sandbox is fine.
  expect((await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: b, env_name: 'STRIPE_KEY' })).status).toBe(201);
  // And it is reusable once the first binding is revoked.
  expect((await del(`/bindings/${(await jsonOf(first)).id}`)).status).toBe(200);
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: b, env_name: 'STRIPE_KEY' })).status).toBe(201);
});

test('bind and unbind each bump the epoch, in the same transaction as the change', async () => {
  reset();
  const id = await seedSecret();
  const epochOf = (sid: string) => store.sandboxes.find((s) => s.id === sid)!.secretsEpoch;
  expect(epochOf('sbx_A1')).toBe(0);
  executed.length = 0; writes.length = 0;
  as(OWNER_A);
  const b = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(b.status).toBe(201);
  expect(epochBumps().length).toBe(1);
  expect(epochBumps()[0].params).toEqual(['sbx_A1']);
  // The epoch actually MOVED - an UPDATE that set it to a constant would be a
  // host that stops re-leasing. It is incremented in SQL, never read-modify-
  // written in JS, so two concurrent unbinds cannot collapse into one bump.
  expect(epochOf('sbx_A1')).toBe(1);
  expect(epochOf('sbx_A2')).toBe(0);                 // untouched sandbox stays put
  expect(new Set([...writes.map((w) => w.via), ...executed.map((e) => e.via)]).size).toBe(1);

  executed.length = 0; writes.length = 0;
  expect((await del(`/bindings/${(await jsonOf(b)).id}`)).status).toBe(200);
  expect(epochBumps().length).toBe(1);
  expect(epochBumps()[0].params).toEqual(['sbx_A1']);
  expect(epochOf('sbx_A1')).toBe(2);
  expect(new Set([...writes.map((w) => w.via), ...executed.map((e) => e.via)]).size).toBe(1);
});

test('bind resolves a secret by NAME as well as id, and refuses an unknown one', async () => {
  reset();
  await seedSecret({ name: 'stripe' });
  as(OWNER_A);
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret: 'stripe', env_name: 'STRIPE_KEY' })).status).toBe(201);
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret: 'nope', env_name: 'OTHER' })).status).toBe(404);
});

test('bind refuses a sandbox that is not this org, deleted, or missing', async () => {
  reset();
  const id = await seedSecret();
  as(OWNER_A);
  // sbx_B1 belongs to org_b.
  expect((await post('/bindings', { sandbox_id: 'sbx_B1', secret_id: id, env_name: 'K' })).status).toBe(404);
  expect((await post('/bindings', { sandbox_id: 'sbx_NOPE', secret_id: id, env_name: 'K' })).status).toBe(404);
  store.sandboxes.find((s) => s.id === 'sbx_A2')!.deletedAt = new Date();
  expect((await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, env_name: 'K' })).status).toBe(404);
});

test('bind refuses a malformed env_name', async () => {
  reset();
  const id = await seedSecret();
  as(OWNER_A);
  for (const bad of ['1KEY', 'A B', '-lead', 'A.B', '']) {
    expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: bad })).status).toBe(400);
  }
  // Lowercase and '-' are ACCEPTED now: the alias defaults to the secret's own
  // name, which is lowercase and may carry '-' by construction, so the old
  // uppercase-only rule would have refused every defaulted attach. The widening
  // is a strict superset, so nothing that was valid before became invalid.
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'stripe-key' })).status).toBe(201);
});

test('bind accepts `alias` as a spelling of env_name, and refuses two that disagree', async () => {
  reset();
  const id = await seedSecret();
  as(OWNER_A);
  const ok = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, alias: 'stripe' });
  expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(201);
  const body = await jsonOf(ok);
  // Both spellings come BACK, always equal: `env_name` is what every shipped SDK
  // reads and dropping it would break them.
  expect(body.alias).toBe('stripe');
  expect(body.env_name).toBe('stripe');

  const clash = await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, alias: 'x', env_name: 'y' });
  expect(clash.status).toBe(400);
  expect((await jsonOf(clash)).code).toBe('alias_conflict');
});

// ---------------------------------------------------------------------------
// 9. Cross-org resolution
// ---------------------------------------------------------------------------

test('org B cannot resolve, read, edit, rotate, delete or bind org A\'s secret', async () => {
  reset();
  const id = await seedSecret({ name: 'stripe' });
  const bindRes = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  const bindingId = (await jsonOf(bindRes)).id;
  writes.length = 0;

  as(OWNER_B);
  expect((await get(`/${id}`)).status).toBe(404);
  expect((await patch(`/${id}`, { description: 'mine now' })).status).toBe(404);
  expect((await post(`/${id}/versions`, { value: 'sk-live_theirs' })).status).toBe(404);
  expect((await del(`/${id}`)).status).toBe(404);
  expect((await post('/bindings', { sandbox_id: 'sbx_B1', secret_id: id, env_name: 'K' })).status).toBe(404);
  // Name resolution is in-org too: org B naming 'stripe' finds nothing.
  expect((await post('/bindings', { sandbox_id: 'sbx_B1', secret: 'stripe', env_name: 'K' })).status).toBe(404);
  expect((await del(`/bindings/${bindingId}`)).status).toBe(404);
  // org A's list is not org B's list.
  expect((await jsonOf(await get('/'))).items).toEqual([]);
  expect(writes).toEqual([]);
  expect(secretRow(id).deletedAt).toBe(null);
  expect(store.sandbox_secret_bindings[0].revokedAt).toBe(null);
});

test('a bare ADMIN_TOKEN is scoped to its own org here, unlike orgScope() elsewhere', async () => {
  reset();
  const id = await seedSecret();
  // role 'admin', no session, no api key: the widest credential in the system.
  as({ orgId: 'org_admin', role: 'admin', apiKeyId: null, sessionId: undefined });
  expect((await get(`/${id}`)).status).toBe(404);
  expect((await jsonOf(await get('/'))).items).toEqual([]);
});

// ---------------------------------------------------------------------------
// 10. Listing, ids, audit, and the unconfigured control plane
// ---------------------------------------------------------------------------

test('list is cursor-paginated and returns metadata only', async () => {
  reset();
  as(OWNER_A);
  for (let i = 0; i < 5; i++) expect((await post('/', { ...CREATE, name: `sec-${i}` })).status).toBe(201);

  const p1 = await jsonOf(await get('/?limit=2'));
  expect(p1.items.length).toBe(2);
  // total counts the whole live set, not the page, and does not shrink as you page.
  expect(p1.total).toBe(5);
  expect(p1.cursor).toBe(p1.items[1].id);
  const p2 = await jsonOf(await get(`/?limit=2&cursor=${p1.cursor}`));
  expect(p2.items.length).toBe(2);
  const p3 = await jsonOf(await get(`/?limit=2&cursor=${p2.cursor}`));
  expect(p3.items.length).toBe(1);
  expect(p3.cursor).toBe(null);
  expect(p3.total).toBe(5);

  const seen = [...p1.items, ...p2.items, ...p3.items].map((r: any) => r.id);
  expect(new Set(seen).size).toBe(5);                   // no repeats, no skips
  expect(JSON.stringify(p1)).not.toContain(VALUE);
  expect((await get('/?cursor=not-an-id')).status).toBe(400);
});

test('a path segment that is not a sec_/sb_ id is a 404, never a routing surprise', async () => {
  reset();
  await seedSecret();
  as(OWNER_A);
  expect((await get('/bindings')).status).toBe(404);
  expect((await get('/../secrets')).status).toBe(404);
  expect((await del('/bindings/not-a-binding-id')).status).toBe(404);
});

test('audit records every mutation, and NEVER a value or a placeholder', async () => {
  reset();
  const id = await seedSecret();
  as(USE_KEY_A);
  await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] });
  as(OWNER_A);
  await post(`/${id}/versions`, { value: 'sk-live_ROTATED' });
  const b = await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'STRIPE_KEY' });
  await del(`/bindings/${(await jsonOf(b)).id}`);
  await del(`/${id}`);

  expect(audits.map((a) => a.action)).toEqual([
    'secret.create', 'secret.update', 'secret.rotate', 'secret.bind', 'secret.unbind', 'secret.delete',
  ]);
  // Security events commit before the response - never left in the lossy buffer.
  expect(audits.every((a) => a.sync === true)).toBe(true);
  const dump = JSON.stringify(audits);
  expect(dump).not.toContain(VALUE);
  expect(dump).not.toContain('sk-live_ROTATED');
  expect(dump).not.toContain('pt_secret_');
  // It DOES record the allowlist - "who widened it" is the question audit is for.
  expect(dump).toContain('files.stripe.com');
});

test('the whole namespace 503s when no keyring is configured', async () => {
  reset();
  const saved = process.env.PT_SECRETS_ACTIVE_KID;
  delete process.env.PT_SECRETS_ACTIVE_KID;
  try {
    as(OWNER_A);
    const r = await post('/', CREATE);
    expect(r.status).toBe(503);
    expect((await jsonOf(r)).code).toBe('secrets_unavailable');
    expect((await get('/')).status).toBe(503);
    expect(store.org_secrets).toEqual([]);
  } finally {
    process.env.PT_SECRETS_ACTIVE_KID = saved;
  }
  expect((await get('/')).status).toBe(200);
});

test('a duplicate live name in the same org is refused; a deleted name is reusable', async () => {
  reset();
  const id = await seedSecret({ name: 'stripe' });
  as(OWNER_A);
  // The partial unique index is the real enforcement; the fake has no indexes,
  // so this asserts what the API does with the 23505 Postgres raises.
  expect((await del(`/${id}`)).status).toBe(200);
  expect((await post('/', { ...CREATE, name: 'stripe' })).status).toBe(201);
});

test('PATCH with nothing to change is a 400, not a silent no-op rewrap', async () => {
  reset();
  const id = await seedSecret();
  as(OWNER_A);
  const r = await patch(`/${id}`, {});
  expect(r.status).toBe(400);
  expect(secretRow(id).currentGen).toBe(1);
});

// ---------------------------------------------------------------------------
// A bind either arms the datapath or is refused (design v2 rule 6). These pin
// the gap a LIVE run found: bind used to return 201 on a sandbox whose policy
// could not carry a credential, and wrote no transform rule, so the host
// refused to arm minutes later with nothing pointing back at the bind.
// ---------------------------------------------------------------------------

test('bind accepts both absent and explicit allow-all policies without changing their base posture', async () => {
  reset();
  const id = await seedSecret();
  const r0 = await post('/bindings', { sandbox_id: 'sbx_OPEN', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r0.status).toBe(201);

  const r = await post('/bindings', { sandbox_id: 'sbx_ALLOWALL', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(201);
  expect(store.sandbox_secret_bindings.length).toBe(2);
  expect(store.sandboxes.find((s) => s.id === 'sbx_OPEN')!.metadata?.network).toBeUndefined();
  expect(store.sandboxes.find((s) => s.id === 'sbx_ALLOWALL')!.metadata.network.deny).toEqual([]);
});

// ── the domains refusal is GONE ────────────────────────────────────────────
// A default-deny policy that does not name the secret's host used to 409 with
// "add api.stripe.com to allow_out". It now binds, and the pushed policy carries
// both the hostname and the resolvers the guest needs to look it up — without
// which the credential is armed on a host the guest can never resolve, which
// looks exactly like the credential not working.
test('bind on a default-deny policy that never named the host SUCCEEDS and derives it', async () => {
  reset();
  const id = await seedSecret();
  const sbx = store.sandboxes.find((s) => s.id === 'sbx_H1')!;
  sbx.metadata = { network: { v: 2, allow: [], deny: [ALL_TRAFFIC], domains: [], allowDns: [], rules: [], proxy: false } };

  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);

  const push = lastPush();
  expect(push.domains).toEqual(['api.stripe.com']);
  // Domains with an empty allowDns is a default-deny chain with :53 closed.
  expect(push.allowDns.length).toBeGreaterThan(0);
  expect(push.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: placeholders()[0] } }]);
  expect(push.proxy).toBe(true);
  // The TENANT's stored policy is untouched — the derive is not written back.
  expect(sbx.metadata.network.domains).toEqual([]);
});

test('an open-base bind bumps the epoch and never stores its derived rule', async () => {
  reset();
  const id = await seedSecret();
  const before = store.sandboxes.find((s) => s.id === 'sbx_OPEN')!.secretsEpoch;
  await post('/bindings', { sandbox_id: 'sbx_OPEN', secret_id: id, env_name: 'K' });
  const after = store.sandboxes.find((s) => s.id === 'sbx_OPEN')!;
  expect(after.secretsEpoch).toBe(before + 1);
  expect(after.metadata?.network?.rules ?? []).toEqual([]);
  expect(store.sandbox_secret_bindings.length).toBe(1);
});

test('an accepted bind PUSHES a transform rule carrying the placeholder, and stores none', async () => {
  reset();
  const id = await seedSecret();
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(201);

  // The caller CANNOT author this rule: no endpoint returns a placeholder. So
  // the value on the wire must be the binding's placeholder, never the secret.
  const ph = store.sandbox_secret_bindings[0].placeholder;
  expect(ph).toMatch(/^pt_secret_/);
  expect(pushedRule('api.stripe.com')?.headers.authorization).toBe(ph);
  // Substitution cannot happen without terminating TLS, so proxy must be armed.
  expect(lastPush().proxy).toBe(true);
  expect(JSON.stringify(lastPush())).not.toContain(VALUE);

  // And the ROW is untouched: `metadata.network` is the TENANT's policy, and the
  // control plane is not a writer of it. Storing a CP-authored rule there is
  // what made a policy edit disarm every binding (B6) and a second bind clobber
  // the first (B2).
  const sbx = store.sandboxes.find((s) => s.id === 'sbx_H1')!;
  expect(sbx.metadata.network.rules).toEqual([]);
  expect(JSON.stringify(sbx.metadata)).not.toContain('pt_secret_');
  expect(writes.some((w) => w.table === 'sandboxes' && w.set && 'metadata' in w.set)).toBe(false);
});

test('binding a second secret merges into the same host rule rather than replacing it', async () => {
  reset();
  const a = await seedSecret();
  const b = await seedSecret({ name: 'stripe2', headers: ['x-api-key'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: a, env_name: 'K1' })).status).toBe(201);
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: b, env_name: 'K2' })).status).toBe(201);

  const rules = lastPush().rules as Array<{ host: string; headers: Record<string, string> }>;
  const rule = rules.find((x) => x.host === 'api.stripe.com')!;
  // One rule per host, both headers on it — not two rules (the host's RuleFor
  // returns the FIRST match and would silently ignore the second), and not one
  // clobbering the other, which would disarm the first binding.
  expect(rules.filter((x) => x.host === 'api.stripe.com').length).toBe(1);
  expect(Object.keys(rule.headers).sort()).toEqual(['authorization', 'x-api-key']);
  expect(new Set(Object.values(rule.headers)).size).toBe(2);
  for (const v of Object.values(rule.headers)) expect(placeholders()).toContain(v);
});

// ---------------------------------------------------------------------------
// DERIVE, DO NOT STORE. The four defects that fell out of the control plane
// being a second writer of `sandboxes.metadata.network.rules` — a field the
// tenant network API owns and REPLACES wholesale. Each test here fails on the
// storing implementation.
// ---------------------------------------------------------------------------

test('B2: two secrets naming the SAME header on one host — the second bind is REFUSED, the first stays armed', async () => {
  reset();
  const a = await seedSecret({ name: 'stripe-a' });                 // authorization @ api.stripe.com
  const b = await seedSecret({ name: 'stripe-b' });                 // the SAME header, the SAME host
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: a, env_name: 'K1' })).status).toBe(201);
  const phA = store.sandbox_secret_bindings[0].placeholder;

  // One header on one host carries exactly ONE credential: the proxy Sets a
  // single value and the guest chooses neither the header nor the destination,
  // so there is no request in which the second could be the right one. Refuse
  // it, naming the collision — the storing implementation returned 201 and
  // overwrote the first placeholder, and the host then refused the WHOLE lease
  // because it could not match the orphaned binding, leaving BOTH credentials
  // silently unarmed after two 201s.
  const second = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: b, env_name: 'K2' });
  expect(second.status).toBe(409);
  const body = await jsonOf(second);
  expect(body.code).toBe('header_already_bound');
  expect(body.error).toContain('authorization');
  expect(body.error).toContain('api.stripe.com');

  // Nothing was attached, and A is still armed: the live rows still derive A's
  // placeholder, and no push ever carried anything else in that header.
  expect(store.sandbox_secret_bindings.filter((x) => !x.revokedAt).length).toBe(1);
  expect(pushedRule('api.stripe.com')!.headers.authorization).toBe(phA);
  for (const p of pushes()) {
    const rule = (p.rules as any[]).find((r) => r.host === 'api.stripe.com');
    if (rule?.headers?.authorization) expect(rule.headers.authorization).toBe(phA);
  }
});

test('B3: unbind removes the placeholder from the next pushed payload', async () => {
  reset();
  const id = await seedSecret();
  const bind = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(bind.status).toBe(201);
  const ph = store.sandbox_secret_bindings[0].placeholder;
  expect(pushedRule('api.stripe.com')!.headers.authorization).toBe(ph);

  const before = pushes().length;
  expect((await del(`/bindings/${(await jsonOf(bind)).id}`)).status).toBe(200);

  // Unbind must re-push. A dead placeholder left in the applied policy is not
  // merely untidy: the host reads a transform rule that carries a
  // placeholder-shaped token as "this request WOULD have carried a credential",
  // so with no armed binding behind it every request to that host fails closed.
  expect(pushes().length).toBeGreaterThan(before);
  expect(JSON.stringify(lastPush())).not.toContain(ph);
  expect(pushedRule('api.stripe.com')).toBeUndefined();
  expect(lastPush().proxy).toBe(false);   // nothing left needs TLS terminated
});

test('B3: DELETING the secret re-pushes too — the dead placeholder must leave the applied policy', async () => {
  reset();
  const id = await seedSecret();
  const bind = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(bind.status).toBe(201);
  const ph = store.sandbox_secret_bindings[0].placeholder;
  expect(pushedRule('api.stripe.com')!.headers.authorization).toBe(ph);

  const before = pushes().length;
  as(OWNER_A);
  expect((await del(`/${id}`)).status).toBe(200);

  // Delete revokes the bindings, erases the ciphertext and bumps the epoch — but
  // it was the ONE mutation path that never re-pushed. The lease is gone while
  // the APPLIED policy still carries the placeholder, and the proxy reads a
  // placeholder-shaped header value as "this request WOULD have carried a
  // credential": with nothing left to resolve it, every HTTPS request to that
  // hostname fails CLOSED until the sandbox restarts. Unlike unbind there is no
  // remaining binding anyone could remove to clear it.
  //
  // The re-push is unawaited (the deletion is done either way), so poll for it.
  for (let i = 0; i < 60 && pushes().length === before; i++) await Bun.sleep(25);
  expect(pushes().length, 'delete must re-push the effective policy').toBeGreaterThan(before);
  expect(JSON.stringify(lastPush())).not.toContain(ph);
  expect(pushedRule('api.stripe.com')).toBeUndefined();
  expect(lastPush().proxy).toBe(false);        // nothing left needs TLS terminated
  expect(lastPush().sandboxId).toBe('sbx_H1');
});

test('deleting a secret bound to a sandbox with no host pushes nothing (and does not hang)', async () => {
  reset();
  const id = await seedSecret();
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'K' })).status).toBe(201);
  as(OWNER_A);
  expect((await del(`/${id}`)).status).toBe(200);
  await Bun.sleep(50);
  expect(pushes().length).toBe(0);
});

test('B6: a tenant policy edit that clears rules cannot disarm a binding', async () => {
  reset();
  const a = await seedSecret({ name: 'stripe-a' });
  const b = await seedSecret({ name: 'stripe-b', headers: ['x-api-key'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: a, env_name: 'K1' })).status).toBe(201);
  const phA = store.sandbox_secret_bindings[0].placeholder;

  // Exactly what POST /v1/sandboxes/:id/network leaves behind when the tenant
  // edits only their CIDRs: REPLACE semantics, so `rules` comes back empty.
  // The tenant cannot restore a transform rule — the placeholder is never
  // returned by any endpoint — so if the rules lived in this row the binding
  // would be permanently disarmed and the edit would report {ok:true}.
  const row = store.sandboxes.find((s) => s.id === 'sbx_H1')!;
  row.metadata = { network: { v: 2, allow: ['9.9.9.9/32'], deny: [ALL_TRAFFIC], domains: ['api.stripe.com', 'files.stripe.com'], allowDns: [], rules: [], proxy: false } };

  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: b, env_name: 'K2' })).status).toBe(201);
  const phB = store.sandbox_secret_bindings[1].placeholder;
  const rule = pushedRule('api.stripe.com')!;
  // BOTH placeholders are back, derived from the rows — the tenant's edit only
  // ever touched the tenant's own fields.
  expect(rule.headers.authorization).toBe(phA);
  expect(rule.headers['x-api-key']).toBe(phB);
  expect(lastPush().allow).toEqual(['9.9.9.9/32']);   // the tenant's edit survived too
});

test('B4: a bind that would push one host over the per-host header cap is REFUSED', async () => {
  reset();
  // The tenant already spends all 16 headers on api.stripe.com. The secret is
  // well inside every per-secret cap; only the MERGE is over, and only the derive
  // can see the merge.
  const id = await seedSecret();
  const over = await post('/bindings', { sandbox_id: 'sbx_BUSY', secret_id: id, env_name: 'K1' });
  expect(over.status).toBe(409);
  const body = await jsonOf(over);
  expect(body.code).toBe('policy_header_limit');
  expect(body.error).toContain('16');                  // the cap is named
  expect(body.error).toContain('api.stripe.com');      // and so is the host

  // Nothing was attached, and NO policy the host would reject was ever produced —
  // a 17-header rule fails egresspolicy.Parse wholesale, which rejects the whole
  // policy and fails every subsequent start of the sandbox.
  expect(store.sandbox_secret_bindings.filter((x) => !x.revokedAt).length).toBe(0);
  for (const p of pushes()) {
    for (const r of p.rules as Array<{ host: string; headers: Record<string, string> }>) {
      expect(Object.keys(r.headers).length).toBeLessThanOrEqual(16);
    }
    expect((p.rules as unknown[]).length).toBeLessThanOrEqual(32);
  }
});

test('B4: 16 bindings on one host is exactly at the cap, and each claims ONE header', async () => {
  reset();
  as(OWNER_A);
  for (let i = 0; i < 16; i++) {
    // Two headers each. A binding may only occupy ONE per host: the host resolves
    // a placeholder at most once per request and REFUSES a request that still
    // carries an unresolved one, so filling both would 503 every call.
    const sid = (await jsonOf(await post('/', { ...CREATE, name: `sec-${i}`, headers: [`x-h${i}`, `y-h${i}`] }))).id;
    expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: sid, env_name: `K_${i}` })).status).toBe(201);
  }
  const rule = pushedRule('api.stripe.com')!;
  expect(Object.keys(rule.headers).length).toBe(16);
  expect(Object.keys(rule.headers).sort()).toEqual(Array.from({ length: 16 }, (_, i) => `x-h${i}`).sort());
  expect(new Set(Object.values(rule.headers)).size).toBe(16);   // 16 distinct placeholders
});

test('B4: a routing edit that widens allow[] onto a saturated host is refused, and does not rewrap', async () => {
  reset();
  const id = await seedSecret({ allow: ['files.stripe.com'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_BUSY', secret_id: id, env_name: 'K1' })).status).toBe(201);

  // api.stripe.com has no room. Adding it to allow[] would derive a 17th header
  // there for every sandbox this secret is bound to at once.
  as(USE_KEY_A);
  const r = await patch(`/${id}`, { allow: ['api.stripe.com', 'files.stripe.com'] });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('policy_header_limit');
  // The rewrap rolled back with the refusal: the routing and the gen are intact.
  expect(secretRow(id).currentGen).toBe(1);
  expect(secretRow(id).allow).toEqual(['files.stripe.com']);
});

test('a routing edit that leaves a binding with no header of its own is refused', async () => {
  reset();
  const a = await seedSecret({ name: 'stripe-a' });                        // authorization
  const b = await seedSecret({ name: 'stripe-b', headers: ['x-api-key'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: a, env_name: 'K1' })).status).toBe(201);
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: b, env_name: 'K2' })).status).toBe(201);

  // Moving b onto the header a already owns leaves b unplaceable on that host —
  // and the host answers an unarmable binding by refusing the sandbox's WHOLE
  // lease, taking a's credential down with it.
  as(USE_KEY_A);
  const r = await patch(`/${b}`, { headers: ['authorization'] });
  expect(r.status).toBe(409);
  const body = await jsonOf(r);
  expect(body.code).toBe('header_already_bound');
  expect(body.error).toContain('sbx_H1');
  expect(secretRow(b).currentGen).toBe(1);
  expect(secretRow(b).headers).toEqual(['x-api-key']);
});

test('B5: a bind on a PROVISIONING sandbox is armed once it boots', async () => {
  reset();
  const id = await seedSecret();
  const r = await post('/bindings', { sandbox_id: 'sbx_PROV', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(201);
  const ph = store.sandbox_secret_bindings[0].placeholder;
  // Nothing to push yet: there is no live TAP on the host to apply a policy to.
  expect(pushes().length).toBe(0);

  // It boots. `provisioning` IS a leaseable state (orgSecrets/lease.ts), so the
  // host will ask for this credential on its next reconcile — and it refuses to
  // arm one whose policy carries no matching transform rule, which is how a bind
  // during provisioning ended up permanently unarmed.
  store.sandboxes.find((s) => s.id === 'sbx_PROV')!.state = 'running';
  for (let i = 0; i < 60 && pushes().length === 0; i++) await Bun.sleep(25);

  expect(pushes().length).toBeGreaterThan(0);
  expect(lastPush().sandboxId).toBe('sbx_PROV');
  expect(pushedRule('api.stripe.com')!.headers.authorization).toBe(ph);
});

test('a bind the host will not accept attaches nothing, and leaves no dead rule behind', async () => {
  reset();
  const id = await seedSecret();
  applyFails = true;
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(503);
  expect((await jsonOf(r)).code).toBe('policy_apply_failed');
  // The row is revoked (retained as evidence) and the epoch bumped so the host
  // re-leases and drops it. Nothing to un-write: no rule was ever stored.
  expect(store.sandbox_secret_bindings.every((b) => b.revokedAt)).toBe(true);
  const sbx = store.sandboxes.find((s) => s.id === 'sbx_H1')!;
  expect(sbx.metadata.network.rules).toEqual([]);
  expect(sbx.secretsEpoch).toBe(2);   // bind + undo
});

// ---------------------------------------------------------------------------
// The two properties of a FAILED apply that are not about the rows
// ---------------------------------------------------------------------------

test('a push WAITS on its own transaction, never on the shared pool', async () => {
  reset();
  const id = await seedSecret();
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(201);

  // pushEffectivePolicy holds a transaction (it takes the sandbox's policy lock
  // and keeps it across the host's apply). Polling host_commands on the shared
  // pool from in there asks for a SECOND connection while the first is still
  // checked out — so at pool size every connection belongs to a transaction that
  // cannot finish without acquiring another. That is a circular wait no
  // statement_timeout can break, and it takes out every handler on the pool.
  expect(waitHandles.length).toBeGreaterThan(0);
  for (const h of waitHandles) {
    expect(h, 'waitForCommand was given no handle — it polled the shared pool').toBeDefined();
    expect(h.__via).toStartWith('tx');
  }
});

test('a bind the host did not answer PUSHES the sandbox back to its previous policy before claiming nothing changed', async () => {
  reset();
  const id = await seedSecret();
  // Only the bind's own apply fails. A failed apply is as likely to be a TIMEOUT
  // as a refusal — waitForCommand returns null when the CP gives up while the
  // command stays queued — so the host may install the policy carrying this
  // binding's placeholder a moment later. Revoking the ROW then leaves the
  // applied policy pointing at a credential that no longer exists, and the proxy
  // fails every request to that host CLOSED. The undo therefore re-pushes.
  failNextApplies = 1;
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(503);
  const body = await jsonOf(r);
  expect(body.code).toBe('policy_apply_failed');
  expect(body.restored).toBe(true);

  // TWO pushes: the bind's, and the compensating one that carries no transform
  // rule at all because the binding is revoked.
  expect(pushes().length).toBe(2);
  expect(lastPush().rules).toEqual([]);
});

test('when the compensating push ALSO fails, the answer says the policy state is unknown instead of "nothing was attached"', async () => {
  reset();
  const id = await seedSecret();
  applyFails = true;                        // both the apply and the undo's push
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env_name: 'STRIPE_KEY' });
  expect(r.status).toBe(503);
  const body = await jsonOf(r);
  expect(body.restored).toBe(false);
  // Actionable, because the operator is the only one who can converge it now.
  expect(body.error).toContain('POST /v1/sandboxes/:id/network');
});

// ---------------------------------------------------------------------------
// ORG SECRET COUNT LIMIT
// ---------------------------------------------------------------------------

async function withSecretsMax<T>(v: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.PT_SECRETS_PER_ORG_MAX;
  if (v === undefined) delete process.env.PT_SECRETS_PER_ORG_MAX; else process.env.PT_SECRETS_PER_ORG_MAX = v;
  try { return await fn(); }
  finally { if (prev === undefined) delete process.env.PT_SECRETS_PER_ORG_MAX; else process.env.PT_SECRETS_PER_ORG_MAX = prev; }
}

test('the per-org secret cap defaults to 1000 (prod max is 49) and PT_SECRETS_PER_ORG_MAX overrides it', async () => {
  expect(DEFAULT_SECRETS_PER_ORG_MAX).toBe(1000);
  await withSecretsMax(undefined, async () => expect(secretsPerOrgMax()).toBe(1000));
  await withSecretsMax('', async () => expect(secretsPerOrgMax()).toBe(1000));
  await withSecretsMax('banana', async () => expect(secretsPerOrgMax()).toBe(1000));
  await withSecretsMax('0', async () => expect(secretsPerOrgMax()).toBe(1000));
  await withSecretsMax('5', async () => expect(secretsPerOrgMax()).toBe(5));
});

test('create at the cap is 409 secret_limit {limit, used}, and nothing is written', async () => {
  reset();
  await withSecretsMax('3', async () => {
    for (const n of ['s1', 's2', 's3']) await seedSecret({ name: n });
    const before = { secrets: store.org_secrets.length, versions: store.org_secret_versions.length };
    as(OWNER_A);
    const r = await post('/', { ...CREATE, name: 's4' });
    expect(r.status).toBe(409);
    const body = await jsonOf(r);
    expect(body.code).toBe('secret_limit');
    expect(body.limit).toBe(3);
    expect(body.used).toBe(3);
    expect(typeof body.error).toBe('string');
    expect(JSON.stringify(body)).not.toContain(VALUE);
    expect(store.org_secrets.length).toBe(before.secrets);
    expect(store.org_secret_versions.length).toBe(before.versions);
    expect(audits.filter((a) => a.action === 'secret.create').length).toBe(3);
    // Another org has its own count.
    as(OWNER_B);
    expect((await post('/', { ...CREATE, name: 's1' })).status).toBe(201);
  });
});

test('a deleted secret no longer counts toward the cap', async () => {
  reset();
  await withSecretsMax('2', async () => {
    const a = await seedSecret({ name: 'a1' });
    await seedSecret({ name: 'a2' });
    as(OWNER_A);
    expect((await post('/', { ...CREATE, name: 'a3' })).status).toBe(409);
    expect((await del(`/${a}`)).status).toBe(200);
    expect((await post('/', { ...CREATE, name: 'a3' })).status).toBe(201);
  });
});

test('the count runs under a per-org advisory lock, in the same transaction as the insert', async () => {
  reset();
  await seedSecret({ name: 'locked' });
  const lock = executed.find((e) => /pg_advisory_xact_lock\(hashtext\(/.test(e.text));
  expect(lock).toBeDefined();
  const { PgDialect } = await import('drizzle-orm/pg-core');
  expect(new PgDialect().sqlToQuery(lock!.raw)).toMatchObject({
    sql: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: ['secret-create:org_a'],
  });
  expect(lock!.via).toMatch(/^tx\d+$/);
  const insert = writes.find((w) => w.op === 'insert' && w.table === 'org_secrets');
  expect(insert?.via).toBe(lock!.via);
});

test('a sandbox-scoped key binds and unbinds on its own sandbox only', async () => {
  // Before: POST /bindings checked only that sandbox_id was in the org, so a key minted for sbx_A1 armed a
  // credential on sbx_A2 (the id rides in the body, which the scope gate never sees).
  reset();
  as(OWNER_A);
  const id = (await jsonOf(await post('/', { ...CREATE, name: 'scoped-bind' }))).id;
  const other = await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, env_name: 'OTHER_BOX' });
  expect(other.status).toBe(201);
  const otherBinding = (await jsonOf(other)).id;
  as({ ...USE_KEY_A, scopes: ['sandbox:sbx_A1', 'secrets:read', 'secrets:write', 'secrets:use'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_A2', secret_id: id, env_name: 'K_OUT' })).status).toBe(404);
  expect((await del(`/bindings/${otherBinding}`)).status).toBe(404);
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'K_IN' })).status).toBe(201);
});

test('a sandbox-scoped key never changes an org secret: create, PATCH, new version and delete are 403', async () => {
  // Before: PATCH was not confined, so a key minted for sbx_A1 with secrets:write could add its own host to any
  // org secret's allow-list, bind the secret to sbx_A1 and curl that host: the proxy injected the plaintext there.
  reset();
  as(OWNER_A);
  const id = (await jsonOf(await post('/', { ...CREATE, name: 'scoped-patch' }))).id;
  as({ ...USE_KEY_A, scopes: ['sandbox:sbx_A1', 'secrets:read', 'secrets:write', 'secrets:use'] });
  const refused = [
    await patch(`/${id}`, { allow: ['api.example.com', 'x.attacker.example'] }),
    await post('/', { ...CREATE, name: 'scoped-new' }),
    await post(`/${id}/versions`, { value: 'rotated-by-a-confined-key' }),
    await del(`/${id}`),
  ];
  for (const r of refused) {
    expect(r.status).toBe(403);
    expect((await jsonOf(r)).code).toBe('sandbox_out_of_scope');
  }
  // Its own sandbox's bindings still work, and an unconfined key still edits.
  expect((await post('/bindings', { sandbox_id: 'sbx_A1', secret_id: id, env_name: 'K_IN' })).status).toBe(201);
  as(USE_KEY_A);
  expect((await patch(`/${id}`, { description: 'unconfined edit' })).status).toBe(200);
});


// ---------------------------------------------------------------------------
// Placeholder mode: the sandbox env holds pt_secret_…, the proxy swaps it where
// the client put it (orgSecrets/placeholderEnv.ts, egresssecrets.go).
// ---------------------------------------------------------------------------

const PM_CREATE = { name: 'openai', value: 'sk-proj-THE_REAL_OPENAI_KEY_77', allow: ['api.stripe.com'], mode: 'placeholder' };
const envOf = (id: string) => (store.sandboxes.find((s) => s.id === id)!.envVars ?? {}) as Record<string, string>;

test('placeholder mode: create defaults the headers, reports the mode, and binds it into the AAD', async () => {
  reset();
  as(OWNER_A);
  const r = await post('/', PM_CREATE);
  const body = await jsonOf(r);
  expect(r.status, JSON.stringify(body)).toBe(201);
  expect(body.mode).toBe('placeholder');
  expect(body.headers).toEqual(['authorization', 'x-api-key']);
  const row = secretRow(body.id);
  expect(row.mode).toBe('placeholder');
  const env = liveVersions(body.id)[0].valueEnc;
  const ctx = { purpose: 'org_secret.value' as const, orgId: 'org_a', secretId: body.id, gen: 1,
    allow: row.allow, headers: row.headers, onEcho: row.onEcho };
  // Opens under the placeholder AAD, and ONLY under it: a DB write flipping the
  // column to header mode makes the CP build the other AAD and the tag fails.
  expect(openSecret(env, { ...ctx, mode: 'placeholder' })).toBe(PM_CREATE.value);
  expect(() => openSecret(env, ctx)).toThrow(SecretCryptoError);
  // A header-mode secret keeps opening without the field — the AAD every
  // existing envelope was sealed under is unchanged.
  const hid = await seedSecret({ name: 'hdr' });
  const hrow = secretRow(hid);
  expect(openSecret(liveVersions(hid)[0].valueEnc, { purpose: 'org_secret.value', orgId: 'org_a', secretId: hid, gen: 1,
    allow: hrow.allow, headers: hrow.headers, onEcho: hrow.onEcho })).toBe(VALUE);
});

test('placeholder mode: a value carrying a scheme is refused at store time, and the mode is immutable', async () => {
  reset();
  as(OWNER_A);
  const bad = await post('/', { ...PM_CREATE, value: 'Bearer sk-proj-x' });
  expect(bad.status).toBe(400);
  expect((await jsonOf(bad)).code).toBe('value_has_scheme');
  const bogus = await post('/', { ...PM_CREATE, mode: 'body' });
  expect((await jsonOf(bogus)).code).toBe('invalid_mode');
  // Header mode keeps accepting a full header value, scheme included.
  expect((await post('/', { ...CREATE, name: 'withscheme', value: 'Bearer sk-live' })).status).toBe(201);

  const id = await seedSecret(PM_CREATE);
  const flip = await patch(`/${id}`, { mode: 'header', description: 'x' });
  expect(flip.status).toBe(400);
  expect((await jsonOf(flip)).code).toBe('mode_immutable');
  expect((await patch(`/${id}`, { mode: 'placeholder', description: 'same mode is fine' })).status).toBe(200);
  const rot = await post(`/${id}/versions`, { value: 'token abc' });
  expect((await jsonOf(rot)).code).toBe('value_has_scheme');
});

test('placeholder mode: bind writes the env var, pushes a substitution grant, and puts no placeholder in the policy', async () => {
  reset();
  // headers left out (seedSecret merges CREATE's explicit list otherwise), so
  // the placeholder-mode default applies.
  const id = await seedSecret({ ...PM_CREATE, headers: undefined });
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env: 'OPENAI_API_KEY' });
  const body = await jsonOf(r);
  expect(r.status, JSON.stringify(body)).toBe(201);
  const ph = store.sandbox_secret_bindings[0].placeholder;
  expect(ph).toMatch(/^pt_secret_[0-9A-HJKMNP-TV-Z]{26}$/);
  // The guest's variable: the placeholder, never the value.
  expect(envOf('sbx_H1').OPENAI_API_KEY).toBe(ph);
  expect(JSON.stringify(store.sandboxes)).not.toContain(PM_CREATE.value);
  // The wire: a grant naming headers, no header value, no placeholder.
  const rule = pushedRule('api.stripe.com') as any;
  expect(rule).toEqual({ host: 'api.stripe.com', headers: {}, substitute: ['authorization', 'x-api-key'] });
  expect(JSON.stringify(lastPush())).not.toContain(ph);
  expect(lastPush().proxy).toBe(true);
});

test('placeholder mode: unbind and secret delete take the env var away and record it as unset', async () => {
  reset();
  const id = await seedSecret(PM_CREATE);
  const b = await jsonOf(await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env: 'OPENAI_API_KEY' }));
  expect(envOf('sbx_H1').OPENAI_API_KEY).toMatch(/^pt_secret_/);
  expect((await del(`/bindings/${b.id}`)).status).toBe(200);
  expect(envOf('sbx_H1').OPENAI_API_KEY).toBeUndefined();
  expect(store.sandboxes.find((s) => s.id === 'sbx_H1')!.metadata.envUnset).toEqual(['OPENAI_API_KEY']);
  // A tenant variable with an ordinary value is never touched by the sync.
  store.sandboxes.find((s) => s.id === 'sbx_H2')!.envVars = { KEEP: 'mine' };
  await post('/bindings', { sandbox_id: 'sbx_H2', secret_id: id, env: 'OPENAI_API_KEY' });
  expect(envOf('sbx_H2').OPENAI_API_KEY).toMatch(/^pt_secret_/);
  expect((await del(`/${id}`)).status).toBe(200);
  expect(envOf('sbx_H2')).toEqual({ KEEP: 'mine' });
});

test('placeholder mode: a variable the tenant already set is never overwritten, and env names are validated', async () => {
  reset();
  const id = await seedSecret(PM_CREATE);
  store.sandboxes.find((s) => s.id === 'sbx_H1')!.envVars = { OPENAI_API_KEY: 'tenant-value' };
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: id, env: 'OPENAI_API_KEY' });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('env_name_conflict');
  // Rolled back whole: no binding row, the tenant's value intact.
  expect(store.sandbox_secret_bindings.filter((x) => !x.revokedAt).length).toBe(0);
  expect(envOf('sbx_H1').OPENAI_API_KEY).toBe('tenant-value');
  for (const env of ['openai-key', 'PATH', 'PT_TOKEN', 'NODE_EXTRA_CA_CERTS']) {
    const rr = await post('/bindings', { sandbox_id: 'sbx_H2', secret_id: id, env });
    expect(rr.status, env).toBe(400);
    expect((await jsonOf(rr)).code).toBe('invalid_env_name');
  }
});

test('placeholder mode: a host without the v3 datapath is refused before anything is written', async () => {
  reset();
  const id = await seedSecret(PM_CREATE);
  const r = await post('/bindings', { sandbox_id: 'sbx_OLDHOST', secret_id: id, env: 'OPENAI_API_KEY' });
  expect(r.status).toBe(409);
  const body = await jsonOf(r);
  expect(body.code).toBe('secrets_unsupported_host');
  expect(body.required_secrets_v).toBe(3);
  expect(store.sandbox_secret_bindings.length).toBe(0);
  // A header-mode secret still binds there: only the new mode waits for the roll.
  const hid = await seedSecret({ name: 'hdr' });
  expect((await post('/bindings', { sandbox_id: 'sbx_OLDHOST', secret_id: hid, env_name: 'HDR' })).status).toBe(201);
});

test('placeholder mode: a transform binding and a placeholder grant never share a header on one host', async () => {
  reset();
  const hid = await seedSecret({ name: 'hdr' });                       // header mode, authorization
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: hid, env_name: 'HDR' })).status).toBe(201);
  const pid = await seedSecret({ ...PM_CREATE, headers: ['authorization'] });
  const r = await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: pid, env: 'OPENAI_API_KEY' });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('header_already_bound');
  // A placeholder secret on a header no transform sets lands beside it.
  const xid = await seedSecret({ ...PM_CREATE, name: 'anthropic', headers: ['x-api-key'] });
  expect((await post('/bindings', { sandbox_id: 'sbx_H1', secret_id: xid, env: 'ANTHROPIC_API_KEY' })).status).toBe(201);
  const rule = pushedRule('api.stripe.com') as any;
  expect(Object.keys(rule.headers)).toEqual(['authorization']);
  expect(rule.substitute).toEqual(['x-api-key']);
});
