// A platform template listed in templates.page_cache_warm is captured with a warmed guest page cache: its
// builder runs the listed command, and the host keeps the page cache (keepPageCache) instead of dropping it.
// Prod us-east 2026-12-24, node22-us (cache dropped): a fresh clone's first `node -v` read ~22 MB in 188 major
// faults, 74-195 ms; the second took 5 ms. Off by default ({}): every payload, bake and re-bake is main's.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, templatePageCacheWarmCmd, validatePageCacheWarm } from './config';
import {
  PAGE_CACHE_WARM_TIMEOUT_MS, hostSnapshotsFrom, keepsPageCache, needsPageCacheRebake, statefulCfgFor, templateSnapshotPayload,
  warmPageCache, warmsPageCache,
} from './seedBaker';

afterEach(() => {
  __setConfigValueForTest('templates.page_cache_warm', undefined);
});

const row = (name: string, orgId: string | null) => ({
  id: `tpl_${name.replace(/[^a-z0-9]/g, '').slice(0, 12)}`, name, orgId,
  defaultCpu: 1, defaultRamMb: 1024, defaultDiskGb: 10, captureCondition: null,
});

test('off by default: no warm command, the payload and re-bake are what they were', async () => {
  const cfg = statefulCfgFor(row('node22-us', null));
  expect(templatePageCacheWarmCmd('node22-us', null)).toBeNull();
  expect(warmsPageCache(cfg)).toBe(false);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(false);
  const calls: string[][] = [];
  expect(await warmPageCache('sbx_b', cfg, async (_id, cmd) => { calls.push(cmd); return { exit_code: 0 }; })).toBe('none');
  expect(calls).toEqual([]);
});

test('a listed platform template keeps its page cache and is re-baked once where it was dropped', () => {
  __setConfigValueForTest('templates.page_cache_warm', { 'node22-us': 'node -v' });
  const cfg = statefulCfgFor(row('node22-us', null));
  expect(warmsPageCache(cfg)).toBe(true);
  // Only keepPageCache follows it: the browser-only behaviour keyed on keepsPageCache does not.
  expect(keepsPageCache(cfg)).toBe(false);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName, keepPageCache: true });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(true);
  // Already baked with the cache kept, a host without the capability, or no copy there: nothing to re-bake.
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName, pageCacheKept: true }], 1))).toBe(false);
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], null))).toBe(false);
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([], 1))).toBe(false);
  // Another template is untouched.
  const other = statefulCfgFor(row('pt-base', null));
  expect(templateSnapshotPayload(other, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: other.snapshotName });
  expect(needsPageCacheRebake(other, hostSnapshotsFrom([{ name: other.snapshotName }], 1))).toBe(false);
});

test('an org template named like a listed one is never warmed', async () => {
  __setConfigValueForTest('templates.page_cache_warm', { 'node22-us': 'node -v' });
  const cfg = statefulCfgFor(row('node22-us', 'org_tenant'));
  expect(templatePageCacheWarmCmd('node22-us', 'org_tenant')).toBeNull();
  expect(warmsPageCache(cfg)).toBe(false);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(false);
  expect(await warmPageCache('sbx_b', cfg, async () => ({ exit_code: 0 }))).toBe('none');
});

test('the builder runs the listed command through sh -c, and a failure never stops the capture', async () => {
  __setConfigValueForTest('templates.page_cache_warm', { 'node22-us': 'node -v' });
  const cfg = statefulCfgFor(row('node22-us', null));
  const calls: Array<[string, string[], number]> = [];
  expect(await warmPageCache('sbx_b', cfg, async (id, cmd, ms) => { calls.push([id, cmd, ms]); return { exit_code: 0 }; })).toBe('ok');
  expect(calls).toEqual([['sbx_b', ['sh', '-c', 'node -v'], PAGE_CACHE_WARM_TIMEOUT_MS]]);
  expect(await warmPageCache('sbx_b', cfg, async () => ({ exit_code: 127, stderr: 'node: not found' }))).toBe('failed');
  expect(await warmPageCache('sbx_b', cfg, async () => { throw new Error('guest gone'); })).toBe('failed');
});

test('the bake runs the warm before it enqueues template.snapshot', async () => {
  const src = await Bun.file(new URL('./seedBaker.ts', import.meta.url)).text();
  const warm = src.indexOf('await warmPageCache(builderId, cfg,');
  const snap = src.indexOf('op: "template.snapshot",');
  expect(warm).toBeGreaterThan(0);
  expect(snap).toBeGreaterThan(warm);
});

test('the setting is an object of template name to a non-empty command', () => {
  expect(validatePageCacheWarm({})).toBeNull();
  expect(validatePageCacheWarm({ 'node22-us': 'node -v', 'python-us': 'python3 -V' })).toBeNull();
  for (const bad of [[], ['node22-us'], 'node22-us', null, 3, { 'node22-us': '' }, { 'node22-us': '  ' }, { 'node22-us': 1 }, { '': 'node -v' }, { x: 'y'.repeat(513) }]) {
    expect(validatePageCacheWarm(bad)).not.toBeNull();
  }
  expect(validatePageCacheWarm(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`t${i}`, 'true'])))).not.toBeNull();
});
