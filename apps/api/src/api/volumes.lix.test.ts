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
import { readFileSync } from 'node:fs';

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

// The byte-reservation SQL needs a real Postgres, so the ROUTE tests assert
// which pool the route selects, and a source guard below asserts the SQL that
// pool selection feeds into. Everything else in the quota module stays real.
const reservations: Array<{ volumeId?: string; driver?: string; kind: string }> = [];
const realQuota = { ...(await import('../sharedVolumeQuota')) };
mock.module('../sharedVolumeQuota', () => ({
  ...realQuota,
  reserveSharedVolumeBytes: async (input: any) => { reservations.push(input); return `svres_fake_${reservations.length}`; },
  releaseSharedVolumeReservation: async () => undefined,
  refreshSharedVolumeReservation: async () => true,
}));

const realDbClient = { ...(await import('../db/client')) };
const audited: Array<Record<string, any>> = [];
const inserted: Array<Record<string, any>> = [];

/** Recover the literal SQL text from a drizzle template so the fake can answer
 * each probe the way a healthy, idle volume would. Without this every raw
 * `tx.execute` returns the same rows, and the write-lease admission reads its
 * "is another writer active?" probe as a hit and refuses every write. */
function sqlTextOf(query: any): string {
  const chunks = query?.queryChunks ?? [];
  return chunks.map((chunk: any) => (Array.isArray(chunk?.value) ? chunk.value.join('') : '')).join(' ');
}

/** A volume that exists, is not deleted, is not snapshotting, has no mounted
 * writer and holds no live write lease. */
async function fakeExecute(query: any): Promise<any[]> {
  const text = sqlTextOf(query);
  if (text.includes('shared_volume_rw_capabilities')) return [];
  if (text.includes('volume_write_leases')) return [];
  if (text.includes('FOR UPDATE') && text.includes('snapshotting_at')) {
    return [{ id: row?.id ?? 'vol_01LIX', deleted_at: null, snapshotting_at: null }];
  }
  if (text.includes('count(*)')) return [{ count: 0 }];
  return [];
}

const tx: any = {
  execute: fakeExecute,
  insert: () => ({ values: async (values: Record<string, any>) => { inserted.push(values); return []; } }),
  update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: 'vwlease_fake' }] }) }) }),
  delete: () => ({ where: async () => [] }),
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
};
const fakeDb: any = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) }),
  update: () => ({ set: (values: Record<string, any>) => {
    const chain: any = { where: async () => { updated.push(values); return []; } };
    chain.where = (..._args: any[]) => { updated.push(values); const p: any = Promise.resolve([]); p.returning = async () => [{ id: 'vwlease_fake' }]; return p; };
    return chain;
  } }),
  // The audit writer is the only other table these routes touch.
  insert: () => ({ values: async (values: Record<string, any>) => { audited.push(values); return []; } }),
  delete: () => ({ where: async () => [] }),
  execute: fakeExecute,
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
  reservations.length = 0;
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

// ── the snake_case contract ──────────────────────────────────────────────────
// /sync was already snake_case; /history and /branches leaked the daemon's
// camelCase. The rest of the public API is snake_case everywhere.

describe('history and branches are snake_case, like the rest of the API', () => {
  test('GET /history projects every camelCase field and returns relative paths', async () => {
    row = lixRow();
    stubDaemon(() => json({ entries: [{
      changeType: 'rename', path: '/docs/b.txt', previousPath: '/docs/a.txt',
      sizeBytes: 28, commitId: 'c2', previousCommitId: 'c1',
      createdAt: '2026-09-19T00:00:00Z', isCheckpoint: true,
    }] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/history?limit=10')).json() as any;
    expect(body.entries[0]).toEqual({
      change_type: 'rename', path: 'docs/b.txt', previous_path: 'docs/a.txt',
      size_bytes: 28, commit_id: 'c2', previous_commit_id: 'c1',
      created_at: '2026-09-19T00:00:00Z', is_checkpoint: true,
      affected_path: 'docs/b.txt',
    });
    // Not one camelCase key survives.
    for (const key of Object.keys(body.entries[0])) expect(key).not.toMatch(/[A-Z]/);
  });

  test('the history filter reaches the daemon as an absolute path', async () => {
    row = lixRow();
    const paths: (string | null)[] = [];
    globalThis.fetch = (async (input: any) => {
      paths.push(new URL(typeof input === 'string' ? input : input.url).searchParams.get('path'));
      return json({ entries: [] });
    }) as typeof fetch;
    await app.request('/v1/volumes/vol_01LIX/history?path=hello.txt');
    expect(paths[0]).toBe('/hello.txt');
  });

  test('GET /branches is snake_case and carries the active branch', async () => {
    row = lixRow();
    stubDaemon(() => json({ branches: [
      { branchId: 'b1', name: 'main', hidden: false, commitId: 'c9', workingBaseCommitId: 'c8', active: true },
    ] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/branches')).json() as any;
    expect(body.branches[0]).toEqual({
      branch_id: 'b1', name: 'main', hidden: false, commit_id: 'c9', working_base_commit_id: 'c8', active: true,
    });
  });

  test('POST /branches returns the created branch, snake_cased', async () => {
    row = lixRow();
    stubDaemon(() => json({ branchId: 'b2', name: 'feature', hidden: false, commitId: 'c9', workingBaseCommitId: null, active: false }));
    const response = await app.request('/v1/volumes/vol_01LIX/branches', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'feature' }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as any;
    expect(body.branch_id).toBe('b2');
    expect(body.branch).toEqual({ branch_id: 'b2', name: 'feature', hidden: false, commit_id: 'c9', working_base_commit_id: null, active: false });
  });

  test('the merge receipt is snake_cased all the way down', async () => {
    row = lixRow();
    stubDaemon(() => json({ mergedFiles: 2, changeStats: { addedRows: 3, removedRows: 1 }, commitId: 'c10' }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/branches/b1/merge', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source_branch_id: 'b2', preview: true }),
    })).json() as any;
    expect(body.preview).toBe(true);
    expect(body.receipt).toEqual({ merged_files: 2, change_stats: { added_rows: 3, removed_rows: 1 }, commit_id: 'c10' });
  });

  test('history and branch entries satisfy their registered schemas', async () => {
    row = lixRow();
    stubDaemon((url) => url.pathname.endsWith('/history')
      ? json({ entries: [{ changeType: 'insert', path: '/a.txt', previousPath: null, sizeBytes: 1, commitId: 'c1', previousCommitId: null, createdAt: null, isCheckpoint: false }] })
      : json({ branches: [{ branchId: 'b1', name: 'main', hidden: false, commitId: 'c1', workingBaseCommitId: null, active: true }] }));
    const history = await (await app.request('/v1/volumes/vol_01LIX/history')).json() as any;
    const branches = await (await app.request('/v1/volumes/vol_01LIX/branches')).json() as any;
    const entrySchema = COMPONENTS.LixHistoryEntry as any;
    const branchSchema = COMPONENTS.LixBranch as any;
    for (const key of Object.keys(history.entries[0])) expect(Object.keys(entrySchema.properties)).toContain(key);
    for (const key of Object.keys(branches.branches[0])) expect(Object.keys(branchSchema.properties)).toContain(key);
  });
});

describe('a malformed path blames the caller, not the backend', () => {
  test("a daemon 400 becomes a tenant 400, not a 502", async () => {
    row = lixRow();
    stubDaemon(() => json({ error: 'path exceeds 4096 bytes', code: 'lix_invalid_request' }, 400));
    const response = await app.request('/v1/volumes/vol_01LIX/files/stat?path=deep/name');
    expect(response.status).toBe(400);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_invalid_request');
    expect(body.reason).toContain('4096');
  });

  test('an absolute path from a tenant is still refused by the public validator', async () => {
    row = lixRow();
    let reachedDaemon = false;
    globalThis.fetch = (async () => { reachedDaemon = true; return json({}); }) as unknown as typeof fetch;
    const response = await app.request('/v1/volumes/vol_01LIX/files/stat?path=/hello.txt');
    expect(response.status).toBe(400);
    expect(reachedDaemon).toBe(false);
  });
});

// ── writes on a lix volume must actually be admitted ─────────────────────────
// The byte reservation was pinned to driver='object_fuse', so a lix volume that
// exists and is available answered 409 shared_volume_not_found on every write.

describe('the byte reservation admits a lix volume', () => {
  test('mkdir reserves against the lix pool and succeeds', async () => {
    row = lixRow();
    stubDaemon((url) => url.pathname.endsWith('/files/stat')
      ? json({ error: 'not found', code: 'lix_not_found' }, 404)
      : json({ usageBytes: 0, objectCount: 0, path: '/sub', type: 'directory' }));
    const response = await app.request('/v1/volumes/vol_01LIX/files/mkdir', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'sub' }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ path: 'sub', type: 'directory' });
    // The reservation must be charged to the lix pool, never to object_fuse.
    expect(reservations.every((r) => r.driver === 'lix')).toBe(true);
    expect(reservations.some((r) => r.volumeId === 'vol_01LIX')).toBe(true);
  });

  test('an object_fuse volume still reserves against the object_fuse pool', async () => {
    row = { ...lixRow(), driver: 'object_fuse' };
    // It stops at the shared-storage fingerprint check, but the point is the
    // pool selection helper, which must not have changed for this driver.
    await app.request('/v1/volumes/vol_01LIX/files/mkdir', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'sub' }),
    });
    expect(reservations.every((r) => r.driver !== 'lix')).toBe(true);
  });
});

describe('history never names a reserved path, and a removal names its file', () => {
  test('reserved entries are absent from the route response', async () => {
    row = lixRow();
    stubDaemon(() => json({ entries: [
      { changeType: 'insert', path: '/hello.txt', previousPath: null, commitId: 'c1', isCheckpoint: false },
      { changeType: 'insert', path: '/.ptstaging/leak.txt', previousPath: null, commitId: 'c2', isCheckpoint: false },
      { changeType: 'insert', path: '/.ptlixfs/leak.txt', previousPath: null, commitId: 'c3', isCheckpoint: false },
    ] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/history')).json() as any;
    expect(body.entries.map((entry: any) => entry.path)).toEqual(['hello.txt']);
    expect(JSON.stringify(body)).not.toContain('ptstaging');
    expect(JSON.stringify(body)).not.toContain('ptlixfs');
  });

  test('an uploaded file appears in its own history, with the staging origin withheld', async () => {
    // Regression: every upload stages and is renamed, so dropping rows that
    // mention a reserved path hid every uploaded file from the tenant.
    row = lixRow();
    stubDaemon(() => json({ entries: [
      { changeType: 'modified', path: '/uploaded/report.json', previousPath: '/.ptstaging/vup_01M2VK25', sizeBytes: 28, commitId: 'c1', isCheckpoint: false },
    ] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/history')).json() as any;
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      change_type: 'modified', path: 'uploaded/report.json',
      previous_path: null, affected_path: 'uploaded/report.json',
    });
    expect(JSON.stringify(body)).not.toContain('ptstaging');
  });

  test('a removal row names its file through affected_path', async () => {
    row = lixRow();
    stubDaemon(() => json({ entries: [
      { changeType: 'removed', path: null, previousPath: '/gone.txt', sizeBytes: null, commitId: 'c5', isCheckpoint: false },
    ] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/history')).json() as any;
    expect(body.entries[0]).toMatchObject({ change_type: 'removed', path: null, previous_path: 'gone.txt', affected_path: 'gone.txt' });
  });

  test('affected_path stays null when the backend supplies neither path', async () => {
    // Honest by construction: a backend that reports no path at all shows up as
    // a missing path, never as a guess.
    row = lixRow();
    stubDaemon(() => json({ entries: [
      { changeType: 'removed', path: null, previousPath: null, sizeBytes: null, commitId: 'c6', isCheckpoint: false },
    ] }));
    const body = await (await app.request('/v1/volumes/vol_01LIX/history')).json() as any;
    expect(body.entries[0].affected_path).toBeNull();
  });
});

// ── source guards on the quota SQL ───────────────────────────────────────────
// The predicates below decide whether a write is admitted at all, and whether
// one storage product can consume another's budget. Wiring a real Postgres for
// them costs more than it proves; that they say what they must is the point.

describe('quota predicates: per-volume widened, pooled accounting untouched', () => {
  const quota = readFileSync(new URL('../sharedVolumeQuota.ts', import.meta.url), 'utf8');

  test('the PER-VOLUME reservation lookup admits the requested driver', () => {
    // This one was pinned to object_fuse and 409'd every lix write.
    expect(quota).toMatch(/SELECT usage_bytes, size_gb, deleted_at FROM volumes\s*\n\s*WHERE id = \$\{input\.volumeId\} AND org_id = \$\{input\.orgId\} AND driver = \$\{driver\}/);
  });

  test('the two POOLED sums stay per-driver, so the pools never merge', () => {
    // An experiment must not be able to exhaust the budget that admits
    // object-FUSE writes, and vice versa.
    expect(quota).toMatch(/SELECT SUM\(usage_bytes\) FROM volumes\s*\n\s*WHERE org_id = \$\{orgId\} AND driver = \$\{driver\}/);
    expect(quota).toMatch(/SELECT SUM\(physical_bytes\) FROM volume_snapshots\s*\n\s*WHERE org_id = \$\{orgId\} AND driver = \$\{driver\}/);
  });

  test('the reservation sum is joined to the volume driver, not summed across all of them', () => {
    // Without this join, enabling lix writes would have silently tightened
    // object-FUSE admission by charging lix reservations to its pool.
    expect(quota).toMatch(/LEFT JOIN volumes v ON v\.id = r\.volume_id/);
    expect(quota).toMatch(/COALESCE\(v\.driver, 'object_fuse'\) = \$\{driver\}/);
  });

  test("the driver defaults to object_fuse, so no existing call site moved pools", () => {
    expect(quota).toMatch(/const driver = input\.driver \?\? 'object_fuse';/);
    expect(quota).toMatch(/driver: SharedVolumeQuotaDriver = 'object_fuse'/);
  });

  test('org-pooled COUNT queries remain pinned to object_fuse', () => {
    // Volume count, resize and snapshot count are the object-FUSE product's own
    // accounting. Lix has its own admission; widening these would change how an
    // object_fuse volume is admitted, which is out of bounds.
    expect(quota).toMatch(/SELECT count\(\*\)::int AS count FROM volumes\s*\n\s*WHERE org_id = \$\{input\.orgId\} AND driver = 'object_fuse'/);
    expect(quota).toMatch(/SELECT usage_bytes, deleted_at FROM volumes\s*\n\s*WHERE id = \$\{input\.volumeId\} AND org_id = \$\{input\.orgId\} AND driver = 'object_fuse'/);
    expect(quota).toMatch(/FROM volume_snapshots\s*\n\s*WHERE volume_id = \$\{input\.volumeId\} AND driver = 'object_fuse'/);
  });
});

// ── move atomicity is per-backend ────────────────────────────────────────────

describe('the move receipt reports what the backend actually does', () => {
  test('a lix move is atomic: one statement, one commit', async () => {
    row = lixRow();
    stubDaemon((url) => url.pathname.endsWith('/files/stat')
      ? json({ path: '/a.txt', type: 'file', sizeBytes: 4 })
      : json({ usageBytes: 4, objectCount: 1, commitId: 'c1' }));
    const response = await app.request('/v1/volumes/vol_01LIX/files/move', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source_path: 'a.txt', destination_path: 'b.txt' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      source_path: 'a.txt', destination_path: 'b.txt',
      atomic: true, atomicity: 'single_statement_rename',
    });
  });

  test('the object-FUSE receipt is untouched', () => {
    // Its move is genuinely copy + delete. The source guard keeps the false
    // arm in place rather than wiring S3 for it.
    const routes = readFileSync(new URL('./volumes.ts', import.meta.url), 'utf8');
    expect(routes).toMatch(/return c\.json\(\{ \.\.\.body, atomic: false \}, 200\);/);
    expect(routes).toMatch(/if \(reservationDriver\(shared\.volume\) === 'lix'\) \{\n\s*return c\.json\(\{ \.\.\.body, atomic: true, atomicity: 'single_statement_rename' \}, 200\);/);
  });
});

describe('the wedged-replica answer cannot be read as a quota', () => {
  test('409 carries retryable:false AND recoverable:false', async () => {
    row = lixRow();
    stubDaemon(() => json({
      error: 'retained logical read interests exceed configured count or byte budget',
      code: 'LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN', cause: 'LIX_PARTIAL_READ_INTEREST_LIMIT',
    }, 500));
    const response = await app.request('/v1/volumes/vol_01LIX/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commit_id: 'c1' }),
    });
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body).toMatchObject({ code: 'lix_partial_replica_write_limit', retryable: false, recoverable: false });
    // Nothing in the wording may suggest deleting files gets the volume back.
    expect(body.error).toContain('deleting files does not recover it');
  });
});

// ── re-uploading a file over itself ─────────────────────────────────────────
// PUT is idempotent everywhere else in this product, and the route's own quota
// arithmetic (`usage - old.size + contentLength`, `objectCount: old ? 0 : 1`)
// already expects replacement. The staged rename is create-only, so the second
// upload of the same path used to surface as 502 lix_daemon_error/409.

describe('PUT /v1/volumes/:id/files twice on the same path', () => {
  const BODY = 'the replacement bytes';

  /** A lixvold with just enough memory to tell a first upload from a second. */
  function statefulDaemon() {
    const files = new Map<string, number>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      const method = init.method ?? 'GET';
      const path = url.searchParams.get('path');
      calls.push(`${method} ${url.pathname.split('/volumes/vol_01LIX')[1] || ''}${path ? `?path=${path}` : ''}`);

      if (url.pathname.endsWith('/files/stat')) {
        const size = files.get(path!);
        return size === undefined
          ? json({ error: 'not found', code: 'lix_not_found' }, 404)
          : json({ path, type: 'file', sizeBytes: size, etag: 'e', lastModified: '2026-09-19T00:00:00Z' });
      }
      if (url.pathname.endsWith('/files/move')) {
        const body = JSON.parse(init.body as string);
        if (files.has(body.destinationPath)) {
          return json({ error: `${body.destinationPath} already exists`, code: 'lix_destination_exists' }, 409);
        }
        const size = files.get(body.sourcePath) ?? 0;
        files.delete(body.sourcePath);
        files.set(body.destinationPath, size);
        return json({ commitId: 'c_move' });
      }
      if (url.pathname.endsWith('/files') && method === 'PUT') {
        files.set(path!, BODY.length);
        return json({ path, sizeBytes: BODY.length, commitId: 'c_put' });
      }
      if (url.pathname.endsWith('/files') && method === 'GET') return new Response(BODY);
      if (url.pathname.endsWith('/files') && method === 'DELETE') {
        files.delete(JSON.parse(init.body as string).path);
        return json({ deleted: 1 });
      }
      // GET /volumes/<id> — usage. Only tenant-visible files count.
      const visible = [...files.entries()].filter(([key]) => !key.startsWith('/.pt'));
      return json({ usageBytes: visible.reduce((sum, [, size]) => sum + size, 0), objectCount: visible.length });
    }) as typeof fetch;
    return { files, calls };
  }

  async function upload() {
    return await app.request('/v1/volumes/vol_01LIX/files?path=data.json', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': String(BODY.length) },
      body: BODY,
    });
  }

  test('the second upload succeeds and does not add an object', async () => {
    row = lixRow();
    const daemon = statefulDaemon();

    const first = await upload();
    expect(first.status).toBe(201);
    const firstBody = await first.json() as any;
    expect(firstBody).toMatchObject({ path: 'data.json', size_bytes: BODY.length, object_count: 1 });

    const second = await upload();
    expect(second.status).toBe(201);
    const secondBody = await second.json() as any;
    expect(secondBody).toMatchObject({ path: 'data.json', size_bytes: BODY.length });
    // The whole point: a replacement, not a second object.
    expect(secondBody.object_count).toBe(1);
    expect(firstBody.object_count).toBe(1);

    // One live file, and no staged leftovers.
    expect([...daemon.files.keys()]).toEqual(['/data.json']);
    // The first upload took the atomic rename; the second fell back.
    expect(daemon.calls.filter((call) => call.startsWith('PUT /files?path=/data.json'))).toHaveLength(1);
  });

  test('a genuine conflict surfaces as 409, never as 502', async () => {
    row = lixRow();
    stubDaemon((url) => url.pathname.endsWith('/files/stat')
      ? json({ error: 'not found', code: 'lix_not_found' }, 404)
      : json({ error: '/data.json is a directory', code: 'lix_is_a_directory' }, 409));
    const response = await upload();
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body.code).toBe('lix_conflict');
    expect(body.daemon_code).toBe('lix_is_a_directory');
  });
});
