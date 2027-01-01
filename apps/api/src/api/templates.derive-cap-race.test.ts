// /derive's per-org cap (200 ready derived templates) was counted outside any
// transaction, so parallel derives all read the same count under the cap and
// all inserted. The count and the insert now run under the org's
// 'template-build:<org>' advisory lock. The stub below models that lock and a
// read that takes time, the window the race lived in.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

// Strings and bound values of a drizzle SQL object, recursively.
function words(q: any, out: string[] = []): string[] {
  if (q == null) return out;
  if (typeof q === 'string') { out.push(q); return out; }
  if (Array.isArray(q?.queryChunks)) for (const ch of q.queryChunks) words(ch, out);
  else if (Array.isArray(q?.value)) out.push(...q.value.filter((v: unknown) => typeof v === 'string'));
  else if (q?.constructor?.name === 'Param' && typeof q.value === 'string') out.push(q.value);
  return out;
}

let derived = 199;
const locks = new Map<string, Promise<void>>();
const lockKeys: string[] = [];
const PARENT = { id: 'tpl_parent', orgId: 'org_a', name: 'base', state: 'ready', region: 'fr-par', version: '1.0.0',
  kernelPath: '/k', rootfsPath: '/var/platinum/data/templates/org_a__base/rootfs.ext4', hostId: null,
  defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2, captureCondition: null };

mock.module('../db/client', () => {
  const chain = (rows: () => unknown[]) => {
    let where: string[] = [];
    const b: any = {
      from() { return b; }, orderBy() { return b; }, limit() { return b; },
      where(cond: unknown) { where = words(cond); return b; },
      then(res: any, rej: any) { return Promise.resolve(where.includes('tpl_parent') ? [PARENT] : rows()).then(res, rej); },
    };
    return b;
  };
  const execute = (held: Array<() => void>) => async (q: unknown) => {
    const text = words(q).join(' ');
    if (text.includes('pg_advisory_xact_lock')) {
      const key = words(q).find((w) => w.startsWith('template-build:'))!;
      lockKeys.push(key);
      const prev = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => { release = r; });
      locks.set(key, prev.then(() => mine));
      await prev;
      held.push(release);
      return [];
    }
    if (text.includes('derived_from') && text.includes('count(')) {
      const n = derived;
      await Bun.sleep(5);   // the read takes a moment; others run meanwhile
      return [{ count: n }];
    }
    return [];
  };
  const insert = () => ({ values: async (v: any) => { if (v?.buildSpec?.derived_from) derived++; } });
  const db: any = {
    execute: execute([]),
    select: () => chain(() => []),
    insert,
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => {
      const held: Array<() => void> = [];
      const tx = { execute: execute(held), select: () => chain(() => []), insert };
      try { return await fn(tx); } finally { for (const r of held) r(); }
    },
  };
  return { db, sql: {}, url: '' };
});
const realGate = await import('../billingGate');
mock.module('../billingGate', () => ({ ...realGate, creditGateBlockReason: async () => null }));

const { templatesRoute } = await import('./templates');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_a', apiKeyId: 'key_a' }); await next(); });
app.route('/', templatesRoute);
const derive = (name: string) => app.request('/tpl_parent/derive', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
});

test('parallel derives at 199 of 200: exactly one is inserted, the rest are refused', async () => {
  const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => derive(`seed-${i}`)));
  const statuses = rs.map((r) => r.status).sort();
  expect(statuses).toEqual([201, 429, 429, 429, 429]);
  for (const r of rs.filter((r) => r.status === 429)) {
    expect(((await r.json()) as any).code).toBe('derived_template_quota_exceeded');
  }
  expect(derived).toBe(200);
  expect(lockKeys.length).toBe(5);
  expect(new Set(lockKeys)).toEqual(new Set(['template-build:org_a']));
});

test('under the cap, derives still go through one after another', async () => {
  derived = 10;
  const rs = await Promise.all(Array.from({ length: 4 }, (_, i) => derive(`more-${i}`)));
  expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201]);
  expect(derived).toBe(14);
});
