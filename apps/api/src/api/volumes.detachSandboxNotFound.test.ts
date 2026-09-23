// POST /v1/volumes/:id/detach answered 400 `bad_request` for a sandbox id that
// is perfectly well formed and simply names nothing. Every neighbouring route
// answers 404 for a resource that does not exist — attach returns 404 `sandbox
// not found` for this very field, and detach itself returns 404 for a volume id
// that resolves to nothing one line earlier. 400 told the caller their request
// was malformed when it was not, and pointed them at fixing a body that was
// already correct.
//
// The boundary these tests pin: a well-formed id that resolves to nothing is a
// 404; malformed input keeps its 400; and a sandbox that DOES exist is not
// turned away by the new check.
//
// No database: the two selects the handler makes before it answers are served
// from a queue, in order.
// Run: `bun test src/api/volumes.detachSandboxNotFound.test.ts`
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

/** Rows the next `.limit(1)` resolves to, oldest first. */
let rows: any[][] = [];
/** Every table a select touched, so a skipped lookup is visible. */
let touched: string[] = [];

mock.module('../db/client', () => {
  const builder = (): any => {
    const b: any = {};
    for (const method of ['where', 'orderBy', 'groupBy', 'innerJoin', 'leftJoin', 'for']) b[method] = () => b;
    b.from = (table: any) => { touched.push(String(table?.[Symbol.for('drizzle:Name')] ?? 'unknown')); return b; };
    b.limit = async () => rows.shift() ?? [];
    return b;
  };
  return {
    db: {
      select: () => builder(),
      execute: async () => [],
      // Reaching admission is the proof a request was NOT refused early.
      transaction: async () => { throw new Error('REACHED_ADMISSION'); },
    },
    sql: (s: any) => s,
    url: '',
  };
});

const { volumesRoute } = await import('./volumes');

const ORG = 'org_detach_test';
const VOLUME = 'vol_01DETACHTEST';

const app = new Hono()
  .use('*', async (c: any, next: any) => { c.set('auth', { orgId: ORG, apiKeyId: null, role: 'user' }); await next(); })
  .route('/v1/volumes', volumesRoute as any)
  // The same ZodError mapping server.ts installs, so a malformed body is the
  // 400 a real caller sees rather than an unhandled throw.
  .onError((err: any, c: any) => {
    if (err?.message === 'REACHED_ADMISSION') return c.json({ reached: true }, 599);
    if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request' }, 400);
    throw err;
  });

const juicefsVolume = {
  id: VOLUME, orgId: ORG, name: 'shared-data', type: 'shared', driver: 'juicefs',
  state: 'available', sizeGb: 1, inodeQuota: 1_000, generation: 1, deletedAt: null,
  writeLocked: false, snapshottingAt: null, storageConfigFingerprint: 'fp', hostId: 'host_1',
  attachedTo: null, mountPath: null,
};

// Every JuiceFS lifecycle call carries one; it is not what is under test here.
const detach = (body: unknown) => app.request(`/v1/volumes/${VOLUME}/detach`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'idempotency-key': 'detach-test-1' },
  body: JSON.stringify(body),
});

beforeEach(() => { rows = []; touched = []; });

describe('a sandbox id that names nothing is a 404', () => {
  test('a well-formed but non-existent sandbox is not found, not a bad request', async () => {
    rows = [[juicefsVolume], []];
    const res = await detach({ sandbox_id: 'sbx_01KZBSDBA3ZVTA32Y5764M5VE7', mount_path: '/mnt/data' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'sandbox not found', sandbox_id: 'sbx_01KZBSDBA3ZVTA32Y5764M5VE7' });
  });

  test('it answers the same 404 attach answers for the same input', async () => {
    // attach: `if (!sbx || sbx.deletedAt) return c.json({ error: 'sandbox not
    // found' }, 404)`. Detach now agrees, so a client can handle one shape.
    rows = [[juicefsVolume], []];
    const body = await (await detach({ sandbox_id: 'sbx_ghost', mount_path: '/mnt/data' })).json() as any;
    expect(body.error).toBe('sandbox not found');
  });

  test('a volume that does not exist still wins, as it always did', async () => {
    rows = [[]];
    const res = await detach({ sandbox_id: 'sbx_ghost', mount_path: '/mnt/data' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'volume not found' });
    expect(touched).not.toContain('sandboxes');
  });
});

describe('malformed input keeps its 400', () => {
  test('an empty sandbox_id is a bad request, and is never looked up', async () => {
    rows = [[juicefsVolume]];
    const res = await detach({ sandbox_id: '', mount_path: '/mnt/data' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'bad_request' });
    // A value that cannot name a sandbox must not reach the sandbox table.
    expect(touched).not.toContain('sandboxes');
  });

  test('a non-string sandbox_id is a bad request', async () => {
    rows = [[juicefsVolume]];
    const res = await detach({ sandbox_id: 42, mount_path: '/mnt/data' });
    expect(res.status).toBe(400);
    expect(touched).not.toContain('sandboxes');
  });

  test('a missing mount_path is still a bad request', async () => {
    // The 404 resolves the resource the caller named; it does not excuse the
    // rest of the body, and nothing about this validation is relaxed.
    rows = [[juicefsVolume], [{ id: 'sbx_live' }]];
    const res = await detach({ sandbox_id: 'sbx_live' });
    expect(res.status).toBe(400);
  });

  test('an absent body is still a bad request', async () => {
    rows = [[juicefsVolume]];
    const res = await app.request(`/v1/volumes/${VOLUME}/detach`, { method: 'POST', headers: { 'idempotency-key': 'detach-test-1' } });
    expect(res.status).toBe(400);
  });
});

describe('a sandbox that exists is not turned away', () => {
  test('a live sandbox reaches admission instead of a 404', async () => {
    rows = [[juicefsVolume], [{ id: 'sbx_live' }]];
    const res = await detach({ sandbox_id: 'sbx_live', mount_path: '/mnt/data' });
    expect(res.status).toBe(599);
    expect(touched).toContain('sandboxes');
  });
});
