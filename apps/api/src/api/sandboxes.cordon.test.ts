// Clone and fork are new placements even though they are pinned to the source
// sandbox's host. The scheduler only applies the cordon gate when callers mark
// a reservation as newPlacement, so these route-level tests protect the wiring
// between the HTTP handlers and reserveCapacity().

import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let selectQueue: any[][] = [];
let reservations: Array<{ hostId: string; request: Record<string, unknown> }> = [];

const selectChain: any = {
  from() { return this; },
  innerJoin() { return this; },
  where() { return this; },
  orderBy() { return this; },
  offset() { return this; },
  limit() { return this; },
  for() { return Promise.resolve(selectQueue.shift() ?? []); },
  then(onFulfilled: any, onRejected: any) {
    return Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected);
  },
};

mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    insert: () => ({
      values: () => ({ onConflictDoNothing: async () => undefined }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    execute: async () => [],
    transaction: async (cb: any) => cb({
      select: () => selectChain,
      execute: async () => [],
    }),
  },
  sql: {},
  url: '',
}));

const actualScheduler = await import('../scheduler');
mock.module('../scheduler', () => ({
  ...actualScheduler,
  reserveCapacity: async (hostId: string, request: Record<string, unknown>) => {
    reservations.push({ hostId, request });
    // Model the real cordon rule: only explicitly new placements are refused.
    return request.newPlacement !== true;
  },
}));

const actualHelpers = await import('./_helpers');
mock.module('./_helpers', () => ({
  ...actualHelpers,
  waitForCommand: async () => ({ status: 'done', result: {} }),
}));

const actualPolicy = await import('../hostCommandPolicy');
mock.module('../hostCommandPolicy', () => ({
  ...actualPolicy,
  enqueueHostCommand: async () => 'cmd_snapshot',
}));

const actualBilling = await import('../billing');
mock.module('../billing', () => ({ ...actualBilling, emitCreate: async () => undefined }));

const actualFinalize = await import('../billingFinalize');
mock.module('../billingFinalize', () => ({
  ...actualFinalize,
  ensureWatermark: async () => undefined,
}));

const actualAudit = await import('../audit');
mock.module('../audit', () => ({ ...actualAudit, audit: async () => undefined }));

const { sandboxesRoute } = await import('./sandboxes');

const ORG = 'org_cordon_route';
const source = {
  id: 'sbx_source',
  orgId: ORG,
  templateId: 'tpl_source',
  hostId: 'host_cordoned',
  state: 'running',
  cpu: 2,
  ramMb: 4096,
  diskGb: 20,
  metadata: {},
  deletedAt: null,
};

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null });
  await next();
});
app.route('/', sandboxesRoute);

beforeEach(() => {
  selectQueue = [];
  reservations = [];
});

test('clone is marked as a new placement and refuses a cordoned host', async () => {
  // loadSbx, caller-supplied snapshot ownership, active attachment rows, then
  // the pre-0052 Local Volume compatibility projection.
  // The runtime capability gate (src/runtimeGate.ts) loads the sandbox before
  // the route does, to learn its runtime — /clone and /fork are gated because
  // forking a CELL would produce two celld nodes owning one cell. Same row, and
  // the loader caches it so the route's own read is free; this queue is
  // sequenced, so it needs the entry.
  selectQueue = [[source], [source], [{ id: 'snap_source' }], [], []];

  const response = await app.request('/sbx_source/clone', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshot_id: 'snap_source' }),
  });

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'capacity' });
  expect(reservations).toEqual([{
    hostId: 'host_cordoned',
    request: { cpu: 2, ramMb: 4096, diskGb: 20, newPlacement: true, requiredSharedVolumeFingerprint: null, requiredJuicefsVolumeFingerprint: null },
  }]);
});

test('fork is marked as a new placement and refuses a cordoned host', async () => {
  // loadSbx; the snapshot command and completion are stubbed above so the real
  // handler reaches its reservation without waiting 180 seconds.
  selectQueue = [
    [source], [], [], // unlocked source + current attachment truth
    [source], // locked source; transaction attachment truth uses execute()
    [source], // the SOURCE re-read after the snapshot wait — /fork waits up to
              // 180 s and must confirm the box it is about to clone FROM still
              // exists before it books capacity for the clone. See
              // sandboxes.delete-during-unarchive.int.test.ts. Without this
              // entry the queue runs dry, the re-read sees no row, and the
              // handler correctly 404s before it ever reaches the reservation
              // this test is about.
  ];

  const response = await app.request('/sbx_source/fork', { method: 'POST' });

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'capacity' });
  expect(reservations).toEqual([{
    hostId: 'host_cordoned',
    request: { cpu: 2, ramMb: 4096, diskGb: 20, newPlacement: true, requiredSharedVolumeFingerprint: null, requiredJuicefsVolumeFingerprint: null },
  }]);
});
