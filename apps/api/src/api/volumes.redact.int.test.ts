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
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';

const store = new Map<string, Uint8Array>();
/** One PUT the test holds until it releases it (a restore's or a fork's copy). */
let hold: { match: (key: string) => boolean; reached: () => void; release: Promise<void> } | null = null;
/** PUTs the bucket refuses (403: not retried). */
let refusePut: ((key: string) => boolean) | null = null;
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
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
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
const made: string[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_redact_test', userId: null, scopes: null }); await next(); });
const send = (method: string, path: string, body?: unknown) => app.request(`/v1/volumes${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const redact = (v: string, body: Record<string, unknown>) => send('POST', `/${v}/redactions`, { reason: 'a credential was written by mistake', confirm_data_loss: true, ...body });

beforeAll(async () => {
  if (!DB_READY) return;
  await (await import('../config')).loadConfig();
  const { volumesRoute } = await import('./volumes');
  app.route('/v1/volumes', volumesRoute);
  const { volS3, volStorageFingerprint } = await import('../vol/s3');
  fp = volStorageFingerprint(volS3()!.cfg);
  org = await makeOrg(pg);
  // Each test makes a volume; the fork test reaches the count check.
  await (await import('../config')).patchOrgOverride(org, { set: { volMaxCount: 100 } }, 'volumes.redact.int');
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp}, last_heartbeat = now() + interval '1 hour',
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3, "volRedactV": 1}'::jsonb WHERE id = ${host}`;
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
  if (made.length) {
    await pg`DELETE FROM volume_commit_redactions WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_tags WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(made)}`;
    await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  }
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
