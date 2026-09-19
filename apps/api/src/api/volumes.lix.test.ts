/**
 * Route-level coverage for the EXPERIMENTAL Lix volume backend.
 *
 * The real `volumesRoute` is mounted in a Hono app. Only two things are
 * replaced: the database handle (these routes read one volume row) and the
 * organization grant predicate, so the gate can be flipped per test. The
 * lixvold daemon is a local `fetch` stub — nothing here needs a live daemon,
 * a live Lix server, S3, or Postgres.
 *
 * Run it on its own: `bun test src/api/volumes.lix.test.ts`.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const LIX_ENV = {
  PT_LIX_DAEMON_URL: 'http://127.0.0.1:18081',
  PT_LIX_DAEMON_TOKEN: 'sekrit-daemon-token',
  PT_LIX_SERVER_URL: 'http://127.0.0.1:3010',
  PT_LIX_S3_BUCKET: 'platinum-uvlix-eval',
  PT_LIX_S3_PREFIX: 'uvlix/dev',
};
Object.assign(process.env, LIX_ENV);

// ── seams ────────────────────────────────────────────────────────────────────

let grantEnabled = true;
let row: Record<string, any> | null = null;
const updated: Array<Record<string, any>> = [];

// Per-org caps come from the config cache, which is empty in a unit test (so
// every limit resolves to 0 and every create would be refused). Give the Lix
// admission a realistic budget; `lixVolumeCap` exists so the refusal itself can
// still be exercised.
let lixVolumeCap = { sharedVolumeMaxSizeGiB: 100, sharedVolumeMaxCount: 10 };
// Snapshot the real namespace BEFORE mocking: `mock.module` replaces the live
// module object, so reading through the imported namespace afterwards returns
// the mock — and a mock that delegates to itself recurses forever.
const realConfig = { ...(await import('../config')) };
mock.module('../config', () => ({
  ...realConfig,
  lixVolumesEnabled: () => grantEnabled,
  sharedVolumeLimits: (orgId: string) => ({ ...realConfig.sharedVolumeLimits(orgId), ...lixVolumeCap }),
}));

const realDbClient = { ...(await import('../db/client')) };
const audited: Array<Record<string, any>> = [];
const inserted: Array<Record<string, any>> = [];
const tx: any = {
  execute: async () => [{ count: 0 }],
  insert: () => ({ values: async (values: Record<string, any>) => { inserted.push(values); return []; } }),
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
};
const fakeDb: any = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
  update: () => ({ set: (values: Record<string, any>) => ({ where: async () => { updated.push(values); return []; } }) }),
  // The audit writer is the only other table these routes touch.
  insert: () => ({ values: async (values: Record<string, any>) => { audited.push(values); return []; } }),
  execute: async () => [{ count: 0 }],
  transaction: async (fn: (t: any) => Promise<unknown>) => await fn(tx),
};
mock.module('../db/client', () => ({ ...realDbClient, db: fakeDb }));

const { volumesRoute } = await import('./volumes');
const { publicVolume } = await import('./volumeApiModels');
const { COMPONENTS } = await import('../openapi/registry');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_1', role: 'user', userId: 'usr_1', apiKeyId: null });
  await next();
});
app.route('/v1/volumes', volumesRoute as any);

const lixRow = () => ({
  id: 'vol_01LIX', orgId: 'org_1', name: 'lix-eval', type: 'shared', driver: 'lix',
  state: 'available', hostId: null, mountPath: null, sizeGb: 4, inodeQuota: null,
  usageBytes: 1024, objectCount: 3, usageInodes: 0, usageDriftBytes: 0, usageDriftInodes: 0,
  usageReconciledAt: null, usageUpdatedAt: null, generation: 1, writeLocked: false,
  createdAt: new Date('2026-09-19T00:00:00Z'), deletedAt: null,
  deletionStartedAt: null, deletionCompletedAt: null, deletionError: null,
  storageConfigFingerprint: null, activeAttachmentCount: 0,
  lixRepoId: 'lix_1', lixBranchId: 'branch_main', lixHeadCommitId: 'commit_head',
  lixLastProvenCommitId: null, lixLastProvenAt: null, lixServerUrl: LIX_ENV.PT_LIX_SERVER_URL,
});

const realFetch = globalThis.fetch;
function stubDaemon(handler: (url: URL) => Response): void {
  globalThis.fetch = (async (input: any) => handler(new URL(typeof input === 'string' ? input : input.url))) as typeof fetch;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  globalThis.fetch = realFetch;
  grantEnabled = true;
  row = null;
  updated.length = 0;
  audited.length = 0;
  inserted.length = 0;
  lixVolumeCap = { sharedVolumeMaxSizeGiB: 100, sharedVolumeMaxCount: 10 };
});

// ── the barrier ──────────────────────────────────────────────────────────────

describe('POST /v1/volumes/:id/sync/barrier', () => {
  test('an unproven commit is 504 lix_durability_unproven, never a 200', async () => {
    row = lixRow();
    stubDaemon(() => json({
      proven: false, commitId: 'commit_head', method: 'remote_read_back', elapsedMs: 30000,
      code: 'lix_durability_unproven',
      reason: 'the commit was not observable on the server within the barrier timeout',
    }));
    const response = await app.request('/v1/volumes/vol_01LIX/sync/barrier', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commit_id: 'commit_head', timeout_ms: 30000 }),
    });
    expect(response.status).toBe(504);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_durability_unproven');
    expect(body.proven).toBe(false);
    expect(body.commit_id).toBe('commit_head');
    expect(body.reason).toContain('not observable on the server');
    // An unproven barrier must not stamp the durability columns.
    expect(updated).toHaveLength(0);
  });

  test('a daemon 504 is reported as unproven, not as a backend failure', async () => {
    row = lixRow();
    stubDaemon(() => json({ error: 'timeout', code: 'lix_durability_unproven' }, 504));
    const response = await app.request('/v1/volumes/vol_01LIX/sync/barrier', { method: 'POST' });
    expect(response.status).toBe(504);
    expect((await response.json() as any).code).toBe('lix_durability_unproven');
  });

  test('a real read-back proof is 200 and stamps the proven columns', async () => {
    row = lixRow();
    stubDaemon(() => json({ proven: true, commitId: 'commit_head', method: 'remote_read_back', elapsedMs: 412, verifiedFiles: 1 }));
    const response = await app.request('/v1/volumes/vol_01LIX/sync/barrier', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_id: 'commit_head' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ proven: true, commit_id: 'commit_head', method: 'remote_read_back' });
    expect(updated.some((values) => values.lixLastProvenCommitId === 'commit_head' && values.lixLastProvenAt instanceof Date)).toBe(true);
    expect(audited.some((event) => event.action === 'lix_volume.sync_barrier')).toBe(true);
  });

  test('a non-Lix volume gets 409 driver_unsupported, not a fabricated status', async () => {
    row = { ...lixRow(), driver: 'object_fuse' };
    const response = await app.request('/v1/volumes/vol_01LIX/sync/barrier', { method: 'POST' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'driver_unsupported', driver: 'object_fuse' });
  });
});

// ── the feature gate ─────────────────────────────────────────────────────────

describe('the Lix gate', () => {
  test('every Lix-native route 404s for an organization without the grant', async () => {
    row = lixRow();
    grantEnabled = false;
    for (const [method, path] of [
      ['GET', '/v1/volumes/vol_01LIX/sync'],
      ['POST', '/v1/volumes/vol_01LIX/sync/barrier'],
      ['GET', '/v1/volumes/vol_01LIX/history'],
      ['GET', '/v1/volumes/vol_01LIX/branches'],
      ['POST', '/v1/volumes/vol_01LIX/restore'],
    ] as const) {
      const response = await app.request(path, { method });
      expect(`${method} ${path} -> ${response.status}`).toBe(`${method} ${path} -> 404`);
    }
  });

  test('the external file API 404s for an ungranted organization too', async () => {
    row = lixRow();
    grantEnabled = false;
    const response = await app.request('/v1/volumes/vol_01LIX/files/stat?path=a.txt');
    expect(response.status).toBe(404);
    expect((await response.json() as any).error).toContain('Lix volumes are not enabled');
  });

  test('a granted organization reaches the backend', async () => {
    row = lixRow();
    stubDaemon(() => json({ mode: 'partial_replica', state: 'running', appliedCursor: 9, observedCursor: 9, localHeadCommitId: 'commit_head', unprovenCommits: 2 }));
    const response = await app.request('/v1/volumes/vol_01LIX/sync');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      mode: 'partial_replica', state: 'running',
      applied_cursor: 9, observed_cursor: 9, unproven_commits: 2,
      local_head_commit_id: 'commit_head', last_proven_remote_commit_id: null,
    });
  });
});

// ── unsupported operations surface as 409, never as a silent success ─────────

describe('lix_unsupported_operation reaches the client', () => {
  test('presign is refused with the verbatim limitation', async () => {
    row = lixRow();
    stubDaemon(() => json({ error: 'the daemon must never be asked to presign' }, 500));
    const response = await app.request('/v1/volumes/vol_01LIX/files/presign', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'a.txt', operation: 'download', expires_in: 900 }),
    });
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_unsupported_operation');
    expect(body.operation).toBe('presign');
    expect(body.reason).toContain('pre-signable');
    expect(body.url).toBeUndefined();
  });

  test('resize is refused rather than silently updating the declared size', async () => {
    row = lixRow();
    const response = await app.request('/v1/volumes/vol_01LIX/resize', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ size_gb: 16 }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'lix_unsupported_operation', operation: 'resize' });
    expect(updated).toHaveLength(0);
  });

  test('snapshot deletion is refused: a Lix checkpoint is an immutable commit', async () => {
    row = lixRow();
    const response = await app.request('/v1/volumes/vol_01LIX/snapshots/vsnap_01ABC', { method: 'DELETE' });
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_unsupported_operation');
    expect(body.reason).toContain('append-only');
  });

  test('attach is refused rather than minting an attachment nothing will honour', async () => {
    row = lixRow();
    const response = await app.request('/v1/volumes/vol_01LIX/attach', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sandbox_id: 'sbx_1' }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'lix_unsupported_operation', operation: 'attach' });
  });
});

// ── projections and driver resolution ────────────────────────────────────────

describe('a Lix volume is projected through the unchanged Volume contract', () => {
  test('GET /v1/volumes/:id returns the standard shape with driver=lix', async () => {
    row = lixRow();
    const response = await app.request('/v1/volumes/vol_01LIX');
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, any>;
    expect(body.driver).toBe('lix');
    expect(body).toMatchObject({ id: 'vol_01LIX', name: 'lix-eval', type: 'shared', size_gb: 4, state: 'available' });
    // No Lix-internal column may leak into the public projection.
    for (const leaked of ['lix_repo_id', 'lixRepoId', 'lix_server_url', 'lix_head_commit_id']) {
      expect(body[leaked]).toBeUndefined();
    }
  });

  test('the projection satisfies the registered Volume schema', () => {
    const schema = COMPONENTS.Volume as any;
    const body = publicVolume(lixRow()) as Record<string, unknown>;
    for (const required of schema.required as string[]) expect(body[required]).toBeDefined();
    // Every emitted key is a declared property of the schema clients generate from.
    for (const key of Object.keys(body)) expect(Object.keys(schema.properties)).toContain(key);
    expect((schema.properties.driver.enum as string[])).toContain('lix');
  });

  test("a legacy driver-less shared row never resolves to 'lix'", async () => {
    row = { ...lixRow(), driver: null };
    const response = await app.request('/v1/volumes/vol_01LIX/sync');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'driver_unsupported', driver: 'object_fuse' });
    expect(publicVolume({ ...lixRow(), driver: null }).driver).toBe('object_fuse');
  });
});

// ── create: the daemon's collection path ─────────────────────────────────────
// Regression: the CP posted repo-create to the VOLUME path. lixvold resolves
// the volume first there and answers 404, which reached the client as a 500
// `internal` and left the row in state='failed'.

describe('POST /v1/volumes with driver=lix', () => {
  test('creates the repository on the collection path and returns 201', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      calls.push(`${init.method ?? 'GET'} ${url.pathname}`);
      return url.pathname.endsWith('/volumes')
        ? json({ volumeId: 'vol_new', repoPath: '/var/lix/vol_new', lixId: 'lix_7' })
        : json({ usageBytes: 0, objectCount: 0, inodeCount: 0, branchId: 'branch_main', headCommitId: 'commit_0' });
    }) as typeof fetch;

    const response = await app.request('/v1/volumes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'lix-eval', type: 'shared', driver: 'lix', size_gb: 4 }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ name: 'lix-eval', type: 'shared', driver: 'lix', size_gb: 4, state: 'available' });
    // The create must land on the COLLECTION path.
    expect(calls[0]).toMatch(/^POST \/lixvol\/v1\/orgs\/org_1\/volumes$/);
    expect(inserted.some((values) => values.driver === 'lix' && values.state === 'pending')).toBe(true);
    expect(updated.some((values) => values.state === 'available' && values.lixRepoId === 'lix_7')).toBe(true);
  });

  test('a daemon 404 is a diagnosable 502, never an anonymous 500', async () => {
    stubDaemon(() => json({ error: 'volume not found', code: 'lix_not_found' }, 404));
    const response = await app.request('/v1/volumes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'lix-eval', type: 'shared', driver: 'lix', size_gb: 4 }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'lix_daemon_error', daemon_status: 404 });
    expect(updated.some((values) => values.state === 'failed')).toBe(true);
  });

  test('an unreachable daemon is 503 lix_daemon_unreachable', async () => {
    globalThis.fetch = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
    const response = await app.request('/v1/volumes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'lix-eval', type: 'shared', driver: 'lix', size_gb: 4 }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'lix_daemon_unreachable' });
  });
});

// ── terminal write failures reach the client as terminal ─────────────────────

describe('a write the partial replica will never accept again', () => {
  test('is 409 with retryable:false, not a retry-inviting 5xx', async () => {
    row = lixRow();
    stubDaemon(() => json({
      error: 'retained logical read interests exceed configured count or byte budget',
      code: 'LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN', cause: 'LIX_PARTIAL_READ_INTEREST_LIMIT',
    }, 500));
    const response = await app.request('/v1/volumes/vol_01LIX/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_id: 'commit_x' }),
    });
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_partial_replica_write_limit');
    expect(body.retryable).toBe(false);
  });
});

// ── availability ─────────────────────────────────────────────────────────────

describe('GET /v1/volumes/availability', () => {
  test('carries a lix key so the experimental card can be gated on it', async () => {
    stubDaemon(() => json({ ok: true, service: 'lixvold', remoteConfigured: true }));
    const response = await app.request('/v1/volumes/availability');
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.lix).toEqual({ enabled: true, available: true });
    // The pre-existing keys are untouched.
    expect(Object.keys(body).sort()).toEqual(['juicefs', 'lix', 'local', 'shared']);
  });

  test('an unreachable daemon reports available:false with a reason, not a 5xx', async () => {
    globalThis.fetch = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
    const response = await app.request('/v1/volumes/availability');
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.lix.enabled).toBe(true);
    expect(body.lix.available).toBe(false);
    expect(body.lix.reason).toContain('health probe');
  });

  test('an ungranted organization reports enabled:false with a reason', async () => {
    grantEnabled = false;
    const body = await (await app.request('/v1/volumes/availability')).json() as any;
    expect(body.lix).toEqual({ enabled: false, available: false, reason: 'the organization has no Lix volume grant' });
  });

  test('the response satisfies the registered VolumeAvailability schema', async () => {
    stubDaemon(() => json({ ok: true, remoteConfigured: true }));
    const body = await (await app.request('/v1/volumes/availability')).json() as Record<string, any>;
    const schema = COMPONENTS.VolumeAvailability as any;
    for (const key of Object.keys(body)) expect(Object.keys(schema.properties)).toContain(key);
    for (const key of schema.required as string[]) expect(body[key]).toBeDefined();
    for (const key of Object.keys(body.lix)) expect(Object.keys(schema.properties.lix.properties)).toContain(key);
  });
});

describe('Lix admission uses its own budget', () => {
  test('an oversized Lix volume is refused with lix_volume_limit, not a shared-volume code', async () => {
    lixVolumeCap = { sharedVolumeMaxSizeGiB: 2, sharedVolumeMaxCount: 10 };
    const response = await app.request('/v1/volumes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'too-big', type: 'shared', driver: 'lix', size_gb: 64 }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'lix_volume_limit' });
    // Refused before anything was written or any daemon call was made.
    expect(inserted).toHaveLength(0);
  });
});
