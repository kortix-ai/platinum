import { afterEach, describe, expect, test } from 'bun:test';
import {
  LIX_FORBIDDEN_S3_BUCKET,
  LIX_REQUIRED_S3_PREFIX,
  lixBackendConfigResult,
  lixVolumesEnabled,
} from './config';
import {
  LixCommitOutcomeUnknownError,
  LixConflictError,
  LixDaemonError,
  LixInvalidRequestError,
  LixDurabilityUnprovenError,
  LixNoRemoteConfiguredError,
  LixPartialReplicaWriteLimitError,
  LixUnsupportedOperationError,
  LixVolumeStorage,
  clampBarrierTimeout,
  lixCheckpointManifestKey,
  lixCommitIdFromManifestKey,
  openLixVolumeStorage,
  openVolumeStorage,
} from './lixVolumeStorage';
import { SharedVolumeNotFoundError } from './sharedVolumeStorage';

const GOOD_ENV = {
  PT_LIX_DAEMON_URL: 'http://127.0.0.1:18081',
  PT_LIX_DAEMON_TOKEN: 'sekrit-daemon-token',
  PT_LIX_SERVER_URL: 'http://127.0.0.1:3010',
  PT_LIX_S3_BUCKET: 'platinum-uvlix-eval',
  PT_LIX_S3_PREFIX: 'uvlix/dev',
};

// ── the daemon stub ──────────────────────────────────────────────────────────
// Every test below drives a real LixVolumeStorage over a stubbed global fetch.
// No live daemon, no live server, no network.

type StubHandler = (url: URL, init: RequestInit) => Response | Promise<Response>;
const realFetch = globalThis.fetch;
const seen: Array<{ method: string; path: string; authorization: string | null; body: string | null }> = [];

function stubDaemon(handler: StubHandler): void {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = new Headers(init.headers ?? {});
    seen.push({
      method: init.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      authorization: headers.get('authorization'),
      body: typeof init.body === 'string' ? init.body : null,
    });
    return await handler(url, init);
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function store(): LixVolumeStorage {
  const opened = openLixVolumeStorage('org_alice', 'vol_01LIX', GOOD_ENV);
  if (!opened) throw new Error('the good environment must open a Lix store');
  return opened;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  seen.length = 0;
});

describe('S3 isolation is a startup requirement, not hygiene', () => {
  test('the production CAS bucket is refused outright', () => {
    const result = lixBackendConfigResult({ ...GOOD_ENV, PT_LIX_S3_BUCKET: LIX_FORBIDDEN_S3_BUCKET });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toContain(LIX_FORBIDDEN_S3_BUCKET);
    // and it is refused even under a well-formed uvlix/ prefix.
    expect(lixBackendConfigResult({
      ...GOOD_ENV, PT_LIX_S3_BUCKET: LIX_FORBIDDEN_S3_BUCKET, PT_LIX_S3_PREFIX: 'uvlix/anything',
    }).ok).toBe(false);
  });

  test('the prefix must be inside the reserved uvlix/ namespace', () => {
    for (const prefix of ['', 'local', 'shared-volumes', 'uvlix', 'uvlixel/dev', 'dev/uvlix/']) {
      expect(lixBackendConfigResult({ ...GOOD_ENV, PT_LIX_S3_PREFIX: prefix }).ok).toBe(false);
    }
    expect(lixBackendConfigResult({ ...GOOD_ENV, PT_LIX_S3_PREFIX: 'uvlix/dev' }).ok).toBe(true);
    // A leading slash is normalised away rather than sneaking past the check.
    const slashed = lixBackendConfigResult({ ...GOOD_ENV, PT_LIX_S3_PREFIX: '/uvlix/dev' });
    expect(slashed.ok && slashed.cfg.s3Prefix).toBe('uvlix/dev');
  });

  test('a refused configuration opens no store at all', () => {
    expect(openLixVolumeStorage('org_alice', 'vol_1', { ...GOOD_ENV, PT_LIX_S3_BUCKET: LIX_FORBIDDEN_S3_BUCKET })).toBeNull();
    expect(openLixVolumeStorage('org_alice', 'vol_1', { ...GOOD_ENV, PT_LIX_S3_PREFIX: 'local' })).toBeNull();
    expect(openLixVolumeStorage('org_alice', 'vol_1', {})).toBeNull();
    expect(LIX_REQUIRED_S3_PREFIX).toBe('uvlix/');
  });

  test('the daemon token never survives serialization', () => {
    const result = lixBackendConfigResult(GOOD_ENV);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cfg.daemonToken).toBe('sekrit-daemon-token');
    expect(JSON.stringify(result.cfg)).not.toContain('sekrit-daemon-token');
    expect(JSON.stringify({ cfg: result.cfg })).toContain('[redacted]');
  });
});

describe('the feature gate defaults to off', () => {
  test('a valid configuration alone does not enable the backend', () => {
    // flags.lix_volumes_enabled is default-false and no org grant exists, so a
    // perfectly configured deployment still admits nothing.
    expect(lixVolumesEnabled('org_alice', false, GOOD_ENV)).toBe(false);
    // and an admin bypass is deliberately not honoured either.
    expect(lixVolumesEnabled('org_alice', true, GOOD_ENV)).toBe(false);
  });
});

describe('the backend refuses what it cannot honestly do', () => {
  test('presign has no answer and says so, rather than inventing a URL', async () => {
    stubDaemon(() => json({ error: 'the daemon must never be asked' }, 500));
    const error = await store().presign('a/b.txt', 'GET', 900).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixUnsupportedOperationError);
    expect(error.code).toBe('lix_unsupported_operation');
    expect(error.operation).toBe('presign');
    expect(error.reason).toContain('pre-signable');
    // It is refused locally: presign must not even reach the daemon.
    expect(seen).toHaveLength(0);
  });

  test('physicalUsage refuses rather than passing logical bytes off as physical', async () => {
    const error = await store().physicalUsage().then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixUnsupportedOperationError);
    expect(error.operation).toBe('physicalUsage');
  });

  test('checkpoint deletion refuses: Lix history is append-only', async () => {
    const error = await store().removeSnapshotGeneration('vsnap_01ABC').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixUnsupportedOperationError);
    expect(error.operation).toBe('removeSnapshotGeneration');
    expect(error.reason).toContain('append-only');
  });

  test("the daemon's own lix_unsupported_operation is carried through verbatim", async () => {
    stubDaemon(() => json({
      error: 'unsupported', code: 'lix_unsupported_operation',
      operation: 'files/copy', reason: 'lix has no server-side copy primitive',
    }, 409));
    const error = await store().copy('a.txt', 'b.txt').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixUnsupportedOperationError);
    expect(error.operation).toBe('files/copy');
    expect(error.reason).toBe('lix has no server-side copy primitive');
  });
});

describe('the durability barrier never manufactures a proof', () => {
  test('an unproven commit raises the typed unproven error', async () => {
    stubDaemon(() => json({
      proven: false, commitId: 'commit_abc', method: 'remote_read_back', elapsedMs: 30000,
      code: 'lix_durability_unproven',
      reason: 'the commit was not observable on the server within the barrier timeout',
    }));
    const error = await store().syncBarrier({ commitId: 'commit_abc', timeoutMs: 30000 }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDurabilityUnprovenError);
    expect(error.code).toBe('lix_durability_unproven');
    expect(error.commitId).toBe('commit_abc');
    expect(error.reason).toContain('not observable on the server');
  });

  test('a daemon 504 is unproven, not a transport error', async () => {
    stubDaemon(() => json({ error: 'timed out', code: 'lix_durability_unproven' }, 504));
    const error = await store().syncBarrier({ commitId: 'commit_zzz' }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDurabilityUnprovenError);
    expect(error.commitId).toBe('commit_zzz');
  });

  test('a daemon reply with proven:true but no commit id is NOT a proof', async () => {
    stubDaemon(() => json({ proven: true, method: 'remote_read_back', elapsedMs: 5 }));
    const error = await store().syncBarrier({}).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDurabilityUnprovenError);
  });

  test('a healthy sync status can never be substituted for a proof', async () => {
    // The shape a "green" GET /sync would return. The barrier must reject it:
    // it is not a read-back of a commit id.
    stubDaemon(() => json({ mode: 'partial_replica', state: 'running', appliedCursor: 91, observedCursor: 91, unprovenCommits: 0 }));
    const error = await store().syncBarrier({ commitId: 'commit_abc' }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDurabilityUnprovenError);
  });

  test('a genuine read-back proof is returned, with the timeout clamped', async () => {
    stubDaemon(() => json({ proven: true, commitId: 'commit_ok', method: 'remote_read_back', elapsedMs: 412, verifiedFiles: 1 }));
    const proof = await store().syncBarrier({ commitId: 'commit_ok', timeoutMs: 999_999 });
    expect(proof).toMatchObject({ proven: true, commitId: 'commit_ok', method: 'remote_read_back', verifiedFiles: 1 });
    expect(proof.serverUrl).toBe(GOOD_ENV.PT_LIX_SERVER_URL);
    expect(JSON.parse(seen[0]!.body!)).toMatchObject({ commitId: 'commit_ok', timeoutMs: 120_000 });
  });

  test('no configured Lix server is a refusal, never a proof', async () => {
    stubDaemon(() => json({ error: 'no remote', code: 'lix_no_remote_configured' }, 409));
    const error = await store().syncBarrier({}).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixNoRemoteConfiguredError);
  });

  test('the barrier timeout is clamped to the documented window', () => {
    expect(clampBarrierTimeout(undefined)).toBe(30_000);
    expect(clampBarrierTimeout(1)).toBe(1_000);
    expect(clampBarrierTimeout(500_000)).toBe(120_000);
    expect(clampBarrierTimeout(45_000)).toBe(45_000);
  });
});

describe('daemon addressing and tenancy', () => {
  test('every request is org+volume scoped and carries the bearer token', async () => {
    stubDaemon(() => json({ usageBytes: 42, objectCount: 3 }));
    const usage = await store().usage();
    expect(usage).toEqual({ sizeBytes: 42, objectCount: 3 });
    expect(seen[0]!.path).toBe('/lixvol/v1/orgs/org_alice/volumes/vol_01LIX');
    expect(seen[0]!.authorization).toBe('Bearer sekrit-daemon-token');
  });

  test('the reserved in-repo namespaces are not addressable through the file API', async () => {
    stubDaemon(() => json({ sizeBytes: 1 }));
    for (const path of ['.ptstaging/vup_1', '.ptlixfs/meta.json']) {
      const error = await store().stat(path).then(() => null, (e) => e);
      expect(error).toBeInstanceOf(SharedVolumeNotFoundError);
    }
    expect(seen).toHaveLength(0);
  });

  test('a listing never leaks the reserved namespaces back to a tenant', async () => {
    stubDaemon(() => json({ entries: [
      { path: 'readme.md', type: 'file', sizeBytes: 10 },
      { path: '.ptstaging/vup_01', type: 'file', sizeBytes: 99 },
      { path: '.ptlixfs/meta.json', type: 'file', sizeBytes: 5 },
    ] }));
    const page = await store().list('');
    expect(page.entries.map((entry) => entry.path)).toEqual(['readme.md']);
  });

  test('a transport failure is a daemon error, never an unsupported operation', async () => {
    globalThis.fetch = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
    const error = await store().usage().then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDaemonError);
    expect(error).not.toBeInstanceOf(LixUnsupportedOperationError);
  });
});

describe('snapshots are Lix checkpoints', () => {
  test('a checkpoint records its commit id and claims no new physical bytes', async () => {
    stubDaemon((url) => url.pathname.endsWith('/checkpoints')
      ? json({ commitId: 'commit_snap' })
      : json({ usageBytes: 1024, objectCount: 2 }));
    const result = await store().createSnapshotGeneration('vsnap_01ABC');
    expect(result.manifestKey).toBe('lix:commit:commit_snap');
    expect(result.usage).toEqual({ sizeBytes: 1024, objectCount: 2 });
    // A commit copies nothing, so claiming duplicated bytes here would be false.
    expect(result.physicalBytes).toBe(0);
  });

  test('the manifest key round-trips to a commit id and rejects an object key', () => {
    expect(lixCommitIdFromManifestKey(lixCheckpointManifestKey('c1'))).toBe('c1');
    expect(lixCommitIdFromManifestKey('uvlix/dev/orgs/o/volumes/v/snapshots/s/manifest.json')).toBeNull();
    expect(lixCommitIdFromManifestKey(null)).toBeNull();
  });

  test('a snapshot-id-addressed restore is refused; restore is by commit id', async () => {
    const error = await store().restoreSnapshotGeneration('vsnap_01ABC').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixUnsupportedOperationError);
    expect(error.reason).toContain('commit id');
  });

  test('restoring a commit appends, and reports the usage afterwards', async () => {
    stubDaemon((url) => url.pathname.endsWith('/restore')
      ? json({ restoredFiles: 7, commitId: 'commit_snap' })
      : json({ usageBytes: 2048, objectCount: 7 }));
    const restored = await store().restoreCommit('commit_snap');
    expect(restored).toMatchObject({ restoredFiles: 7, commitId: 'commit_snap' });
    expect(restored.usage).toEqual({ sizeBytes: 2048, objectCount: 7 });
  });
});

describe('backend selection by driver', () => {
  test('an unconfigured deployment opens nothing, for any driver', () => {
    // `openVolumeStorage` reads process.env, which carries no PT_LIX_* here.
    // Fail-closed is the whole point: no store, rather than a half-built one.
    for (const driver of ['lix', 'local', 'object_fuse', 'juicefs', null]) {
      expect(openVolumeStorage('org_alice', 'vol_1', driver)).toBeNull();
    }
  });

  test("only 'lix' reaches the experimental backend", () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, GOOD_ENV);
      expect(openVolumeStorage('org_alice', 'vol_1', 'lix')).toBeInstanceOf(LixVolumeStorage);
      for (const driver of ['local', 'object_fuse', 'juicefs', null]) {
        // A valid Lix configuration must never capture another driver: these
        // resolve to the object backend (null here, absent PT_VOLUME_S3_*).
        expect(openVolumeStorage('org_alice', 'vol_1', driver)).not.toBeInstanceOf(LixVolumeStorage);
      }
    } finally {
      for (const key of Object.keys(GOOD_ENV)) delete (process.env as Record<string, string | undefined>)[key];
      Object.assign(process.env, saved);
    }
  });
});

// ── daemon addressing ────────────────────────────────────────────────────────
// lixvold serves repository create on the COLLECTION path only. Posting to the
// volume path made it resolve the volume first and answer 404, which escaped
// through the control plane as a 500 and left the row in state='failed'. These
// pin the exact URLs so that cannot come back.

describe('repository create addresses the collection path', () => {
  test('POST goes to /orgs/<org>/volumes, with the volume id in the body', async () => {
    stubDaemon(() => json({ volumeId: 'vol_01LIX', repoPath: '/var/lix/vol_01LIX', lixId: 'lix_9' }));
    const created = await store().createRepository({ sizeBytes: 4 * 1024 ** 3, inodeQuota: null });
    expect(created).toMatchObject({ volumeId: 'vol_01LIX', lixId: 'lix_9' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('POST');
    // Exact path. NOT `/orgs/org_alice/volumes/vol_01LIX`.
    expect(seen[0]!.path).toBe('/lixvol/v1/orgs/org_alice/volumes');
    expect(seen[0]!.path).not.toContain('/volumes/vol_01LIX');
    expect(JSON.parse(seen[0]!.body!)).toMatchObject({ orgId: 'org_alice', volumeId: 'vol_01LIX', sizeBytes: 4 * 1024 ** 3 });
  });

  test('every other call stays on the volume path', async () => {
    stubDaemon(() => json({ usageBytes: 0, objectCount: 0, mode: 'local_only', state: 'inactive' }));
    const subject = store();
    await subject.usage();
    await subject.syncStatus();
    await subject.checkpoints();
    expect(seen.map((call) => call.path)).toEqual([
      '/lixvol/v1/orgs/org_alice/volumes/vol_01LIX',
      '/lixvol/v1/orgs/org_alice/volumes/vol_01LIX/sync',
      '/lixvol/v1/orgs/org_alice/volumes/vol_01LIX/checkpoints',
    ]);
  });

  test('the health probe is daemon-scoped and survives an unreachable daemon', async () => {
    stubDaemon(() => json({ ok: true, service: 'lixvold', remoteConfigured: true }));
    expect(await store().health()).toEqual({ ok: true, remoteConfigured: true });
    expect(seen[0]!.path).toBe('/lixvol/v1/health');

    seen.length = 0;
    globalThis.fetch = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
    // Non-throwing by contract: the availability endpoint must never 5xx on it.
    expect(await store().health()).toBeNull();
  });
});

describe('a daemon 404 on a control call is diagnosable, not an anonymous failure', () => {
  test('a misrouted control call raises a typed daemon error carrying the status', async () => {
    stubDaemon(() => json({ error: 'volume not found', code: 'lix_not_found' }, 404));
    const error = await store().createRepository({ sizeBytes: 1 }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixDaemonError);
    expect(error.status).toBe(404);
    expect(error.daemonCode).toBe('lix_not_found');
    // Specifically NOT the tenant-facing object-not-found class, which is what
    // let the misroute escape as a 500.
    expect(error).not.toBeInstanceOf(SharedVolumeNotFoundError);
  });

  test('a 404 inside a repository is still an object-not-found', async () => {
    stubDaemon(() => json({ error: 'no such file', code: 'lix_not_found' }, 404));
    const error = await store().readableStream('missing.txt').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(SharedVolumeNotFoundError);
  });
});

describe('terminal and ambiguous write outcomes are named, never retried away', () => {
  test('an exhausted read-interest budget is terminal and says so', async () => {
    stubDaemon(() => json({
      error: 'retained logical read interests exceed configured count or byte budget',
      code: 'LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN',
      cause: 'LIX_PARTIAL_READ_INTEREST_LIMIT',
    }, 500));
    const error = await store().put('a.txt', new Response('x')).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixPartialReplicaWriteLimitError);
    expect(error.code).toBe('lix_partial_replica_write_limit');
    expect(error.retryable).toBe(false);
    // The interest-limit classification wins over the generic unknown-outcome
    // wrapper it arrives inside; a retry would fail identically.
    expect(error).not.toBeInstanceOf(LixCommitOutcomeUnknownError);
  });

  test('an unknown commit outcome on its own keeps its ambiguity', async () => {
    stubDaemon(() => json({ error: 'commit outcome unknown', code: 'LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN' }, 500));
    const error = await store().put('a.txt', new Response('x')).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixCommitOutcomeUnknownError);
    expect(error.code).toBe('lix_commit_outcome_unknown');
  });
});

// ── the relative <-> absolute path boundary ──────────────────────────────────
// The PUBLIC contract is relative in both directions (identical to the
// object-FUSE backend, and `?path=/x` is still rejected up front). lixvold
// requires absolute. Every one of these 502'd on the live rig because the CP
// forwarded the tenant's relative path verbatim.

describe('outbound paths are absolute, inbound paths are relative', () => {
  test('the root listing is sent as "/" — not "" and not omitted', async () => {
    stubDaemon(() => json({ entries: [] }));
    await store().list('');
    // lixvold defaults to "/" only when the parameter is ABSENT; an empty
    // string is "path is required", which is the 400 that became a 502.
    expect(seen[0]!.path).toBe('/lixvol/v1/orgs/org_alice/volumes/vol_01LIX/files/list?path=%2F&limit=100');
  });

  test('a nested path is sent with a leading slash', async () => {
    stubDaemon(() => json({ entries: [] }));
    await store().list('docs/notes');
    expect(new URL(`http://x${seen[0]!.path}`).searchParams.get('path')).toBe('/docs/notes');
  });

  test('every path-carrying call converts, none is left relative', async () => {
    stubDaemon((url) => url.pathname.endsWith('/files/stat')
      ? json({ path: '/a.txt', type: 'file', sizeBytes: 1 })
      : json({ entries: [], sizeBytes: 1, deleted: 1, commitId: 'c1' }));
    const subject = store();
    await subject.put('a.txt', new Response('x'));
    await subject.stat('a.txt');
    await subject.readableStream('a.txt').catch(() => undefined);
    await subject.mkdir('docs');
    await subject.remove('a.txt');
    await subject.removeDirectory('docs');
    await subject.copy('a.txt', 'b.txt');
    await subject.move('a.txt', 'b.txt');
    await subject.history({ limit: 10, path: 'a.txt' });

    const sent: string[] = [];
    for (const call of seen) {
      const url = new URL(`http://x${call.path}`);
      const query = url.searchParams.get('path');
      if (query !== null) sent.push(query);
      if (call.body) {
        const parsed = JSON.parse(call.body) as Record<string, string>;
        for (const key of ['path', 'sourcePath', 'destinationPath']) {
          if (typeof parsed[key] === 'string') sent.push(parsed[key]);
        }
      }
    }
    expect(sent.length).toBeGreaterThan(8);
    for (const path of sent) expect(path.startsWith('/')).toBe(true);
  });

  test('a listing comes back relative, and still hides the reserved namespaces', async () => {
    // The daemon answers absolute. Converting AFTER the reserved-name filter
    // would silently disable it, because the first segment of "/.ptstaging/x"
    // is the empty string.
    stubDaemon(() => json({ entries: [
      { path: '/readme.md', type: 'file', sizeBytes: 10 },
      { path: '/docs/notes.md', type: 'file', sizeBytes: 20 },
      { path: '/.ptstaging/vup_01', type: 'file', sizeBytes: 99 },
      { path: '/.ptlixfs/meta.json', type: 'file', sizeBytes: 5 },
    ] }));
    const page = await store().list('');
    expect(page.entries.map((entry) => entry.path)).toEqual(['readme.md', 'docs/notes.md']);
  });

  test('history paths come back relative in both path fields', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'rename', path: '/b.txt', previousPath: '/a.txt', commitId: 'c1', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 10 });
    expect(entries[0]).toMatchObject({ path: 'b.txt', previousPath: 'a.txt' });
  });

  test('staged uploads address the reserved namespace absolutely', async () => {
    stubDaemon(() => json({ sizeBytes: 3, commitId: 'c1' }));
    const subject = store();
    await subject.putStaged('vup_01ABC', new Response('abc'));
    await subject.commitStaged('vup_01ABC', 'docs/a.txt');
    expect(new URL(`http://x${seen[0]!.path}`).searchParams.get('path')).toBe('/.ptstaging/vup_01ABC');
    expect(JSON.parse(seen[1]!.body!)).toMatchObject({ sourcePath: '/.ptstaging/vup_01ABC', destinationPath: '/docs/a.txt' });
  });

  test('the public contract still refuses an absolute path from a tenant', async () => {
    stubDaemon(() => json({ entries: [] }));
    const error = await store().stat('/hello.txt').then(() => null, (e) => e);
    expect(error).toBeTruthy();
    expect(seen).toHaveLength(0);
  });
});

describe("a malformed request is the caller's, not the daemon's", () => {
  test('a daemon 400 raises the typed invalid-request error, not a daemon error', async () => {
    stubDaemon(() => json({ error: "path '/.lix' is inside the reserved Lix namespace /.lix", code: 'lix_invalid_request' }, 400));
    const error = await store().stat('deep/name').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixInvalidRequestError);
    expect(error.code).toBe('lix_invalid_request');
    expect(error.reason).toContain('reserved Lix namespace');
    expect(error).not.toBeInstanceOf(LixDaemonError);
  });
});

// ── the reserved namespaces are invisible on EVERY path-bearing projection ───
// `list()` was fixed first; history is a second way to enumerate paths and had
// the same hole. Files written straight into the repository at `/.ptstaging/`
// or `/.ptlixfs/` were filtered from listings and 404'd on stat, but history
// named them back to the tenant.

describe('history hides the reserved namespaces', () => {
  test('reserved entries are dropped, real ones survive', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'insert', path: '/hello.txt', previousPath: null, commitId: 'c1', isCheckpoint: false },
      { changeType: 'insert', path: '/.ptstaging/leak.txt', previousPath: null, commitId: 'c2', isCheckpoint: false },
      { changeType: 'insert', path: '/.ptlixfs/leak.txt', previousPath: null, commitId: 'c3', isCheckpoint: false },
      { changeType: 'insert', path: '/notes/todo.md', previousPath: null, commitId: 'c4', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries.map((entry) => entry.path)).toEqual(['hello.txt', 'notes/todo.md']);
  });

  // The four cases, exhaustively. REDACT when only the origin is internal;
  // DROP only when the row is about nothing but internal paths.
  test('case 1 — reserved previousPath, real path: redacted and KEPT', async () => {
    // This is the common case, not an edge case: every direct upload stages at
    // .ptstaging/ and is renamed into place. Dropping these hid every file the
    // tenant uploaded from its own volume's history.
    stubDaemon(() => json({ entries: [
      { changeType: 'modified', path: '/uploaded/report.json', previousPath: '/.ptstaging/vup_01M2VK25', commitId: 'c1', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: 'uploaded/report.json', previousPath: null });
    expect(JSON.stringify(entries)).not.toContain('ptstaging');
  });

  test('case 2 — reserved path, real previousPath: DROPPED', async () => {
    // A tenant must not learn that one of its files moved into an internal
    // namespace, so the innocent previousPath cannot save this row.
    stubDaemon(() => json({ entries: [
      { changeType: 'rename', path: '/.ptlixfs/hidden.txt', previousPath: '/was-visible.txt', commitId: 'c2', isCheckpoint: false },
    ] }));
    expect(await store().history({ limit: 100 })).toEqual([]);
  });

  test('case 3 — both reserved: DROPPED', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'rename', path: '/.ptlixfs/b', previousPath: '/.ptstaging/a', commitId: 'c3', isCheckpoint: false },
    ] }));
    expect(await store().history({ limit: 100 })).toEqual([]);
  });

  test('case 4 — neither reserved: UNCHANGED', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'rename', path: '/b.txt', previousPath: '/a.txt', sizeBytes: 9, commitId: 'c4', isCheckpoint: false },
    ] }));
    expect(await store().history({ limit: 100 })).toMatchObject([
      { changeType: 'rename', path: 'b.txt', previousPath: 'a.txt', sizeBytes: 9 },
    ]);
  });

  test('a rename genuinely out of a reserved directory still reports the arrival', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'rename', path: '/escaped.txt', previousPath: '/.ptstaging/vup_01', commitId: 'c1', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries[0]).toMatchObject({ path: 'escaped.txt', previousPath: null });
  });

  test('removing an internal file is dropped; removing a real file survives', async () => {
    // With no destination, redaction would leave a row describing nothing.
    stubDaemon(() => json({ entries: [
      { changeType: 'removed', path: null, previousPath: '/.ptstaging/vup_01', commitId: 'c5', isCheckpoint: false },
      { changeType: 'removed', path: null, previousPath: '/real.txt', commitId: 'c6', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ previousPath: 'real.txt' });
  });

  test('a realistic mixed page keeps every tenant row and no internal path', async () => {
    // The rig measured 14 daemon rows collapsing to 3. Uploads must survive.
    stubDaemon(() => json({ entries: [
      { changeType: 'modified', path: '/hello.txt', previousPath: '/.ptstaging/vup_a', commitId: 'c1', isCheckpoint: false },
      { changeType: 'modified', path: '/data.json', previousPath: '/.ptstaging/vup_b', commitId: 'c2', isCheckpoint: false },
      { changeType: 'modified', path: '/notes/todo.md', previousPath: '/.ptstaging/vup_c', commitId: 'c3', isCheckpoint: false },
      { changeType: 'insert', path: '/copied.txt', previousPath: null, commitId: 'c4', isCheckpoint: false },
      { changeType: 'rename', path: '/moved.txt', previousPath: '/old.txt', commitId: 'c5', isCheckpoint: false },
      { changeType: 'removed', path: null, previousPath: '/deleted.txt', commitId: 'c6', isCheckpoint: false },
      { changeType: 'insert', path: '/.ptlixfs/meta.json', previousPath: null, commitId: 'c7', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries).toHaveLength(6);
    expect(entries.map((entry) => entry.path)).toEqual(['hello.txt', 'data.json', 'notes/todo.md', 'copied.txt', 'moved.txt', null]);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('ptstaging');
    expect(serialized).not.toContain('ptlixfs');
  });

  test('a removal row keeps its previous path, which is what names the file', async () => {
    stubDaemon(() => json({ entries: [
      { changeType: 'removed', path: null, previousPath: '/gone.txt', sizeBytes: null, commitId: 'c5', isCheckpoint: false },
    ] }));
    const entries = await store().history({ limit: 100 });
    expect(entries[0]).toMatchObject({ path: null, previousPath: 'gone.txt' });
  });
});

// ── re-uploading a file over itself ─────────────────────────────────────────
// The staged rename is CREATE-ONLY (`lix_destination_exists`), so publishing a
// staged upload onto an existing path failed — even though PUT is idempotent
// everywhere else in this product.

describe('commitStaged replaces an existing destination', () => {
  test('a new path takes the atomic rename and nothing else', async () => {
    stubDaemon(() => json({ commitId: 'c1' }));
    await store().commitStaged('vup_01ABC', 'data.json');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toContain('/files/move');
    expect(JSON.parse(seen[0]!.body!)).toMatchObject({
      sourcePath: '/.ptstaging/vup_01ABC', destinationPath: '/data.json',
    });
  });

  test('an existing path falls back to the daemon overwrite, then clears staging', async () => {
    stubDaemon((url, init) => {
      if (url.pathname.endsWith('/files/move')) {
        return json({ error: '/data.json already exists', code: 'lix_destination_exists' }, 409);
      }
      if (url.pathname.endsWith('/files') && (init.method ?? 'GET') === 'GET') {
        return new Response('the replacement bytes');
      }
      return json({ path: '/data.json', sizeBytes: 21, commitId: 'c2' });
    });
    await store().commitStaged('vup_01ABC', 'data.json');

    const calls = seen.map((call) => `${call.method} ${new URL(`http://x${call.path}`).pathname}`);
    expect(calls).toEqual([
      'POST /lixvol/v1/orgs/org_alice/volumes/vol_01LIX/files/move',
      'GET /lixvol/v1/orgs/org_alice/volumes/vol_01LIX/files',
      'PUT /lixvol/v1/orgs/org_alice/volumes/vol_01LIX/files',
      'DELETE /lixvol/v1/orgs/org_alice/volumes/vol_01LIX/files',
    ]);
    // The overwrite lands on the real path; staging is the one discarded.
    expect(new URL(`http://x${seen[2]!.path}`).searchParams.get('path')).toBe('/data.json');
    expect(JSON.parse(seen[3]!.body!)).toMatchObject({ path: '/.ptstaging/vup_01ABC' });
  });

  test('the destination is never deleted first, so a failure cannot lose both copies', async () => {
    // Delete-then-rename is two commits; a delete that lands before a rename
    // that does not leaves the tenant with neither file.
    stubDaemon((url, init) => {
      if (url.pathname.endsWith('/files/move')) return json({ code: 'lix_destination_exists' }, 409);
      if ((init.method ?? 'GET') === 'GET') return new Response('bytes');
      return json({ sizeBytes: 5, commitId: 'c2' });
    });
    await store().commitStaged('vup_01ABC', 'data.json');
    const deletesBeforeThePut = seen
      .slice(0, seen.findIndex((call) => call.method === 'PUT'))
      .filter((call) => call.method === 'DELETE');
    expect(deletesBeforeThePut).toEqual([]);
  });

  test('a conflict that is NOT a destination collision still propagates', async () => {
    stubDaemon(() => json({ error: '/data.json is a directory', code: 'lix_is_a_directory' }, 409));
    const error = await store().commitStaged('vup_01ABC', 'data.json').then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixConflictError);
    expect(error.daemonCode).toBe('lix_is_a_directory');
  });
});

describe('a daemon conflict is a conflict, not a backend failure', () => {
  test('any unmodelled daemon 409 becomes a typed conflict', async () => {
    stubDaemon(() => json({ error: 'volume vol_x already exists', code: 'lix_volume_exists' }, 409));
    const error = await store().createRepository({ sizeBytes: 1 }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(LixConflictError);
    expect(error.code).toBe('lix_conflict');
    expect(error.daemonCode).toBe('lix_volume_exists');
    expect(error).not.toBeInstanceOf(LixDaemonError);
  });
});
