// Volumes on apps over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host). The host says it serves shared volumes, so
// a release's VM goes through the real mount admission; nothing mounts it.
// What each VM was sent, and as whom, is kept. Run: bun test src/apps/volumes.int.test.ts
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

// Volumes need object storage configured (config.ts volumesAvailable); nothing here reaches it.
process.env.PT_S3_BUCKET ||= 'apps-volumes-test';
process.env.PT_S3_ENDPOINT ||= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ||= 'test';
process.env.PT_S3_SECRET_KEY ||= 'test';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let TUNING: typeof import('./worker').TUNING;
let other = '';
/** What each release's VM was sent, and the scopes it was sent with. */
const sent = new Map<string, { body: any; scopes: string[] }>();
/** The same of the VM each release's command ran in, and what is done while it runs. */
const sentFirst = new Map<string, { body: any; scopes: string[] }>();
let whileItRuns: (vm: string) => Promise<unknown> = async () => null;
/** Runs between the app's own checks and the VM's create. */
let beforeCreate: () => Promise<unknown> = async () => null;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  other = await makeOrg(pg);
  ({ TUNING } = await import('./worker'));
  Object.assign(TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
  const { __setAppsPlatformForTests } = await import('./worker');
  const { platform, releaseAuth, releaseVmCreateBody, vmCreateBody } = await import('./platform');
  __setAppsPlatformForTests({
    createVm: async (app, d, cfg, v) => {
      sent.set(d.id, { body: vmCreateBody(app, d, cfg), scopes: releaseAuth(d, cfg).scopes as string[] });
      await beforeCreate();
      return platform.createVm(app, d, cfg, v);
    },
    createReleaseVm: async (app, d, cfg) => {
      sentFirst.set(d.id, { body: releaseVmCreateBody(app, d, cfg), scopes: releaseAuth(d, cfg).scopes as string[] });
      return platform.createReleaseVm(app, d, cfg);
    },
    runReleaseCmd: async (id, cmd) => { await whileItRuns(id); return rig.runReleaseCmd(id, cmd); },
  });
  await pg`UPDATE hosts SET vol_v = 9, metadata = metadata || ${pg.json({ sharedfsV: 1 })} WHERE id = ${rig.host}`;
});
afterAll(async () => {
  if (DB_READY) {
    const { __setAppsPlatformForTests } = await import('./worker');
    __setAppsPlatformForTests(null);
    await pg`DELETE FROM volume_mounts WHERE org_id = ${rig.org}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${rig.org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${rig.org}`;
    await pg`DELETE FROM volumes WHERE org_id IN (${rig.org}, ${other})`;
    await rig.down();
    await cleanupOrg(pg, other);
  }
  await pg.end();
});

const tag = () => Math.random().toString(36).slice(2, 8);
async function volume(org: string, fsType: 'sharedfs' | 'block'): Promise<{ id: string; name: string }> {
  const id = `vol_${ulid()}`, name = `${fsType}-${tag()}`;
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type) VALUES (${id}, ${org}, ${name}, 1, 'available', 'vol', 'vold', ${fsType})`;
  if (fsType === 'block') await asBlock(org, id);
  return { id, name };
}
/** What a block volume has that a shared one does not: a first version. */
async function asBlock(org: string, id: string): Promise<void> {
  const head = `vc_${ulid()}`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${org}, 1, true, 'init', 'system', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET fs_type = 'block', head_commit_id = ${head}, commit_seq = 1, max_bytes = 1073741824 WHERE id = ${id}`;
}

/** /v1/apps as an API key holding these scopes. */
function asKey(scopes: string[]) {
  const api = new Hono<{ Variables: { auth: any } }>();
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    if (!api.routes.length) {
      const { appsRoute } = await import('../api/apps');
      const { apiOnError } = await import('../apiOnError');
      api.use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', apiKeyId: null, userId: undefined, scopes }); await next(); });
      api.route('/', appsRoute);
      api.onError(apiOnError);
    }
    const r = await api.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
}
/** The mounts of a VM, as admitted. */
const mountsOf = async (vm: string) => [...await pg`SELECT volume_id, mount_path, sub_path, read_only, needs_shared FROM volume_mounts WHERE sandbox_id = ${vm} ORDER BY mount_path`];
const bare = (volumes: unknown) => ({ slug: rig.slug(), port: 8080, volumes });

describe('volumes on an app', () => {
  dbTest('a shared volume mounts read/write: kept by id, sent to its VM, the release holding volumes:write', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-rw', 'rw', { volumes: { '/data': { volume: sfs.name } } });
    expect((await rig.call('GET', `/${a.id}`)).body.volumes).toEqual({ '/data': { volume: sfs.id } });
    const d = await rig.ended(a.d);
    expect(d.status).toBe('live');
    expect(d.config.volumes).toEqual({ '/data': { volume: sfs.id } });
    expect(sent.get(a.d)!.body.volumes).toEqual({ '/data': { volume: sfs.id } });
    expect(await mountsOf(d.sandbox_id)).toEqual([{ volume_id: sfs.id, mount_path: '/data', sub_path: '', read_only: false, needs_shared: true }]);
    expect(sent.get(a.d)!.scopes).toEqual(['templates:write', 'sandboxes:write', 'volumes:write']);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a deploy that names volumes is refused, and says what changes them; one that names none mounts what the app has', async () => {
    const [has, other] = [await volume(rig.org, 'sharedfs'), await volume(rig.org, 'sharedfs')], a = await rig.create('web:vol-deploy', 'deploys', { volumes: { '/data': { volume: has.id } } });
    await rig.ended(a.d);
    for (const volumes of [{ '/data': { volume: other.id } }, {}, null]) {
      const no = await rig.call('POST', `/${a.id}/deploy`, { volumes });
      expect([no.status, no.body.code, no.body.error]).toEqual([400, 'bad_request', 'volumes: a deploy mounts the volumes it has; change that with PATCH /v1/apps/:id']);
    }
    expect((await rig.call('GET', `/${a.id}/deployments`)).body).toHaveLength(1);
    const d = await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
    expect(d.config.volumes).toEqual({ '/data': { volume: has.id } });
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('any volume mounts read-only, at a subdir, the release holding volumes:read only', async () => {
    const blk = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-ro', 'ro', { volumes: { '/site': { volume: blk.name, read_only: true, subdir: '/public' } } });
    const want = { '/site': { volume: blk.id, read_only: true, subdir: '/public' } };
    expect((await rig.call('GET', `/${a.id}`)).body.volumes).toEqual(want);
    const d = await rig.ended(a.d);
    expect([d.status, await mountsOf(d.sandbox_id)]).toEqual(['live', [{ volume_id: blk.id, mount_path: '/site', sub_path: 'public', read_only: true, needs_shared: false }]]);
    expect(sent.get(a.d)).toEqual({ body: expect.objectContaining({ volumes: want }), scopes: ['templates:write', 'sandboxes:write', 'volumes:read'] });
    // What the VM is sent is what POST /v1/sandboxes accepts.
    const { parseSandboxVolumes } = await import('../vol/mounts');
    expect(parseSandboxVolumes(sent.get(a.d)!.body.volumes)).toEqual([{ mountPath: '/site', volume: blk.id, readOnly: true, subdir: 'public' }]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('refused: a writable block mount, a mount option for sandboxes only, and a volume not of this org', async () => {
    const blk = await volume(rig.org, 'block');
    const foreign = await volume(other, 'sharedfs');
    let r = await rig.call('POST', '/', bare({ '/data': { volume: blk.name } }));
    expect([r.status, r.body.code]).toEqual([400, 'volume_not_shared']);
    expect(r.body.error).toContain('blue-green');
    for (const extra of [{ exclusive: true }, { ref: 'v1' }, { share: 'node' }, { delete_with_sandbox: true }, { required: false }]) {
      r = await rig.call('POST', '/', bare({ '/data': { volume: blk.name, read_only: true, ...extra } }));
      expect([r.status, r.body.code, r.body.error]).toEqual([400, 'invalid_volume_mount', expect.stringContaining(Object.keys(extra)[0]!)]);
    }
    r = await rig.call('POST', '/', bare([{ volume_id: blk.id, mount_path: '/data', mode: 'ro' }]));
    expect([r.status, r.body.code]).toEqual([400, 'invalid_volume_mount']);
    r = await rig.call('POST', '/', bare({ '/etc/x': { volume: blk.name, read_only: true } }));
    expect([r.status, r.body.code]).toEqual([400, 'invalid_volume_mount']);
    for (const ref of [foreign.id, foreign.name, 'no-such-volume']) {
      r = await rig.call('POST', '/', bare({ '/data': { volume: ref } }));
      expect([r.status, r.body.code]).toEqual([404, 'volume_not_found']);
    }
    // A refused edit changes nothing.
    const made = await rig.call('POST', '/', bare({}));
    expect([made.status, made.body.volumes]).toEqual([201, {}]);
    r = await rig.call('PATCH', `/${made.body.id}`, { port: 9090, volumes: { '/data': { volume: blk.id } } });
    expect([r.status, r.body.code]).toEqual([400, 'volume_not_shared']);
    expect(await rig.app(made.body.id)).toMatchObject({ port: 8080, volumes: {} });
    await rig.call('DELETE', `/${made.body.id}`);
  });

  dbTest('a key mounts read-only with volumes:read and read/write with volumes:write, and keeps apps it cannot remount', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    const appsOnly = asKey(['apps:write']), ro = asKey(['apps:write', 'volumes:read']), rw = asKey(['apps:write', 'volumes:write']);
    const readOnly = { '/data': { volume: sfs.name, read_only: true } }, readWrite = { '/data': { volume: sfs.name } };
    let r = await appsOnly('POST', '/', bare(readOnly));
    expect([r.status, r.body.code, r.body.required]).toEqual([403, 'insufficient_scope', 'volumes:read']);
    r = await ro('POST', '/', bare(readWrite));
    expect([r.status, r.body.code, r.body.required]).toEqual([403, 'insufficient_scope', 'volumes:write']);
    const mine = await ro('POST', '/', bare(readOnly));
    expect(mine.status).toBe(201);
    const app = await rw('POST', '/', bare(readWrite));
    expect([app.status, app.body.volumes]).toEqual([201, { '/data': { volume: sfs.id } }]);
    // An edit that queues a release mounts what the app keeps; one that queues none, or removes every mount, needs nothing.
    r = await appsOnly('PATCH', `/${app.body.id}`, { port: 9090 });
    expect([r.status, r.body.required]).toEqual([403, 'volumes:write']);
    r = await ro('PATCH', `/${app.body.id}`, { runtime_env: { A: { value: '1' } } });
    expect([r.status, r.body.required]).toEqual([403, 'volumes:write']);
    expect((await appsOnly('PATCH', `/${app.body.id}`, { name: 'renamed' })).status).toBe(200);
    expect((await appsOnly('PATCH', `/${app.body.id}`, { volumes: null })).body.volumes).toEqual({});
    for (const id of [mine.body.id, app.body.id]) await rig.call('DELETE', `/${id}`);
  });

  dbTest('new mounts boot the template already built, and a rollback brings back the old ones for a key that may mount them', async () => {
    TUNING.drainMs = 0;
    try {
      const sfs = await volume(rig.org, 'sharedfs'), blk = await volume(rig.org, 'block');
      const a = await rig.create('web:vol-move', 'm', { volumes: { '/data': { volume: sfs.id } } });
      const v1 = await rig.ended(a.d);
      expect(v1.status).toBe('live');
      const moved = { '/data': { volume: sfs.id, read_only: true }, '/assets': { volume: blk.id, read_only: true } };
      const p = await rig.call('PATCH', `/${a.id}`, { volumes: { '/data': { volume: sfs.name, read_only: true }, '/assets': { volume: blk.name, read_only: true } } });
      expect([p.status, p.body.redeploy_queued, p.body.volumes]).toEqual([200, true, moved]);
      const v2 = await rig.ended(p.body.deployment.id);
      expect([v2.status, v2.trigger, v2.build_key, v2.template_id]).toEqual(['live', 'env', v1.build_key, v1.template_id]);
      expect(v2.steps[0].status).not.toBe('done');
      expect(await pg`SELECT id FROM templates WHERE app_id = ${a.id}`).toHaveLength(1);
      expect(v2.sandbox_id).not.toBe(v1.sandbox_id);
      expect(sent.get(v2.id)).toEqual({ body: expect.objectContaining({ volumes: moved, template: v1.template_id }), scopes: ['templates:write', 'sandboxes:write', 'volumes:read'] });
      await rig.settled(a.id);

      // Release 1 mounted read/write: going back to it is mounting that.
      for (const key of [asKey(['apps:write']), asKey(['apps:write', 'volumes:read'])]) {
        const r = await key('POST', `/${a.id}/rollback`, { to_release: 1 });
        expect([r.status, r.body.code, r.body.required]).toEqual([403, 'insufficient_scope', 'volumes:write']);
      }
      const r = await asKey(['apps:write'])('POST', `/${a.id}/deploy`);
      expect([r.status, r.body.required]).toEqual([403, 'volumes:read']);
      expect((await rig.app(a.id)).volumes).toEqual(moved);
      expect(await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(2);

      const back = await asKey(['apps:write', 'volumes:write'])('POST', `/${a.id}/rollback`, { to_release: 1 });
      expect(back.status).toBe(202);
      const v3 = await rig.ended(back.body.deployment.id);
      expect([v3.status, v3.template_id, v3.config.volumes]).toEqual(['live', v1.template_id, { '/data': { volume: sfs.id } }]);
      expect((await rig.call('GET', `/${a.id}`)).body.volumes).toEqual({ '/data': { volume: sfs.id } });
      expect(sent.get(v3.id)).toEqual({ body: expect.objectContaining({ volumes: { '/data': { volume: sfs.id } } }), scopes: ['templates:write', 'sandboxes:write', 'volumes:write'] });
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { TUNING.drainMs = 1500; }
  });
});

describe('what a release mounts is what its caller was allowed', () => {
  dbTest('mounts saved by another caller after a route looked cannot ride on the release it queues', async () => {
    const { act } = await import('./deploys');
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-race', 'race');
    expect((await rig.ended(a.d)).status).toBe('live');
    // The route checked the app with no mounts; another caller's save lands before the release is queued.
    await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: sfs.id } })} WHERE id = ${a.id}`;
    const appsOnly = { orgId: rig.org, role: 'org', apiKeyId: null, scopes: ['apps:write'] } as any;
    const refused = await act(a.id, async (x) => x.queue({ trigger: 'env', createdBy: null, by: appsOnly })).catch((e) => e);
    expect([refused.status, refused.body?.code, refused.body?.required]).toEqual([403, 'insufficient_scope', 'volumes:write']);
    expect(await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(1);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a recovery boots the live release as it was made, never mounts an edit saved since', async () => {
    const { act, liveRelease } = await import('./deploys');
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-recover', 'live', { volumes: { '/data': { volume: sfs.id } } });
    const live = await rig.ended(a.d);
    await pg`UPDATE apps SET volumes = ${pg.json({ '/other': { volume: sfs.id } })}, runtime_env = ${pg.json({ RELEASE: { value: 'edited' } })} WHERE id = ${a.id}`;
    const d = await act(a.id, async (x) => x.queue({ trigger: 'manual', createdBy: null, commit: live.commit, restore: (await liveRelease({ currentDeploymentId: a.d } as any))!, by: null }));
    expect([d.config?.volumes, d.envSnapshot, d.templateId]).toEqual([{ '/data': { volume: sfs.id } }, live.env_snapshot, live.template_id]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a release from before apps had volumes mounts nothing when rolled back to, whatever the app mounts now', async () => {
    TUNING.drainMs = 0;
    try {
      const sfs = await volume(rig.org, 'sharedfs');
      const a = await rig.create('web:vol-legacy', 'old');
      const v1 = await rig.ended(a.d);
      const p = await rig.call('PATCH', `/${a.id}`, { volumes: { '/data': { volume: sfs.id } } });
      await rig.ended(p.body.deployment.id);
      await rig.settled(a.id);
      for (const legacy of [null, { ...v1.config }]) {
        await pg`UPDATE app_deployments SET config = ${legacy === null ? null : pg.json(legacy)} WHERE id = ${a.d}`;
        const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 });
        expect(back.status).toBe(202);
        const r = await rig.ended(back.body.deployment.id);
        expect([r.status, r.config.volumes, (await rig.app(a.id)).volumes]).toEqual(['live', undefined, {}]);
        expect(sent.get(r.id)?.body.volumes).toBeUndefined();
        // Mount again for the next round.
        await rig.ended((await rig.call('PATCH', `/${a.id}`, { volumes: { '/data': { volume: sfs.id } } })).body.deployment.id);
        await rig.settled(a.id);
      }
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { TUNING.drainMs = 1500; }
  });

  dbTest('a volume no longer shared under a writable mount: every route that would mount it says so and changes nothing', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-convert', 'c', { volumes: { '/data': { volume: sfs.id } } });
    await rig.ended(a.d);
    await pg`UPDATE volumes SET fs_type = 'block' WHERE id = ${sfs.id}`;
    for (const [method, path, body] of [['POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:other' } }], ['PATCH', `/${a.id}`, { port: 9090 }], ['POST', `/${a.id}/restart`, undefined]] as const) {
      const r = await rig.call(method, path, body);
      expect([method, path, r.status, r.body.code]).toEqual([method, path, 400, 'volume_not_shared']);
    }
    expect(await rig.app(a.id)).toMatchObject({ port: 8080, source: { image: 'web:vol-convert' } });
    expect(await pg`SELECT id FROM app_deployments WHERE app_id = ${a.id}`).toHaveLength(1);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a command in the app asks for the scope of what the live release mounts, not of an edit saved since', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    const run = async (id: string, ...scopes: string[]) => { const r = await asKey(['apps:write', ...scopes])('POST', `/${id}/exec`, { cmd: ['true'] }); return [r.status, r.body.required ?? r.body.code]; };
    const a = await rig.create('web:vol-exec', 'x', { volumes: { '/data': { volume: sfs.id } } });
    await rig.ended(a.d);
    // No guest answers here: past the check, the VM is not reached.
    const ran = [502, 'guest_unreachable'];
    expect([await run(a.id), await run(a.id, 'volumes:read'), await run(a.id, 'volumes:write')]).toEqual([[403, 'volumes:write'], [403, 'volumes:write'], ran]);
    await pg`UPDATE apps SET volumes = '{}' WHERE id = ${a.id}`;
    expect(await run(a.id)).toEqual([403, 'volumes:write']);
    const d = await rig.ended((await rig.call('PATCH', `/${a.id}`, { volumes: { '/data': { volume: sfs.id, read_only: true } } })).body.deployment.id);
    expect(d.status).toBe('live');
    expect([await run(a.id), await run(a.id, 'volumes:read')]).toEqual([[403, 'volumes:read'], ran]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('a key bound to the app runs it with the volumes that it has, and leaves it with no others', async () => {
    const one = await volume(rig.org, 'sharedfs'), two = await volume(rig.org, 'sharedfs');
    const has = { '/data': { volume: one.id } }, more = { ...has, '/more': { volume: two.id, read_only: true } };
    const a = await rig.create('web:vol-key', 'k', { volumes: has });
    await rig.ended(a.d);
    const key = asKey([`app:${a.id}`]), of = async () => (await pg`SELECT volumes, port, current_deployment_id FROM apps WHERE id = ${a.id}`)[0]!;
    const goes = async (r: { status: number; body: any }) => { const d = await rig.ended(r.body.deployment.id); return [r.status, d.status, d.config.volumes]; };
    expect(await goes(await key('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:vol-key-2' } }))).toEqual([202, 'live', has]);
    expect(await goes(await key('PATCH', `/${a.id}`, { port: 9090 }))).toEqual([200, 'live', has]);
    // No guest answers here: past the check, the VM is not reached.
    expect((await key('POST', `/${a.id}/exec`, { cmd: ['true'] })).body.code).toBe('guest_unreachable');
    expect((await key('POST', `/${a.id}/restart`)).status).toBe(202);
    // A settings file is sent whole: the volumes in it that the app has are no change, by name or by id.
    expect(await goes(await key('PATCH', `/${a.id}`, { port: 9191, volumes: { '/data': one.name } }))).toEqual([200, 'live', has]);
    expect((await key('PATCH', `/${a.id}`, { volumes: has })).body.redeploy_queued).toBe(false);
    const said = await Promise.all([two.name, 'no-such-volume'].map((name) => key('PATCH', `/${a.id}`, { volumes: { '/data': name } })));
    expect(said.map((r) => r.status)).toEqual([403, 403]);
    expect(said[0]!.body).toEqual(said[1]!.body);

    // Somebody who may mount another gives the app one: the key goes on with both, and cannot go back to before.
    expect(await goes(await rig.call('PATCH', `/${a.id}`, { volumes: more }))).toEqual([200, 'live', more]);
    expect(await goes(await key('POST', `/${a.id}/deploy`))).toEqual([202, 'live', more]);
    const none = await rig.call('PATCH', `/${a.id}`, { volumes: null });
    expect(await goes(none)).toEqual([200, 'live', undefined]);
    for (const now of [undefined, more]) {
      if (now) await goes(await rig.call('PATCH', `/${a.id}`, { volumes: now }));
      const was = await of();
      for (const [method, path, body] of [['PATCH', '', { volumes: has }], ['POST', '/rollback', { to_release: 1 }], ...(now ? [['PATCH', '', { volumes: null }], ['POST', '/rollback', { to_deployment_id: none.body.deployment.id }]] as const : [])] as const) {
        const r = await key(method, `/${a.id}${path}`, body);
        expect([path, body, r.status, r.body.code]).toEqual([path, body, 403, 'insufficient_scope']);
      }
      expect(await of()).toEqual(was);
    }
    // Another app's key has none of it, and neither has one that only reads.
    for (const other of ['app:app_other', `app:${a.id}:read`]) expect([other, (await asKey([other])('POST', `/${a.id}/exec`, { cmd: ['true'] })).status]).toEqual([other, 403]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('start and restart ask only for the mounts they boot', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    const appsOnly = asKey(['apps:write']);
    const a = await rig.create('web:vol-start', 's', { volumes: { '/data': { volume: sfs.id } } });
    await rig.ended(a.d);
    expect((await appsOnly('POST', `/${a.id}/restart`)).body.required).toBe('volumes:write');
    // Refused, it leaves the monitor nothing to carry out.
    expect((await pg`SELECT detail FROM app_runtime WHERE app_id = ${a.id}`)[0]?.detail ?? null).toBeNull();
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
    // Stopped, its writable mount removed: starting it boots the app as it is now, which mounts nothing.
    expect((await appsOnly('PATCH', `/${a.id}`, { volumes: null })).body.redeploy_queued).toBe(false);
    const started = await appsOnly('POST', `/${a.id}/start`);
    expect([started.status, started.body.state]).toEqual([202, 'deploying']);
    const d = await rig.ended(started.body.deployment.id);
    expect([d.status, d.config.volumes]).toEqual(['live', undefined]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

const vmState = async (vm: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${vm}`)[0]!.state;

dbTest('an app that sleeps keeps its mounts: held while it is asleep, and there when a visit wakes it', async () => {
  process.env.PT_SHAREDFS_FILES_URL ||= 'http://127.0.0.1:9';
  process.env.PT_SHAREDFS_FILES_TOKEN ||= 'test-token-test-token-test-token-0';
  const { monitorPass } = await import('./monitor');
  const { enforceIdleStop } = await import('../reconciler');
  const { resolveVolume } = await import('../vol/service');
  const { rollbackCheck } = await import('../vol/driveToShared');
  const sfs = await volume(rig.org, 'sharedfs');
  const a = await rig.create('web:vol-sleep', 'sleepy', { volumes: { '/data': { volume: sfs.id } }, sleep_after_minutes: 5 });
  const vm = (await rig.ended(a.d)).sandbox_id;
  await rig.settled(a.id);
  const mounted = [{ volume_id: sfs.id, mount_path: '/data', sub_path: '', read_only: false, needs_shared: true }];
  await monitorPass(); // gives the VM its sleep policy
  await pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${vm}`;
  await enforceIdleStop();
  await rig.until('the VM to sleep', async () => await vmState(vm) === 'stopped');
  expect((await rig.call('GET', `/${a.id}`)).body.state).toBe('sleeping');
  expect(await mountsOf(vm)).toEqual(mounted);
  expect((await rollbackCheck((await resolveVolume(rig.org, sfs.id))!))?.code).toBe('shared_only_mount');
  const visit = await rig.visit(a.slug);
  expect([visit.status, await vmState(vm), await mountsOf(vm)]).toEqual([200, 'running', mounted]);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

dbTest('a custom domain changes neither the mounts nor the webhook secret, and deleting the app frees the volume and the name', async () => {
  process.env.PT_SHAREDFS_FILES_URL ||= 'http://127.0.0.1:9';
  process.env.PT_SHAREDFS_FILES_TOKEN ||= 'test-token-test-token-test-token-0';
  const { __setDomainsDnsResolverForTests } = await import('./domains');
  const { resolveVolume } = await import('../vol/service');
  const { rollbackCheck } = await import('../vol/driveToShared');
  const sfs = await volume(rig.org, 'sharedfs');
  const a = await rig.create('web:vol-domain', 'domain', { volumes: { '/data': { volume: sfs.id } } });
  const vm = (await rig.ended(a.d)).sandbox_id;
  await rig.settled(a.id);
  // Only an app built from a repository has a webhook.
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://git.example.com/a/b', ref: 'main' })} WHERE id = ${a.id}`;
  const held = async () => {
    const shown = (await rig.call('GET', `/${a.id}`)).body;
    return { secret: shown.git_webhook.secret, volumes: shown.volumes, mounts: await mountsOf(vm), releases: (await pg`SELECT count(*)::int AS n FROM app_deployments WHERE app_id = ${a.id}`)[0]!.n };
  };
  const heldBy = async () => (await rollbackCheck((await resolveVolume(rig.org, sfs.id))!))?.code;
  const before = await held();
  expect(before).toMatchObject({ secret: expect.stringMatching(/^[0-9a-f]{32}$/), volumes: { '/data': { volume: sfs.id } }, mounts: [{ volume_id: sfs.id, needs_shared: true }], releases: 1 });
  const hostname = `vol-${process.pid}-${tag()}.example.com`;
  let proof = '';
  __setDomainsDnsResolverForTests({ resolveTxt: async () => [[proof]], resolveCname: async () => [], resolve4: async () => ['203.0.113.7'], resolve6: async () => [] });
  try {
    const added = await rig.call('POST', `/${a.id}/domains`, { hostname });
    expect(added.status).toBe(201);
    expect(await held()).toEqual(before);
    proof = added.body.dns_instructions.txt.value;
    expect((await rig.call('POST', `/${a.id}/domains/${added.body.id}/verify`)).body.status).toBe('verified');
    expect(await held()).toEqual(before);
    expect(await heldBy()).toBe('shared_only_mount');

    expect((await rig.call('DELETE', `/${a.id}`)).status).toBe(200);
    await rig.settled(a.id);
    // The sweep leaves a VM alone whose delete its host has still to carry out.
    await rig.until('its host to have deleted it', async () => !(await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.delete' AND status IN ('pending', 'in_progress')`).length);
    // A real host says the VM is gone and its mounts end with that. The rig's does not: this is the sweep for one that never did.
    await pg`UPDATE sandboxes SET deleted_at = deleted_at - interval '11 minutes' WHERE id = ${vm}`;
    await (await import('../vol/gc')).reapDeletedSandboxMounts();
    expect(await heldBy()).not.toBe('shared_only_mount');
    const next = (await rig.call('POST', '/', bare({ '/data': { volume: sfs.id } }))).body;
    expect((await rig.call('POST', `/${next.id}/domains`, { hostname })).status).toBe(201);
    await rig.call('DELETE', `/${next.id}`);
  } finally { __setDomainsDnsResolverForTests(null); }
});

dbTest('a removed mount goes away when a release without it goes live, and not before: the live release keeps it', async () => {
  const { monitorPass } = await import('./monitor');
  const sfs = await volume(rig.org, 'sharedfs');
  const a = await rig.create('web:vol-owned', 'owned', { volumes: { '/data': { volume: sfs.id } } });
  const first = (await rig.ended(a.d)).sandbox_id;
  const mounted = [{ volume_id: sfs.id, mount_path: '/data', sub_path: '', read_only: false, needs_shared: true }];
  rig.answers.set('broken', { status: 500 });
  const failed = await rig.call('PATCH', `/${a.id}`, { volumes: null, runtime_env: { RELEASE: { value: 'broken' } } });
  expect((await rig.ended(failed.body.deployment.id)).status).toBe('failed');
  rig.answers.clear();
  // Restarted by its owner.
  expect((await rig.call('POST', `/${a.id}/restart`)).status).toBe(202);
  await rig.until('it to come back', async () => (await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${first} AND op = 'sandbox.start' AND status = 'done'`).length === 1);
  // Started by the monitor.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${first}`;
  await monitorPass(new Date(Date.now() + 3600_000));
  await rig.until('it to be recovered', async () => await vmState(first) === 'running');
  expect(await mountsOf(first)).toEqual(mounted);
  // Built again, its VM lost.
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${first}`;
  await monitorPass(new Date(Date.now() + 3 * 3600_000));
  const again = await rig.until('a new VM', async () => { const x = await rig.app(a.id); return x.current_sandbox_id !== first && x; });
  expect([await mountsOf(again.current_sandbox_id), again.volumes]).toEqual([mounted, {}]);
  // And gone with the next release.
  const next = await rig.ended((await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id);
  expect([next.status, await mountsOf(next.sandbox_id)]).toEqual(['live', []]);
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

describe('an edit refused late', () => {
  dbTest('a volume deleted while the edit was being saved: nothing of the edit is kept, or ships with the next one', async () => {
    const { db } = await import('../db/client');
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-late', 'late');
    await rig.ended(a.d);
    const real = db.transaction.bind(db);
    const spy = spyOn(db, 'transaction').mockImplementationOnce((async (...args: any[]) => {
      await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${sfs.id}`;
      return (real as any)(...args);
    }) as any);
    const r = await rig.call('PATCH', `/${a.id}`, { port: 9876, volumes: { '/data': { volume: sfs.id } } });
    spy.mockRestore();
    expect([r.status, r.body.code]).toEqual([404, 'volume_not_found']);
    expect(await rig.app(a.id)).toMatchObject({ port: 8080, volumes: {} });
    const next = await rig.ended((await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'next' } } })).body.deployment.id);
    expect([next.status, next.config.port, next.config.volumes]).toEqual(['live', 8080, undefined]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  for (const first of ['the edit', 'the mount'] as const) {
    dbTest(`an edit by a key without volumes:write while another caller adds a mount, ${first} first`, async () => {
      const sfs = await volume(rig.org, 'sharedfs');
      const a = await rig.create('web:vol-both', 'one');
      await rig.ended(a.d);
      const edit = () => asKey(['apps:write'])('PATCH', `/${a.id}`, { port: 9090 });
      const mount = () => asKey(['apps:write', 'volumes:write'])('PATCH', `/${a.id}`, { volumes: { '/data': { volume: sfs.id } } });
      const [one, two] = await pg.begin(async (t: any) => {
        await t`SELECT pg_advisory_xact_lock(hashtext(${`app-deploy:${a.id}`}))`;
        const one = (first === 'the edit' ? edit : mount)(); await Bun.sleep(300);
        const two = (first === 'the edit' ? mount : edit)(); await Bun.sleep(300);
        return [{ p: one }, { p: two }];
      }) as any[];
      const [r1, r2] = [await one.p, await two.p];
      expect(r1.status).toBe(200);
      const d1 = await rig.release(r1.body.deployment.id);
      if (first === 'the edit') {
        expect([d1.config.port, d1.config.volumes, r2.status]).toEqual([9090, undefined, 200]);
        const d2 = await rig.ended(r2.body.deployment.id);
        expect([d2.status, d2.config.port, d2.config.volumes]).toEqual(['live', 9090, { '/data': { volume: sfs.id } }]);
      } else {
        expect([r2.status, r2.body.required]).toEqual([403, 'volumes:write']);
        expect((await rig.app(a.id)).port).toBe(8080);
        expect((await rig.ended(d1.id)).config.port).toBe(8080);
      }
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    });
  }
});

/** /v1/sandboxes/:id/volumes, as the org. */
const onSandbox = async (method: string, vm: string, mount: string, body?: unknown) => {
  const { sandboxVolumesRoute } = await import('../api/volumes');
  const { apiOnError } = await import('../apiOnError');
  const api = new Hono<any>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  api.route('/', sandboxVolumesRoute as any);
  api.onError(apiOnError);
  const r = await api.request(`/${vm}/volumes/${encodeURIComponent(mount)}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};

dbTest('on several VMs every one mounts all of it at once: shared and written by all, any volume read by all; none by hand', async () => {
  const { monitorPass } = await import('./monitor');
  const [data, site, disk] = [await volume(rig.org, 'sharedfs'), await volume(rig.org, 'sharedfs'), await volume(rig.org, 'block')];
  const volumes = { '/data': { volume: data.id }, '/disk': { volume: disk.id, read_only: true }, '/site': { volume: site.id, read_only: true, subdir: '/public' } };
  const want = [
    { volume_id: data.id, mount_path: '/data', sub_path: '', read_only: false, needs_shared: true },
    { volume_id: disk.id, mount_path: '/disk', sub_path: '', read_only: true, needs_shared: false },
    { volume_id: site.id, mount_path: '/site', sub_path: 'public', read_only: true, needs_shared: false },
  ];
  const a = await rig.create('web:vol-many', 'many', { volumes });
  expect((await rig.ended(a.d)).status).toBe('live');
  await pg`UPDATE apps SET replicas = 3 WHERE id = ${a.id}`;
  await monitorPass();
  const serving = async () => (await pg`SELECT v.sandbox_id FROM app_vms v JOIN sandboxes s ON s.id = v.sandbox_id AND s.state = 'running' AND s.deleted_at IS NULL WHERE v.app_id = ${a.id} AND v.state = 'serving' ORDER BY v.id`).map((v) => v.sandbox_id as string);
  const three = () => rig.until('three VMs', async () => { const v = await serving(); return v.length === 3 && v; });
  const vms = await three();
  for (const vm of vms) expect(await mountsOf(vm)).toEqual(want);

  // Each of them is the app's, not only the first: its mounts are not a caller's to change.
  for (const vm of vms) for (const r of [await onSandbox('POST', vm, '/more', { volume: disk.id }), await onSandbox('DELETE', vm, '/data')]) expect([r.status, r.body.code]).toEqual([409, 'managed_by_app']);

  // One is lost: the one in its place has them too. A release: all six at once.
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${vms[1]!}`;
  await monitorPass();
  for (const vm of await rig.until('another in its place', async () => { const v = await serving(); return v.length === 3 && !v.includes(vms[1]!) && v; })) expect(await mountsOf(vm)).toEqual(want);
  rig.holdBoots = true;
  const d = (await rig.call('PATCH', `/${a.id}`, { runtime_env: { RELEASE: { value: 'many-2' } } })).body.deployment.id;
  const all = await rig.until('six VMs', async () => { const v = await pg`SELECT sandbox_id FROM app_vms WHERE app_id = ${a.id} AND sandbox_id IS NOT NULL AND state <> 'draining'`; return v.length === 6 && v; });
  rig.holdBoots = false;
  for (const v of all) expect(await mountsOf(v.sandbox_id)).toEqual(want);
  expect((await rig.ended(d)).status).toBe('live');

  // Moved to block since: no VM that would write to it is made again, and it is not tried without end.
  await asBlock(rig.org, data.id);
  const [lost, ...left] = await three();
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${lost!}`;
  await monitorPass();
  const row = await rig.until('the refusal', async () => (await pg`SELECT * FROM app_vms WHERE app_id = ${a.id} AND state = 'starting' AND error IS NOT NULL`)[0]);
  expect([row.sandbox_id, row.restarts, row.error]).toEqual([null, expect.any(Number), expect.stringContaining('shared')]);
  expect(row.next_restart_at.getTime()).toBeGreaterThan(Date.now());
  expect((await serving()).sort()).toEqual(left.sort());
  await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
});

describe("an app's VM mounts what its release says", () => {

  dbTest('nothing is attached to it or taken off it by hand, whatever its metadata says', async () => {
    const sfs = await volume(rig.org, 'sharedfs'), blk = await volume(rig.org, 'block');
    const a = await rig.create('web:vol-hands', 'hands', { volumes: { '/data': { volume: sfs.id } } });
    const vm = (await rig.ended(a.d)).sandbox_id;
    await pg`UPDATE sandboxes SET metadata = metadata - 'app_id' WHERE id = ${vm}`;
    for (const r of [await onSandbox('POST', vm, '/more', { volume: blk.id }), await onSandbox('DELETE', vm, '/data')]) {
      expect([r.status, r.body.code, r.body.error]).toEqual([409, 'managed_by_app', expect.stringContaining(`PATCH /v1/apps/${a.id}`)]);
    }
    expect(await mountsOf(vm)).toHaveLength(1);
    // The same template and the same metadata, and no deployment of the app: an ordinary sandbox.
    const { appOfVm } = await import('./platform');
    const [row] = await pg`SELECT template_id FROM sandboxes WHERE id = ${vm}`;
    expect(await appOfVm({ id: `sbx_${ulid()}`, orgId: rig.org, templateId: row!.template_id })).toBeNull();
    expect(await appOfVm({ id: vm, orgId: other, templateId: row!.template_id })).toBeNull();
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  dbTest('nor while its deploy is still booting it', async () => {
    const { __setAppsPauseForTests } = await import('./worker');
    const { appOfVm } = await import('./platform');
    let reached!: () => void, go!: () => void;
    const there = new Promise<void>((r) => { reached = r; }), wait = new Promise<void>((r) => { go = r; });
    __setAppsPauseForTests(async (point) => { if (point === 'boot:created') { reached(); await wait; } });
    const a = await rig.create('web:vol-making', 'making');
    try {
      await there;
      const [vm] = await pg`SELECT id, org_id, template_id FROM sandboxes WHERE org_id = ${rig.org} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`;
      expect((await rig.release(a.d))).toMatchObject({ status: 'booting', sandbox_id: vm!.id });
      expect(await appOfVm({ id: vm!.id, orgId: vm!.org_id, templateId: vm!.template_id })).toBe(a.id);
      expect((await onSandbox('DELETE', vm!.id, '/data')).body.code).toBe('managed_by_app');
    } finally { go(); __setAppsPauseForTests(null); }
    expect((await rig.ended(a.d)).status).toBe('live');
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });

  // A migration of a file on a volume finds it, not an empty folder that it can succeed on.
  dbTest('a release command runs with the very mounts its release serves with, and nobody takes them off it meanwhile', async () => {
    const rw = await volume(rig.org, 'sharedfs'), ro = await volume(rig.org, 'sharedfs');
    const volumes = { '/data': { volume: rw.id }, '/site': { volume: ro.id, read_only: true, subdir: '/public' } };
    const app = await rig.create('web:vol-cmd', 'cmd', { volumes });
    const v1 = await rig.ended(app.d);
    await pg`UPDATE apps SET release_cmd = '["migrate", "/data/app.db"]' WHERE id = ${app.id}`;
    const seen: any = {};
    whileItRuns = async (vm) => {
      seen.vm = vm; seen.mounts = await mountsOf(vm); seen.live = await mountsOf(v1.sandbox_id);
      seen.byHand = (await onSandbox('DELETE', vm, '/data')).body.code;
    };
    try {
      const d = await rig.ended(await rig.deploy(app.id, 'web:vol-cmd2'));
      expect([d.status, d.steps.map((x: any) => x.status)]).toEqual(['live', Array(5).fill('done')]);
      expect(seen.mounts).toEqual([
        { volume_id: rw.id, mount_path: '/data', sub_path: '', read_only: false, needs_shared: true },
        { volume_id: ro.id, mount_path: '/site', sub_path: 'public', read_only: true, needs_shared: false },
      ]);
      // The live release held them too, and the new one serves with the same.
      expect([seen.live, await mountsOf(d.sandbox_id)]).toEqual([seen.mounts, seen.mounts]);
      expect(seen.byHand).toBe('managed_by_app');
      expect(sentFirst.get(d.id)!.body.volumes).toEqual(volumes);
      expect(sentFirst.get(d.id)!.scopes).toEqual(sent.get(d.id)!.scopes);
      expect((await pg`SELECT deleted_at FROM sandboxes WHERE id = ${seen.vm}`)[0]!.deleted_at).not.toBeNull();
    } finally { whileItRuns = async () => null; }
    await rig.call('DELETE', `/${app.id}`); await rig.settled(app.id);
  });
});

dbTest('a create refused after its volume was checked leaves no app, and its slug free', async () => {
  const { db } = await import('../db/client');
  const sfs = await volume(rig.org, 'sharedfs');
  const body = { slug: rig.slug(), port: 8080, source: { kind: 'image', image: 'web:vol-create' }, volumes: { '/data': { volume: sfs.id } } };
  const real = db.transaction.bind(db);
  const spy = spyOn(db, 'transaction').mockImplementationOnce((async (...args: any[]) => {
    await pg`UPDATE volumes SET deleted_at = now() WHERE id = ${sfs.id}`;
    return (real as any)(...args);
  }) as any);
  const r = await rig.call('POST', '/', body);
  spy.mockRestore();
  expect([r.status, r.body.code]).toEqual([404, 'volume_not_found']);
  const again = await rig.call('POST', '/', { ...body, volumes: {} });
  expect(again.status).toBe(201);
  expect((await rig.ended(again.body.deployment.id)).status).toBe('live');
  await rig.call('DELETE', `/${again.body.id}`); await rig.settled(again.body.id);
});

dbTest('more block mounts than a VM may have are refused when they are saved', async () => {
  const { volLimits } = await import('../config');
  const max = volLimits(rig.org).volMaxMountsPerSandbox;
  const blk = await volume(rig.org, 'block');
  const r = await rig.call('POST', '/', bare(Object.fromEntries(Array.from({ length: max + 1 }, (_, i) => [`/m${i}`, { volume: blk.id, read_only: true }]))));
  expect([r.status, r.body.code, r.body.max]).toEqual([403, 'quota_exceeded', max]);
});

describe('a volume another sandbox holds exclusively', () => {
  /** A block volume, and the sandbox that is its one writer: there, or deleted and not yet closed by its host. */
  async function held(deleted: boolean): Promise<{ id: string; name: string; by: string }> {
    const blk = await volume(rig.org, 'block'), templateId = await makeTemplate(pg);
    await pg`UPDATE templates SET org_id = ${rig.org} WHERE id = ${templateId}`; // rig.down deletes it with the sandbox
    const by = await makeSandbox(pg, { orgId: rig.org, templateId, hostId: rig.host }, { state: deleted ? 'deleted' : 'running' });
    if (deleted) await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${by}`;
    // Parked: its last save has landed, so a create does not wait 15 s for that first (vol/mounts.ts DEPARTING_WAIT_MS).
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, exclusive)
             SELECT ${`vm_${ulid()}`}, id, org_id, ${by}, ${rig.host}, '/data', 1, head_commit_id, head_commit_id, 'parked', true FROM volumes WHERE id = ${blk.id}`;
    return { ...blk, by };
  }
  /** The create is asked again when the volume said, not when this test does. */
  const again = async (d: string) => { await pg`UPDATE app_deployments SET run_at = now() WHERE id = ${d}`; (await import('./worker')).kickApps(); };
  const refusedOnce = (d: string) => rig.until('a create to be refused', async () => {
    const [r] = await pg`SELECT status, EXTRACT(EPOCH FROM run_at - now())::float8 AS wait FROM app_deployments WHERE id = ${d} AND status = 'booting' AND lease_owner IS NULL AND run_at > now() + interval '5 seconds'`;
    return r;
  }, 10_000);
  const reads = (v: { id: string }) => ({ volumes: { '/data': { volume: v.id, read_only: true } } });

  for (const cmd of [null, ['migrate']]) {
    dbTest(`deleted and still closing: the deploy waits as long as the volume says, then mounts it${cmd ? ', its release command first' : ''}`, async () => {
      const v = await held(true), ran = rig.ran.length;
      const a = cmd ? await rig.createWithCmd('web:vol-closing-cmd', 'closing-cmd', cmd, reads(v)) : await rig.create('web:vol-closing', 'closing', reads(v));
      // EXCLUSIVE_RELEASE_RETRY_S; a refusal that says nothing is asked again after 5.
      expect((await refusedOnce(a.d)).wait).toBeGreaterThan(8);
      const waiting = await rig.release(a.d);
      expect([waiting.sandbox_id, waiting.release_sandbox_id, rig.ran.length - ran]).toEqual([null, null, 0]);
      await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE sandbox_id = ${v.by}`;
      await again(a.d);
      const d = await rig.ended(a.d);
      expect([d.status, rig.ran.length - ran]).toEqual(['live', cmd ? 1 : 0]);
      expect(await mountsOf(d.sandbox_id)).toEqual([{ volume_id: v.id, mount_path: '/data', sub_path: '', read_only: true, needs_shared: false }]);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    });
  }
  for (const cmd of [null, ['migrate']]) {
    const first = cmd ? ', its release command first' : '', made = async (a: { id: string }) => (await pg`SELECT id FROM sandboxes WHERE metadata->>'app_id' = ${a.id}`).length;
    const waiting = async (name: string) => {
      const v = await held(true);
      const a = cmd ? await rig.createWithCmd(`web:vol-${name}-cmd`, `${name}-cmd`, cmd, reads(v)) : await rig.create(`web:vol-${name}`, name, reads(v));
      await refusedOnce(a.d);
      return { ...a, v, free: () => pg`UPDATE volume_mounts SET unmounted_at = now() WHERE sandbox_id = ${v.by}` };
    };
    dbTest(`a newer deploy takes the place of one that waits${first}: also when the volume is free by the time that asks again`, async () => {
      const a = await waiting('newer');
      const newer = (await rig.call('PATCH', `/${a.id}`, { volumes: {} })).body.deployment.id;
      expect((await rig.release(newer)).status).toBe('queued');
      await a.free();
      await again(a.d);
      const d = await rig.ended(newer), old = await rig.ended(a.d);
      expect([old.status, old.error.code, old.error.message]).toEqual(['cancelled', 'cancelled', expect.stringContaining(`a newer deploy took its place while it waited: `)]);
      expect([d.status, await mountsOf(d.sandbox_id), await made(a)]).toEqual(['live', [], cmd ? 2 : 1]);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    });
    dbTest(`free just after the time to start was over${first}: the deploy fails, names who held the volume, and has made no VM`, async () => {
      const a = await waiting('late'), was = TUNING.bootMaxMs;
      try {
        TUNING.bootMaxMs = 1;
        await a.free();
        await again(a.d);
        const d = await rig.ended(a.d);
        expect([d.status, d.error.code, d.error.message, d.error.hint]).toEqual(['failed', cmd ? 'release_failed' : 'boot_failed', expect.stringContaining(`still mounted exclusively by sandbox ${a.v.by}`), expect.stringContaining('Deploy again in a few minutes')]);
        expect(await made(a)).toBe(0);
        await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
      } finally { TUNING.bootMaxMs = was; }
    });
  }
  dbTest('closing for longer than a VM may take to boot: the deploy ends when that time is over, not when the volume said to ask again', async () => {
    const v = await held(true), was = TUNING.bootMaxMs;
    try {
      TUNING.bootMaxMs = 3000;
      const a = await rig.create('web:vol-stuck', 'stuck', reads(v));
      const d = await rig.ended(a.d, 8_000);
      expect([d.status, d.error.code, d.error.message]).toEqual(['failed', 'boot_failed', expect.stringContaining(`still mounted exclusively by sandbox ${v.by}`)]);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { TUNING.bootMaxMs = was; }
  });
  dbTest('one that lives: refused at once, naming it', async () => {
    const v = await held(false);
    const a = await rig.create('web:vol-held', 'held', reads(v));
    const d = await rig.ended(a.d, 9_000);
    expect([d.status, d.error.code, d.error.message]).toEqual(['failed', 'boot_failed', expect.stringContaining(`mounted exclusively by sandbox ${v.by}; it has one writer`)]);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

describe('a writable mount is only ever of a shared volume', () => {
  dbTest('moved to block just before the VM is made: refused as the mount is written, and nothing is mounted', async () => {
    const sfs = await volume(rig.org, 'sharedfs');
    beforeCreate = () => pg`UPDATE volumes SET fs_type = 'block' WHERE id = ${sfs.id}`;
    try {
      const a = await rig.create('web:vol-flip', 'flip', { volumes: { '/data': { volume: sfs.id } } });
      // No head: it would wait for one. Given one, it is refused for good.
      const head = `vc_${ulid()}`;
      await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written) VALUES (${head}, ${sfs.id}, ${rig.org}, 1, true, 'init', 'system', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 1073741824, true)`;
      await pg`UPDATE volumes SET head_commit_id = ${head}, commit_seq = 1, max_bytes = 1073741824 WHERE id = ${sfs.id}`;
      const d = await rig.ended(a.d, 30_000);
      expect([d.status, d.error.code, d.error.message]).toEqual(['failed', 'boot_failed', expect.stringContaining('is not a shared volume')]);
      expect(await pg`SELECT 1 FROM volume_mounts WHERE volume_id = ${sfs.id}`).toHaveLength(0);
      await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
    } finally { beforeCreate = async () => null; }
  });

  dbTest('a move to block and the mount are in one order: the move is seen, or it finds the mount and is refused', async () => {
    process.env.PT_SHAREDFS_FILES_URL ||= 'http://127.0.0.1:9';
    process.env.PT_SHAREDFS_FILES_TOKEN ||= 'test-token-test-token-test-token-0';
    const { db } = await import('../db/client');
    const { insertMountRows, SHAREDFS_NO_COMMIT } = await import('../vol/mounts');
    const { resolveVolume } = await import('../vol/service');
    const { rollbackCheck } = await import('../vol/driveToShared');
    const sfs = await volume(rig.org, 'sharedfs');
    const prepared = { vol: (await resolveVolume(rig.org, sfs.id))!, mountPath: '/data', readOnly: false, subPath: '', commit: SHAREDFS_NO_COMMIT, baseCommitId: '', sharedfs: true as const };
    const insert = (needsShared?: true) => db.transaction((tx) => insertMountRows(tx, `sbx_${ulid()}`, rig.org, rig.host, [{ ...prepared, ...(needsShared ? { needsShared } : {}) }]));
    // The move holds the volume's row; the mount waits for it, and then sees it.
    let mounting!: Promise<unknown>;
    await pg.begin(async (t: any) => {
      await t`SELECT 1 FROM volumes WHERE id = ${sfs.id} FOR UPDATE`;
      mounting = insert(true).catch((e) => e);
      await Bun.sleep(200);
      await t`UPDATE volumes SET fs_type = 'block' WHERE id = ${sfs.id}`;
    });
    expect((await mounting as any).code).toBe('volume_not_shared');
    // An ordinary sandbox's mount is written as it always was.
    expect(await insert()).toHaveLength(1);
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${sfs.id}`;
    await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${sfs.id}`;
    const vol = (await resolveVolume(rig.org, sfs.id))!;
    await insert();
    expect((await rollbackCheck(vol))?.code).not.toBe('shared_only_mount');
    await insert(true);
    expect((await rollbackCheck(vol))?.code).toBe('shared_only_mount');
  });

  dbTest('a stopped VM whose volume is block now does not start on it', async () => {
    const { platform } = await import('./platform');
    const sfs = await volume(rig.org, 'sharedfs');
    const a = await rig.create('web:vol-resume', 'resume', { volumes: { '/data': { volume: sfs.id } } });
    const live = await rig.ended(a.d);
    await rig.call('POST', `/${a.id}/stop`);
    await rig.until('the VM to stop', async () => await vmState(live.sandbox_id) === 'stopped');
    const d = { ...live, orgId: live.org_id, createdBy: null } as any;
    await pg`UPDATE volumes SET fs_type = 'block' WHERE id = ${sfs.id}`;
    const r = await platform.startVm(d, live.sandbox_id).catch((e) => ({ status: 500, body: { code: String(e) } }));
    expect([r.status, r.body.code]).toEqual([409, 'volume_not_shared']);
    expect([await vmState(live.sandbox_id), await pg`SELECT 1 FROM host_commands WHERE sandbox_id = ${live.sandbox_id} AND op = 'sandbox.start'`]).toEqual(['stopped', []]);
    const start = await rig.call('POST', `/${a.id}/start`);
    expect([start.status, start.body.code, (await rig.app(a.id)).state]).toEqual([400, 'volume_not_shared', 'stopped']);
    await rig.call('DELETE', `/${a.id}`); await rig.settled(a.id);
  });
});

test('a key confined to some volumes may mount only those', async () => {
  const { volumeScopeRefusal } = await import('./volumes');
  const key = (ids: string[]) => ({ orgId: 'org_x', role: 'org', apiKeyId: null, scopes: ['apps:write', 'volumes:write', ...ids.map((v) => `volume:${v}`)] }) as any;
  const volumes = { '/a': { volume: 'vol_A' }, '/b': { volume: 'vol_B', read_only: true } };
  expect(volumeScopeRefusal(key(['vol_A', 'vol_B']), volumes)).toBeNull();
  expect(volumeScopeRefusal(key(['vol_A']), volumes)?.body).toMatchObject({ code: 'volume_out_of_scope', volume: 'vol_B' });
});

test('a subdir stored without its leading slash is sent to the VM with one', async () => {
  const { vmCreateBody } = await import('./platform');
  const cfg = { port: 80, health_path: '/', health_allow_auth: false, cpu: null, ram_mb: null, disk_gb: null, region: null, volumes: { '/s': { volume: 'vol_A', read_only: true, subdir: 'public' } } };
  expect(vmCreateBody({ id: 'app_x', slug: 'x' }, { templateId: 'tpl_x', envSnapshot: null }, cfg).volumes).toEqual({ '/s': { volume: 'vol_A', read_only: true, subdir: '/public' } });
});

test('the VM of an app is created exposing no port: its preview address would let a visitor past the app\'s password', async () => {
  const { vmCreateBody } = await import('./platform');
  const cfg = { port: 8080, health_path: '/', health_allow_auth: false, cpu: 2, ram_mb: 2048, disk_gb: 10, region: 'eu', volumes: { '/s': { volume: 'vol_A' } } };
  const body = vmCreateBody({ id: 'app_x', slug: 'x' }, { templateId: 'tpl_x', envSnapshot: null }, cfg);
  expect(body.volumes).toBeDefined();
  expect(Object.keys(body).filter((k) => /expos|port/i.test(k))).toEqual([]);
});

test('a release holds templates:write, sandboxes:write and the volumes scope its own mounts need, nothing more', async () => {
  const { releaseAuth } = await import('./platform');
  const d = { orgId: 'org_x', createdBy: null };
  const scopes = (volumes?: Record<string, { volume: string; read_only?: boolean }>) =>
    releaseAuth({ ...d, config: volumes ? { volumes } as any : null }).scopes;
  expect(scopes()).toEqual(['templates:write', 'sandboxes:write']);
  expect(scopes({})).toEqual(['templates:write', 'sandboxes:write']);
  expect(scopes({ '/a': { volume: 'vol_a', read_only: true }, '/b': { volume: 'vol_b', read_only: true } })).toEqual(['templates:write', 'sandboxes:write', 'volumes:read']);
  expect(scopes({ '/a': { volume: 'vol_a', read_only: true }, '/b': { volume: 'vol_b' } })).toEqual(['templates:write', 'sandboxes:write', 'volumes:write']);
  // The config a VM is created from wins over the one the release row holds.
  expect(releaseAuth({ ...d, config: null }, { volumes: { '/a': { volume: 'vol_a' } } }).scopes).toContain('volumes:write');
  expect(releaseAuth({ ...d, config: null }).role).toBe('org');
});
