// A browser template's image keeps the guest page cache its builder filled.
//
// The builder starts Chromium once so its files are in the page cache
// (browsers/image.ts CAPTURE_HOLD), and the host dropped that cache before the
// snapshot (prep_snapshot). Every restored browser then read Chromium from its own
// disk: 1.5 s on a lone create's first Chromium start, 6.8 s p50 to the first CDP
// answer with 10 creates on one host (Dev, 2026-12-03). The seed baker now asks the
// host to keep it (keepPageCache) for the browser templates, and only for them.

import { describe, expect, test } from 'bun:test';
import {
  hostSnapshotsFrom, keepsPageCache, needsPageCacheRebake, snapshotConfigForTemplate, statefulCfgFor, templateSnapshotPayload,
} from './seedBaker';
import { BROWSER_KINDS, BROWSER_TEMPLATE, BROWSER_TEMPLATE_PREFIXES, HEADFUL_TEMPLATE } from './browsers/image';

const row = (name: string, orgId: string | null) => ({
  id: `tpl_${name.replace(/[^a-z0-9]/g, '').slice(0, 12)}`, name, orgId,
  defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
  captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
});

describe('template.snapshot keepPageCache', () => {
  test('the global browser templates, current and earlier recipes, of both kinds, keep the page cache', () => {
    const names = [BROWSER_TEMPLATE, HEADFUL_TEMPLATE, `${BROWSER_TEMPLATE_PREFIXES[1]}0123abcd`];
    for (const kind of Object.values(BROWSER_KINDS)) expect(names).toContain(kind.template);
    for (const name of names) {
      const cfg = statefulCfgFor(row(name, null));
      expect(keepsPageCache(cfg)).toBe(true);
      expect(templateSnapshotPayload(cfg, 'sbx_builder')).toEqual({
        sandboxId: 'sbx_builder', templateName: cfg.snapshotName, keepPageCache: true,
      });
    }
  });

  test('every other template sends the payload it always sent', () => {
    const cfgs = [
      // An org's own template named like a browser template is the org's image.
      statefulCfgFor(row(BROWSER_TEMPLATE, 'org_tenant')),
      statefulCfgFor(row('browser-lookalike', 'org_tenant')),
      // A tenant's stateful template, and the platform's static warm pool.
      statefulCfgFor(row('my-agent-runtime', 'org_tenant')),
      statefulCfgFor(row('pt-base', null)),
      snapshotConfigForTemplate('kortix-computer', undefined, null)!,
    ];
    expect(cfgs[4]?.snapshotName).toBe('warm-kortix-16g');
    for (const cfg of cfgs) {
      expect(keepsPageCache(cfg)).toBe(false);
      // Exactly the old keys: a host that predates the field sees no change.
      expect(templateSnapshotPayload(cfg, 'sbx_builder')).toEqual({ sandboxId: 'sbx_builder', templateName: cfg.snapshotName });
    }
  });

  test('only a browser snapshot without the mark, on a host with templatePageCacheV, needs a re-bake', () => {
    const b = statefulCfgFor(row(BROWSER_TEMPLATE, null));
    const o = statefulCfgFor(row('pt-base', null));
    const snaps = [{ name: b.snapshotName }, { name: o.snapshotName }];
    // As the heartbeat stores it: jsonb arrives parsed or as text, and an older host has no capability.
    for (const [s, v] of [[snaps, 1], [JSON.stringify(snaps), '1']] as const) {
      const inv = hostSnapshotsFrom(s, v);
      expect(inv.pageCacheV).toBe(1);
      expect(needsPageCacheRebake(b, inv)).toBe(true);
      expect(needsPageCacheRebake(o, inv)).toBe(false);
    }
    // Only the current recipes: an earlier recipe's template still sends keepPageCache
    // when it bakes, but is being replaced and never re-baked for it.
    const h = statefulCfgFor(row(HEADFUL_TEMPLATE, null));
    expect(needsPageCacheRebake(h, hostSnapshotsFrom([{ name: h.snapshotName }], 1))).toBe(true);
    for (const name of [`${BROWSER_TEMPLATE_PREFIXES[0]}3d8e0ae1-00000000`, `${BROWSER_TEMPLATE_PREFIXES[1]}0123abcd`]) {
      const prev = statefulCfgFor(row(name, null));
      expect(keepsPageCache(prev)).toBe(true);
      expect(needsPageCacheRebake(prev, hostSnapshotsFrom([{ name: prev.snapshotName }], 1))).toBe(false);
    }
    expect(needsPageCacheRebake(b, hostSnapshotsFrom(snaps, null))).toBe(false);
    expect(needsPageCacheRebake(b, hostSnapshotsFrom([{ name: b.snapshotName, pageCacheKept: true }], 1))).toBe(false);
    expect(needsPageCacheRebake(b, hostSnapshotsFrom([], 1))).toBe(false);
    expect(needsPageCacheRebake(b, undefined)).toBe(false);
  });

  test('the bake sends templateSnapshotPayload', async () => {
    const src = await Bun.file(new URL('./seedBaker.ts', import.meta.url)).text();
    const enqueue = src.slice(src.indexOf('op: "template.snapshot"'));
    expect(enqueue.length).toBeGreaterThan(0);
    expect(enqueue.slice(0, 200)).toContain('payload: templateSnapshotPayload(cfg, builderId)');
    expect(src.match(/op: "template\.snapshot"/g)?.length).toBe(1);
  });
});
