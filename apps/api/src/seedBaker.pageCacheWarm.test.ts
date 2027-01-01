// A template listed in templates.page_cache_warm (by id) is captured with a warmed guest page cache: its builder
// runs the listed command, and the host keeps the page cache (keepPageCache) instead of dropping it.
// Prod us-east 2026-12-24, node22-us (cache dropped): a fresh clone's first `node -v` read ~22 MB in 188 major
// faults, 74-195 ms; the second took 5 ms. Off by default ({}): every payload, bake and re-bake is main's.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, templatePageCacheWarmCmd, validatePageCacheWarm } from './config';
import {
  PAGE_CACHE_WARM_TIMEOUT_MS, burstSnapshotName, hostSnapshotsFrom, keepsPageCache, needsPageCacheRebake, statefulCfgFor,
  templateSnapshotPayload, warmPageCache, warmsPageCache,
} from './seedBaker';

afterEach(() => {
  __setConfigValueForTest('templates.page_cache_warm', undefined);
});

const row = (id: string, name: string, orgId: string | null) => ({
  id, name, orgId, defaultCpu: 1, defaultRamMb: 1024, defaultDiskGb: 10, captureCondition: null,
});
const NODE = row('tpl_01M9S0J9M0K8GBF3C8NXVQ0NEA', 'node22-us', null);

test('off by default: no warm command, the payload and re-bake are what they were', async () => {
  const cfg = statefulCfgFor(NODE);
  expect(templatePageCacheWarmCmd(NODE.id)).toBeNull();
  expect(warmsPageCache(cfg)).toBe(false);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(false);
  const calls: string[][] = [];
  expect(await warmPageCache('sbx_b', cfg, async (_id, cmd) => { calls.push(cmd); return { exit_code: 0 }; })).toBe('none');
  expect(calls).toEqual([]);
});

test('a listed template keeps its page cache, its burst captures too, and is re-baked once where it was dropped', () => {
  __setConfigValueForTest('templates.page_cache_warm', { [NODE.id]: 'node -v' });
  const cfg = statefulCfgFor(NODE);
  expect(warmsPageCache(cfg)).toBe(true);
  // Only keepPageCache follows it: the browser-only behaviour keyed on keepsPageCache does not.
  expect(keepsPageCache(cfg)).toBe(false);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName, keepPageCache: true });
  // A burst capture (burstSnapshotConfigs spreads the base config) is the same template.
  const burst = { ...cfg, snapshotName: burstSnapshotName(cfg.snapshotName, 8, 16384) };
  expect(templateSnapshotPayload(burst, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: burst.snapshotName, keepPageCache: true });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(true);
  // Already baked with the cache kept, a host without the capability, or no copy there: nothing to re-bake.
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName, pageCacheKept: true }], 1))).toBe(false);
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], null))).toBe(false);
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([], 1))).toBe(false);
  // Another template, of the same name in an org included, is untouched: the key is the id.
  for (const other of [statefulCfgFor(row('tpl_other', 'pt-base', null)), statefulCfgFor(row('tpl_orgcopy', 'node22-us', 'org_tenant'))]) {
    expect(warmsPageCache(other)).toBe(false);
    expect(templateSnapshotPayload(other, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: other.snapshotName });
    expect(needsPageCacheRebake(other, hostSnapshotsFrom([{ name: other.snapshotName }], 1))).toBe(false);
  }
});

test('an org template listed by its id is warmed and re-baked like a platform one', () => {
  const mine = row('tpl_giga', 'giga-pcw', 'org_tenant');
  __setConfigValueForTest('templates.page_cache_warm', { [mine.id]: 'cat /opt/giga/warm.bin >/dev/null' });
  const cfg = statefulCfgFor(mine);
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName, keepPageCache: true });
  expect(needsPageCacheRebake(cfg, hostSnapshotsFrom([{ name: cfg.snapshotName }], 1))).toBe(true);
});

test('the builder runs the listed command through sh -c, and a failure never stops the capture', async () => {
  __setConfigValueForTest('templates.page_cache_warm', { [NODE.id]: 'node -v' });
  const cfg = statefulCfgFor(NODE);
  const calls: Array<[string, string[], number]> = [];
  expect(await warmPageCache('sbx_b', cfg, async (id, cmd, ms) => { calls.push([id, cmd, ms]); return { exit_code: 0 }; })).toBe('ok');
  expect(calls).toEqual([['sbx_b', ['sh', '-c', 'node -v'], PAGE_CACHE_WARM_TIMEOUT_MS]]);
  expect(await warmPageCache('sbx_b', cfg, async () => ({ exit_code: 127, stderr: 'node: not found' }))).toBe('failed');
  expect(await warmPageCache('sbx_b', cfg, async () => { throw new Error('guest gone'); })).toBe('failed');
  // A config without the id (the warm-pool configs carry none) is never warmed.
  expect(await warmPageCache('sbx_b', { snapshotName: 'warm-kortix-16g' }, async () => ({ exit_code: 0 }))).toBe('none');
});

test('the bake runs the warm before it enqueues template.snapshot', async () => {
  const src = await Bun.file(new URL('./seedBaker.ts', import.meta.url)).text();
  const warm = src.indexOf('await warmPageCache(builderId, cfg,');
  const snap = src.indexOf('op: "template.snapshot",');
  expect(warm).toBeGreaterThan(0);
  expect(snap).toBeGreaterThan(warm);
});

test('the setting is an object of template id to a non-empty command', () => {
  expect(validatePageCacheWarm({})).toBeNull();
  expect(validatePageCacheWarm({ [NODE.id]: 'node -v', tpl_x: 'python3 -V' })).toBeNull();
  for (const bad of [[], [NODE.id], NODE.id, null, 3, { [NODE.id]: '' }, { [NODE.id]: '  ' }, { [NODE.id]: 1 },
    { 'node22-us': 'node -v' }, { '': 'node -v' }, { tpl_x: 'y'.repeat(513) }]) {
    expect(validatePageCacheWarm(bad)).not.toBeNull();
  }
  expect(validatePageCacheWarm(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`tpl_${i}`, 'true'])))).not.toBeNull();
});
