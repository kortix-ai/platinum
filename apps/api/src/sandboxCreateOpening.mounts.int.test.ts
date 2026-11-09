// Real SQL for the complete authenticated read-only mounted opening.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { K, setConfig } from './config';
import * as directory from './vol/directory';
import { newVolumeId, newCommitId } from './vol/paths';
import { parseSandboxVolumes, prepareOne, openingVolumeAffinity, volumeAffinityHosts } from './vol/mounts';
import { createPhaseClock } from './createPhaseClock';
import { createCreateOpeningStore, readCreateMountOpening, CREATE_OPENING_REUSE_MS } from './sandboxCreateOpening';
import { lookupFreshTemplate, hasFreshTemplateObservation } from './templateLookup';
import { db } from './db/client';
import { Hono } from 'hono';
import * as openingModule from './sandboxCreateOpening';
import { sandboxesRoute } from './api/sandboxes';
import { makeSandbox } from './test/factories';
import { __resetBucketsForTest } from './rateLimit';
const pg = intPg();
let org = '', other = '', tpl = '', vol = '', head = '', regional: any;
const name = `complete-opening-${process.pid}`;
const flags = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED]; let saved: any[] = [];
const actor = 'key_complete', idem = 'complete-opening-valid-key';
const body = () => ({ name: 'box', template: name, volumes: { '/data': { volume: vol, read_only: true } } });
const request = (b: any) => new Request('http://local/v1/sandboxes', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': idem }, body: JSON.stringify(b) });
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { resolve, promise }; };
const make = (now?: () => number, fresh: any = lookupFreshTemplate, mounts: any = readCreateMountOpening) =>
  createCreateOpeningStore(undefined, async () => null, now, undefined, () => true, async () => undefined, fresh, mounts);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg); tpl = await makeTemplate(pg);
  vol = newVolumeId(); head = newCommitId();
  await pg`UPDATE templates SET org_id=${org}, name=${name} WHERE id=${tpl}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    VALUES (${vol}, ${org}, 'complete-opening-vol', 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${head}, ${vol}, ${org}, 1, true, 'init', 'system', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id=${head} WHERE id=${vol}`;
  saved = await pg`SELECT key, value FROM app_config WHERE key=ANY(${flags})`;
  for (const k of flags) await setConfig(k, true, 'complete-opening-test');
  regional = spyOn(directory, 'directoryMatters').mockReturnValue(true);
});
afterAll(async () => {
  regional?.mockRestore(); if (!DB_READY) return pg.end();
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id=${org}`;
  await pg`UPDATE volumes SET head_commit_id=NULL WHERE id=${vol}`;
  await pg`DELETE FROM volume_commits WHERE volume_id=${vol}`;
  await pg`DELETE FROM volumes WHERE id=${vol}`;
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  for (const k of flags) { const r = saved.find(r => r.key === k); if (r) await setConfig(k, r.value, 'complete-opening-restore'); else await pg`DELETE FROM app_config WHERE key=${k}`; }
  await pg.end();
});
dbTest('fresh template AND coherent volume snapshot dispatch before any sibling answers', async () => {
  const gate = deferred<void>(), sent = deferred<void>(); const calls: string[] = [];
  const s = make(undefined, async (...a: any[]) => { calls.push('template'); await gate.promise; return (lookupFreshTemplate as any)(...a); },
    async (...a: any[]) => { calls.push('mounts'); sent.resolve(); await gate.promise; return (readCreateMountOpening as any)(...a); });
  const b = body(), r = request(b); s.prefetch(r, org, ['*'], actor); await sent.promise;
  expect(calls.sort()).toEqual(['mounts', 'template']);
  const hit = await s.consume(r, org, b, actor); expect(hit).toBeDefined(); gate.resolve();
  const opened = await hit!.mounts!(parseSandboxVolumes(b.volumes)); expect(opened?.ids).toEqual([vol]);
  expect((await hit!.template())?.id).toBe(tpl); expect(await r.json()).toEqual(b);
});
dbTest('exact normalized mounts reuse one real coherent snapshot and fresh template provenance', async () => {
  const s = make(), b = body(), r = request(b); s.prefetch(r, org, ['*'], actor);
  const hit = (await s.consume(r, org, b, actor))!;
  const row = await hit.template(); expect(row?.id).toBe(tpl); expect(hasFreshTemplateObservation(row)).toBe(true);
  const specs = parseSandboxVolumes(b.volumes), opened = (await hit.mounts!(specs))!;
  expect((await opened.resolved.get(vol))?.orgId).toBe(org);
  const select = spyOn(db, 'select');
  try {
    const p = await prepareOne(org, specs[0]!, Date.now()+2000, { resolved: opened.resolved, subimageWaitMs: 0, mayCreateSubdirs: false }, createPhaseClock());
    expect(p.baseCommitId).toBe(head); expect(select).not.toHaveBeenCalled();
  } finally { select.mockRestore(); }
  expect(await opened.read).toEqual(await volumeAffinityHosts([{ vol: { id: vol } }]));
});
for (const field of ['volume', 'subdir', 'readOnly', 'mountPath', 'required', 'share'] as const) dbTest(`${field} mismatch never reuses mount observation`, async () => {
  const s = make(), b = body(), r = request(b); s.prefetch(r, org, ['*'], actor);
  const hit = (await s.consume(r, org, b, actor))!;
  const specs = parseSandboxVolumes(b.volumes);
  Object.assign(specs[0]!, { [field]: field === 'readOnly' || field === 'required' ? false : field === 'share' ? 'node' : 'different' });
  expect(await hit.mounts!(specs)).toBeUndefined();
});
for (const mode of ['consume-expired', 'reply-expired', 'failure'] as const) dbTest(`${mode} discards complete opening without promoting speculative errors`, async () => {
  let clock = 0; const gate = deferred<void>(), sent = deferred<void>();
  const s = make(() => clock, undefined, async (...a: any[]) => { sent.resolve(); await gate.promise; if (mode === 'failure') throw new Error('speculative'); return (readCreateMountOpening as any)(...a); });
  const b = body(), r = request(b); s.prefetch(r, org, ['*'], actor); await sent.promise;
  if (mode === 'consume-expired') clock = CREATE_OPENING_REUSE_MS;
  const hit = await s.consume(r, org, b, actor);
  const p = hit?.mounts?.(parseSandboxVolumes(b.volumes));
  if (mode === 'reply-expired') clock = CREATE_OPENING_REUSE_MS;
  gate.resolve(); expect(await p).toBeUndefined();
});
for (const scopes of [['sandboxes:write'], ['sandboxes:write', 'volumes:read']]) dbTest(`mount SQL observes volume scope ${scopes}`, async () => {
  let calls = 0; const s = make(undefined, undefined, async (...a: any[]) => { calls++; return (readCreateMountOpening as any)(...a); });
  const b = body(), r = request(b); s.prefetch(r, org, scopes, actor);
  const hit = await s.consume(r, org, b, actor);
  const opened = await hit?.mounts?.(parseSandboxVolumes(b.volumes));
  expect(calls).toBe(scopes.length === 2 ? 1 : 0); expect(!!opened).toBe(scopes.length === 2);
});
dbTest('foreign org cannot observe the volume or private template', async () => {
  const s = make(), b = body(), r = request(b); s.prefetch(r, other, ['*'], actor);
  const hit = (await s.consume(r, other, b, actor))!;
  expect(await hit.template()).toBeUndefined();
  const opened = (await hit.mounts!(parseSandboxVolumes(b.volumes)))!;
  expect(await opened.resolved.get(vol)).toBeNull();
});
dbTest('required-only routing excludes optional siblings but retains coherent affinity', async () => {
  const specs = parseSandboxVolumes({ '/data': { volume: vol }, '/optional': { volume: newVolumeId(), required: false } });
  const opened = await readCreateMountOpening(org, specs);
  expect([...opened.resolved.keys()]).toEqual([vol]); expect(opened.ids).toEqual([vol]);
  expect(await openingVolumeAffinity(org, specs, opened.resolved)).toEqual(await opened.read);
});

for (const mode of ['template-refusal', 'mismatch'] as const) dbTest(`handler ${mode} preserves precedence with complete opening and no mount writes`, async () => {
  const s = createCreateOpeningStore(undefined, async () => null, undefined, undefined, () => true), app = new Hono<{ Variables: { auth: any } }>();
  let observed = false;
  app.use('*', async (c, next) => {
    __resetBucketsForTest();
    c.set('auth', { role: 'org', orgId: org, scopes: ['*'], apiKeyId: actor });
    s.prefetch(c.req.raw, org, ['*'], actor);
    await Bun.sleep(10); await next();
  });
  app.route('/v1/sandboxes', sandboxesRoute);
  app.onError((e, c) => c.json({ error: String(e) }, 500));
  const b = { ...body(), template: `missing-${mode}-${Date.now()}` };
  const sbx = mode === 'mismatch' ? await makeSandbox(pg, { orgId: org, templateId: tpl }) : null;
  if (sbx) await pg`INSERT INTO sandbox_idempotency_keys (org_id, actor_key, key, sandbox_id, request_hash)
    VALUES (${org}, ${actor}, ${idem}, ${sbx}, 'different')`;
  const consume = spyOn(openingModule, 'consumeSandboxCreateOpening').mockImplementation(async (...a) => {
    const hit = await s.consume(...a);
    return hit && { ...hit, mounts: async (specs) => { const v = await hit.mounts?.(specs); observed = !!v; return v; } };
  });
  try {
    const r = await app.request(request(b)); expect(r.status, await r.clone().text()).toBe(mode === 'mismatch' ? 422 : 404);
    expect(observed).toBe(true);
    expect(await pg`SELECT id FROM volume_mounts WHERE org_id=${org}`).toHaveLength(0);
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${org})`).toHaveLength(0);
  } finally { consume.mockRestore(); if (sbx) { await pg`DELETE FROM sandbox_idempotency_keys WHERE sandbox_id=${sbx}`; await pg`DELETE FROM sandboxes WHERE id=${sbx}`; } }
});
