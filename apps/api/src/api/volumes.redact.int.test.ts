// Redaction of block volume versions (vol/redact.ts) through the real
// /v1/volumes routes, real Postgres and an in-process S3. The gateway host is
// faked at its boundary: a test host takes the volume.gateway.redact command
// the route enqueues and completes it with the answer volgw/redact.go gives
// (the Go test proves that answer against real pt-volfs images).
//
//   - the body gate: confirm_data_loss and reason; the head, a version with no
//     base, an unknown and an already redacted version are refused;
//   - dry_run: the plan (versions, holders, scrub, blockers) and nothing changed;
//   - a kept version that serves the content live: 409 content_still_live
//     naming it and the path, nothing changed;
//   - a fork in another volume: 409 content_in_fork, no host command;
//   - a live mount or upload on a version involved: 409 redaction_blocked;
//   - a new version while the host ran: 409 volume_changed, nothing changed;
//   - an applied one: the tombstone (redacted_at, purged, fixed message,
//     author and on_behalf_of kept), the holders' new image.json in the
//     bucket and their new sha in Postgres, the redacted version's files and
//     tags gone, a record with paths and no content, an audit entry; then
//     every read of the version is a 410 (files, stat, content, usage, diff
//     from it and the default diff of its child, tag, restore, fork, a ref
//     resolve as a pinned mount does), the history and GET /commits/{id} list
//     the tombstone, the purge claim refuses it, the GC roots leave it out,
//     and the purged-commit reaper keeps its row.
//
// Further down (each section says what it covers): the host's
// nothing_to_redact answer, the lock order of the final transaction against
// every mount path, upload intents, restores, forks and file writes, the
// count cap, a purge's take-back, and the guards a mutation of each removes.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';

// The volume gateway's address, its CA and the grant signer are read when the
// API modules load: a files API write below builds through a stand-in
// gateway served over TLS, as a host serves it.
const gwDir = mkdtempSync(join(tmpdir(), 'pt-vol-redact-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(gwDir, 'key.pem'), '-out', join(gwDir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const gwProbe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const gwPort = gwProbe.port;
gwProbe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(gwPort);
process.env.PT_VSOCK_PROXY_CA = join(gwDir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-redact-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 46).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');

const store = new Map<string, Uint8Array>();
/** One PUT the test holds until it releases it (a restore's or a fork's copy). */
let hold: { match: (key: string) => boolean; reached: () => void; release: Promise<void> } | null = null;
/** PUTs the bucket refuses (403: not retried). */
let refusePut: ((key: string) => boolean) | null = null;
/** DELETEs the bucket refuses (403). */
let refuseDelete: ((key: string) => boolean) | null = null;
/** Wait for the held PUT; a request that answers first fails the test with its answer. */
async function reachedOrAnswered(held: { reached: Promise<void> }, req: Promise<Response>): Promise<void> {
  await Promise.race([held.reached, req.then(async (r) => { throw new Error(`answered before its copy: ${r.status} ${await r.clone().text()}`); })]);
}
function holdPut(match: (key: string) => boolean): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const r = new Promise<void>((ok) => { reached = ok; });
  hold = { match, reached, release: new Promise<void>((ok) => { release = ok; }) };
  return { reached: r, release };
}
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    if (req.method === 'DELETE') {
      if (refuseDelete?.(key)) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      store.delete(key);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'PUT') {
      if (refusePut?.(key)) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      const src = req.headers.get('x-amz-copy-source');
      const body = src ? store.get(src.split('/').slice(2).map(decodeURIComponent).join('/')) : new Uint8Array(await req.arrayBuffer());
      if (src && !body) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (hold?.match(key)) { const h = hold; hold = null; h.reached(); await h.release; }
      store.set(key, body!);
      return new Response(src ? '<CopyObjectResult></CopyObjectResult>' : null);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && key) {
      const o = store.get(key);
      return o ? new Response(req.method === 'HEAD' ? null : o, { headers: { 'content-length': String(o.length) } }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `redact-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

/**
 * The stand-in gateway: builds every write and upload as a new image named
 * after its commit id. A file write's build is held while `gwHold` is set,
 * until the test releases it; an upload's commit answers with the base its
 * plan was given, as volgw does.
 */
let gwHold: { reached: () => void; release: Promise<void> } | null = null;
const gwPlans = new Map<string, { base: unknown; commitId: string }>();
const gwBuilt = (commitId: string) => {
  const hex = new Bun.CryptoHasher('sha256').update(commitId).digest('hex');
  return { commit: { commitId, imageSha: hex, indexSha: hex, sizeBytes: 1024 ** 3 }, logicalBytes: 5, fileCount: 1, stats: {} };
};
const gateway = Bun.serve({
  hostname: '127.0.0.1', port: gwPort,
  tls: { cert: readFileSync(join(gwDir, 'cert.pem')), key: readFileSync(join(gwDir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/v1/vol-gw/write' && req.method === 'PUT') {
      await req.arrayBuffer();
      if (gwHold) { const h = gwHold; gwHold = null; h.reached(); await h.release; }
      return Response.json(gwBuilt(u.searchParams.get('commitId')!));
    }
    if (u.pathname === '/v1/vol-gw/uploads' && req.method === 'POST') {
      const b = await req.json() as { base: unknown; commitId: string };
      const uploadId = `vu_red_${gwPlans.size + 1}`;
      gwPlans.set(uploadId, { base: b.base, commitId: b.commitId });
      return Response.json({ uploadId, missing: [], expiresAt: new Date(Date.now() + 600_000).toISOString() });
    }
    const m = /^\/v1\/vol-gw\/uploads\/([^/]+)\/commit$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      const p = gwPlans.get(decodeURIComponent(m[1]!));
      if (!p) return Response.json({ code: 'not_found', error: 'no such upload' }, { status: 404 });
      return Response.json({ ...gwBuilt(p.commitId), base: p.base, files: 1 });
    }
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const { Hono } = await import('hono');
const pg = intPg();
const GIB = 1024 ** 3;
const MIN = 60_000;
const FILES = ['commit.json', 'index.bin', 'image.json', 'boottrace.bin'];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const NEW_IMAGE = (id: string) => Buffer.from(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: GIB, segmentBlocks: 4096, segments: [sha('e')], scrubbed: id })).toString('base64');
/** The sha of a scrubbed image: sha256 of its image.json, as volimg names it. */
const NEW_SHA = (id: string) => new Bun.CryptoHasher('sha256').update(Buffer.from(NEW_IMAGE(id), 'base64')).digest('hex');
let org = '';
let host = '';
let fp = '';
let tpl = '';
const made: string[] = [];
const sbxs: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_redact_test', userId: null, scopes: null }); await next(); });
const send = (method: string, path: string, body?: unknown) => app.request(`/v1/volumes${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const redact = (v: string, body: Record<string, unknown>) => send('POST', `/${v}/redactions`, { reason: 'a credential was written by mistake', confirm_data_loss: true, ...body });

beforeAll(async () => {
  if (!DB_READY) return;
  await (await import('../config')).loadConfig();
  const { volumesRoute, sandboxVolumesRoute } = await import('./volumes');
  app.route('/v1/volumes', volumesRoute);
  app.route('/v1/sandboxes', sandboxVolumesRoute);
  const { volS3, volStorageFingerprint } = await import('../vol/s3');
  fp = volStorageFingerprint(volS3()!.cfg);
  org = await makeOrg(pg);
  // Each test makes a volume; the fork test reaches the count check.
  await (await import('../config')).patchOrgOverride(org, { set: { volMaxCount: 100 } }, 'volumes.redact.int');
  host = await makeHost(pg, { state: 'ready' });
  // Also the volume gateway of the files API write below: the stand-in above, over TLS.
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp}, last_heartbeat = now() + interval '1 hour', internal_ip = '127.0.0.1', proxy_reachable = true,
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3, "volRedactV": 1}'::jsonb WHERE id = ${host}`;
  tpl = await makeTemplate(pg);
});

afterAll(async () => {
  server.stop(true);
  gateway.stop(true);
  rmSync(gwDir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
  if (made.length) {
    await pg`DELETE FROM volume_commit_redactions WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_tags WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`UPDATE volumes SET attached_to = NULL WHERE id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
  if (sbxs.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxs)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxs)}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await (await import('../config')).patchOrgOverride(org, { unset: ['volMaxCount'] }, 'volumes.redact.int').catch(() => {});
  await cleanupOrg(pg, org);
  await pg.end();
});

type Vol = { id: string; name: string; c: string[]; keys: (c: string) => string[] };

/**
 * A block volume whose head chain is c0 (init) .. c4 (head), a minute apart,
 * each with its four files in the bucket; c1 is the version that wrote the
 * secret. c1 carries attribution and a tag.
 */
async function chain(label: string): Promise<Vol> {
  const { newVolumeId, newCommitId } = await import('../vol/paths');
  const { commitDir, volS3 } = await import('../vol/s3');
  const id = newVolumeId();
  const name = `red-${label}-${process.pid}`;
  made.push(id);
  const c = Array.from({ length: 5 }, () => newCommitId());
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, head_commit_id, commit_seq)
           VALUES (${id}, ${org}, ${name}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${fp}, 2, ${c[4]!}, 5)`;
  const cfg = volS3()!.cfg;
  const keys = (cid: string) => FILES.map((f) => `${commitDir(cfg, org, id, cid)}${f}`);
  for (let i = 0; i < 5; i++) {
    const at = new Date(Date.now() - (10 - i) * MIN);
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, parent_id, author_kind, author_id, on_behalf_of, message, image_sha, index_sha, size_bytes, s3_written, created_at)
             VALUES (${c[i]!}, ${id}, ${org}, ${i + 1}, true, ${i === 0 ? 'init' : 'api'}, ${i === 0 ? null : c[i - 1]!}, 'api_key', 'key_writer',
                     ${i === 1 ? pg.json({ kind: 'user', id: 'u_synthetic', label: 'synthetic user' }) : null}, ${i === 1 ? 'add settings' : null},
                     ${sha(String(i))}, ${sha('a')}, ${GIB}, true, ${at})`;
    for (const k of keys(c[i]!)) store.set(k, new TextEncoder().encode(`${k} original`));
  }
  await pg`INSERT INTO volume_tags (volume_id, name, commit_id) VALUES (${id}, 'before-cleanup', ${c[1]!})`;
  return { id, name, c, keys };
}

type Answer = (payload: any) => { status: 'done' | 'failed'; result: unknown; errorMessage?: string; before?: () => Promise<void> };

/**
 * The fake gateway host: takes the next volume.gateway.redact command and
 * completes it as the host would (the row, then the completion hook), while
 * the request runs. Returns the request's answer and the payload it got
 * (null when the request ended without sending one).
 */
async function withHost(req: Response | Promise<Response>, answer: Answer): Promise<[Response, any]> {
  const { armWork } = await import('../commandWake');
  const { onVolCommandComplete } = await import('../vol/hostApi');
  let ended = false;
  const res = Promise.resolve(req).finally(() => { ended = true; });
  const host$ = (async () => {
    while (!ended) {
      const w = armWork(host);
      const [cmd] = await pg`SELECT id, op, host_id, payload FROM host_commands WHERE host_id = ${host} AND op = 'volume.gateway.redact' AND status = 'pending' ORDER BY created_at LIMIT 1`;
      if (!cmd) { await w.wait(200); continue; }
      w.cancel();
      const a = answer(cmd.payload);
      if (a.before) await a.before();
      await pg`UPDATE host_commands SET status = ${a.status}, result = ${pg.json(a.result as any)}, error_message = ${a.errorMessage ?? null}, finished_at = now() WHERE id = ${cmd.id}`;
      await onVolCommandComplete({ id: cmd.id, op: cmd.op, hostId: cmd.host_id, sandboxId: null, payload: cmd.payload }, { status: a.status, result: a.result, errorMessage: a.errorMessage }, null);
      return cmd.payload;
    }
    return null;
  })();
  return [await res, await host$];
}

/** The answer volgw/redact.go gives: `live` holders serve the content as a file, `residue` ones are scrubbed when applied. */
const answerWith = (o: { live?: Record<string, string>; residue?: string[] }): Answer => (p) => {
  const live = o.live ?? {};
  const residue = o.residue ?? [];
  const applied = p.apply && !Object.keys(live).length;
  return {
    status: 'done',
    result: {
      units: 3, journalUnits: 0, applied, elapsedMs: 1,
      paths: p.redact.map((r: any) => ({ commitId: r.commit.commitId, paths: ['secret.env'] })),
      holders: p.holders.filter((h: any) => live[h.commitId] || residue.includes(h.commitId)).map((h: any) => ({
        commitId: h.commitId, residue: live[h.commitId] ? 0 : 3, journal: 0,
        ...(live[h.commitId] ? { live: [{ path: live[h.commitId], owner: 'file', units: 3 }] } : {}),
        ...(applied && !live[h.commitId] ? { imageSha: NEW_SHA(h.commitId), sizeBytes: GIB, imageJson: NEW_IMAGE(h.commitId) } : {}),
      })),
    },
  };
};

const rows = async (v: Vol) => (await pg`SELECT id, image_sha, message, redacted_at, purged_at, expired_at, author_id, on_behalf_of FROM volume_commits WHERE volume_id = ${v.id} ORDER BY seq`) as any[];
const holdersSent = (p: any) => p.holders.map((h: any) => h.commitId).sort();

dbTest('the gate: confirm_data_loss and reason; the head, a version with no base, unknown and foreign ids are refused before any host command', async () => {
  const v = await chain('gate');
  const cases: Array<[Record<string, unknown>, number, string, RegExp]> = [
    [{ commits: [v.c[1]], confirm_data_loss: undefined }, 400, 'bad_request', /confirm_data_loss must be true/],
    [{ commits: [v.c[1]], reason: '' }, 400, 'bad_request', /reason is required/],
    [{ commits: [] }, 400, 'bad_request', /commits must be 1 to 100 commit ids/],
    [{ commits: ['head'] }, 400, 'bad_request', /commits must be 1 to 100 commit ids/],
    [{ commits: [v.c[4]] }, 422, 'not_redactable', /is the head/],
    [{ commits: [v.c[0]] }, 422, 'not_redactable', /no earlier version/],
    [{ commits: ['vc_01M3WFYCJCNZN6Z7P83HT1F0ZZ'] }, 404, 'commit_not_found', /has no commit/],
  ];
  for (const [body, status, code, re] of cases) {
    const r = await redact(v.name, body);
    const j = await r.json() as any;
    expect(r.status, JSON.stringify(j)).toBe(status);
    expect(j.code).toBe(code);
    expect(j.error).toMatch(re);
  }
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${v.id}`;
  expect(n!.n).toBe(0);
  const [r] = await pg`SELECT count(*)::int AS n FROM volume_commit_redactions WHERE volume_id = ${v.id}`;
  expect(r!.n).toBe(0);
}, 60_000);

dbTest('dry_run: the plan names the versions, their bases, the holders to scrub and the blockers, and changes nothing', async () => {
  const v = await chain('dry');
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, base_commit_id, lease_expires_at)
           VALUES (${`vci_dry_${process.pid}`}, ${v.id}, ${org}, ${host}, 'vc_pending_upload', ${v.c[4]!}, now() + interval '1 hour')`;
  // A fork of a holder: only the host's answer says it holds the content.
  const { newVolumeId } = await import('../vol/paths');
  const fork = newVolumeId();
  made.push(fork);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, forked_from_volume_id, forked_from_commit_id)
           VALUES (${fork}, ${org}, ${`red-dryfork-copy-${process.pid}`}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${fp}, 2, ${v.id}, ${v.c[3]!})`;
  const before = await rows(v);
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[1]], dry_run: true, confirm_data_loss: undefined }), answerWith({ residue: [v.c[2]!, v.c[3]!], live: { [v.c[4]!]: 'secret.env' } }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(200);
  expect(payload.apply).toBe(false);
  expect(payload.redact).toEqual([{ commit: expect.objectContaining({ commitId: v.c[1] }), base: expect.objectContaining({ commitId: v.c[0] }) }]);
  expect(holdersSent(payload)).toEqual([v.c[0], v.c[2], v.c[3], v.c[4]].sort());
  expect(j.state).toBe('done');
  expect(j.dry_run).toBe(true);
  expect(j.plan.versions).toEqual([{ commit_id: v.c[1], base_id: v.c[0], sub_path: '' }]);
  expect(j.plan.scrub).toEqual([v.c[2], v.c[3]].sort());
  expect(j.plan.holders.find((h: any) => h.commit_id === v.c[4]).live).toEqual([{ path: 'secret.env', owner: 'file', units: 3 }]);
  expect(j.plan.blockers.uploads).toEqual([{ intent_id: `vci_dry_${process.pid}`, commit_id: v.c[4] }]);
  expect(j.plan.forks).toEqual([{ volume_id: fork, name: `red-dryfork-copy-${process.pid}`, commit_id: v.c[3] }]);
  expect(j.plan.refusal.code).toBe('content_still_live');
  expect(j.removed_paths).toEqual([{ commit_id: v.c[1], paths: ['secret.env'] }]);
  expect(await rows(v)).toEqual(before);
  for (const c of v.c) for (const k of v.keys(c)) expect(new TextDecoder().decode(store.get(k))).toBe(`${k} original`);
  const [t] = await pg`SELECT count(*)::int AS n FROM volume_tags WHERE volume_id = ${v.id}`;
  expect(t!.n).toBe(1);
}, 60_000);

dbTest('a kept version that serves the content live: 409 content_still_live naming it and the path, nothing changed', async () => {
  const v = await chain('live');
  const before = await rows(v);
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!], live: { [v.c[3]!]: 'secret.env' } }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('content_still_live');
  expect(j.holders).toEqual([{ commit_id: v.c[3], paths: ['secret.env'], owners: ['file'] }]);
  expect(j.redaction.state).toBe('failed');
  expect(await rows(v)).toEqual(before);
  for (const c of v.c) for (const k of v.keys(c)) expect(store.has(k)).toBe(true);
}, 60_000);

dbTest('a fork in another volume made from the version: 409 content_in_fork naming it, and no host command', async () => {
  const v = await chain('fork');
  const { newVolumeId } = await import('../vol/paths');
  const fork = newVolumeId();
  made.push(fork);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, forked_from_volume_id, forked_from_commit_id)
           VALUES (${fork}, ${org}, ${`red-forked-${process.pid}`}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${fp}, 2, ${v.id}, ${v.c[1]!})`;
  const r = await redact(v.name, { commits: [v.c[1]] });
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('content_in_fork');
  expect(j.forks).toEqual([{ volume_id: fork, name: `red-forked-${process.pid}`, commit_id: v.c[1] }]);
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${v.id}`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('a live mount on a holder: 409 redaction_blocked naming the mount, retryable, nothing sent to a host', async () => {
  const v = await chain('mount');
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, mounted_commit_id, state)
           VALUES (${`vm_red_${process.pid}`}, ${v.id}, ${org}, ${`sbx_red_${process.pid}`}, '/data', ${v.c[3]!}, 'mounted')`;
  const r = await redact(v.name, { commits: [v.c[1]] });
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.retryable).toBe(true);
  expect(j.blockers.mounts).toEqual([{ mount_id: `vm_red_${process.pid}`, sandbox_id: `sbx_red_${process.pid}`, commit_id: v.c[3] }]);
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${v.id}`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('a new version while the host ran: 409 volume_changed and nothing changed', async () => {
  const v = await chain('moved');
  const before = await rows(v);
  const { newCommitId } = await import('../vol/paths');
  const late = newCommitId();
  const moved: Answer = (p) => ({
    ...answerWith({ residue: [v.c[2]!] })(p),
    before: async () => {
      await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, image_sha, index_sha, size_bytes, s3_written)
               VALUES (${late}, ${v.id}, ${org}, NULL, false, 'side', ${v.c[4]!}, 'sandbox', ${sha('9')}, ${sha('a')}, ${GIB}, true)`;
    },
  });
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), moved);
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('volume_changed');
  expect(j.retryable).toBe(true);
  expect((await rows(v)).filter((x) => x.id !== late)).toEqual(before);
  for (const k of v.keys(v.c[2]!)) expect(new TextDecoder().decode(store.get(k))).toBe(`${k} original`);
}, 60_000);

dbTest('an applied redaction: tombstone, scrubbed holders, files and tags gone, a record without content, and every read of the version is a 410', async () => {
  const v = await chain('apply');
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!, v.c[3]!] }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(200);
  expect(payload.apply).toBe(true);
  expect(j.state).toBe('done');
  expect(j.removed_paths).toEqual([{ commit_id: v.c[1], paths: ['secret.env'] }]);
  expect(j.plan.scrub).toEqual([v.c[2], v.c[3]].sort());
  expect(j.requested_by).toEqual({ api_key_id: 'key_redact_test', user_id: null });
  // The record names paths, never content.
  expect(JSON.stringify(j)).not.toContain('original');

  const after = await rows(v);
  const red = after.find((x) => x.id === v.c[1]);
  expect(red.redacted_at).not.toBeNull();
  expect(red.purged_at).not.toBeNull();
  expect(red.expired_at).not.toBeNull();
  expect(red.message).toBe('This version was redacted.');
  expect(red.author_id).toBe('key_writer');
  expect(red.on_behalf_of).toEqual({ kind: 'user', id: 'u_synthetic', label: 'synthetic user' });
  for (const k of v.keys(v.c[1]!)) expect(store.has(k)).toBe(false);
  for (const h of [v.c[2]!, v.c[3]!]) {
    expect(after.find((x) => x.id === h).image_sha).toBe(NEW_SHA(h));
    const key = v.keys(h).find((k) => k.endsWith('/image.json'))!;
    expect(Buffer.from(store.get(key)!).toString('base64')).toBe(NEW_IMAGE(h));
  }
  // Untouched: the base and the head.
  expect(after.find((x) => x.id === v.c[0]).image_sha).toBe(sha('0'));
  expect(after.find((x) => x.id === v.c[4]).image_sha).toBe(sha('4'));
  const [t] = await pg`SELECT count(*)::int AS n FROM volume_tags WHERE volume_id = ${v.id}`;
  expect(t!.n).toBe(0);
  const { tagsKey, volS3 } = await import('../vol/s3');
  expect(JSON.parse(new TextDecoder().decode(store.get(tagsKey(volS3()!.cfg, org, v.id))))).toEqual({ v: 1, tags: {} });
  const [a] = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'volume.redact' AND resource_id = ${v.id} AND metadata->>'reason' IS NOT NULL`;
  expect(a!.metadata).toMatchObject({ commits: [v.c[1]], reason: 'a credential was written by mistake', dry_run: false });

  const got = await (await send('GET', `/${v.name}/redactions/${j.id}`)).json() as any;
  expect(got).toEqual(j);
  expect((await send('GET', `/${v.name}/redactions/vrd_missing`)).status).toBe(404);

  // Every read, mount and write that names the version: 410.
  const gone = async (r: Response) => { const b = await r.json() as any; expect(r.status, JSON.stringify(b)).toBe(410); expect(b.code).toBe('version_redacted'); expect(b.commit_id).toBe(v.c[1]); };
  await gone(await send('GET', `/${v.name}/files?at=${v.c[1]}`));
  await gone(await send('GET', `/${v.name}/files/stat?path=/secret.env&at=${v.c[1]}`));
  await gone(await send('GET', `/${v.name}/files/content?path=/secret.env&at=${v.c[1]}`));
  await gone(await send('GET', `/${v.name}/files/usage?path=/&at=${v.c[1]}`));
  await gone(await send('GET', `/${v.name}/diff?from=${v.c[0]}&to=${v.c[1]}`));
  await gone(await send('GET', `/${v.name}/diff?to=${v.c[2]}`));
  await gone(await send('PUT', `/${v.name}/tags/again`, { commit: v.c[1] }));
  await gone(await send('POST', `/${v.name}/restore`, { to: v.c[1] }));
  await gone(await send('POST', `/${v.name}/fork`, { name: `red-refork-${process.pid}`, at: v.c[1] }));
  // A pinned mount and every other ref read resolve through resolveRef.
  const { resolveRef, resolveVolume } = await import('../vol/service');
  const vol = (await resolveVolume(org, v.id))!;
  await expect(resolveRef(vol, v.c[1])).rejects.toMatchObject({ status: 410, code: 'version_redacted' });
  // A second redaction of it is a 410 too.
  await gone(await redact(v.name, { commits: [v.c[1]] }));

  // The tombstone: listed in the history and readable by id.
  const one = await (await send('GET', `/${v.name}/commits/${v.c[1]}`)).json() as any;
  expect(one.redacted_at).not.toBeNull();
  expect(one.message).toBe('This version was redacted.');
  const hist = await (await send('GET', `/${v.name}/commits`)).json() as any;
  expect(hist.commits.map((x: any) => [x.id, x.redacted_at !== null])).toEqual([...v.c].reverse().map((id) => [id, id === v.c[1]]));

  // Storage: no purge claim, no GC root, and the reaper keeps the row.
  const { claimCommitObjects, keptCommitsPageSql, runRetention } = await import('../vol/gc');
  const [cr] = await pg`SELECT id, expired_at AS "expiredAt", purged_at AS "purgedAt" FROM volume_commits WHERE id = ${v.c[1]!}`;
  await expect(claimCommitObjects({ id: v.id, orgId: org }, cr as any)).rejects.toMatchObject({ status: 404 });
  const { db } = await import('../db/client');
  const roots = await db.execute(keptCommitsPageSql(v.id, null)) as Array<{ id: string }>;
  expect(roots.map((x) => x.id).sort()).toEqual([v.c[0], v.c[2], v.c[3], v.c[4]].sort());
  // The reaper reads the database clock (purged_at < now() - ROW_EOL_DAYS):
  // put the tombstone past that cutoff, as a 31-day-old redaction is.
  await pg`UPDATE volume_commits SET purged_at = now() - interval '31 days' WHERE id = ${v.c[1]!}`;
  await runRetention(Date.now() + 5 * 86_400_000, (async () => 0) as any);
  const [still] = await pg`SELECT redacted_at IS NOT NULL AS r FROM volume_commits WHERE id = ${v.c[1]!}`;
  expect(still?.r).toBe(true);
}, 120_000);

// ── delta 1: every kept version, folder versions, races, held image, audit ──

/** A version outside the head chain: a side version (onHead false) or a folder (sub_path) one. */
async function addCommit(v: Vol, o: { baseId: string; subPath?: string; at?: Date; size?: number }): Promise<string> {
  const { newCommitId } = await import('../vol/paths');
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, sub_path, author_kind, author_id, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${id}, ${v.id}, ${org}, NULL, false, 'side', ${o.baseId}, ${o.subPath ?? ''}, 'sandbox', 'sbx_writer', ${sha('7')}, ${sha('a')}, ${o.size ?? GIB}, true, ${o.at ?? new Date()})`;
  for (const k of v.keys(id)) store.set(k, new TextEncoder().encode(`${k} original`));
  return id;
}
const auditRows = async (id: string) => { await (await import('../audit')).flushAudit(); return auditCount(id); };
const auditCount = async (id: string) => (await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${org} AND action = 'volume.redact' AND metadata->>'redaction_id' = ${id}`)[0]!.n as number;

dbTest('every kept version is checked: versions before the redacted one, its base and side versions; a side version that serves it live is a 409 naming it', async () => {
  const v = await chain('every');
  const side = await addCommit(v, { baseId: v.c[2]! });
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[2]] }), answerWith({ residue: [v.c[3]!], live: { [side]: 'secret.env' } }));
  const j = await r.json() as any;
  expect(holdersSent(payload)).toEqual([v.c[0], v.c[1], v.c[3], v.c[4], side].sort());
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('content_still_live');
  expect(j.holders).toEqual([{ commit_id: side, paths: ['secret.env'], owners: ['file'] }]);
}, 60_000);

dbTest('a side version whose base was purged is compared with the nearest kept head version', async () => {
  const v = await chain('purgedbase');
  const side = await addCommit(v, { baseId: v.c[2]! });
  await pg`UPDATE volume_commits SET expired_at = now(), purged_at = now() WHERE id IN (${v.c[1]!}, ${v.c[2]!})`;
  const [r, payload] = await withHost(redact(v.name, { commits: [side], dry_run: true }), answerWith({}));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(200);
  expect(j.plan.versions).toEqual([{ commit_id: side, base_id: v.c[0], sub_path: '' }]);
  expect(payload.redact[0].base.commitId).toBe(v.c[0]);
}, 60_000);

dbTest('a folder (sub_path) version alone is 422 not_redactable naming the version it merged into; named with it, both are redacted', async () => {
  const v = await chain('folder');
  const folder = await addCommit(v, { baseId: v.c[1]!, subPath: 'docs', at: new Date(Date.now() - 8.5 * MIN) });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, sub_path, state, result_commit_id, finished_at)
           VALUES (${`vmj_red_${process.pid}`}, ${v.id}, ${folder}, 'docs', 'done', ${v.c[2]!}, now())`;
  const before = await rows(v);
  const r = await redact(v.name, { commits: [folder] });
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(422);
  expect(j.code).toBe('not_redactable');
  expect(j.why).toBe('sub_path_merged');
  expect(j.merged_into).toEqual([v.c[2]]);
  expect(await rows(v)).toEqual(before);
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${v.id}`;
  expect(n!.n).toBe(0);
  const [ok, payload] = await withHost(redact(v.name, { commits: [folder, v.c[2]] }), answerWith({ residue: [v.c[3]!] }));
  const k = await ok.json() as any;
  expect(ok.status, JSON.stringify(k)).toBe(200);
  expect(payload.redact.map((x: any) => x.commit.commitId)).toEqual([v.c[2]]);
  const after = await rows(v);
  expect(after.find((x) => x.id === v.c[2]).redacted_at).not.toBeNull();
  const [f] = await pg`SELECT redacted_at FROM volume_commits WHERE id = ${folder}`;
  expect(f!.redacted_at).not.toBeNull();
}, 60_000);

dbTest('a folder version made after the oldest redacted one: 409 redaction_blocked with sub_path_versions, not retryable', async () => {
  const v = await chain('folderafter');
  const folder = await addCommit(v, { baseId: v.c[2]!, subPath: 'docs' });
  const r = await redact(v.name, { commits: [v.c[1]] });
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.retryable).toBe(false);
  expect(j.blockers.sub_path_versions).toEqual([folder]);
}, 60_000);

dbTest('a restore that copied its files before the redaction of its version finished: 410 version_redacted, head unchanged', async () => {
  const v = await chain('restorerace');
  const known = new Set(v.c);
  const held = holdPut((k) => k.includes(`/${v.id}/`) && k.endsWith('/image.json') && !v.c.some((c) => k.includes(c)));
  const restore = Promise.resolve(send('POST', `/${v.name}/restore`, { to: v.c[1] }));
  try { await reachedOrAnswered(held, restore); } finally { hold = null; }
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  held.release();
  const res = await restore;
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(410);
  expect(b.code).toBe('version_redacted');
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.c[4]);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`;
  expect(n!.n).toBe(known.size);
}, 60_000);

dbTest('a fork that copied its files before the redaction of its version finished: 410 version_redacted, no fork volume', async () => {
  const v = await chain('forkrace');
  // At the size a new volume is made at: the fork copies, never grows.
  await pg`UPDATE volume_commits SET size_bytes = ${1024 * GIB} WHERE id = ${v.c[1]!}`;
  const name = `red-forkcopy-${process.pid}`;
  const held = holdPut((k) => k.endsWith('/image.json') && !k.includes(`/${v.id}/`));
  const fork = Promise.resolve(send('POST', `/${v.name}/fork`, { name, at: v.c[1] }));
  try { await reachedOrAnswered(held, fork); } finally { hold = null; }
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  held.release();
  const res = await fork;
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(410);
  expect(b.code).toBe('version_redacted');
  const [n] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND name = ${name} AND deleted_at IS NULL`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('a fork made from a holder while the host ran: 409 content_in_fork from the final check, nothing changed', async () => {
  const v = await chain('holderfork');
  const { newVolumeId } = await import('../vol/paths');
  const fork = newVolumeId();
  made.push(fork);
  const before = await rows(v);
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), (p) => ({
    ...answerWith({ residue: [v.c[2]!, v.c[3]!] })(p),
    before: async () => {
      await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, forked_from_volume_id, forked_from_commit_id)
               VALUES (${fork}, ${org}, ${`red-hfork-copy-${process.pid}`}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${fp}, 2, ${v.id}, ${v.c[2]!})`;
    },
  }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('content_in_fork');
  expect(j.forks).toEqual([{ volume_id: fork, name: `red-hfork-copy-${process.pid}`, commit_id: v.c[2] }]);
  expect(await rows(v)).toEqual(before);
}, 60_000);

dbTest('a mount opened while the host ran: 409 redaction_blocked from the final check, nothing changed', async () => {
  const v = await chain('latemount');
  const before = await rows(v);
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), (p) => ({
    ...answerWith({ residue: [v.c[2]!, v.c[3]!] })(p),
    before: async () => {
      await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, base_commit_id, mounted_commit_id, state)
               VALUES (${`vm_late_${process.pid}`}, ${v.id}, ${org}, ${`sbx_late_${process.pid}`}, '/data', ${v.c[4]!}, ${v.c[4]!}, 'mounted')`;
    },
  }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.blockers.mounts).toEqual([{ mount_id: `vm_late_${process.pid}`, sandbox_id: `sbx_late_${process.pid}`, commit_id: v.c[4] }]);
  expect(await rows(v)).toEqual(before);
  await pg`DELETE FROM volume_mounts WHERE id = ${`vm_late_${process.pid}`}`;
}, 60_000);

dbTest('a writer that read a holder\'s image before the swap and commits after: refused with 409 base_changed, no new version', async () => {
  const v = await chain('stale');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!, v.c[4]!] }));
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const { submitCommit } = await import('../vol/commits');
  const { newCommitId } = await import('../vol/paths');
  const late = newCommitId();
  // Built by the files API on the head as it read it before the swap.
  await expect(submitCommit({
    volumeId: v.id, commitId: late, baseCommitId: v.c[4]!, baseImageSha: sha('4'), imageSha: sha('8'), indexSha: sha('b'), sizeBytes: GIB,
    logicalBytes: 0, fileCount: 0, authorKind: 'api_key', authorId: 'key_writer', headKind: 'api',
  } as any)).rejects.toMatchObject({ status: 409, code: 'base_changed' });
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${late}`;
  expect(n!.n).toBe(0);
  // One built on the scrubbed image lands.
  const ok = await submitCommit({
    volumeId: v.id, commitId: newCommitId(), baseCommitId: v.c[4]!, baseImageSha: NEW_SHA(v.c[4]!), imageSha: sha('8'), indexSha: sha('b'), sizeBytes: GIB,
    logicalBytes: 0, fileCount: 0, authorKind: 'api_key', authorId: 'key_writer', headKind: 'api',
  } as any);
  expect(ok.outcome).toBe('fast');
}, 60_000);

dbTest('a new mount of a holder that read its image before the swap is refused; one that reads after gets the scrubbed image', async () => {
  const v = await chain('mountsha');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[4]!] }));
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  const { assertMountedImagesCurrent } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  await expect(db.transaction((tx: any) => assertMountedImagesCurrent(tx, [{ commitId: v.c[4]!, imageSha: sha('4') }])))
    .rejects.toMatchObject({ status: 409, code: 'base_changed' });
  await db.transaction((tx: any) => assertMountedImagesCurrent(tx, [{ commitId: v.c[4]!, imageSha: NEW_SHA(v.c[4]!) }]));
}, 60_000);

dbTest('cleanup that cannot reach the bucket: the record stays cleaning and every reader gets the scrubbed image.json from Postgres', async () => {
  const v = await chain('stall');
  const imageKey = v.keys(v.c[2]!).find((k) => k.endsWith('/image.json'))!;
  refusePut = (k) => k === imageKey;
  try {
    const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
    const j = await r.json() as any;
    expect(r.status, JSON.stringify(j)).toBe(202);
    expect(j.state).toBe('cleaning');
    expect(new TextDecoder().decode(store.get(imageKey))).toBe(`${imageKey} original`);
    const { readWithMetaFallback } = await import('../vol/meta');
    const { volS3 } = await import('../vol/s3');
    const got = await readWithMetaFallback(volS3()!, imageKey, org, 'image', NEW_SHA(v.c[2]!), v.c[2]!);
    expect(Buffer.from(got!).toString('base64')).toBe(NEW_IMAGE(v.c[2]!));
  } finally {
    refusePut = null;
  }
  const { resumeRedactions } = await import('../vol/redact');
  await resumeRedactions();
  expect(Buffer.from(store.get(imageKey)!).toString('base64')).toBe(NEW_IMAGE(v.c[2]!));
  const [c] = await pg`SELECT meta_flushed FROM volume_commits WHERE id = ${v.c[2]!}`;
  expect(c!.meta_flushed).toBe(true);
  const [rec] = await pg`SELECT state FROM volume_commit_redactions WHERE volume_id = ${v.id}`;
  expect(rec!.state).toBe('done');
}, 60_000);

dbTest('the outcome is audited once, however many callers finish the record', async () => {
  const v = await chain('auditonce');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ live: { [v.c[3]!]: 'secret.env' } }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  const { finishRedaction } = await import('../vol/redact');
  await Promise.all(Array.from({ length: 6 }, () => finishRedaction(j.redaction.id)));
  expect(await auditRows(j.redaction.id)).toBe(1);
  // A record several callers finish at once.
  const w = await chain('auditrace');
  const { startRedaction } = await import('../vol/redact');
  const { resolveVolume } = await import('../vol/service');
  const rec = await startRedaction((await resolveVolume(org, w.id))!, { commits: [w.c[1]!], reason: 'race', dryRun: false }, { apiKeyId: 'key_redact_test', userId: null });
  const [cmd] = await pg`SELECT id, payload FROM host_commands WHERE id = ${rec.commandId!}`;
  const a = answerWith({ live: { [w.c[3]!]: 'secret.env' } })(cmd!.payload);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(a.result as any)}, finished_at = now() WHERE id = ${cmd!.id}`;
  await Promise.all(Array.from({ length: 8 }, () => finishRedaction(rec.id)));
  expect(await auditRows(rec.id)).toBe(1);
}, 60_000);

dbTest('a host that refuses a scan past its cap: 422 redaction_too_large', async () => {
  const v = await chain('toolarge');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), () => ({
    status: 'failed', errorMessage: 'redaction_too_large: the versions to check hold 70 GiB of distinct data; one redaction reads up to 64 GiB',
    result: { code: 'redaction_too_large', error: 'the versions to check hold 70 GiB of distinct data; one redaction reads up to 64 GiB' },
  }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(422);
  expect(j.code).toBe('redaction_too_large');
}, 60_000);

// ── delta 2: the second review ──────────────────────────────────────────────
//
// H1: a version with nothing of its own to remove (nothing_to_redact), and one
// that wrote no file data at all. M1: the final transaction against each mount
// path, an upload intent, a tag and a files API write, with the final
// transaction paused at a known point (vol/redact.ts __redactFaults). M2: the
// count cap. M3: a purge's take-back. Then the guards a mutation of each
// removed: a restore or fork of a holder, the image check of each mount path,
// the blockers read under the row locks, a bad image.json, one audit, and the
// metadata flush loop.

/** Poll every 10 ms until `probe` returns a value; fail after `ms`. */
async function until<T>(probe: () => Promise<T | null | undefined | false>, what: string, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 10));
  }
}
/**
 * The backends waiting on a lock that `pid` holds. A second finishRedaction
 * of the same record (the command hook and the waiting request both call it)
 * waits on the record row: not the operation a test watches.
 */
const waitersOn = async (pid: number): Promise<number[]> => (await pg`
  SELECT pid FROM pg_stat_activity
   WHERE wait_event_type = 'Lock' AND ${pid}::int = ANY(pg_blocking_pids(pid)) AND query NOT LIKE '%volume_commit_redactions%'`).map((r: any) => Number(r.pid));
const waiterOn = (pid: number, what: string) => until(async () => (await waitersOn(pid))[0], `${what} to wait on backend ${pid}`);
/** A promise's outcome as a value: what it resolved to, or the error's code, status and message. */
type Outcome<T> = { ok: true; v: T } | { ok: false; code?: string; status?: number; message: string };
const settle = <T>(p: Promise<T>): Promise<Outcome<T>> => p.then(
  (v) => ({ ok: true as const, v }),
  (e: any) => ({ ok: false as const, code: e?.code ?? e?.cause?.code, status: e?.status, message: [e?.message, e?.cause?.message].filter(Boolean).join(' | ') }));
const pidOf = async (tx: any): Promise<number> => Number(((await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as Array<{ pid: number }>)[0]!.pid);

/**
 * A redaction whose final transaction pauses at `at` (vol/redact.ts
 * __redactFaults), once. Resolves when it paused, with its backend pid;
 * `release` lets it go on; `run` is the request with the fake host.
 */
async function redactPaused(v: Vol, at: 'afterVolumeLock' | 'beforeCommit', body: Record<string, unknown>, answer: Answer) {
  const { __redactFaults } = await import('../vol/redact');
  let paused!: (pid: number) => void;
  let open!: () => void;
  const reached = new Promise<number>((ok) => { paused = ok; });
  const gate = new Promise<void>((ok) => { open = ok; });
  __redactFaults({ [at]: async (tx: any) => { __redactFaults(null); paused(await pidOf(tx)); await gate; } });
  const release = () => { __redactFaults(null); open(); };
  const run = withHost(redact(v.name, body), answer);
  run.catch(() => {});
  try {
    const pid = await Promise.race([reached, run.then(async ([r]) => { throw new Error(`answered before its final transaction paused: ${r.status} ${await r.clone().text()}`); })]);
    return { pid, run, release };
  } catch (e) { release(); throw e; }
}

async function sandboxOn(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'running' });
  sbxs.push(id);
  return id;
}
const attach = (sbx: string, body: Record<string, unknown>) => Promise.resolve(app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}));
const mountRows = async (sbx: string) => (await pg`SELECT id, mounted_commit_id FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`) as any[];
const mountCommands = async (sbx: string) => Number((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.mount'`)[0]!.n);
/** The host's side of an attach: each volume.mount command of the sandbox done and its mount mounted, until the attach answers. */
async function attachAnswered(att: Promise<Response>, sbx: string): Promise<Response> {
  let done = false;
  const r = att.finally(() => { done = true; });
  r.catch(() => {});
  while (!done) {
    const cmds = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb, finished_at = now()
                          WHERE sandbox_id = ${sbx} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
    for (const c of cmds) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${c.id} AND state = 'pending'`;
    await Promise.race([r.then(() => {}, () => {}), new Promise((ok) => setTimeout(ok, 10))]);
  }
  return r;
}
/** A mount row of the sandbox committed, or a backend waiting on `pid`: which came first. */
const rowOrWait = (sbx: string, pid: number) => until(async () => {
  if ((await mountRows(sbx)).length) return 'row' as const;
  if ((await waitersOn(pid)).length) return 'waited' as const;
  return null;
}, `a mount row of ${sbx} or a backend waiting on ${pid}`);
/** The mount a create, an attach or a terminal plan prepares on `v` at a version, with its image as read then. */
async function preparedOf(v: Vol, o: { commitId: string; imageSha: string; mountPath?: string; exclusive?: boolean }): Promise<any> {
  const { resolveVolume } = await import('../vol/service');
  const vol = (await resolveVolume(org, v.id))!;
  return {
    vol, mountPath: o.mountPath ?? '/data', readOnly: false, subPath: '', baseCommitId: o.commitId,
    commit: { commitId: o.commitId, imageSha: o.imageSha, indexSha: sha('a'), sizeBytes: GIB },
    ...(o.exclusive ? { exclusive: true } : {}),
  };
}
/** Hold the next files API write at the stand-in gateway until released. */
function holdWrite(): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const r = new Promise<void>((ok) => { reached = ok; });
  gwHold = { reached, release: new Promise<void>((ok) => { release = ok; }) };
  return { reached: r, release };
}
/** volgw's answer for versions whose every unit their base already serves in a file (RedactNothing): nothing applied. */
const answerNothing = (addedBy: string): Answer => (p) => ({
  status: 'done',
  result: {
    units: 0, journalUnits: 0, applied: false, elapsedMs: 1, scannedBytes: 0, holders: [],
    paths: p.redact.map((r: any) => ({ commitId: r.commit.commitId, paths: ['settings.json'] })),
    nothing: p.redact.map((r: any) => ({ commitId: r.commit.commitId, baseId: r.base.commitId, addedBy, units: 3 })),
  },
});

dbTest('H1: a version whose every unit its base already serves in a file: 422 nothing_to_redact naming it, its base and the version that added the content; nothing changed; a dry run names the same refusal', async () => {
  const v = await chain('nothing');
  // Made between c1 and c2: the holders go to the host oldest first, and
  // volgw names the first one that serves the content as added_by.
  const side = await addCommit(v, { baseId: v.c[1]!, at: new Date(Date.now() - 8.5 * MIN) });
  const before = await rows(v);
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[3]] }), answerNothing(v.c[1]!));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(422);
  expect(j.code).toBe('nothing_to_redact');
  expect(j.versions).toEqual([{ commit_id: v.c[3], base_id: v.c[2], added_by: v.c[1], units: 3 }]);
  expect(j.redaction.state).toBe('failed');
  expect(payload.holders.map((h: any) => h.commitId)).toEqual([v.c[0], v.c[1], side, v.c[2], v.c[4]]);
  expect(await rows(v)).toEqual(before);
  for (const c of v.c) for (const k of v.keys(c)) expect(new TextDecoder().decode(store.get(k))).toBe(`${k} original`);
  const [d] = await withHost(redact(v.name, { commits: [v.c[3]], dry_run: true, confirm_data_loss: undefined }), answerNothing(v.c[1]!));
  const dj = await d.json() as any;
  expect(d.status, JSON.stringify(dj)).toBe(200);
  expect(dj.plan.refusal).toMatchObject({ code: 'nothing_to_redact', status: 422, versions: [{ commit_id: v.c[3], base_id: v.c[2], added_by: v.c[1], units: 3 }] });
}, 60_000);

dbTest('H1: a version that wrote no file data (a message only) is redacted: 200, its tombstone, no holder scrubbed', async () => {
  const v = await chain('msgonly');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), (p) => ({
    status: 'done',
    result: { units: 0, journalUnits: 0, applied: true, elapsedMs: 1, scannedBytes: 0, holders: [], nothing: [], paths: p.redact.map((x: any) => ({ commitId: x.commit.commitId, paths: [] })) },
  }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(200);
  expect(j.plan.scrub).toEqual([]);
  const after = await rows(v);
  expect(after.find((x) => x.id === v.c[1]).redacted_at).not.toBeNull();
  for (const i of [0, 2, 3, 4]) expect(after.find((x) => x.id === v.c[i]).image_sha).toBe(sha(String(i)));
}, 60_000);

dbTest('M1: an attach of a holder while the final transaction holds the volume row: its mount row lands without waiting on it, and the redaction refuses with 409 redaction_blocked', async () => {
  const v = await chain('m1attach');
  const sbx = await sandboxOn();
  const before = await rows(v);
  const p = await redactPaused(v, 'afterVolumeLock', { commits: [v.c[1]] }, answerWith({ residue: [v.c[2]!, v.c[3]!, v.c[4]!] }));
  const att = attach(sbx, { volume: v.name, mount_path: '/data' });
  att.catch(() => {});
  let seen: unknown;
  try { seen = await rowOrWait(sbx, p.pid).catch((e) => e); } finally { p.release(); }
  const red = await settle(p.run);
  const a = await attachAnswered(att, sbx);
  // Before: the row's foreign key waited on the volume row the final
  // transaction held FOR UPDATE, which then waited on the version the attach
  // had read FOR SHARE: a deadlock (40P01) one of them lost.
  expect(seen).toBe('row');
  expect(red.ok, JSON.stringify(red)).toBe(true);
  const r = (red as { v: [Response, unknown] }).v[0];
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.blockers.mounts.map((m: any) => m.sandbox_id)).toEqual([sbx]);
  expect(a.status, await a.clone().text()).toBe(201);
  expect(await rows(v)).toEqual(before);
}, 60_000);

dbTest('M1: a shared create of a holder while the final transaction holds the volume row: its row lands without waiting on it, and the redaction refuses with 409 redaction_blocked', async () => {
  const v = await chain('m1shared');
  const sbx = await sandboxOn();
  const before = await rows(v);
  const { writeCreateMounts } = await import('../vol/createMounts');
  const { db } = await import('../db/client');
  const pm = await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4') });
  const p = await redactPaused(v, 'afterVolumeLock', { commits: [v.c[1]] }, answerWith({ residue: [v.c[2]!, v.c[4]!] }));
  const create = settle(db.transaction((tx: any) => writeCreateMounts(tx, sbx, org, host, [pm], tpl, [], false)));
  let seen: unknown;
  try { seen = await rowOrWait(sbx, p.pid).catch((e) => e); } finally { p.release(); }
  const red = await settle(p.run);
  const c = await create;
  expect(seen).toBe('row');
  expect(c.ok, JSON.stringify(c)).toBe(true);
  expect(red.ok, JSON.stringify(red)).toBe(true);
  const r = (red as { v: [Response, unknown] }).v[0];
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.blockers.mounts.map((m: any) => m.sandbox_id)).toEqual([sbx]);
  expect(await rows(v)).toEqual(before);
}, 60_000);

dbTest('M1: an exclusive create of a holder while the final transaction holds the volume row waits for it, then refuses the scrubbed version with 409 base_changed; the redaction lands', async () => {
  const v = await chain('m1excl');
  const sbx = await sandboxOn();
  const { writeCreateMounts } = await import('../vol/createMounts');
  const { db } = await import('../db/client');
  const pm = await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4'), mountPath: '/work', exclusive: true });
  const p = await redactPaused(v, 'afterVolumeLock', { commits: [v.c[1]] }, answerWith({ residue: [v.c[2]!, v.c[4]!] }));
  const create = settle(db.transaction((tx: any) => writeCreateMounts(tx, sbx, org, host, [pm], tpl, [], false)));
  let waited: unknown;
  try { waited = await waiterOn(p.pid, 'the exclusive create').catch((e) => e); } finally { p.release(); }
  const red = await settle(p.run);
  const c = await create;
  expect(typeof waited, String(waited)).toBe('number');
  expect(red.ok, JSON.stringify(red)).toBe(true);
  const r = (red as { v: [Response, unknown] }).v[0];
  expect(r.status, await r.clone().text()).toBe(200);
  expect(c).toMatchObject({ ok: false, code: 'base_changed', status: 409 });
  expect(await mountRows(sbx)).toEqual([]);
  expect((await rows(v)).find((x) => x.id === v.c[4]).image_sha).toBe(NEW_SHA(v.c[4]!));
}, 60_000);

dbTest('R11d: an attach that read the head before the swap and inserts while the final transaction commits: it waits, then 409 base_changed; no mount row, no volume.mount command', async () => {
  const v = await chain('attachstale');
  const sbx = await sandboxOn();
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const att = attach(sbx, { volume: v.name, mount_path: '/data' });
  att.catch(() => {});
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the attach'), att.then((x) => `answered ${x.status}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const a = await attachAnswered(att, sbx);
  const b = await a.json() as any;
  expect(typeof waited, String(waited)).toBe('number');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(a.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('base_changed');
  expect(await mountRows(sbx)).toEqual([]);
  expect(await mountCommands(sbx)).toBe(0);
}, 60_000);

dbTest('a held optional mount retried while the final transaction commits waits for it, then is held again (base_changed): no volume.mount command, no version on its row', async () => {
  const v = await chain('heldretry');
  const sbx = await sandboxOn();
  const { newMountId } = await import('../vol/paths');
  const mid = newMountId();
  // Held as a create leaves it (mounts.ts heldRowValues): no version yet, so no blocker; due now.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state, required, exclusive,
                                      error_code, error, error_detail, retry_at, attempts)
           VALUES (${mid}, ${v.id}, ${org}, ${sbx}, ${host}, '/data', '', false, 1, 'pending', false, false,
                   'volume_locked', 'held', ${pg.json({ request: {} })}, now() - interval '1 second', 0)`;
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const { retryHeldMounts } = await import('../vol/optionalMounts');
  const retry = settle(retryHeldMounts());
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the held mount retry'), retry.then((x) => `ended ${JSON.stringify(x)}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const got = await retry;
  expect(typeof waited, String(waited)).toBe('number');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(got.ok, JSON.stringify(got)).toBe(true);
  expect(await mountCommands(sbx)).toBe(0);
  const [m] = await pg`SELECT mounted_commit_id, retry_at, error_code FROM volume_mounts WHERE id = ${mid}`;
  expect(m!.mounted_commit_id).toBeNull();
  expect(m!.retry_at).not.toBeNull();
  expect(m!.error_code).toBe('base_changed');
}, 60_000);

dbTest('a drive conversion\'s block reattach prepared before the swap waits for the final transaction, then 409 base_changed: no mount row, no volume.mount command; one prepared after lands', async () => {
  const v = await chain('reattach');
  const { __attachTxForTests: attachTx } = await import('../vol/driveToShared');
  const { resolveVolume } = await import('../vol/service');
  const { db } = await import('../db/client');
  const vol = (await resolveVolume(org, v.id))!;
  // vol/driveToShared.ts reattachBlock: a mount prepared on the head, then attached in its own transaction.
  const reattach = async (sbx: string, imageSha: string) => {
    const pm = await preparedOf(v, { commitId: v.c[4]!, imageSha });
    const slot = { sandboxId: sbx, hostId: host, mountPath: '/data', subPath: '', readOnly: false, required: null };
    return settle(db.transaction((tx: any) => attachTx(tx, vol, slot, 'block', pm)));
  };
  const raced = await sandboxOn();
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const w = reattach(raced, sha('4'));
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the reattach'), w.then((x) => `ended ${JSON.stringify(x)}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const got = await w;
  expect(typeof waited, String(waited)).toBe('number');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(got).toMatchObject({ ok: false, code: 'base_changed', status: 409 });
  expect(await mountRows(raced)).toEqual([]);
  expect(await mountCommands(raced)).toBe(0);
  // Prepared before the swap, attached after it.
  const late = await sandboxOn();
  expect(await reattach(late, sha('4'))).toMatchObject({ ok: false, code: 'base_changed', status: 409 });
  expect(await mountRows(late)).toEqual([]);
  const fresh = await sandboxOn();
  const ok = await reattach(fresh, NEW_SHA(v.c[4]!));
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
  expect((await mountRows(fresh)).length).toBe(1);
  expect(await mountCommands(fresh)).toBe(1);
}, 60_000);

dbTest('R11: a mount prepared before the swap and written after it is refused with 409 base_changed on the plain path and in a shared or an exclusive create, and no row lands; one prepared after lands', async () => {
  const v = await chain('stalemounts');
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[4]!] }));
  expect(r.status, await r.clone().text()).toBe(200);
  const { insertMountRows } = await import('../vol/mounts');
  const { writeCreateMounts } = await import('../vol/createMounts');
  const { db } = await import('../db/client');
  const tries: Array<[string, any, (sbx: string, pm: any) => Promise<unknown>]> = [
    ['plain rows', await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4') }), (sbx, pm) => db.transaction((tx: any) => insertMountRows(tx, sbx, org, host, [pm], tpl))],
    ['a shared create', await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4') }), (sbx, pm) => db.transaction((tx: any) => writeCreateMounts(tx, sbx, org, host, [pm], tpl, [], false))],
    ['an exclusive create', await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4'), mountPath: '/work', exclusive: true }), (sbx, pm) => db.transaction((tx: any) => writeCreateMounts(tx, sbx, org, host, [pm], tpl, [], false))],
  ];
  for (const [what, pm, run] of tries) {
    const sbx = await sandboxOn();
    const got = await settle(run(sbx, pm));
    expect(got, what).toMatchObject({ ok: false, code: 'base_changed', status: 409 });
    expect(await mountRows(sbx), what).toEqual([]);
  }
  const sbx = await sandboxOn();
  const fresh = await preparedOf(v, { commitId: v.c[4]!, imageSha: NEW_SHA(v.c[4]!) });
  await db.transaction((tx: any) => writeCreateMounts(tx, sbx, org, host, [fresh], tpl, [], false));
  expect((await mountRows(sbx)).length).toBe(1);
}, 60_000);

dbTest('R11e: a terminal create plan whose version got a scrubbed image is refused by the plan check (PTA05), whether it raced the final transaction or came after it; one planned on the new image lands', async () => {
  const v = await chain('terminal');
  const { terminalCreateMountPlan, writeTerminalCreateMounts } = await import('../vol/terminalCreateMounts');
  const { db } = await import('../db/client');
  const planFor = async (sbx: string, imageSha: string) => terminalCreateMountPlan(sbx, org, host, [await preparedOf(v, { commitId: v.c[4]!, imageSha })])!;
  // Raced: its FOR SHARE read of the version waits for the final transaction, then the check sees the new image.
  const raced = await sandboxOn();
  const racedPlan = await planFor(raced, sha('4'));
  const late = await sandboxOn();
  const latePlan = await planFor(late, sha('4'));
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const w = settle(db.transaction((tx: any) => writeTerminalCreateMounts(tx, racedPlan)));
  let waited: unknown;
  try { waited = await waiterOn(p.pid, 'the terminal create').catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const got = await w;
  expect(typeof waited, String(waited)).toBe('number');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(got).toMatchObject({ ok: false, code: 'PTA05' });
  expect((got as { message: string }).message).toMatch(/terminal mount commit bytes changed/);
  expect(await mountRows(raced)).toEqual([]);
  // Planned before the swap, written after it.
  const stale = await settle(db.transaction((tx: any) => writeTerminalCreateMounts(tx, latePlan)));
  expect(stale).toMatchObject({ ok: false, code: 'PTA05' });
  expect(await mountRows(late)).toEqual([]);
  const fresh = await sandboxOn();
  const freshPlan = await planFor(fresh, NEW_SHA(v.c[4]!));
  const ok = await settle(db.transaction((tx: any) => writeTerminalCreateMounts(tx, freshPlan)));
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
  expect((await mountRows(fresh)).length).toBe(1);
}, 60_000);

dbTest('R14: the final transaction locks the rows it changes before it reads the blockers: a mount transaction in flight on a holder is waited for, then seen (409 redaction_blocked)', async () => {
  const v = await chain('inflight');
  const sbx = await sandboxOn();
  const before = await rows(v);
  const { insertMountRows } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  const pm = await preparedOf(v, { commitId: v.c[4]!, imageSha: sha('4') });
  let gotPid!: (n: number) => void;
  const pidP = new Promise<number>((ok) => { gotPid = ok; });
  let commit!: () => void;
  const gate = new Promise<void>((ok) => { commit = ok; });
  const mount = settle(db.transaction(async (tx: any) => { await insertMountRows(tx, sbx, org, host, [pm], tpl); gotPid(await pidOf(tx)); await gate; }));
  const mp = await Promise.race([pidP, mount.then((m) => { throw new Error(`the mount ended first: ${JSON.stringify(m)}`); })]);
  const red = withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[4]!] }));
  red.catch(() => {});
  let waited: unknown;
  try { waited = await waiterOn(mp, 'the final transaction').catch((e) => e); } finally { commit(); }
  const m = await mount;
  const [r] = await red;
  const j = await r.json() as any;
  expect(typeof waited, String(waited)).toBe('number');
  expect(m.ok, JSON.stringify(m)).toBe(true);
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.blockers.mounts.map((x: any) => x.sandbox_id)).toEqual([sbx]);
  expect(await rows(v)).toEqual(before);
}, 60_000);

dbTest('R13: an upload intent opened on a holder in a transaction still open: the final transaction waits for it, then refuses with 409 redaction_blocked naming it', async () => {
  const v = await chain('intentopen');
  const { beginIntent } = await import('../vol/commits');
  const { newCommitId } = await import('../vol/paths');
  const { db } = await import('../db/client');
  let gotPid!: (n: number) => void;
  const pidP = new Promise<number>((ok) => { gotPid = ok; });
  let commit!: () => void;
  const gate = new Promise<void>((ok) => { commit = ok; });
  let opened = '';
  const it = settle(db.transaction(async (tx: any) => {
    opened = (await beginIntent({ volumeId: v.id, orgId: org, hostId: host, commitId: newCommitId(), baseCommitId: v.c[4]! }, tx)).intentId;
    gotPid(await pidOf(tx));
    await gate;
  }));
  const ip = await Promise.race([pidP, it.then((x) => { throw new Error(`the intent ended first: ${JSON.stringify(x)}`); })]);
  const red = withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[4]!] }));
  red.catch(() => {});
  let waited: unknown;
  try { waited = await waiterOn(ip, 'the final transaction').catch((e) => e); } finally { commit(); }
  const o = await it;
  const [r] = await red;
  const j = await r.json() as any;
  await pg`UPDATE volume_commit_intents SET state = 'released', finished_at = now() WHERE id = ${opened}`;
  expect(typeof waited, String(waited)).toBe('number');
  expect(o.ok, JSON.stringify(o)).toBe(true);
  expect(r.status, JSON.stringify(j)).toBe(409);
  expect(j.code).toBe('redaction_blocked');
  expect(j.blockers.uploads).toEqual([{ intent_id: opened, commit_id: v.c[4] }]);
}, 60_000);

dbTest('R13: an intent opened on the image read before the swap, while the final transaction commits: it waits, then 409 base_changed and no intent', async () => {
  const v = await chain('intentsha');
  const { beginIntent } = await import('../vol/commits');
  const { newCommitId } = await import('../vol/paths');
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const cid = newCommitId();
  const it = settle(beginIntent({ volumeId: v.id, orgId: org, hostId: host, commitId: cid, baseCommitId: v.c[4]!, baseImageSha: sha('4') } as any));
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the intent'), it.then((x) => `ended ${JSON.stringify(x)}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const got = await it;
  expect(typeof waited, String(waited)).toBe('number');
  expect(r.status, await r.clone().text()).toBe(200);
  expect(got).toMatchObject({ ok: false, code: 'base_changed', status: 409 });
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE commit_id = ${cid}`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('an upload planned while the final transaction commits waits for it, then refuses the scrubbed head with 409 base_changed', async () => {
  const v = await chain('uploadrace');
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[4]!] }));
  const plan = Promise.resolve(send('POST', `/${v.name}/files/upload`, { overwrite: true, files: [{ path: '/u.txt', size: 5, blocks: [sha('b')] }] }));
  plan.catch(() => {});
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the upload plan'), plan.then((x) => `answered ${x.status}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const res = await plan;
  const b = await res.json() as any;
  expect(r.status, await r.clone().text()).toBe(200);
  expect(res.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('base_changed');
  expect(typeof waited, String(waited)).toBe('number');
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${v.id} AND state = 'active'`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('an upload whose base got another image between its plan and its commit: 409 base_changed, no new version, its intent released', async () => {
  const v = await chain('uploadbase');
  const pl = await send('POST', `/${v.name}/files/upload`, { overwrite: true, files: [{ path: '/u.txt', size: 5, blocks: [sha('b')] }] });
  const pj = await pl.json() as any;
  expect(pl.status, JSON.stringify(pj)).toBe(200);
  // What a scrub of the head between the two does to its row (vol/redact.ts swaps image_sha).
  await pg`UPDATE volume_commits SET image_sha = ${NEW_SHA(v.c[4]!)} WHERE id = ${v.c[4]!}`;
  const res = await send('POST', `/${v.name}/files/upload/${pj.upload_id}/commit`, {});
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('base_changed');
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`;
  expect(n!.n).toBe(5);
  const [it] = await pg`SELECT state FROM volume_commit_intents WHERE volume_id = ${v.id} AND upload_id = ${pj.upload_id}`;
  expect(it!.state).toBe('released');
}, 60_000);

dbTest('R12b: a files API write built on the head before the swap: 409 base_changed, no new version', async () => {
  const v = await chain('writerace');
  const held = holdWrite();
  const put = Promise.resolve(app.request(`/v1/volumes/${v.name}/files/content?path=%2Fnew.txt`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'hello' }));
  put.catch(() => {});
  try { await reachedOrAnswered(held, put); } finally { gwHold = null; }
  // The write's intent would block the redaction: a lease that lapsed.
  await pg`UPDATE volume_commit_intents SET state = 'expired', finished_at = now() WHERE volume_id = ${v.id} AND state = 'active'`;
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[4]!] }));
  expect(r.status, await r.clone().text()).toBe(200);
  held.release();
  const res = await put;
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('base_changed');
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`;
  expect(n!.n).toBe(5);
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.c[4]);
}, 60_000);

dbTest('a tag put on the redacted version while the final transaction commits waits for it: 410 version_redacted and no tag', async () => {
  const v = await chain('tagrace');
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answerWith({ residue: [v.c[2]!] }));
  const put = Promise.resolve(send('PUT', `/${v.name}/tags/late`, { commit: v.c[1] }));
  put.catch(() => {});
  let waited: unknown;
  try { waited = await Promise.race([waiterOn(p.pid, 'the tag write'), put.then((x) => `answered ${x.status}`)]).catch((e) => e); } finally { p.release(); }
  const [r] = await p.run;
  const res = await put;
  const b = await res.json() as any;
  expect(r.status, await r.clone().text()).toBe(200);
  expect(res.status, JSON.stringify(b)).toBe(410);
  expect(b.code).toBe('version_redacted');
  expect([...await pg`SELECT name, commit_id FROM volume_tags WHERE volume_id = ${v.id}`]).toEqual([]);
  expect(typeof waited, String(waited)).toBe('number');
}, 60_000);

dbTest('R10: a restore of a holder that copied its files before the swap: 409 version_changed, head unchanged', async () => {
  const v = await chain('restoreholder');
  const held = holdPut((k) => k.includes(`/${v.id}/`) && k.endsWith('/image.json') && !v.c.some((c) => k.includes(c)));
  const restore = Promise.resolve(send('POST', `/${v.name}/restore`, { to: v.c[2] }));
  try { await reachedOrAnswered(held, restore); } finally { hold = null; }
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  expect(r.status, await r.clone().text()).toBe(200);
  held.release();
  const res = await restore;
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('version_changed');
  expect(b.commit_id).toBe(v.c[2]);
  const [vol] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.c[4]);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`;
  expect(n!.n).toBe(5);
}, 60_000);

dbTest('R10: a fork of a holder that copied its files before the swap: 409 version_changed, no fork volume', async () => {
  const v = await chain('forkholder');
  // At the size a new volume is made at: the fork copies, never grows.
  await pg`UPDATE volume_commits SET size_bytes = ${1024 * GIB} WHERE id = ${v.c[2]!}`;
  const name = `red-forkholder-copy-${process.pid}`;
  const held = holdPut((k) => k.endsWith('/image.json') && !k.includes(`/${v.id}/`));
  const fork = Promise.resolve(send('POST', `/${v.name}/fork`, { name, at: v.c[2] }));
  try { await reachedOrAnswered(held, fork); } finally { hold = null; }
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  expect(r.status, await r.clone().text()).toBe(200);
  held.release();
  const res = await fork;
  const b = await res.json() as any;
  expect(res.status, JSON.stringify(b)).toBe(409);
  expect(b.code).toBe('version_changed');
  const [n] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND name = ${name} AND deleted_at IS NULL`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('M-1: a grow at a mount that copied the head\'s image before the swap waits for the final transaction, then leaves the volume at its size and removes its copy; the next grow grows the scrubbed image', async () => {
  const v = await chain('grow');
  const { encodeImageJson } = await import('../vol/grow');
  const { parseImageJson } = await import('../vol/format');
  const { growOnDemand, resolveVolume } = await import('../vol/service');
  const { commitDir, volS3 } = await import('../vol/s3');
  // A 4 GiB head (one full map segment) past half full: a writable mount
  // grows it to the 10 GiB class, which reads no map segment. The scrubbed
  // image names another segment, so a grown copy shows which image it took.
  const image = (seg: string) => encodeImageJson({ v: 1, blockSize: 1048576, sizeBytes: 4 * GIB, segmentBlocks: 4096, segments: [seg], fs: { type: 'ext4', blockSize: 4096, uuid: '' }, nonZeroBlocks: 0 });
  const shaOf = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
  const before = image(sha('a'));
  const scrubbed = image(sha('b'));
  const dirOf = (c: string) => commitDir(volS3()!.cfg, org, v.id, c);
  store.set(`${dirOf(v.c[4]!)}image.json`, before);
  await pg`UPDATE volume_commits SET image_sha = ${shaOf(before)}, size_bytes = ${4 * GIB} WHERE id = ${v.c[4]!}`;
  await pg`UPDATE volumes SET size_gb = 4, max_bytes = ${4 * GIB}, logical_bytes = ${3 * GIB}, durable_seq = commit_seq WHERE id = ${v.id}`;
  // The head holds residue of c1: the host scrubs it to `scrubbed`.
  const answer: Answer = (p) => {
    const a = answerWith({ residue: [v.c[4]!] })(p);
    const res = a.result as any;
    res.holders = res.holders.map((h: any) => (h.imageSha ? { ...h, imageSha: shaOf(scrubbed), sizeBytes: 4 * GIB, imageJson: Buffer.from(scrubbed).toString('base64') } : h));
    return a;
  };
  // An image.json of this volume under no version of the chain: a grow's copy.
  const copies = () => [...store.keys()].filter((k) => k.includes(`/${v.id}/`) && k.endsWith('/image.json') && !v.c.some((c) => k.includes(c)));
  const p = await redactPaused(v, 'beforeCommit', { commits: [v.c[1]] }, answer);
  const grow = settle(growOnDemand((await resolveVolume(org, v.id))!));
  let waited: unknown;
  let copied: unknown[] = [];
  try {
    waited = await waiterOn(p.pid, 'the grow').catch((e) => e);
    copied = copies().map((k) => parseImageJson(store.get(k)!).segments);
  } finally { p.release(); }
  const [r] = await p.run;
  expect(r.status, await r.clone().text()).toBe(200);
  const got = await grow;
  expect(typeof waited, String(waited)).toBe('number');
  // It had copied the head's image as it was before the swap, grown.
  expect(copied).toEqual([[sha('a'), null, null]]);
  expect(got).toEqual({ ok: true, v: null });
  const [vol] = await pg`SELECT head_commit_id, max_bytes FROM volumes WHERE id = ${v.id}`;
  expect(vol!.head_commit_id).toBe(v.c[4]);
  expect(Number(vol!.max_bytes)).toBe(4 * GIB);
  const [n] = await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${v.id}`;
  expect(n!.n).toBe(5);
  expect((await rows(v)).find((x) => x.id === v.c[4])!.image_sha).toBe(shaOf(scrubbed));
  expect(copies()).toEqual([]);
  // The next writable mount grows the scrubbed image.
  const after = await growOnDemand((await resolveVolume(org, v.id))!);
  expect(Number(after?.maxBytes)).toBe(10 * GIB);
  const [head] = await pg`SELECT id, parent_id, image_sha FROM volume_commits WHERE id = ${after!.headCommitId}`;
  expect(head!.parent_id).toBe(v.c[4]);
  const grown = store.get(`${dirOf(head!.id)}image.json`)!;
  expect(shaOf(grown)).toBe(head!.image_sha);
  expect(parseImageJson(grown).segments).toEqual([sha('b'), null, null]);
}, 60_000);

dbTest('R16: a host image.json that does not hash to its sha: 502 redaction_failed naming the holder, nothing changed', async () => {
  const v = await chain('badimage');
  const before = await rows(v);
  const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), (p) => {
    const a = answerWith({ residue: [v.c[2]!] })(p);
    (a.result as any).holders[0].imageJson = NEW_IMAGE(v.c[3]!);
    return a;
  });
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(502);
  expect(j.code).toBe('redaction_failed');
  expect(j.error).toContain(`${v.c[2]} does not hash to its sha`);
  expect(await rows(v)).toEqual(before);
  for (const c of v.c) for (const k of v.keys(c)) expect(new TextDecoder().decode(store.get(k))).toBe(`${k} original`);
}, 60_000);

dbTest('R17b: a final transaction rolled back by a holder purged since the plan: one failed outcome (volume_changed) and one audit entry, however many callers finish it', async () => {
  const v = await chain('rollback');
  const before = (await rows(v)).find((x) => x.id === v.c[1]);
  const { startRedaction, finishRedaction } = await import('../vol/redact');
  const { resolveVolume } = await import('../vol/service');
  const rec = await startRedaction((await resolveVolume(org, v.id))!, { commits: [v.c[1]!], reason: 'rollback', dryRun: false }, { apiKeyId: 'key_redact_test', userId: null });
  const [cmd] = await pg`SELECT id, payload FROM host_commands WHERE id = ${rec.commandId!}`;
  const a = answerWith({ residue: [v.c[2]!] })(cmd!.payload);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(a.result as any)}, finished_at = now() WHERE id = ${cmd!.id}`;
  // Retention purged the holder after the plan: its swap matches no row.
  await pg`UPDATE volume_commits SET expired_at = now(), purged_at = now() WHERE id = ${v.c[2]!}`;
  await Promise.all(Array.from({ length: 8 }, () => finishRedaction(rec.id)));
  const [row] = await pg`SELECT state, error FROM volume_commit_redactions WHERE id = ${rec.id}`;
  expect(row!.state).toBe('failed');
  expect(row!.error.code).toBe('volume_changed');
  expect(await auditRows(rec.id)).toBe(1);
  expect((await rows(v)).find((x) => x.id === v.c[1])).toEqual(before);
}, 60_000);

dbTest('R20: the bucket refuses the held image.json during cleanup: the metadata flush loop flushes it on its own, and the volume loop then finishes the redaction', async () => {
  const v = await chain('flushloop');
  const imageKey = v.keys(v.c[2]!).find((k) => k.endsWith('/image.json'))!;
  refusePut = (k) => k === imageKey;
  try {
    const [r] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
    expect(r.status, await r.clone().text()).toBe(202);
    const [c] = await pg`SELECT meta_flushed FROM volume_commits WHERE id = ${v.c[2]!}`;
    expect(c!.meta_flushed).toBe(false);
  } finally {
    refusePut = null;
  }
  const { flushPendingMeta } = await import('../vol/meta');
  await flushPendingMeta();
  expect(Buffer.from(store.get(imageKey)!).toString('base64')).toBe(NEW_IMAGE(v.c[2]!));
  const [c] = await pg`SELECT meta_flushed FROM volume_commits WHERE id = ${v.c[2]!}`;
  expect(c!.meta_flushed).toBe(true);
  const { resumeRedactions } = await import('../vol/redact');
  await resumeRedactions();
  const [rec] = await pg`SELECT state FROM volume_commit_redactions WHERE volume_id = ${v.id}`;
  expect(rec!.state).toBe('done');
}, 60_000);

/** `n` side versions of `v` (based on its head, made a minute ago), each `size` bytes. */
async function sides(v: Vol, n: number, size = GIB): Promise<string[]> {
  const { newCommitId } = await import('../vol/paths');
  const ids = Array.from({ length: n }, () => newCommitId());
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, author_id, image_sha, index_sha, size_bytes, s3_written, created_at)
           SELECT id, ${v.id}, ${org}, NULL, false, 'side', ${v.c[4]!}, 'sandbox', 'sbx_writer', ${sha('7')}, ${sha('a')}, ${size}, true, now() - interval '1 minute'
             FROM unnest(${pg.array(ids)}::text[]) AS id`;
  return ids;
}
const planBytes = async (id: string) => Number((await pg`SELECT octet_length(plan::text) AS n FROM volume_commit_redactions WHERE id = ${id}`)[0]!.n);

dbTest('M2: the count cap bounds the payloads: 5,001 kept versions are checked and redacted; 50,001 are refused with 422 redaction_too_large before any host command; 50,000 are redacted', async () => {
  const v = await chain('many');
  await sides(v, 4_997);
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j).slice(0, 500)).toBe(200);
  expect(payload.holders.length).toBe(5_001);
  console.log(`[redact.int] 5,001 holders: command payload ${JSON.stringify(payload).length} bytes, ${Math.round(JSON.stringify(payload.holders).length / 5_001)} bytes per holder; plan ${await planBytes(j.id)} bytes`);
  const w = await chain('toomany');
  const ws = await sides(w, 49_997);
  const t = await redact(w.name, { commits: [w.c[1]] });
  const tj = await t.json() as any;
  expect(t.status, JSON.stringify(tj)).toBe(422);
  expect(tj).toMatchObject({ code: 'redaction_too_large', versions: 50_001, max: 50_000 });
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${w.id}`;
  expect(n!.n).toBe(0);
  // At the cap: every list of the versions goes to Postgres as one parameter
  // (a statement takes 65,535; the blockers read names the set 4 times).
  await pg`UPDATE volume_commits SET expired_at = now(), purged_at = now() WHERE id = ${ws[0]!}`;
  const [a, big] = await withHost(redact(w.name, { commits: [w.c[1]] }), answerWith({ residue: [w.c[2]!] }));
  const aj = await a.json() as any;
  expect(a.status, JSON.stringify(aj).slice(0, 500)).toBe(200);
  expect(big.holders.length).toBe(50_000);
  console.log(`[redact.int] 50,000 holders: command payload ${JSON.stringify(big).length} bytes; plan ${await planBytes(aj.id)} bytes`);
}, 240_000);

dbTest('M2: versions whose scrubbed images could not fit in the host\'s answer: 422 redaction_too_large naming answer_bytes, before any host command', async () => {
  // 2,004 kept versions of 4 TiB: each new image.json is ~92 KB in base64,
  // 184 MB in all, past 7/8 of the 128 MiB completion body limit.
  const v = await chain('bigimages');
  await sides(v, 2_000, 4 * 1024 * GIB);
  await pg`UPDATE volume_commits SET size_bytes = ${4 * 1024 * GIB} WHERE volume_id = ${v.id}`;
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[1]] }), answerWith({ residue: [v.c[2]!] }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j).slice(0, 500)).toBe(422);
  expect(j).toMatchObject({ code: 'redaction_too_large', versions: 2_004, max_answer_bytes: Math.floor(128 * 2 ** 20 * 7 / 8) });
  expect(j.answer_bytes).toBeGreaterThan(j.max_answer_bytes);
  expect(payload).toBeNull();
  const [n] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE host_id = ${host} AND payload->>'volumeId' = ${v.id}`;
  expect(n!.n).toBe(0);
}, 120_000);

dbTest('M3: a purge that claimed a version a redaction then tombstoned: its failed bucket delete leaves the tombstone purged', async () => {
  const v = await chain('purgeclaim');
  await pg`UPDATE volume_commits SET expired_at = now() - interval '5 days' WHERE id = ${v.c[1]!}`;
  const { startRedaction, finishRedaction } = await import('../vol/redact');
  const { resolveVolume } = await import('../vol/service');
  const { __purgeFaults, runRetention } = await import('../vol/gc');
  const rec = await startRedaction((await resolveVolume(org, v.id))!, { commits: [v.c[1]!], reason: 'claimed', dryRun: false }, { apiKeyId: 'key_redact_test', userId: null });
  const [cmd] = await pg`SELECT id, payload FROM host_commands WHERE id = ${rec.commandId!}`;
  const a = answerWith({ residue: [v.c[2]!] })(cmd!.payload);
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(a.result as any)}, finished_at = now() WHERE id = ${cmd!.id}`;
  const dir = v.keys(v.c[1]!)[0]!.replace(/[^/]+$/, '');
  const between: { state: string | null } = { state: null };
  __purgeFaults({
    afterClaim: async (id) => {
      if (id !== v.c[1]) return;
      // The redaction lands between the purge's claim and its deletes, and the deletes then fail.
      between.state = (await finishRedaction(rec.id))?.state ?? 'missing';
      refuseDelete = (k) => k.startsWith(dir);
    },
  });
  try { await runRetention(Date.now(), (async () => 0) as any); } finally { __purgeFaults(null); refuseDelete = null; }
  expect(between.state).toBe('done');
  const [c1] = await pg`SELECT redacted_at, purged_at FROM volume_commits WHERE id = ${v.c[1]!}`;
  expect(c1!.redacted_at).not.toBeNull();
  expect(c1!.purged_at).not.toBeNull();
}, 60_000);
