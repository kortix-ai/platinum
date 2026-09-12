// Tests for the key-rotation walker.
//
// The walker is the thing that makes PT_SECRETS_ACTIVE_KID rotation actually
// deployable: without it, "rotate" means "keep the old key loaded forever".
// So the properties under test are the ones an operator bets on:
//
//   - a rewrapped value opens to the SAME plaintext (a silent corruption here
//     is unrecoverable — the old ciphertext is gone)
//   - the AAD is rebuilt correctly, so routing still binds after the rewrap
//   - the fence never clobbers a concurrent write
//   - dryRun writes NOTHING (it is how you decide to drop a key)
//   - an unopenable row is counted and skipped, never zeroed
//
// DB is stubbed (same pattern as auth.hostscope.test.ts) so the where-clauses
// are inspectable and conflicts are injectable. The end-to-end path was
// exercised separately against real Postgres.
import { test, expect, mock, beforeEach } from 'bun:test';
import type { SecretCtx } from './crypto';

const K1 = '11'.repeat(32);
const K2 = '22'.repeat(32);

function useKeyring(active: string, keys: Record<string, string>) {
  for (const k of Object.keys(process.env)) {
    if (k === 'PT_SECRETS_ACTIVE_KID' || k.startsWith('PT_SECRETS_KEY_')) delete process.env[k];
  }
  process.env.PT_SECRETS_ACTIVE_KID = active;
  for (const [kid, hex] of Object.entries(keys)) process.env[`PT_SECRETS_KEY_${kid}`] = hex;
}

// ── DB stub ──────────────────────────────────────────────────────────────────
let selectRows: any[] = [];
let updates: Array<{ set: any; where: any; returned: any[] }> = [];
/** Force the fence to miss, simulating a concurrent write. */
let forceConflict = false;

const selectChain: any = {
  from() { return this; },
  innerJoin() { return this; },
  where() { return this; },
  groupBy() { return Promise.resolve(selectRows); },
  orderBy() { return this; },
  limit() { return Promise.resolve(selectRows); },
};

mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    update: () => ({
      set: (v: any) => ({
        where: (w: any) => ({
          returning: async () => {
            const returned = forceConflict ? [] : [{ gen: 1 }];
            updates.push({ set: v, where: w, returned });
            return returned;
          },
        }),
      }),
    }),
  },
  sql: {},
  url: '',
}));

const { rewrapBatch, rewrapAll, countStale } = await import('./rewrap');
const { sealSecret, openSecret, resetKeyringCache } = await import('./crypto');

const CTX = (over: Partial<SecretCtx> = {}): SecretCtx => ({
  purpose: 'org_secret.value',
  orgId: 'org_1',
  secretId: 'sec_1',
  gen: 1,
  allow: ['api.example.com'],
  headers: ['authorization'],
  onEcho: 'block',
  ...over,
} as SecretCtx);

/** Collect every string bound anywhere in a drizzle SQL predicate (it is cyclic). */
function boundStrings(node: any, seen = new Set(), out: string[] = []): string[] {
  if (node == null || typeof node !== 'object' || seen.has(node)) {
    if (typeof node === 'string') out.push(node);
    return out;
  }
  seen.add(node);
  for (const v of Object.values(node)) {
    if (typeof v === 'string') out.push(v);
    else boundStrings(v, seen, out);
  }
  return out;
}

/** A row shaped the way the walker's join returns it. */
function row(env: any, over: any = {}) {
  return {
    secretId: 'sec_1', gen: 1, valueEnc: env,
    orgId: 'org_1', allow: ['api.example.com'], headers: ['authorization'], onEcho: 'block',
    ...over,
  };
}

beforeEach(() => {
  selectRows = []; updates = []; forceConflict = false;
  resetKeyringCache();
});

// ── the property that matters most ───────────────────────────────────────────
test('rewrapped value opens to the same plaintext under the new kid', async () => {
  useKeyring('K1', { K1, K2 });
  resetKeyringCache();
  const old = sealSecret('hunter2-the-real-token', CTX());
  expect(old.kid).toBe('K1');

  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  selectRows = [row(old)];

  const r = await rewrapBatch();
  expect(r.rewrapped).toBe(1);
  expect(r.failed).toBe(0);
  expect(updates).toHaveLength(1);

  const next = updates[0].set.valueEnc;
  expect(next.kid).toBe('K2');
  expect(next.c).not.toBe(old.c);            // actually re-encrypted
  expect(openSecret(next, CTX())).toBe('hunter2-the-real-token');
});

test('the rewrapped envelope still binds its routing (AAD carried, not dropped)', async () => {
  useKeyring('K1', { K1, K2 });
  resetKeyringCache();
  const old = sealSecret('tok', CTX());

  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  selectRows = [row(old)];
  await rewrapBatch();
  const next = updates[0].set.valueEnc;

  // Same routing opens; a tampered allow-list must NOT.
  expect(openSecret(next, CTX())).toBe('tok');
  expect(() => openSecret(next, CTX({ allow: ['evil.example.com'] }))).toThrow();
  expect(() => openSecret(next, CTX({ headers: ['x-api-key'] }))).toThrow();
  expect(() => openSecret(next, CTX({ onEcho: 'redact' }))).toThrow();
  expect(() => openSecret(next, CTX({ orgId: 'org_2' }))).toThrow();
});

// ── skip / no-op behaviour ───────────────────────────────────────────────────
test('rows already on the active kid are skipped without an UPDATE', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [row(sealSecret('tok', CTX()))];

  const r = await rewrapBatch();
  expect(r.skipped).toBe(1);
  expect(r.rewrapped).toBe(0);
  expect(updates).toHaveLength(0);
});

test('erased rows are never rewrapped', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [row({ kid: 'ERASED', c: '', v: 2 })];

  const r = await rewrapBatch();
  expect(r.skipped).toBe(1);
  expect(updates).toHaveLength(0);
});

// ── dryRun must not write ────────────────────────────────────────────────────
test('dryRun reports the work but issues zero writes', async () => {
  useKeyring('K1', { K1, K2 });
  resetKeyringCache();
  const old = sealSecret('tok', CTX());
  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  selectRows = [row(old)];

  const r = await rewrapBatch({ dryRun: true });
  expect(r.rewrapped).toBe(1);
  expect(updates).toHaveLength(0);   // the whole point
});

// ── the fence ────────────────────────────────────────────────────────────────
test('a concurrent write is counted as a conflict, not clobbered', async () => {
  useKeyring('K1', { K1, K2 });
  resetKeyringCache();
  const old = sealSecret('tok', CTX());
  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  selectRows = [row(old)];
  forceConflict = true;             // UPDATE ... RETURNING matches 0 rows

  const r = await rewrapBatch();
  expect(r.conflicts).toBe(1);
  expect(r.rewrapped).toBe(0);
  expect(r.failed).toBe(0);         // a conflict is not a failure — re-run fixes it

  // The fence must be IN the predicate, not merely inferred from a 0-row result:
  // an UPDATE without the old-ciphertext compare would happily clobber.
  expect(boundStrings(updates[0].where)).toContain(old.c);
});

// ── unopenable rows ──────────────────────────────────────────────────────────
test('a row whose key is missing is counted, not written over', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  const old = sealSecret('tok', CTX());

  // Rotate to K2 and DROP K1 — the row can no longer be opened.
  useKeyring('K2', { K2 });
  resetKeyringCache();
  selectRows = [row(old)];

  const r = await rewrapBatch();
  expect(r.failed).toBe(1);
  expect(r.rewrapped).toBe(0);
  expect(r.failedSecretIds).toEqual(['sec_1']);
  expect(updates).toHaveLength(0);  // MUST NOT zero the row
});

test('one unopenable row does not stop the batch', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  const orphan = sealSecret('a', CTX({ secretId: 'sec_orphan' }));
  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  const ok = sealSecret('b', CTX({ secretId: 'sec_ok' }));

  // K1 present so `ok` (K2) is active-skip; make orphan stale+unopenable by
  // rotating to a kid whose predecessor key is gone.
  useKeyring('K2', { K2 });
  resetKeyringCache();
  selectRows = [
    row(orphan, { secretId: 'sec_orphan' }),
    row(ok, { secretId: 'sec_ok' }),
  ];

  const r = await rewrapBatch();
  expect(r.scanned).toBe(2);
  expect(r.failed).toBe(1);
  expect(r.skipped).toBe(1);        // sec_ok is already on K2
});

// ── cursor / resumption ──────────────────────────────────────────────────────
test('a short batch reports completion', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [row(sealSecret('tok', CTX()))];
  const r = await rewrapBatch({ batchSize: 10 });
  expect(r.cursor).toBeNull();
});

test('a full batch returns a cursor at the last row', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [
    row(sealSecret('a', CTX()), { secretId: 'sec_a', gen: 1 }),
    row(sealSecret('b', CTX()), { secretId: 'sec_b', gen: 7 }),
  ];
  const r = await rewrapBatch({ batchSize: 2 });
  expect(r.cursor).toEqual({ secretId: 'sec_b', gen: 7 });
});

test('rewrapAll stops on the short batch and reports complete', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [row(sealSecret('tok', CTX()))];
  const r = await rewrapAll({ batchSize: 10 });
  expect(r.complete).toBe(true);
  expect(r.batches).toBe(1);
  expect(r.scanned).toBe(1);
});

// ── countStale ───────────────────────────────────────────────────────────────
test('countStale counts non-active kids and ignores erased rows', async () => {
  useKeyring('K2', { K1, K2 });
  resetKeyringCache();
  selectRows = [
    { kid: 'K1', n: 3 },
    { kid: 'K2', n: 5 },
    { kid: 'ERASED', n: 9 },
  ];
  const s = await countStale();
  expect(s.activeKid).toBe('K2');
  expect(s.stale).toBe(3);                      // only K1
  expect(s.byKid).toEqual({ K1: 3, K2: 5, ERASED: 9 });
});

test('countStale is zero when everything is on the active kid', async () => {
  useKeyring('K1', { K1 });
  resetKeyringCache();
  selectRows = [{ kid: 'K1', n: 12 }];
  expect((await countStale()).stale).toBe(0);
});
