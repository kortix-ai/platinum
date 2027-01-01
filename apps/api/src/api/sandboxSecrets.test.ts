// The sandbox-scoped secrets surface, driven through the REAL sandboxesRoute.
//
//   GET    /v1/sandboxes/:id/secrets
//   PUT    /v1/sandboxes/:id/secrets
//   DELETE /v1/sandboxes/:id/secrets/:alias
//   POST   /v1/sandboxes          {secrets: [...]}
//
// Over the same in-memory drizzle fake secrets.route.test.ts uses — one that
// INTERPRETS the where-clause AST into a predicate over plain rows — because
// almost everything here is a statement about state or about ORDER:
//
//   1. the create command's `egress` payload already carries the binding's
//      placeholder AND the domain it needs. If the rows are inserted after the
//      enqueue instead of before it, the box boots enforcing the tenant policy
//      alone and the credential arrives later out of band. Nothing errors.
//   2. re-PUTting an identical set writes NOTHING and does not bump the epoch —
//      a re-mint would force every armed host to drop its bundle and re-lease.
//   3. `secrets:` in a create body cannot bypass the `secrets:use` scope, which
//      the path-based gate cannot see.
//   4. no response on any of these routes contains a placeholder.
//
// Run per-file (mock.module leaks across a full-suite run):
//   bun test src/api/sandboxSecrets.test.ts

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { SQL, Param, getTableColumns, getTableName, type Table } from 'drizzle-orm';
import { orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../orgSecrets/schema';
import { sandboxes, templates, hosts, volumes, sandboxIdempotencyKeys } from '../db/schema';
import { ALL_TRAFFIC, effectivePolicy } from './network';

// A live keyring, set BEFORE the routes are imported: without one every
// mutating route here answers 503 and nothing below would be reached.
process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'a'.repeat(64);

// ---------------------------------------------------------------------------
// The fake
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
const TABLES = [orgSecrets, orgSecretVersions, sandboxSecretBindings, sandboxes, templates, hosts, volumes, sandboxIdempotencyKeys];
const store: Record<string, Row[]> = {};
for (const t of TABLES) store[getTableName(t)] = [];

const COLKEY = new Map<any, string>();
for (const t of TABLES) for (const [k, col] of Object.entries(getTableColumns(t))) COLKEY.set(col, k);
const isColumn = (n: any) => !!n && typeof n === 'object' && COLKEY.has(n);
const chunkText = (c: any) => (Array.isArray(c?.value) ? c.value.join('') : String(c?.value ?? ''));

function evalWhere(node: any, row: Row): boolean {
  if (!node) return true;
  const chunks: any[] = (node.queryChunks ?? []).flat();
  const subs = chunks.filter((c) => c instanceof SQL);
  const text = chunks
    .filter((c) => !(c instanceof SQL) && !(c instanceof Param) && !isColumn(c))
    .map(chunkText).join('');
  if (subs.length) {
    return / or /.test(text) ? subs.some((s) => evalWhere(s, row)) : subs.every((s) => evalWhere(s, row));
  }
  // The production rollback uses EXISTS(org_secrets live) as a deletion fence.
  // These unit fixtures only exercise live secrets; cross-table evaluation is
  // outside this row-local fake, so treat that guard as satisfied here.
  if (/exists/i.test(text)) return true;
  const col = chunks.find(isColumn);
  // A raw predicate with no column reference (`deleted_at IS NULL` written as
  // literal SQL in the name pre-check) — treat as satisfied rather than throwing;
  // the tests here never rely on it to exclude a row.
  if (!col) return true;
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

function render(node: any): { text: string; params: any[] } {
  const parts: string[] = [];
  const params: any[] = [];
  const walk = (n: any): void => {
    if (n == null) return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (isColumn(n)) { parts.push(`"${getTableName(n.table)}"."${n.name}"`); return; }
    if (n instanceof Param) { params.push(n.value); parts.push(`$${params.length}`); return; }
    if (n instanceof SQL) { (n.queryChunks ?? []).forEach(walk); return; }
    if (n?.value !== undefined) { parts.push(chunkText(n)); return; }
    params.push(n); parts.push(`$${params.length}`);
  };
  walk(node);
  return { text: parts.join(''), params };
}

function project(column: any, row: Row, table: Table): any {
  if (isColumn(column)) return row[COLKEY.get(column)!];
  const body = /^jsonb_build_object\(([\s\S]*)\)$/.exec(render(column).text.trim())?.[1];
  if (body === undefined) throw new Error('fake db: unsupported scalar projection');
  const field = /'([^']+)'\s*,\s*"([^"]+)"\."([^"]+)"\s*->\s*'([^']+)'/g;
  const matches = [...body.matchAll(field)];
  if (!matches.length || body.replace(field, '').replace(/[\s,]/g, '')) {
    throw new Error('fake db: unsupported jsonb_build_object arguments');
  }
  return Object.fromEntries(matches.map(([, key, tableName, databaseColumn, jsonKey]) => {
    const source = Object.values(getTableColumns(table)).find((col) => col.name === databaseColumn);
    if (tableName !== getTableName(table) || !source) {
      throw new Error('fake db: unsupported cross-table JSON projection');
    }
    return [key, row[COLKEY.get(source)!]?.[jsonKey] ?? null];
  }));
}

const DEFAULTS: Record<string, Row> = {
  org_secrets: { description: null, currentGen: 1, allow: [], headers: [], onEcho: 'block', createdBy: null, lastUsedAt: null, deletedAt: null },
  sandbox_secret_bindings: { revokedAt: null, headerName: null },
  sandboxes: { deletedAt: null, secretsEpoch: 0, secretsLeasedEpoch: 0, metadata: {}, exposedPorts: null },
};

let selectedTables: string[] = [];
let selectsAtCreateEnqueue: string[] = [];
let bindingInsertSizes: number[] = [];
let sandboxReadGate: Promise<void> | null = null;
let parentInsertGate: Promise<void> | null = null;
let onParentInsert: (() => void) | null = null;
let beforeCommitTail: (() => void) | null = null;
let failSecretTail = false;
let secretTailReads = 0;
let execQueue: any[][] = [];
const enqueued: Array<{ hostId: string; sandboxId?: string | null; op: string; payload: any }> = [];
let applyFails = false;
/** How many of the next applies answer 'failed' regardless of `applyFails`. Lets
 *  a test fail the FIRST push and let the compensating one land — the only way
 *  to tell "the previous set was restored" apart from "we said so". */
let failNextApplies = 0;
/** Runs immediately before a failed apply returns to the handler, i.e. in the
 * committed-write → compensating-transaction window. */
let beforeFailedApplyReturn: (() => void) | null = null;

function makeHandle() {
  const select = (proj?: any) => {
    const st: any = { proj, table: null, where: null, limit: Infinity, order: null, join: null };
    const run = async () => {
      const name = getTableName(st.table);
      selectedTables.push(name);
      if (name === 'sandboxes' && sandboxReadGate) await sandboxReadGate;
      let rows = (store[name] ?? []).filter((r) => evalWhere(st.where, r));
      if (st.limit !== Infinity) rows = rows.slice(0, st.limit);
      if (st.join) {
        // The local response projection's LEFT JOIN: missing/deleted credentials
        // must keep their binding, with a null secret rather than an inner join.
        if (name !== 'sandbox_secret_bindings' || getTableName(st.join) !== 'org_secrets') throw new Error('unsupported fake join');
        selectedTables.push('org_secrets');
        return rows.map(binding => {
          const secret = store.org_secrets.find(s => s.id === binding.secretId && s.deletedAt == null);
          const fields = (proj: any, row: Row, table: Table) => Object.fromEntries(Object.entries(proj).map(([k, col]) => [k, project(col, row, table)]));
          return { binding: fields(st.proj.binding, binding, st.table), secret: secret ? fields(st.proj.secret, secret, st.join) : null };
        });
      }
      if (!st.proj) return rows.map((r) => ({ ...r }));
      const agg = Object.entries(st.proj).filter(([, col]) =>
        !isColumn(col) && /^count\s*\(\s*\*\s*\)/i.test(render(col).text.trim()));
      if (agg.length) return [Object.fromEntries(agg.map(([k]) => [k, rows.length]))];
      return rows.map((r) => {
        const o: Row = {};
        for (const [k, col] of Object.entries(st.proj)) o[k] = project(col, r, st.table);
        return o;
      });
    };
    const b: any = {
      from(t: any) { st.table = t; return b; },
      leftJoin(t: any, _on: any) { st.join = t; return b; },
      where(w: any) { st.where = w; return b; },
      limit(n: number) { st.limit = n; return b; },
      orderBy(...a: any[]) { st.order = a[0]; return b; },
      offset() { return b; },
      for() { return b; },
      then(res: any, rej: any) { return run().then(res, rej); },
      catch(rej: any) { return run().catch(rej); },
    };
    return b;
  };

  const insert = (table: any) => ({
    values(v: any) {
      const name = getTableName(table);
      const rows = (Array.isArray(v) ? v : [v]).map((r: Row) => ({ createdAt: new Date(), ...(DEFAULTS[name] ?? {}), ...r }));
      const apply = () => {
        if (name === 'sandbox_secret_bindings') bindingInsertSizes.push(rows.length);
        (store[name] ??= []).push(...rows); return rows.map((r) => ({ ...r }));
      };
      return {
        then(res: any, rej: any) {
          if (name === 'sandboxes' && parentInsertGate) {
            onParentInsert?.();
            return parentInsertGate.then(apply).then(res, rej);
          }
          try { res(apply()); } catch (e) { rej(e); }
        },
        returning() { return { then(res: any, rej: any) { try { res(apply()); } catch (e) { rej(e); } } }; },
        onConflictDoNothing() { return { then(res: any) { res(apply()); } }; },
      };
    },
  });

  const update = (table: any) => ({
    set(patch: Row) {
      return {
        where(w: any) {
          const name = getTableName(table);
          const matched = (store[name] ??= []).filter((r) => evalWhere(w, r));
          let applied = false;
          const apply = () => {
            if (!applied) {
              for (const r of matched) {
                for (const [k, val] of Object.entries(patch)) {
                  if (!(val instanceof SQL)) { r[k] = val; continue; }
                  const text = render(val).text;
                  const inc = /\+\s*(\d+)\s*$/.exec(text);
                  if (k === 'metadata' && /-\s*'network'/.test(text)) {
                    const next = { ...(r.metadata ?? {}) };
                    delete next.network;
                    r.metadata = next;
                  } else {
                    r[k] = inc ? Number(r[k] ?? 0) + Number(inc[1]) : text;
                  }
                }
              }
              applied = true;
            }
            return matched;
          };
          const b: any = {
            then(res: any, rej: any) {
              try { return Promise.resolve(res(apply())); } catch (e) { return Promise.resolve(rej(e)); }
            },
            returning(proj?: any) {
              const rows = apply();
              if (!proj) return Promise.resolve(rows.map((r) => ({ ...r })));
              return Promise.resolve(rows.map((r) => Object.fromEntries(
                Object.entries(proj).map(([k, col]) => [k, r[COLKEY.get(col as any)!]]),
              )));
            },
          };
          return b;
        },
      };
    },
  });

  return {
    select, insert, update,
    delete: () => ({ where: async () => undefined }),
    execute: async (q: any) => {
      const { text, params } = render(q);
      if (/pg_advisory|lock_timeout/.test(text)) return [];
      // A user DELETE revokes and bumps inside its tombstone statement, a CTE this
      // fake cannot run. Do what that statement asks of Postgres and no more, only
      // if the statement really carries the revoke: the epoch moves once, and only
      // when a binding was live. The real SQL is proved in sandboxes.delete-commit.int.
      if (/WITH revoked AS\s*\(\s*UPDATE[\s\S]*SET revoked_at = now\(\)/.test(text)) {
        const id = params.find((p) => typeof p === 'string' && p.startsWith('sbx_'));
        const live = store.sandbox_secret_bindings.filter((b) => b.sandboxId === id && b.revokedAt == null);
        for (const b of live) b.revokedAt = new Date();
        const row = store.sandboxes.find((r) => r.id === id);
        if (row && live.length && /secrets_epoch = secrets_epoch \+ CASE WHEN EXISTS/.test(text)) row.secretsEpoch += 1;
      }
      return execQueue.shift() ?? [];
    },
  };
}

const snapshot = () => Object.fromEntries(Object.entries(store).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
const restore = (s: any) => { for (const k of Object.keys(store)) store[k] = s[k] ?? []; };

/** Runs ONCE, at the start of the next transaction, and then clears itself.
 *
 *  That instant is exactly the window this file has to be able to reach: the
 *  create path validates its `secrets:` set BEFORE the transaction opens (so a
 *  bad request never builds a template or reserves capacity), and binds INSIDE
 *  it. A concurrent DELETE /v1/secrets/:id or routing PATCH committing in
 *  between is what produces a billed, running sandbox bound to a credential that
 *  is gone — and it is not reachable from a test any other way. */
let beforeNextTx: (() => void) | null = null;
const dbFake: any = {
  ...makeHandle(),
  transaction: async (fn: any) => {
    const hook = beforeNextTx; beforeNextTx = null; hook?.();
    const before = snapshot();
    try { return await fn(makeHandle()); } catch (e) { restore(before); throw e; }
  },
};
mock.module('../db/client', () => ({ db: dbFake, sql: {}, url: '' }));
// Exercise regional topology without a real global connection in this fake.
const actualGlobal = await import('../db/global');
const GLOBAL_DB_IS_SEPARATE = process.env.PT_TEST_SEPARATE_GLOBAL === '1';
mock.module('../db/global', () => ({ ...actualGlobal, dbGlobal: dbFake, GLOBAL_DB_IS_SEPARATE }));

// ── collaborators: none of them is what is under test ───────────────────────
const actualSched = await import('../scheduler');
mock.module('../scheduler', () => ({
  ...actualSched,
  reserveCapacity: async () => true,
  schedule: async () => ({ hostId: 'host_1', vsockCid: 7 }),
  scheduleOnHost: async () => ({ hostId: 'host_1', vsockCid: 7 }),
}));
const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async (a: any) => { if (a.op === 'sandbox.create') selectsAtCreateEnqueue = [...selectedTables]; enqueued.push(a); return `cmd_${enqueued.length}`; },
  // This fake transaction snapshots the store; real INSERT+COMMIT atomicity
  // is covered against Postgres by sandboxes.delete-commit.int.test.ts.
  enqueueSpawnAndCommit: async (a: any, tx: any, dispatched: () => void) => {
    selectsAtCreateEnqueue = [...selectedTables];
    // Model post-COMMIT reply mapping, not execution of the transaction inputs.
    tx.setCommitTail = (_token: string, queries: any[]) => {
      beforeCommitTail?.();
      secretTailReads = Math.max(0, queries.length - 1);
      return Promise.allSettled(queries.map((q, i) => i > 0 && failSecretTail
        ? Promise.reject(new Error('postcommit projection lost')) : Promise.resolve(q)));
    };
    dispatched(); enqueued.push(a); return `cmd_${enqueued.length}`;
  },
  enqueueDeleteWithTombstone: async (a: any, tx: any, tombstone: any) => {
    // This collaborator fake models the optional late-admission result too.
    // Production sends admission, tombstone and command as ordered statements;
    // the real-DB late-admission suite proves their fences and rollback.
    let admission: any;
    if (a.admission) {
      const { params } = render(a.admission);
      const id = params.find((p) => typeof p === 'string' && p.startsWith('sbx_'));
      const row = store.sandboxes.find((r) => r.id === id);
      admission = {
        sandbox: row ? { ...row } : null,
        children: store.sandboxes.filter((r) => r.parentId === id && r.deletedAt == null).map((r) => r.id),
      };
    }
    const previous = await tx.execute(tombstone);
    if (previous[0]?.host_id) enqueued.push({ ...a, hostId: previous[0].host_id });
    return a.admission ? [{ ...previous[0], ...admission }] : previous;
  },
}));
const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,                       // orgScope must stay REAL: it is the tenant boundary
  waitForCommand: async () => {
    if (failNextApplies > 0) {
      failNextApplies--;
      const hook = beforeFailedApplyReturn; beforeFailedApplyReturn = null; hook?.();
      return { status: 'failed' };
    }
    if (applyFails) {
      const hook = beforeFailedApplyReturn; beforeFailedApplyReturn = null; hook?.();
      return { status: 'failed' };
    }
    return { status: 'succeeded', result: { v: 2 } };
  },
}));
mock.module('../billingGate', () => ({
  liveFlags: () => ({ enforced: false, allowlist: [] }),
  creditGateBlockReason: async () => null, creditGateBlocked: async () => false, billingEnforcedFor: async () => false,
  orgIsPostpaid: async () => false,
}));
const actualBilling = await import('../billing');
mock.module('../billing', () => ({ ...actualBilling, emitCreate: async () => undefined }));
mock.module('../webhookEmitter', () => ({ fireWebhook: async () => undefined }));
mock.module('../billingFinalize', () => ({
  livePrices: () => ({ cpu: 0, ram: 0, storage: 0, requests: 0 }),
  prepareDeleteInterval: () => ({ cancel: async () => {}, finish: async () => ({ billed: false }) }),
  ensureWatermark: async () => undefined, finalizeInterval: async () => undefined, isComputeState: () => true,
}));
const audits: Array<{ action: string; metadata?: Row }> = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string, opts: any = {}) => { audits.push({ action, ...opts }); },
  // The create route's audit now rides the driver's terminal COMMIT (#3202, createAuditTail). This file's fake
  // database never drains setCommitTail's replies, so the real tail's finish() waited forever and every create
  // timed out at 5 s. Model it as sandboxes.idempotency.test.ts does; durability and fallback are exercised
  // against PostgreSQL in createAuditTail.int.test.ts and db/commitTail.int.test.ts.
  deleteAuditTail: () => ({
    token: 'delete-audit-test', query: {} as any, finish: async () => {},
  }),
  createAuditTail: () => ({
    token: 'test-audit-tail', query: {},
    finish: async () => { audits.push({ action: 'sandbox.create' }); },
  }),
}));

const { sandboxesRoute } = await import('./sandboxes');
const { sandboxSecretsState } = await import('./sandboxSecrets');

// ---------------------------------------------------------------------------
// App + fixtures
// ---------------------------------------------------------------------------

const ORG = 'org_a';
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => {
  if (e?.name === 'ZodError') return c.json({ error: 'invalid body', code: 'bad_request' }, 400);
  return c.json({ error: String(e?.message ?? e), code: 'internal' }, 500);
});
app.route('/', sandboxesRoute);

const OWNER = { role: 'org', orgId: ORG, userId: 'u_owner', orgRole: 'owner', apiKeyId: null };
const MEMBER = { ...OWNER, userId: 'u_member', orgRole: 'member' };
/** The credential injected INTO the box. It passes the path gate (a
 *  `sandbox:<id>` key satisfies `sandboxes:*`) and must still not be able to arm
 *  itself: `secrets:use` is implied by nothing except '*' and 'secrets:*'. */
const IN_BOX = { ...OWNER, apiKeyId: 'key_box', scopes: ['sandbox:sbx_A'] };
/** An owner key with the secrets scopes but not '*'. */
const USE_KEY = { ...OWNER, apiKeyId: 'key_use', scopes: ['sandboxes:write', 'sandboxes:read', 'secrets:use'] };

const as = (a: any) => { currentAuth = a; };
const req = (method: string, path: string, body?: any) => app.request(path, {
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const jsonOf = async (r: Response) => (await r.json()) as any;

const CARRYING = {
  v: 2, allow: [], deny: [ALL_TRAFFIC], domains: [], allowDns: [], rules: [], proxy: false,
};

const SEC = (over: Row = {}) => ({
  id: 'sec_00000000000000000000000001', orgId: ORG, name: 'stripe',
  allow: ['api.stripe.com'], headers: ['authorization', 'x-api-key'],
  currentGen: 1, onEcho: 'block', deletedAt: null, ...over,
});

function reset() {
  for (const k of Object.keys(store)) store[k] = [];
  selectedTables = []; selectsAtCreateEnqueue = []; bindingInsertSizes = []; sandboxReadGate = null; parentInsertGate = null; onParentInsert = null;
  enqueued.length = 0; audits.length = 0; applyFails = false;
  beforeCommitTail = null; failSecretTail = false; secretTailReads = 0;
  failNextApplies = 0; beforeFailedApplyReturn = null;
  beforeNextTx = null;
  // The raw execute()s the create path runs, in order. Advisory locks are
  // answered by the fake itself and never consume the queue.
  execQueue = [[{ inflight: 0 }], [{ cpu: 0, ram_mb: 0, disk_gb: 0 }], [{ present: false }]];
  store.org_secrets.push(SEC());
  store.templates.push({
    id: 'tpl_1', name: 'pt-base', state: 'ready', orgId: ORG, kernelPath: '/k', rootfsPath: '/r',
    hostId: null, manifestS3Key: null, totalSizeBytes: null, region: null,
    defaultCpu: null, defaultRamMb: null, defaultDiskGb: null, lastUsedAt: null,
  });
  // secretPolicyV: 2 is REQUIRED, not decoration. netPolicyV 2 alone describes a
  // host that understands transform rules but has no substitution layer — it
  // would apply the rule verbatim and put the literal placeholder on the wire.
  store.hosts.push({ id: 'host_1', region: 'fr-par', metadata: { netPolicyV: 2 }, secretPolicyV: 2 });
  store.sandboxes.push({
    id: 'sbx_A', orgId: ORG, name: null, state: 'running', hostId: 'host_1', deletedAt: null,
    secretsEpoch: 0, secretsLeasedEpoch: 0, envVars: {}, metadata: { network: structuredClone(CARRYING) },
  });
}
beforeEach(reset);

const bindings = () => store.sandbox_secret_bindings.filter((b) => b.revokedAt == null);
const placeholderOf = (alias: string) => bindings().find((b) => b.envName === alias)?.placeholder as string;
const sbxA = () => store.sandboxes.find((s) => s.id === 'sbx_A')!;
const createCmd = () => enqueued.find((e) => e.op === 'sandbox.create');

// ---------------------------------------------------------------------------
// 1. PUT — the declarative set
// ---------------------------------------------------------------------------

test('PUT attaches by NAME, defaults the alias to the secret name, and pushes a policy carrying it', async () => {
  as(OWNER);
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);

  expect(bindings().length).toBe(1);
  expect(bindings()[0].envName).toBe('stripe');       // the lowercase default the old regex refused
  expect(sbxA().secretsEpoch).toBe(1);

  const push = enqueued.find((e) => e.op === 'sandbox.egress_policy')!.payload;
  expect(push.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: placeholderOf('stripe') } }]);
  // The DERIVED half: the tenant policy named no domains at all, and demanding
  // that they type the hostname was the worst thing about this feature.
  expect(push.domains).toEqual(['api.stripe.com']);
  expect(push.allowDns.length).toBeGreaterThan(0);    // else :53 is closed and nothing resolves
  // The tenant's stored policy is untouched.
  expect(sbxA().metadata.network.domains).toEqual([]);
});

test('re-PUTting the identical set is a NO-OP: same row, same placeholder, no epoch bump, no push', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const first = { id: bindings()[0].id, placeholder: bindings()[0].placeholder };
  const epoch = sbxA().secretsEpoch;
  enqueued.length = 0;

  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status).toBe(200);
  // A re-mint would change the placeholder, change the applied policy and bump
  // the epoch — i.e. disarm and re-arm every credential on the box on a request
  // that changed nothing.
  expect(bindings().length).toBe(1);
  expect(bindings()[0].id).toBe(first.id);
  expect(bindings()[0].placeholder).toBe(first.placeholder);
  expect(sbxA().secretsEpoch).toBe(epoch);
  expect(enqueued).toEqual([]);
  expect(audits.filter((a) => a.action === 'sandbox.secrets.replace').pop()!.metadata!.changed).toBe(false);
});

test('PUT [] revokes everything, in ONE epoch bump', async () => {
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe', 'openai'] });
  expect(bindings().length).toBe(2);
  const epoch = sbxA().secretsEpoch;

  const r = await req('PUT', '/sbx_A/secrets', { secrets: [] });
  expect(r.status).toBe(200);
  expect(bindings().length).toBe(0);
  // ONE bump for the whole replace: two would look like two configurations to
  // the host, each of which it would try to arm.
  expect(sbxA().secretsEpoch).toBe(epoch + 1);
});

test('changing only the alias re-mints (it is a different attachment), changing nothing does not', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const before = bindings()[0].placeholder;
  await req('PUT', '/sbx_A/secrets', { secrets: [{ secret: 'stripe', alias: 'STRIPE_KEY' }] });
  expect(bindings().length).toBe(1);
  expect(bindings()[0].envName).toBe('STRIPE_KEY');
  expect(bindings()[0].placeholder).not.toBe(before);
});

test('two secrets competing for one header on one host is refused, and an explicit header resolves it', async () => {
  // Both may use `authorization` on the same host. One header on one host
  // carries one credential, and the host refuses the sandbox's WHOLE lease when
  // any binding is unarmable — so this must never be accepted.
  store.org_secrets.push(SEC({
    id: 'sec_00000000000000000000000002', name: 'other',
    allow: ['api.stripe.com'], headers: ['authorization'],
  }));
  store.org_secrets.find((s) => s.name === 'stripe')!.headers = ['authorization'];
  as(OWNER);
  const bad = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe', 'other'] });
  expect(bad.status).toBe(409);
  expect((await jsonOf(bad)).code).toBe('header_already_bound');
  expect(bindings().length).toBe(0);                 // the whole replace rolled back

  // Widen one of them and name the header explicitly: now they fit.
  store.org_secrets.find((s) => s.name === 'other')!.headers = ['authorization', 'x-api-key'];
  const ok = await req('PUT', '/sbx_A/secrets', {
    secrets: ['stripe', { secret: 'other', header: 'x-api-key' }],
  });
  expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
  const rule = enqueued.filter((e) => e.op === 'sandbox.egress_policy').pop()!.payload.rules[0];
  expect(Object.keys(rule.headers).sort()).toEqual(['authorization', 'x-api-key']);
});

test('a header the secret does not permit is a 400 naming what it does permit', async () => {
  as(OWNER);
  const r = await req('PUT', '/sbx_A/secrets', { secrets: [{ secret: 'stripe', header: 'x-nope' }] });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('header_not_permitted');
});

test('an unresolvable secret fails the whole PUT and attaches nothing', async () => {
  as(OWNER);
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe', 'ghost'] });
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('secret_not_found');
  expect(bindings().length).toBe(0);
});

test('a default-ALLOW policy stays open while the secret is attached as a rule-only overlay', async () => {
  sbxA().metadata = { network: { ...CARRYING, deny: [] } };
  as(OWNER);
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status).toBe(200);
  expect(bindings().length).toBe(1);
  const pushed = enqueued.filter((e) => e.op === 'sandbox.egress_policy').pop()!.payload;
  expect(pushed.deny).toEqual([]);
  expect(pushed.domains).toEqual([]);
  expect(pushed.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: bindings()[0].placeholder } }]);
});

test('a host that REFUSES the policy restores the previous set and answers 503', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const kept = bindings()[0].id;
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));

  applyFails = true;
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['openai'] });
  expect(r.status).toBe(503);
  expect((await jsonOf(r)).code).toBe('policy_apply_failed');
  // A caller must never hold a set the datapath is not carrying.
  expect(bindings().length).toBe(1);
  expect(bindings()[0].id).toBe(kept);
});

test('an apply the host did not answer re-PUSHES the restored set, and only then says it is still in force', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const keptPlaceholder = bindings()[0].placeholder;
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));
  enqueued.length = 0;

  // ONLY the new set's apply fails. A failed apply is as likely to be a TIMEOUT
  // as a refusal (waitForCommand returns null when the CP gives up, while the
  // command stays queued), so the host may install the new policy a moment
  // later — carrying placeholders for bindings this rollback has just revoked,
  // which the proxy answers by failing every request to those hosts CLOSED.
  // Restoring the ROWS is therefore only half a rollback.
  failNextApplies = 1;
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['openai'] });
  expect(r.status).toBe(503);
  const body = await jsonOf(r);
  expect(body.code).toBe('policy_apply_failed');
  expect(body.restored).toBe(true);

  const pushes = enqueued.filter((e) => e.op === 'sandbox.egress_policy');
  expect(pushes.length).toBe(2);                       // the failed one, then the compensating one
  expect(pushes[1].payload.rules).toEqual([
    { host: 'api.stripe.com', headers: { authorization: keptPlaceholder } },
  ]);
});

test('when the compensating push also fails, the 503 says the policy state is UNKNOWN rather than claiming a rollback', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));

  applyFails = true;
  const body = await jsonOf(await req('PUT', '/sbx_A/secrets', { secrets: ['openai'] }));
  expect(body.restored).toBe(false);
  // Actionable: the operator is the only one who can converge it from here.
  expect(body.error).toContain('POST /v1/sandboxes/:id/network');
  expect(audits.filter((a) => a.action === 'sandbox.secrets.replace').pop()!.metadata!.restored).toBe(false);
});

test('a failed replace never revokes a binding committed concurrently', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  store.org_secrets.push(SEC({
    id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'],
  }));

  failNextApplies = 1;
  beforeFailedApplyReturn = () => {
    store.sandbox_secret_bindings.push({
      id: 'sb_concurrent', sandboxId: 'sbx_A', orgId: ORG,
      secretId: 'sec_concurrent', envName: 'concurrent', headerName: null,
      placeholder: 'pt_secret_concurrent', revokedAt: null,
    });
    sbxA().secretsEpoch += 1;
  };

  const body = await jsonOf(await req('PUT', '/sbx_A/secrets', { secrets: ['openai'] }));
  expect(body.restored).toBe(false);
  expect(store.sandbox_secret_bindings.find((b) => b.id === 'sb_concurrent')!.revokedAt).toBeNull();
});

test('a failed replace never resurrects a binding revoked concurrently', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const openaiId = 'sec_00000000000000000000000002';
  store.org_secrets.push(SEC({ id: openaiId, name: 'openai', allow: ['api.openai.com'] }));

  failNextApplies = 1;
  beforeFailedApplyReturn = () => {
    const inserted = store.sandbox_secret_bindings.find(
      (b) => b.secretId === openaiId && b.revokedAt == null,
    )!;
    inserted.revokedAt = new Date();
    sbxA().secretsEpoch += 1;
  };

  const body = await jsonOf(await req('PUT', '/sbx_A/secrets', { secrets: ['openai'] }));
  expect(body.restored).toBe(false);
  expect(store.sandbox_secret_bindings.find((b) => b.secretId === openaiId)!.revokedAt).not.toBeNull();
});

// ---------------------------------------------------------------------------
// 2. GET — the discovery answer
// ---------------------------------------------------------------------------

test('GET returns descriptors only — never a value, never a placeholder', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const r = await req('GET', '/sbx_A/secrets');
  expect(r.status).toBe(200);
  const body = await jsonOf(r);

  // A placeholder is a bearer capability for this sandbox: whatever can put
  // bytes on its egress can spend the credential it stands for.
  expect(JSON.stringify(body)).not.toContain('pt_secret_');
  expect(body.secrets[0]).toMatchObject({
    secret_id: 'sec_00000000000000000000000001',
    secret_name: 'stripe',
    alias: 'stripe',
    env_name: 'stripe',
    hosts: ['api.stripe.com'],
    header: 'authorization',
    on_echo: 'block',
    gen: 1,
  });
  expect(body.implied_egress.network_mode).toBe('restricted');
  expect(body.implied_egress.credential_hosts).toEqual(['api.stripe.com']);
  expect(body.implied_egress.network_exceptions).toEqual(['api.stripe.com']);
  expect(body.implied_egress.domains).toEqual(['api.stripe.com']);
  expect(body.implied_egress.rules).toEqual({ 'api.stripe.com': ['authorization'] });
});

test('state tells "wait" apart from "this will never work" — the whole point of the endpoint', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });

  // Control plane wants epoch 1, host has acknowledged 0: on its way.
  expect((await jsonOf(await req('GET', '/sbx_A/secrets'))).state).toBe('arming');

  // The host leased it.
  sbxA().secretsLeasedEpoch = sbxA().secretsEpoch;
  const armed = await jsonOf(await req('GET', '/sbx_A/secrets'));
  expect(armed.state).toBe('armed');
  expect(armed.secrets[0].state).toBe('armed');
  expect(armed.leased_epoch).toBe(armed.epoch);

  // The secret is deleted underneath it: waiting will never help.
  store.org_secrets.find((s) => s.name === 'stripe')!.deletedAt = new Date();
  const gone = await jsonOf(await req('GET', '/sbx_A/secrets'));
  expect(gone.state).toBe('unavailable');
  expect(gone.secrets[0].state).toBe('unavailable');
});

test('a sandbox with no bindings reads as armed with an empty set (nothing wanted, nothing leased)', async () => {
  as(OWNER);
  const body = await jsonOf(await req('GET', '/sbx_A/secrets'));
  expect(body.secrets).toEqual([]);
  expect(body.state).toBe('armed');
  expect(body.epoch).toBe(0);
  expect(body.leased_epoch).toBe(0);
  expect(body.policy_blocked).toBeUndefined();
});

test('switching a bound sandbox to default-ALLOW keeps the binding armed', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  sbxA().secretsLeasedEpoch = sbxA().secretsEpoch;
  sbxA().metadata = { network: { ...CARRYING, deny: [] } };
  const body = await jsonOf(await req('GET', '/sbx_A/secrets'));
  expect(body.state).toBe('armed');
  expect(body.policy_blocked).toBeUndefined();
  expect(body.implied_egress.network_mode).toBe('open');
  expect(body.implied_egress.credential_hosts).toEqual(['api.stripe.com']);
  expect(body.implied_egress.network_exceptions).toEqual([]);
  expect(body.implied_egress.domains).toEqual([]);
});

// ---------------------------------------------------------------------------
// 3. DELETE by alias
// ---------------------------------------------------------------------------

test('DELETE /:id/secrets/:alias revokes it, bumps the epoch and re-pushes', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  const epoch = sbxA().secretsEpoch;
  enqueued.length = 0;

  const r = await req('DELETE', '/sbx_A/secrets/stripe');
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  expect(bindings().length).toBe(0);
  expect(sbxA().secretsEpoch).toBe(epoch + 1);
  // The re-push is not tidiness: the host reads a leftover placeholder-shaped
  // header value as "this request WOULD have carried a credential" and fails it
  // CLOSED with nothing left to resolve it against.
  const push = enqueued.filter((e) => e.op === 'sandbox.egress_policy').pop()!.payload;
  expect(push.rules).toEqual([]);
  expect(push.domains).toEqual([]);
});

test('DELETE of an alias that is not attached is a 404', async () => {
  as(OWNER);
  expect((await req('DELETE', '/sbx_A/secrets/nope')).status).toBe(404);
});

// ---------------------------------------------------------------------------
// 4. Authorization — the trap this surface sits inside
// ---------------------------------------------------------------------------

test('the in-box `sandbox:<id>` key may READ its own set and may NOT mutate it', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });

  as(IN_BOX);
  // The read is the whole reason this endpoint exists: an agent that cannot find
  // out whether its credential is armed debugs a 503 with no information.
  expect((await req('GET', '/sbx_A/secrets')).status).toBe(200);

  // The write is what the transform-only design exists to prevent. The PATH gate
  // waves this key through (a `sandbox:<id>` key satisfies `sandboxes:write`), so
  // the handler check is the ONLY thing standing here.
  const put = await req('PUT', '/sbx_A/secrets', { secrets: [] });
  expect(put.status).toBe(403);
  const body = await jsonOf(put);
  expect(body.code).toBe('insufficient_scope');
  expect(body.required).toBe('secrets:use');
  expect((await req('DELETE', '/sbx_A/secrets/stripe')).status).toBe(403);
  expect(bindings().length).toBe(1);                 // nothing happened
});

test('a plain org MEMBER cannot mutate the set (any member can mint themselves a secrets:use key)', async () => {
  as(MEMBER);
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status).toBe(403);
  expect((await jsonOf(r)).code).toBe('owner_admin_only');
  expect(bindings().length).toBe(0);
});

// ---------------------------------------------------------------------------
// 5. POST /v1/sandboxes with `secrets:` — attach at create
// ---------------------------------------------------------------------------

const create = (body: any) => req('POST', '/', { template: 'pt-base', ...body });

test('create attaches the set and the CREATE COMMAND already carries the placeholder', async () => {
  as(OWNER);
  const r = await create({ secrets: ['stripe'] });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  const body = await jsonOf(r);

  const row = store.sandboxes.find((s) => s.id === body.id)!;
  expect(row.secretsEpoch).toBe(1);                  // 0 means "never had a binding"
  const b = store.sandbox_secret_bindings.find((x) => x.sandboxId === body.id)!;
  expect(b.envName).toBe('stripe');

  // ── THE ORDERING PIN ──────────────────────────────────────────────────────
  // The binding rows must be INSERTED before the command payload is built, and
  // the payload must use the locked routing and exact inserted binding rows. If
  // the insert happens after the enqueue, this assertion fails and the box would
  // have booted enforcing the tenant policy alone, with the credential arriving
  // later out of band and nothing reporting it.
  const cmd = createCmd()!;
  expect(cmd.payload.egress.rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: b.placeholder } }]);
  expect(cmd.payload.egress.domains).toEqual([]);       // open base: transform, not allow-list
  expect(cmd.payload.egress.allowDns).toEqual([]);
  expect(cmd.payload.egress.proxy).toBe(true);
});

test('create reuses locked routing and inserted bindings without policy readback before boot', async () => {
  as(OWNER);
  store.org_secrets.find(s => s.name === 'stripe')!.headers = ['authorization', 'x-api-key'];
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'other', headers: ['authorization', 'x-api-key'] }));
  const r = await create({ secrets: [{ secret: 'stripe', header: 'x-api-key' }, { secret: 'other', header: 'authorization' }] });
  expect(r.status, await r.clone().text()).toBe(201);
  const id = (await jsonOf(r)).id;
  expect(selectsAtCreateEnqueue.filter(t => t === 'org_secrets')).toHaveLength(GLOBAL_DB_IS_SEPARATE ? 3 : 2);
  if (GLOBAL_DB_IS_SEPARATE) expect(selectsAtCreateEnqueue).toContain('sandbox_secret_bindings');
  else expect(selectsAtCreateEnqueue).not.toContain('sandbox_secret_bindings');
  expect(bindings().length).toBe(2);
  expect(bindingInsertSizes).toEqual([2]);
  expect(new Set(bindings().map(b => b.id)).size).toBe(2);
  expect(new Set(bindings().map(b => b.placeholder)).size).toBe(2);
  expect(createCmd()!.payload.egress).toMatchObject((await effectivePolicy(makeHandle(), id, null))!);
});

test('create with secrets and NO network policy preserves the absent/default-open tenant base', async () => {
  as(OWNER);
  const r = await create({ secrets: ['stripe'] });
  const body = await jsonOf(r);
  const stored = store.sandboxes.find((s) => s.id === body.id)!.metadata.network;
  expect(stored).toBeUndefined();
  expect(createCmd()!.payload.egress).toMatchObject({ deny: [], domains: [], proxy: true });
});

test('create with secrets refuses user env that overrides host-managed TLS trust', async () => {
  as(OWNER);
  const before = store.sandboxes.length;
  const r = await create({
    secrets: ['stripe'],
    envVars: { SSL_CERT_FILE: '/tmp/caller.pem', APP_MODE: 'test' },
  });
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({
    code: 'secret_tls_env_conflict',
    conflicts: ['SSL_CERT_FILE'],
  });
  expect(store.sandboxes.length).toBe(before);
  expect(bindings()).toEqual([]);
  expect(enqueued).toEqual([]);
});

test('live attach refuses a sandbox whose user env overrides host-managed TLS trust', async () => {
  as(OWNER);
  sbxA().envVars = { NODE_EXTRA_CA_CERTS: '/tmp/caller.pem' };
  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status).toBe(409);
  expect(await jsonOf(r)).toMatchObject({
    code: 'secret_tls_env_conflict',
    conflicts: ['NODE_EXTRA_CA_CERTS'],
  });
  expect(bindings()).toEqual([]);
  expect(enqueued).toEqual([]);
});

test('detaching the final create-time secret restores ordinary open networking', async () => {
  as(OWNER);
  const created = await jsonOf(await create({ secrets: ['stripe'] }));
  const row = store.sandboxes.find((s) => s.id === created.id)!;
  row.state = 'running';
  row.hostId = 'host_1';
  enqueued.length = 0;

  const r = await req('PUT', `/${created.id}/secrets`, { secrets: [] });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const push = enqueued.filter((e) => e.op === 'sandbox.egress_policy').pop()!.payload;
  expect(push).toMatchObject({
    allow: [], deny: [], domains: [], allowDns: [], rules: [], proxy: false,
  });
  expect(row.metadata.network).toBeUndefined();
  const body = await jsonOf(await req('GET', `/${created.id}/secrets`));
  expect(body.state).toBe('armed');
  expect(body.policy_blocked).toBeUndefined();
});

test('detaching the final create-time secret while stopped leaves no policy to replay', async () => {
  as(OWNER);
  const created = await jsonOf(await create({ secrets: ['stripe'] }));
  const row = store.sandboxes.find((s) => s.id === created.id)!;
  row.state = 'stopped';
  enqueued.length = 0;

  const r = await req('PUT', `/${created.id}/secrets`, { secrets: [] });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  expect(enqueued.filter((e) => e.op === 'sandbox.egress_policy')).toEqual([]);
  expect(row.metadata.network).toBeUndefined();
});

test('detaching while stop is in flight leaves the absent/default-open base untouched', async () => {
  as(OWNER);
  const created = await jsonOf(await create({ secrets: ['stripe'] }));
  const row = store.sandboxes.find((s) => s.id === created.id)!;
  row.state = 'stopping';
  enqueued.length = 0;

  const r = await req('PUT', `/${created.id}/secrets`, { secrets: [] });
  expect(r.status).toBe(200);
  expect(row.metadata.network).toBeUndefined();
});

test('detaching from an explicit tenant default-deny preserves the tenant policy', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  enqueued.length = 0;

  const r = await req('PUT', '/sbx_A/secrets', { secrets: [] });
  expect(r.status).toBe(200);
  const push = enqueued.filter((e) => e.op === 'sandbox.egress_policy').pop()!.payload;
  expect(push.deny).toEqual([ALL_TRAFFIC]);
  expect(sbxA().metadata.network.deny).toEqual([ALL_TRAFFIC]);
});

test('create with secrets alongside explicit default-ALLOW keeps that policy and carries a rule-only overlay', async () => {
  as(OWNER);
  const before = store.sandboxes.length;
  const r = await create({ secrets: ['stripe'], allow_internet_access: true });
  expect(r.status).toBe(201);
  expect(store.sandboxes.length).toBe(before + 1);
  expect(store.sandbox_secret_bindings.length).toBe(1);
  const created = store.sandboxes.at(-1)!;
  expect(created.metadata.network).toMatchObject({ deny: [], domains: [], proxy: false });
  expect(createCmd()!.payload.egress).toMatchObject({ deny: [], domains: [], proxy: true });
});

test('an explicit default-DENY policy is stored verbatim and the secret host is merged onto the wire', async () => {
  as(OWNER);
  const r = await create({
    secrets: ['stripe'],
    network: { deny_out: [ALL_TRAFFIC], allow_out: ['api.openai.com'] },
  });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  const body = await jsonOf(r);
  expect(store.sandboxes.find((s) => s.id === body.id)!.metadata.network.domains).toEqual(['api.openai.com']);
  expect(createCmd()!.payload.egress.domains).toEqual(['api.openai.com', 'api.stripe.com']);
});

test('the 201 echoes the attached set as descriptors, with no placeholder', async () => {
  as(OWNER);
  const body = await jsonOf(await create({ secrets: ['stripe'] }));
  expect(JSON.stringify(body)).not.toContain('pt_secret_');
  expect(body.secrets.secrets[0]).toMatchObject({ alias: 'stripe', secret_name: 'stripe', hosts: ['api.stripe.com'] });
  expect(body.secrets.epoch).toBe(1);
  // Provisioning, so nothing has leased it yet — and the answer says so rather
  // than claiming success.
  expect(body.secrets.state).toBe('arming');
});

// ── THE SCOPE BYPASS ────────────────────────────────────────────────────────
// POST /v1/sandboxes is graded `sandboxes:write`. requiredScope() answers with
// ONE action and cannot see the body, so without an in-handler check, adding
// `secrets:` to a create body arms a credential with a scope every sandbox
// writer already holds.
test('`secrets:` in a create body cannot bypass the secrets:use scope', async () => {
  as({ ...OWNER, apiKeyId: 'k', scopes: ['sandboxes:write', 'sandboxes:read'] });
  const r = await create({ secrets: ['stripe'] });
  expect(r.status).toBe(403);
  const body = await jsonOf(r);
  expect(body.code).toBe('insufficient_scope');
  expect(body.required).toBe('secrets:use');
  expect(store.sandbox_secret_bindings.length).toBe(0);

  // …and a key that DOES hold it works.
  as(USE_KEY);
  expect((await create({ secrets: ['stripe'] })).status).toBe(201);
});

test('a create WITHOUT secrets is completely unaffected, and reaches no secrets table', async () => {
  as({ ...OWNER, apiKeyId: 'k', scopes: ['sandboxes:write'] });   // no secrets scope at all
  const r = await create({});
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  expect(store.sandbox_secret_bindings.length).toBe(0);
  const id = (await jsonOf(r)).id;
  expect(store.sandboxes.find((s) => s.id === id)!.secretsEpoch).toBe(0);
  // No policy asked for, no policy shipped: an `egress` key carrying an empty
  // policy would FLUSH the chain on the host.
  expect(createCmd()!.payload.egress).toBeUndefined();
});

test('create refuses a set with a duplicate secret or a duplicate alias', async () => {
  as(OWNER);
  const dupSecret = await create({ secrets: ['stripe', { secret: 'stripe', alias: 'other' }] });
  expect(dupSecret.status).toBe(400);
  expect((await jsonOf(dupSecret)).code).toBe('duplicate_secret');

  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));
  const dupAlias = await create({
    secrets: [{ secret: 'stripe', alias: 'k' }, { secret: 'openai', alias: 'k' }],
  });
  expect(dupAlias.status).toBe(400);
  expect((await jsonOf(dupAlias)).code).toBe('alias_conflict');
  expect(store.sandbox_secret_bindings.length).toBe(0);
});

// ---------------------------------------------------------------------------
// 6. DELETE /v1/sandboxes/:id — the box goes, its bindings go with it
// ---------------------------------------------------------------------------

test('deleting a sandbox revokes its live bindings and bumps the epoch, in the delete transaction', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(bindings().length).toBe(1);
  const epoch = sbxA().secretsEpoch;

  const r = await req('DELETE', '/sbx_A');
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);

  // A binding is "this sandbox may spend this secret", and a deleted sandbox may
  // spend nothing. Left live, the rows stay the set every other query treats as
  // reality: the epoch fan-out for a rotation or a secret delete
  // (liveBindingSandboxIds) hands back dead ids, the inventory on
  // GET /v1/secrets/:id lists the credential as attached to a box that does not
  // exist, and the (sandbox, env_name) unique index keeps the alias claimed.
  expect(bindings().length).toBe(0);
  expect(store.sandbox_secret_bindings[0].revokedAt).toBeInstanceOf(Date);
  // Revoke and epoch move together, exactly as every other revoke path does it.
  expect(sbxA().secretsEpoch).toBe(epoch + 1);
});

test('deleting a sandbox that never held a binding writes nothing extra', async () => {
  as(OWNER);
  const epoch = sbxA().secretsEpoch;
  expect((await req('DELETE', '/sbx_A')).status).toBe(200);
  expect(store.sandbox_secret_bindings.length).toBe(0);
  // No bindings, no bump: the epoch is what makes a host re-lease, and moving it
  // for a box that has nothing to lease is work every host would do for nothing.
  expect(sbxA().secretsEpoch).toBe(epoch);
});

test('create refuses more than the per-sandbox binding cap', async () => {
  as(OWNER);
  const r = await create({ secrets: Array.from({ length: 17 }, (_, i) => `s${i}`) });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('binding_limit');
});

// ── THE WINDOW BETWEEN VALIDATION AND THE BINDING INSERT ────────────────────
// The pre-check runs before the transaction (so a bad request never builds a
// template or reserves capacity), and it CANNOT be the decision: a delete or a
// routing edit committing after it produces a billed, running sandbox bound to a
// credential that is gone or that the derive can no longer place — the exact
// failure attach-at-create exists to prevent. `beforeNextTx` fires in that gap.

test('a secret DELETED between the create pre-check and the binding INSERT fails the create outright', async () => {
  as(OWNER);
  const before = store.sandboxes.length;
  beforeNextTx = () => { store.org_secrets.find((s) => s.name === 'stripe')!.deletedAt = new Date(); };

  const r = await create({ secrets: ['stripe'] });
  expect(r.status).toBe(404);
  expect((await jsonOf(r)).code).toBe('secret_not_found');
  // Nothing survives: the refusal throws inside the transaction, so the sandbox
  // row, its bindings and the create command all roll back together.
  expect(store.sandbox_secret_bindings.length).toBe(0);
  expect(store.sandboxes.length).toBe(before);
  expect(createCmd()).toBeUndefined();
});

test('a ROUTING EDIT in the same window fails the create too — the header it was validated against is gone', async () => {
  as(OWNER);
  beforeNextTx = () => { store.org_secrets.find((s) => s.name === 'stripe')!.headers = ['authorization']; };

  // `x-api-key` is permitted when the pre-check reads the row and is not by the
  // time the binding is written. Binding it anyway would attach a credential
  // whose AAD does not authorize the header the transform would write it into.
  const r = await create({ secrets: [{ secret: 'stripe', header: 'x-api-key' }] });
  expect(r.status).toBe(400);
  expect((await jsonOf(r)).code).toBe('header_not_permitted');
  expect(store.sandbox_secret_bindings.length).toBe(0);
  expect(createCmd()).toBeUndefined();
});

test('a routing edit that makes two requested secrets COLLIDE in the window fails the create', async () => {
  store.org_secrets.push(SEC({
    id: 'sec_00000000000000000000000002', name: 'other',
    allow: ['api.openai.com'], headers: ['authorization'],
  }));
  store.org_secrets.find((s) => s.name === 'stripe')!.headers = ['authorization'];
  as(OWNER);
  // Different hosts at validation time, so both are placeable. Then `other` is
  // widened onto api.stripe.com, where `authorization` is already claimed — a
  // policy the host would refuse WHOLESALE, failing every later start of the box.
  beforeNextTx = () => { store.org_secrets.find((s) => s.name === 'other')!.allow = ['api.stripe.com']; };

  const r = await create({ secrets: ['stripe', 'other'] });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('header_already_bound');
  expect(store.sandbox_secret_bindings.length).toBe(0);
  expect(createCmd()).toBeUndefined();
});

test('create refuses two secrets that would compete for the same header on the same host', async () => {
  store.org_secrets.find((s) => s.name === 'stripe')!.headers = ['authorization'];
  store.org_secrets.push(SEC({
    id: 'sec_00000000000000000000000002', name: 'other',
    allow: ['api.stripe.com'], headers: ['authorization'],
  }));
  as(OWNER);
  const r = await create({ secrets: ['stripe', 'other'] });
  expect(r.status).toBe(409);
  expect((await jsonOf(r)).code).toBe('header_already_bound');
  expect(store.sandbox_secret_bindings.length).toBe(0);
  expect(enqueued).toEqual([]);
});

// ── the host capability gate ─────────────────────────────────────────────────
//
// netPolicyV cannot answer "may this host hold a credential". A secret rides an
// ordinary v2 transform rule, so a host that predates the secrets datapath
// still satisfies netPolicyV >= 2 — and applies the rule verbatim, putting the
// literal `pt_secret_…` placeholder on the tenant's outbound request. These pin
// the separate signal that stops it.

test('binding is REFUSED on a host that has no credential substitution layer', async () => {
  as(OWNER);
  // Same host, same netPolicyV — only the secrets datapath is missing.
  store.hosts[0].secretPolicyV = 0;

  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  expect(r.status).toBe(409);
  const body = await r.json() as any;
  expect(body.code).toBe('secrets_unsupported_host');
  expect(body.host_id).toBe('host_1');
  expect(body.observed_secrets_v).toBe(0);
  expect(body.required_secrets_v).toBe(2);

  // and nothing was written: no binding, no epoch bump
  expect(bindings()).toHaveLength(0);
});

test('a host that dropped back to secretPolicyV 0 cannot be bound to again', async () => {
  as(OWNER);
  store.org_secrets.push(SEC({ id: 'sec_00000000000000000000000002', name: 'openai', allow: ['api.openai.com'] }));
  expect((await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] })).status).toBe(200);

  // Rollback: the agent is downgraded, the heartbeat rewrites the column to 0.
  store.hosts[0].secretPolicyV = 0;

  const r = await req('PUT', '/sbx_A/secrets', { secrets: ['stripe', 'openai'] });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('secrets_unsupported_host');
});

test('DETACHING is always allowed, even on a host that cannot carry secrets', async () => {
  as(OWNER);
  expect((await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] })).status).toBe(200);
  store.hosts[0].secretPolicyV = 0;

  // Removing a credential from an incapable host must never be blocked — that
  // would strand the very binding the gate exists to prevent.
  const r = await req('DELETE', '/sbx_A/secrets/stripe');
  expect(r.status).toBe(200);
  expect(bindings()).toHaveLength(0);
});

test('an unbound sandbox on an incapable host is untouched (PUT [] still works)', async () => {
  as(OWNER);
  store.hosts[0].secretPolicyV = 0;
  // No specs → nothing to strand → the gate must not fire.
  const r = await req('PUT', '/sbx_A/secrets', { secrets: [] });
  expect(r.status).toBe(200);
});

test('create response reads persisted credentials while fresh sandbox state is in flight', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  selectedTables = [];
  let release!: () => void;
  sandboxReadGate = new Promise<void>(resolve => { release = resolve; });
  const reading = sandboxSecretsState('sbx_A');
  try {
    // Wait one event-loop turn, not a timer race: the sandbox SELECT cannot
    // resolve until release(), but independent readback must have started.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(selectedTables).toContain('sandboxes');
    expect(selectedTables).toContain('sandbox_secret_bindings');
    expect(selectedTables).toContain('org_secrets');
    if (!(await import('../db/global')).GLOBAL_DB_IS_SEPARATE) {
      expect(selectedTables.filter(t => t === 'sandbox_secret_bindings')).toHaveLength(1);
      expect(selectedTables.filter(t => t === 'org_secrets')).toHaveLength(1);
    }
    // The in-flight read still supplies fresh state, not cached create inputs.
    sbxA().state = 'running'; sbxA().secretsLeasedEpoch = sbxA().secretsEpoch;
  } finally { release(); sandboxReadGate = null; }
  const view: any = await reading;
  expect(view.state).toBe('armed');
  expect(view.secrets).toHaveLength(1);
  expect(JSON.stringify(view)).not.toContain('pt_secret_');
});

test('committed response keeps deleted-secret bindings unavailable and excludes revoked bindings', async () => {
  as(OWNER);
  await req('PUT', '/sbx_A/secrets', { secrets: ['stripe'] });
  store.org_secrets[0].deletedAt = new Date();
  const missing: any = await sandboxSecretsState('sbx_A');
  expect(missing.secrets).toHaveLength(1);
  expect(missing.secrets[0]).toMatchObject({ secret_name: null, state: 'unavailable', hosts: [], gen: null });
  expect(missing.implied_egress.rules).toEqual({});
  expect(JSON.stringify(missing)).not.toContain('pt_secret_');
  bindings()[0].revokedAt = new Date();
  const revoked: any = await sandboxSecretsState('sbx_A');
  expect(revoked.secrets).toEqual([]);
  expect(revoked.state).toBe('armed');
});

test('CREATE locks existing secrets while parent INSERT reply is pending', async () => {
  (await import('../rateLimit')).__resetBucketsForTest();
  as(OWNER);
  let release!: () => void, started!: () => void;
  parentInsertGate = new Promise<void>(resolve => { release = resolve; });
  const parentStarted = new Promise<void>(resolve => { started = resolve; });
  onParentInsert = started;
  const creating = Promise.resolve(create({ secrets: ['stripe'] }));
  try {
    await Promise.race([parentStarted, creating.then(async r => { throw new Error(`create ended before parent gate: ${r.status} ${await r.clone().text()}`); })]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(selectedTables.filter(t => t === 'org_secrets')).toHaveLength(2);
    expect(bindingInsertSizes).toEqual([]);
    expect(createCmd()).toBeUndefined();
  } finally { release(); parentInsertGate = null; onParentInsert = null; }
  const response = await creating;
  expect(response.status, await response.clone().text()).toBe(201);
  expect(bindingInsertSizes).toEqual([1]);
});


test('nonwaiting CREATE projects committed state beside audit, not transaction inputs', async () => {
  as(OWNER);
  beforeCommitTail = () => {
    const created = store.sandboxes.find(s => s.id !== 'sbx_A')!;
    created.state = 'running'; created.secretsLeasedEpoch = created.secretsEpoch;
    store.org_secrets[0].allow = ['after-commit.example.com'];
  };
  const r = await create({ secrets: ['stripe'] });
  expect(r.status).toBe(201);
  const view: any = (await jsonOf(r)).secrets;
  expect(view.state).toBe('armed');
  expect(view.secrets[0].hosts).toEqual(['after-commit.example.com']);
  expect(secretTailReads).toBe(GLOBAL_DB_IS_SEPARATE ? 0 : 2);
  expect(JSON.stringify(view)).not.toContain('pt_secret_');
});

test('failed secret tail projection rereads committed state without failing CREATE', async () => {
  as(OWNER); failSecretTail = true;
  const r = await create({ secrets: ['stripe'] });
  expect(r.status).toBe(201);
  expect((await jsonOf(r)).secrets.secrets).toHaveLength(1);
  expect(createCmd()).toBeDefined();
});


test('explicit wait query does not use the immediate postcommit secret projection', async () => {
  as(OWNER);
  const r = await req('POST', '/?wait_for_state=provisioning', { template: 'pt-base', secrets: ['stripe'] });
  expect(r.status).toBe(201);
  expect(secretTailReads).toBe(0);
  expect((await jsonOf(r)).secrets.secrets).toHaveLength(1);
});

test('speculative CREATE precheck uses secret authorization and never locks', async () => {
  const { readCreateSecretOpening } = await import('../sandboxCreateSecretOpening');
  for (const auth of [MEMBER, IN_BOX, { ...OWNER, scopes: ['sandboxes:write'] }]) {
    expect(await readCreateSecretOpening({ secrets: ['stripe'] }, auth as any)).toBeUndefined();
  }
  expect(await readCreateSecretOpening({ secrets: ['stripe'], envVars: { SSL_CERT_FILE: '/other' } }, OWNER as any)).toBeUndefined();
  expect(await readCreateSecretOpening({ secrets: [17] }, OWNER as any)).toBeUndefined();
  expect(selectedTables).toEqual([]);
  const got = await readCreateSecretOpening({ secrets: ['stripe'] }, OWNER as any);
  expect(got!.rows[0]!.secret.name).toBe('stripe');
  expect(selectedTables).toEqual(['org_secrets']);
});
