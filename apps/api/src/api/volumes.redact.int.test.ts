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
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') { store.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null); }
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
        ...(applied && !live[h.commitId] ? { imageSha: sha('e'), sizeBytes: GIB, imageJson: NEW_IMAGE(h.commitId) } : {}),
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
  const before = await rows(v);
  const [r, payload] = await withHost(redact(v.name, { commits: [v.c[1]], dry_run: true, confirm_data_loss: undefined }), answerWith({ residue: [v.c[2]!, v.c[3]!], live: { [v.c[4]!]: 'secret.env' } }));
  const j = await r.json() as any;
  expect(r.status, JSON.stringify(j)).toBe(200);
  expect(payload.apply).toBe(false);
  expect(payload.redact).toEqual([{ commit: expect.objectContaining({ commitId: v.c[1] }), base: expect.objectContaining({ commitId: v.c[0] }) }]);
  expect(holdersSent(payload)).toEqual([v.c[2], v.c[3], v.c[4]].sort());
  expect(j.state).toBe('done');
  expect(j.dry_run).toBe(true);
  expect(j.plan.versions).toEqual([{ commit_id: v.c[1], base_id: v.c[0], sub_path: '' }]);
  expect(j.plan.scrub).toEqual([v.c[2], v.c[3]].sort());
  expect(j.plan.holders.find((h: any) => h.commit_id === v.c[4]).live).toEqual([{ path: 'secret.env', owner: 'file', units: 3 }]);
  expect(j.plan.blockers.uploads).toEqual([{ intent_id: `vci_dry_${process.pid}`, commit_id: v.c[4] }]);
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
    expect(after.find((x) => x.id === h).image_sha).toBe(sha('e'));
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
