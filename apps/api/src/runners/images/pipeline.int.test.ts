// Runners: the rebuild pipeline against real Postgres, with the template and
// sandbox routes faked at the ImageBackend boundary (they need hosts). What
// is proved: the controller boots the pinned template until something is
// promoted, then the promoted one; a build is promoted only once it passed
// its boot check, and a failed build or check leaves what boots alone; an
// unchanged spec is not rebuilt unless forced (then stamped); a failed build
// waits its backoff; a build cut short by a lost leadership is interrupted,
// never promoted; old templates go only past the keep window and once no live
// sandbox boots from them, never the pinned one; rollback; warm templates
// built as the org, served only while listed, retired once taken off; and the
// operator routes.

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../../test/integration';
import { makeOrg, makeSandbox } from '../../test/factories';
import { K, loadConfig, setConfig } from '../../config';
import { readyRunnerTemplates, warmTemplateFor } from '../image';
import { adminRunnersRoute } from '../../api/adminRunners';
import { BUILDABLE, cycle, KEEP_MS, prune, rebuildImage, REFRESH_MS, STALE_MS, interruptStale, type ImageBackend } from './pipeline';
import { recipe, runnerTemplateName, type RunnerSpec } from './recipe';
import { PINNED, type ToolVersions } from './versions';
import * as store from './store';
import { pruneWarm, refreshOne, resetWarm, WARM_KEEP_MS, type WarmRepo, type WarmSource } from './warm';
import { warmConfig, warmKey } from './warmConfig';

const pg = DB_READY ? intPg(4) : null;
let org = '';
let seq = 0;
const tplIds: string[] = [];

/** The world outside: a fake build host that writes the templates row, a fake VM for the boot check. */
type World = { versions: ToolVersions; buildOk: boolean; smokeOk: boolean; built: string[]; removed: string[]; smoked: string[]; abort?: AbortController };
let w: World;
const fakeBackend = (): ImageBackend => ({
  async versions() { return { versions: w.versions, notes: [] }; },
  async build(spec: RunnerSpec, orgId: string | null) {
    w.built.push(`${orgId ?? 'global'}:${spec.name}`);
    const id = await template(spec.name, orgId, w.buildOk ? 'ready' : 'failed');
    w.abort?.abort();
    return w.buildOk ? { ok: true, templateId: id } : { ok: false, templateId: id, logs: 'apt-get: no space left' };
  },
  async smoke(templateId: string) { w.smoked.push(templateId); return { ok: w.smokeOk, output: w.smokeOk ? 'ok' : 'node: not found' }; },
  async remove(template: string, orgId: string | null) {
    w.removed.push(template);
    await pg!`UPDATE templates SET state = 'deprecated', name = name || '__deleted' WHERE name = ${template} AND org_id IS NOT DISTINCT FROM ${orgId}`;
  },
  async inUse(template: string, orgId: string | null) {
    const [r] = await pg!`SELECT count(*)::int AS n FROM sandboxes s JOIN templates t ON t.id = s.template_id
                          WHERE t.name = ${template} AND t.org_id IS NOT DISTINCT FROM ${orgId} AND s.deleted_at IS NULL`;
    return r!.n as number;
  },
});

async function template(name: string, orgId: string | null, state = 'ready'): Promise<string> {
  const [existing] = await pg!`SELECT id FROM templates WHERE name = ${name} AND org_id IS NOT DISTINCT FROM ${orgId} AND state IN ('ready', 'building')`;
  if (existing) return existing.id as string;
  const id = `tpl_imgtest_${process.pid}_${seq++}`;
  await pg!`INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
            VALUES (${id}, ${orgId}, ${name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 2, 8192, 16, ${state}, now())`;
  tplIds.push(id);
  return id;
}

const PINNED_2404 = runnerTemplateName('2404');
const bumped = (node: string): ToolVersions => ({ ...PINNED, node });
const never = new AbortController().signal;

async function clean() {
  await pg!`DELETE FROM runner_images`;
  await pg!`DELETE FROM runner_image_requests`;
  if (tplIds.length) {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE template_id IN ${pg!(tplIds)})`;
    await pg!`DELETE FROM sandboxes WHERE template_id IN ${pg!(tplIds)}`;
    await pg!`DELETE FROM templates WHERE id IN ${pg!(tplIds)}`;
  }
  tplIds.length = 0;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg!);
});
beforeEach(async () => {
  if (!DB_READY) return;
  await clean();
  w = { versions: PINNED, buildOk: true, smokeOk: true, built: [], removed: [], smoked: [] };
  resetWarm();
});
afterAll(async () => {
  if (!DB_READY) return;
  await clean();
  await setConfig(K.RUNNERS_CACHES, {}, 'pipeline.int.test');
  await pg!`DELETE FROM bauth_organization WHERE id = ${org}`.catch(() => {});
  await pg!.end();
});

dbTest('the pinned template until something is promoted; then only a checked build, and runners switch to it', async () => {
  const pinned = await template(PINNED_2404, null);
  expect((await readyRunnerTemplates()).get('2404')).toBe(pinned);

  // Nothing promoted: the first request builds (adopting the pinned build by name), checks and promotes it.
  await store.requestRebuild('2404', 'schedule');
  const first = await cycle(fakeBackend(), never);
  expect(first.results[0]?.row?.status).toBe('promoted');
  expect(first.results[0]?.row?.source).toBe('scheduled');
  expect(w.smoked).toEqual([pinned]);
  expect((await readyRunnerTemplates()).get('2404')).toBe(pinned);
  expect(await store.rebuildRequests()).toEqual([]);

  // A new Node release: a new template, built, checked, promoted; the old one retired, kept.
  w.versions = bumped('22.99.0');
  const r = await rebuildImage(fakeBackend(), '2404', { source: 'scheduled' });
  const fresh = recipe('2404', { versions: w.versions }).name;
  expect(r.row?.template).toBe(fresh);
  expect(r.row?.status).toBe('promoted');
  const freshId = (await readyRunnerTemplates()).get('2404')!;
  expect(freshId).not.toBe(pinned);
  expect((await store.history('2404')).map((x) => x.status)).toEqual(['promoted', 'retired']);

  // The boot check fails for the next one: recorded failed, the promoted one still boots.
  w.versions = bumped('22.99.1');
  w.smokeOk = false;
  const bad = await rebuildImage(fakeBackend(), '2404');
  expect(bad.row?.status).toBe('failed');
  expect(bad.row?.smoke?.output).toBe('node: not found');
  expect((await readyRunnerTemplates()).get('2404')).toBe(freshId);

  // A build that fails: the same.
  w.versions = bumped('22.99.2');
  w.buildOk = false;
  const broken = await rebuildImage(fakeBackend(), '2404');
  expect(broken.row?.status).toBe('failed');
  expect(broken.row?.error).toContain('no space left');
  expect((await readyRunnerTemplates()).get('2404')).toBe(freshId);
  await expect(store.promote(broken.row!.id)).rejects.toThrow(/only a checked or retired version/);
});

dbTest('an unchanged spec is not rebuilt; forced or a week old it is, with a stamp; a failure waits its backoff', async () => {
  w.versions = bumped('22.99.0');
  const a = await rebuildImage(fakeBackend(), '2404');
  expect(a.row?.status).toBe('promoted');
  expect(await rebuildImage(fakeBackend(), '2404')).toEqual({ image: '2404', skipped: 'unchanged' });
  expect(w.built.length).toBe(1);

  const forced = await rebuildImage(fakeBackend(), '2404', { force: true });
  expect(forced.row?.status).toBe('promoted');
  expect(forced.row?.spec).toBe(a.row?.spec);
  expect(forced.row?.template).toBe(recipe('2404', { versions: w.versions, stamp: forced.row!.version }).name);
  expect(forced.row?.tools.stamp).toBe(forced.row!.version);

  // A week on, the scheduled request refreshes it on its own.
  const later = Date.now() + REFRESH_MS + 60_000;
  const aged = await rebuildImage(fakeBackend(), '2404', { now: () => later });
  expect(aged.row?.status).toBe('promoted');

  // A failed build: the next request within the backoff is skipped, a forced one is not.
  w.versions = bumped('22.99.5');
  w.buildOk = false;
  await rebuildImage(fakeBackend(), '2404');
  await store.requestRebuild('2404', 'schedule');
  expect((await cycle(fakeBackend(), never)).results[0]?.skipped).toMatch(/last build failed/);
  w.buildOk = true;
  await store.requestRebuild('2404', 'operator', true);
  expect((await cycle(fakeBackend(), never)).results[0]?.row?.status).toBe('promoted');

  // arm64: no host builds it.
  await store.requestRebuild('2404-arm', 'operator');
  expect((await cycle(fakeBackend(), never)).results[0]?.skipped).toMatch(/no arm64 capacity/);
});

dbTest('leadership lost during the build: interrupted, not promoted, retried at once; a stale build is interrupted too', async () => {
  w.versions = bumped('22.99.0');
  w.abort = new AbortController();
  const r = await rebuildImage(fakeBackend(), '2404', { signal: w.abort.signal });
  expect(r.row?.status).toBe('interrupted');
  expect(await store.promotedRow('2404')).toBeNull();
  w.abort = undefined;
  // Interrupted is not failed: no backoff, and the next pass builds it again with no new request.
  const again = await cycle(fakeBackend(), never);
  expect(again.results.map((x) => [x.image, x.row?.status])).toEqual([['2404', 'promoted']]);
  expect((await cycle(fakeBackend(), never)).results).toEqual([]);

  const stuck = await store.record({ image: '2204', version: 'x', template: 'tpl-stuck', status: 'building', source: 'manual' }, Date.now() - STALE_MS - 1000);
  expect(await interruptStale(Date.now())).toBe(1);
  expect((await store.byId(stuck.id))?.status).toBe('interrupted');
});

dbTest('pruning: past the keep window and booted by no live sandbox; a shared name or the pinned template is never deleted', async () => {
  const old = Date.now() - KEEP_MS - 3600_000;
  await template(PINNED_2404, null);
  w.versions = bumped('22.99.0');
  const a = (await rebuildImage(fakeBackend(), '2404')).row!;
  w.versions = bumped('22.99.1');
  const b = (await rebuildImage(fakeBackend(), '2404')).row!;
  // An old pinned build, retired long ago.
  const p = await store.record({ image: '2404', version: 'p', template: PINNED_2404, status: 'retired', source: 'manual' }, old);
  await pg!`UPDATE runner_images SET retired_at = ${new Date(old)} WHERE id IN (${a.id}, ${p.id})`;

  // A runner VM still runs on a's template.
  const vm = await makeSandbox(pg!, { orgId: org, templateId: a.templateId! }, { state: 'running' });
  expect(await prune(fakeBackend(), KEEP_MS)).toBe(0);
  expect(w.removed).toEqual([]);

  await pg!`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE id = ${vm}`;
  expect(await prune(fakeBackend(), KEEP_MS)).toBe(1);
  expect(w.removed).toEqual([a.template]);
  expect((await store.byId(a.id))?.deletedAt).not.toBeNull();
  // The promoted one and the pinned one stay.
  expect((await store.byId(b.id))?.deletedAt).toBeNull();
  expect((await store.byId(p.id))?.deletedAt).toBeNull();

  // Rollback: back to the last retired version whose template is still there; a deleted one cannot come back.
  await expect(store.promote(a.id)).rejects.toThrow(/was deleted/);
  await expect(store.rollback('2404')).resolves.toMatchObject({ id: p.id, status: 'promoted' });
  expect((await store.byId(b.id))?.status).toBe('failed');
});

dbTest('warm templates: built as the org from the repository\'s files, served only while listed, retired once taken off', async () => {
  await template(PINNED_2404, null);
  await rebuildImage(fakeBackend(), '2404');
  const repo: WarmRepo = { orgId: org, repoId: 4242, fullName: 'acme/app', installationId: 1, branch: 'main' };
  let lock = 'lockfileVersion: 9.0\n';
  const reads: string[] = [];
  const src: WarmSource = {
    async repos(ids) { return ids.includes(repo.repoId) ? [repo] : []; },
    async file(_r, branch, path, withContent) {
      reads.push(`${branch}:${path}:${withContent}`);
      if (path === 'pnpm-lock.yaml') return { sha: Bun.hash(lock).toString(16), ...(withContent ? { content: lock } : {}) };
      if (path === 'package.json') return { sha: 'pkg', ...(withContent ? { content: '{}' } : {}) };
      return null;
    },
  };
  await setConfig(K.RUNNERS_CACHES, { warm: { on: true, repos: { '4242': ['2404'] }, maxGb: 4, minHours: 0 } }, 'pipeline.int.test');
  await loadConfig();
  const cfg = warmConfig();

  const row = await refreshOne(fakeBackend(), src, cfg, repo, '2404');
  expect(row?.status).toBe('promoted');
  expect(row?.orgId).toBe(org);
  expect(row?.image).toBe(warmKey(org, 4242, '2404'));
  expect(w.built.at(-1)).toBe(`${org}:${row!.template}`);
  const served = await warmTemplateFor(org, 4242, '2404');
  expect(served).toEqual({ templateId: row!.templateId!, extraDiskGb: 5 });
  // Another org, another repository, another image: none of it is this template.
  expect(await warmTemplateFor('org_other', 4242, '2404')).toBeNull();
  expect(await warmTemplateFor(org, 4243, '2404')).toBeNull();
  expect(await warmTemplateFor(org, 4242, '2204')).toBeNull();

  // Unchanged inputs: a few sha reads, no build.
  const builds = w.built.length;
  expect(await refreshOne(fakeBackend(), src, cfg, repo, '2404')).toBeNull();
  expect(w.built.length).toBe(builds);
  // A changed lockfile: a new template.
  lock = 'lockfileVersion: 9.0\n# changed\n';
  const next = await refreshOne(fakeBackend(), src, cfg, repo, '2404');
  expect(next?.template).not.toBe(row!.template);
  expect(reads.some((r) => r.endsWith('pnpm-lock.yaml:true'))).toBe(true);

  // The kill switch: nothing boots warm, nothing is retired.
  await setConfig(K.RUNNERS_CACHES, { warm: { on: false, repos: { '4242': ['2404'] }, maxGb: 4, minHours: 0 } }, 'pipeline.int.test');
  await loadConfig();
  expect(await warmTemplateFor(org, 4242, '2404')).toBeNull();
  await pruneWarm(fakeBackend(), warmConfig(), src);
  expect((await store.promotedRow(warmKey(org, 4242, '2404')))?.id).toBe(next!.id);

  // Taken off the list: retired at once, then deleted after WARM_KEEP_MS.
  await setConfig(K.RUNNERS_CACHES, { warm: { on: true, repos: {}, maxGb: 4, minHours: 0 } }, 'pipeline.int.test');
  await loadConfig();
  await pruneWarm(fakeBackend(), warmConfig(), src);
  expect(await store.promotedRow(warmKey(org, 4242, '2404'))).toBeNull();
  await pruneWarm(fakeBackend(), warmConfig(), src, Date.now() + WARM_KEEP_MS + 60_000);
  expect(w.removed).toContain(next!.template);
});

dbTest('the operator routes: rebuild requests, promote and rollback; the build tasks are not run inline', async () => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'admin' }); await next(); });
  app.route('/', adminRunnersRoute);
  const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const q = await post('/runners/images/rebuild', { images: ['2404'], force: true, by: 'schedule' });
  expect(q.status).toBe(202);
  expect((await store.rebuildRequests()).map((r) => [r.image, r.force, r.requestedBy])).toEqual([['2404', true, 'schedule']]);
  expect((await post('/runners/images/rebuild', { images: ['1804'] })).status).toBe(400);
  expect((await post('/runners/maintenance/images', {})).status).toBe(409);

  const overview = await (await app.request('/runners/images.json')).json() as any;
  expect(overview.images.map((i: any) => i.image)).toEqual(BUILDABLE);
  expect(overview.images.find((i: any) => i.image === '2404').pinned).toBe(PINNED_2404);
  expect(overview.requests.length).toBe(1);

  await template(PINNED_2404, null);
  const a = (await rebuildImage(fakeBackend(), '2404')).row!;
  w.versions = bumped('22.99.0');
  await rebuildImage(fakeBackend(), '2404');
  const back = await post('/runners/images/rollback', { image: '2404' });
  expect(back.status).toBe(200);
  expect(((await back.json()) as any).id).toBe(a.id);
  expect((await post('/runners/images/rollback', { image: '2404' })).status).toBe(409);
  expect((await post('/runners/images/promote', { id: 999999 })).status).toBe(409);

  const denied = new Hono<any>();
  denied.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' }); await next(); });
  denied.route('/', adminRunnersRoute);
  expect((await denied.request('/runners/images/rebuild', { method: 'POST', body: '{}' })).status).toBe(403);
});
