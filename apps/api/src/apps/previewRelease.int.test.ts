// What a preview has of the app it is of, how long it builds, and what it keeps, as whole deploys of one show. Its row is
// made here; the queue, the worker and the proxy are real (apps/testRig.ts), and GitHub is stood in for, at fetch.
// Run: bun test src/apps/previewRelease.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { K, cfgJson, __setConfigValueForTest as set } from '../config';
import { db } from '../db/client';
import { encrypt } from '../secrets';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { previewSlug } from './previewName';
import { apps, type AppPreviews, type AppSource } from './schema';
import type { AppRow } from './state';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), SHA = 'a'.repeat(40), PR = { repositoryId: 700, number: 12 }, REPO = { repositoryId: PR.repositoryId, installationId: 90 };
// Loaded once the rig is up: what these load reads the edge's port then.
let previews: typeof import('./previews'), act: typeof import('./deploys').act, agreed: typeof previews.PREVIEWS, connection: string;
/** What GitHub was asked tokens for. Each is named after the repositories it opens. */
const asked: unknown[] = [], real = globalThis.fetch;
const github = spyOn(globalThis, 'fetch').mockImplementation((async (to: any, init: any) => {
  const u = new URL(String(to?.url ?? to));
  if (u.hostname !== 'api.github.com') return real(to, init);
  const body = JSON.parse(init.body);
  asked.push({ path: u.pathname, ...body });
  return Response.json({ token: `token-for-${body.repository_ids ?? 'all'}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
}) as any);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  [previews, { act }] = [await import('./previews'), await import('./deploys')];
  agreed = { ...previews.PREVIEWS };
  connection = `gc_${rig.org}`;
  await pg`INSERT INTO app_projects (id, org_id, name, runtime_env, build_env) VALUES (${project}, ${rig.org}, 'mark-project', ${pg.json({ SHARED: { value: 'mark-shared' }, SHUT: { secret: sealed } } as any)}, ${pg.json({ SHUT: { secret: sealed } } as any)})`;
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, installation_id) VALUES (${connection}, ${rig.org}, 'github', 'github_app_installation', ${REPO.installationId})`;
  set(K.GITHUB_APP_ID, 'previews');
  set(K.GITHUB_APP_PRIVATE_KEY, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
});
afterEach(async () => {
  if (!DB_READY) return;
  Object.assign(previews.PREVIEWS, agreed);
  rig.builds.clear();
  for (const { id } of await pg`SELECT id FROM apps WHERE org_id = ${rig.org} AND deleted_at IS NULL`) { await rig.call('DELETE', `/${id}`); await rig.settled(id); }
});
afterAll(async () => {
  github.mockRestore();
  if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; await pg`DELETE FROM app_projects WHERE org_id = ${rig.org}`; await rig.down(); }
  await pg.end();
});

/** Everything an app can have. What starts with `mark` is its own: no preview has it. */
const sealed = encrypt('mark-sealed'), project = `prj_mark-${process.pid}`, ownToken = encrypt('mark-token');
const source = (): AppSource => ({ kind: 'git', repo: 'https://github.com/acme/shop', ref: 'main', subdir: 'web', dockerfile: 'Dockerfile.web', connection_id: connection, token_enc: ownToken });
const chosen = (): AppPreviews => ({ on_since: '2026-12-01T00:00:00Z', on_by: 'user_who', repo: REPO, address: 'https://github.com/acme/shop', connection_id: connection,
  runtime_env: { DATABASE_URL: { value: 'for previews' }, KEY: { secret: encrypt('a key for previews') } }, build_env: { STAGE: { value: 'preview' } } });
const everything = () => ({
  name: 'mark-name', source: source(), port: 3000, portTaken: 3000, healthPath: '/ok', healthAllowAuth: true, cpu: 2, ramMb: 1024, diskGb: 3, region: 'fr-par',
  runtimeEnv: { DATABASE_URL: { value: 'mark-database' }, OWN: { value: 'mark-plain' }, SEALED: { secret: sealed } }, buildEnv: { OWN: 'mark-build', SEALED: { secret: sealed } },
  volumes: { '/data': { volume: 'vol_mark' } }, releaseCmd: ['mark-migrate'], startCmd: ['node', 'server.js'], healthCmd: ['ask'], ports: { admin: 9000 }, startTimeoutMinutes: 9, releaseTimeoutMinutes: 20, replicas: 3, autoscale: { min: 2, max: 5, cpu: 70 }, sleepAfterMinutes: 60, autoDeploy: true, autoDeployHold: 'rollback', watchPaths: ['web'], skippedPush: { sha: 'b'.repeat(40), message: 'mark-push', author: 'ada', files: 1, at: '2026-12-01T00:00:00Z', release: 'a'.repeat(40) }, deployHook: { hash: 'mark-hash', created_at: '2026-12-01T00:00:00Z' },
  accessMode: 'password' as const, accessSecretEnc: encrypt('let me in'), alerts: { app_down: { on: true } }, previews: chosen(), createdBy: 'mark-user', projectId: project,
});
let n = 0;
async function parent(over: Partial<typeof apps.$inferInsert> = {}): Promise<AppRow> {
  const id = `app_${process.pid}_${++n}`;
  return (await db.insert(apps).values({ id, orgId: rig.org, slug: rig.slug(), ...everything(), ...over }).returning())[0]!;
}

dbTest('a preview has this of its app, and nothing else', async () => {
  const { given, previewRow } = previews;
  const of = await parent(), slug = previewSlug(of, 12), about = { PT_PREVIEW_PR: { value: '12' }, PT_PREVIEW_URL: { value: `https://${slug}.apps.sbx.test` } };
  const [row] = await db.insert(apps).values(previewRow(of, PR, `${of.id}_preview`)).returning();
  expect(row).toEqual({
    id: `${of.id}_preview`, orgId: rig.org, slug, previewOf: of.id, previewRepository: 700, previewNumber: 12, createdBy: 'user_who',
    source: { kind: 'git', repo: 'https://github.com/acme/shop', connection_id: connection, subdir: 'web', dockerfile: 'Dockerfile.web' },
    port: 3000, portTaken: 3000, healthPath: '/ok', healthAllowAuth: true, startCmd: ['node', 'server.js'], healthCmd: ['ask'], ports: { admin: 9000 }, startTimeoutMinutes: 9, releaseTimeoutMinutes: null, cpu: 2, ramMb: 1024, diskGb: 3, region: 'fr-par', accessMode: 'password', accessSecretEnc: of.accessSecretEnc,
    runtimeEnv: { ...about, ...of.previews!.runtime_env }, buildEnv: { ...about, ...of.previews!.build_env }, sleepAfterMinutes: 15, replicas: 1, autoscale: null,
    name: null, projectId: null, volumes: {}, releaseCmd: null, autoDeploy: false, autoDeployHold: null, watchPaths: null, skippedPush: null, deployHook: null, previews: null, alerts: {},
    state: 'created', currentDeploymentId: null, currentSandboxId: null, currentSeq: null, stoppedAt: null, deletedAt: null, createdAt: expect.any(Date), updatedAt: expect.any(Date),
  });
  // It sleeps no later than its app does. And what was chosen under the same name is what it gets.
  expect([null, 0, 5, 60].map((sleepAfterMinutes) => given({ ...of, sleepAfterMinutes }, 12).sleepAfterMinutes)).toEqual([15, 15, 5, 15]);
  const own = { PT_PREVIEW_URL: { value: 'https://elsewhere.test' } };
  expect(given({ ...of, previews: { ...chosen(), runtime_env: own } }, 12).runtimeEnv).toEqual({ ...about, ...own });
  for (const none of [{ previews: null }, { source: { kind: 'image' as const, image: 'web:1' } }]) expect(() => given({ ...of, ...none }, 12)).toThrow('has no previews');
});

dbTest('a preview is deployed with its own variables, and nothing of its app gets into it', async () => {
  const of = await parent(), id = `${of.id}_preview`;
  const d = await act(id, (x) => x.queue({ by: null, trigger: 'push', createdBy: x.app.createdBy, commit: { sha: SHA, branch: 'feature', message: 'more', author: 'Ada', repo: REPO } }),
    { preview: true, make: (g) => g.insert(apps).values(previews.previewRow(of, PR, id)) });
  const live = await rig.ended(d.id), url = `https://${previewSlug(of, 12)}.apps.sbx.test`;
  expect(live).toMatchObject({ status: 'live', error: null });
  const built = rig.built.get(live.template_id), [vm] = await pg`SELECT * FROM sandboxes WHERE id = ${live.sandbox_id}`;
  expect(built).toMatchObject({ op: 'template.build_from_git', repo: 'https://github.com/acme/shop', ref: '', commit: SHA, subdir: 'web', dockerfile: 'Dockerfile.web', token: 'token-for-700', buildEnv: { STAGE: 'preview', PT_PREVIEW_PR: '12', PT_PREVIEW_URL: url } });
  // Its token reads the one repository, and nothing else that the connection was given.
  expect(asked).toEqual([{ path: '/app/installations/90/access_tokens', repository_ids: [700], permissions: { contents: 'read' } }]);
  const { PT_APP_CMD, ...env } = vm!.env_vars;
  expect(env).toEqual({ PORT: '3000', DATABASE_URL: 'for previews', KEY: 'a key for previews', PT_PREVIEW_PR: '12', PT_PREVIEW_URL: url, PT_APP_URL: url, PT_APP_URL_ADMIN: `https://${previewSlug(of, 12)}--admin.apps.sbx.test` });
  expect(PT_APP_CMD).toContain('server.js');
  expect(live.config).toEqual({ port: 3000, health_path: '/ok', health_allow_auth: true, cpu: 2, ram_mb: 1024, disk_gb: 3, region: 'fr-par', sleep_after_minutes: 15, start_cmd: ['node', 'server.js'], health_cmd: ['ask'], ports: { admin: 9000 }, start_timeout_minutes: 9, app_url: url });
  expect([rig.ran, (await rig.vms()).length]).toEqual([[], 1]);
  // It asks for the password its app asks for.
  expect((await rig.visit(previewSlug(of, 12))).status).toBe(401);

  // One that does not say which repository it is of is not built with a token for all of them.
  const bare = await act(id, (x) => x.queue({ by: null, trigger: 'push', createdBy: null, commit: { sha: 'b'.repeat(40), branch: 'feature', message: null, author: null } }), { preview: true });
  expect(await rig.ended(bare.id)).toMatchObject({ status: 'failed', template_id: null, error: { code: 'internal' } });
  expect(asked).toHaveLength(1);

  const written = JSON.stringify([built, vm, live, await rig.app(id), await pg`SELECT * FROM templates WHERE id = ${live.template_id}`, await pg`SELECT * FROM app_vms WHERE app_id = ${id}`,
    await pg`SELECT * FROM app_deployment_logs WHERE deployment_id = ${d.id}`, await pg`SELECT * FROM host_commands WHERE sandbox_id = ${live.sandbox_id} OR payload->>'templateId' = ${live.template_id}`]);
  for (const its of ['for previews', 'token-for-700']) expect(written).toContain(its);
  for (const its of ['mark-', 'vol_mark', sealed.c, ownToken.c]) expect([its, written.includes(its)]).toEqual([its, false]);
});

/** An app without a release, or one that is a preview. */
async function app(isPreview: boolean): Promise<{ id: string; slug: string }> {
  const slug = rig.slug(), id = (await rig.call('POST', '/', { slug, port: 8080 })).body.id as string;
  if (isPreview) await pg`UPDATE apps SET preview_of = ${`app_of_${id}`}, preview_repository = 700, preview_number = 12 WHERE id = ${id}`;
  return { id, slug };
}
const deploy = (id: string, image: string) => act(id, async (x) => { await x.save({ source: { kind: 'image', image } }); return x.queue({ by: null, trigger: 'push', createdBy: null }); }, { preview: true });

dbTest("a preview's build is ended after half an hour, and that of any other app goes on", async () => {
  rig.builds.set('*', { ms: 60_000 });
  previews.PREVIEWS.buildMaxMs = 700;
  const [preview, other] = [await app(true), await app(false)], [a, b] = [await deploy(preview.id, 'slow:1'), await deploy(other.id, 'slow:2')];
  expect(await rig.ended(a.id)).toMatchObject({ status: 'failed', error: { code: 'build_failed', message: expect.stringContaining('the build did not finish in') } });
  await rig.settled(preview.id);
  expect((await rig.release(b.id)).status).toBe('building');
});

dbTest('a preview keeps the image it runs, and any other app those it can go back to', async () => {
  const both = [await app(true), await app(false)];
  const last = await Promise.all(both.map(async ({ id }) => {
    let d = '';
    for (const image of ['web:1', 'web:2', 'web:3']) { d = (await deploy(id, image)).id; await rig.ended(d); await rig.settled(id); }
    return d;
  }));
  const kept = await Promise.all(both.map(async ({ id }) => (await pg`SELECT d.id FROM app_deployments d JOIN templates t ON t.id = d.template_id AND t.state = 'ready' WHERE d.app_id = ${id} AND d.template_deleted_at IS NULL ORDER BY d.seq`).map((d) => d.id)));
  expect([kept[0], kept[1]!.length]).toEqual([[last[0]!], 3]);
  expect((await rig.visit(both[0]!.slug)).body).toBe(`sandbox ${(await rig.release(last[0]!)).sandbox_id}`);
});

dbTest('a VM counts while it sleeps, and after its preview was deleted until it could be too', async () => {
  const { __setAppsPlatformForTests } = await import('./worker'), { PREVIEWS, deletePreview, noRoom } = previews, of = await parent({ cpu: null, ramMb: null, diskGb: null }), preview = await app(true), { sandbox_id: vm } = await rig.ended((await deploy(preview.id, 'web:1')).id);
  await rig.settled(preview.id);
  const pools = cfgJson<any>(K.ORG_OVERRIDES);
  /** What a start would wait for: something at work here, or anywhere, and room when half of the pool is as many vCPU as this. */
  const waits = async (...vcpus: number[]) => {
    const says: unknown[] = [];
    const ask = async () => { says.push(await db.transaction((tx) => noRoom(tx, of, 'app_new'))); };
    Object.assign(PREVIEWS, { atWork: 1, allAtWork: 1e9 }); await ask();
    Object.assign(PREVIEWS, { atWork: 1e9, allAtWork: 1 }); await ask();
    Object.assign(PREVIEWS, { atWork: 1e9, allAtWork: 1e9 });
    try { for (const half of vcpus) { set(K.ORG_OVERRIDES, { ...pools, [rig.org]: { ...pools[rig.org], maxTotalCpu: 2 * half } }); await ask(); } } finally { set(K.ORG_OVERRIDES, pools); }
    return says;
  };
  for (const state of ['stopped', 'running']) {
    await pg`UPDATE sandboxes SET state = ${state} WHERE id = ${vm}`;
    expect([state, ...await waits(4, 3)]).toEqual([state, null, null, null, 'pool']);
  }
  let tries = 0;
  __setAppsPlatformForTests({ deleteVm: async () => { tries++; throw new Error('its host is away'); } });
  try {
    await deletePreview(preview.id);
    await rig.until('its VM to be left', async () => tries > 0);
    expect(await waits(3, 2)).toEqual(['at_work', 'all_at_work', null, 'pool']);
  } finally { __setAppsPlatformForTests({}); }
  await rig.settled(preview.id);
  expect(await waits(2, 1)).toEqual([null, null, null, 'pool']);
});
