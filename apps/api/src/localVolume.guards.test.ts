import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LOCAL_VOLUME_TIER_DEFAULTS, LOCAL_VOLUME_HARD_CEILINGS } from './config';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const volumesRoute = read('./api/volumes.ts');
const sandboxesRoute = read('./api/sandboxes.ts');
const adminApp = read('../../web/app/admin/admin-app.tsx');

// A limit is only a limit if EVERY route that can consume the resource takes
// it. These guards exist because two paths originally did not: creating a
// volume with `sandbox_id` mounted it without the per-sandbox ceiling, and
// creating a sandbox with `volume_ids` / `volumes[]` mounted Local Volumes
// without the org grant OR the ceiling. Source guards, because wiring the full
// Hono app for these two routes costs more than it proves.

describe('every mount path takes the per-sandbox ceiling', () => {
  test('POST /v1/volumes/:id/attach', () => {
    expect(volumesRoute).toMatch(/assertLocalMountedLimitInTransaction\(tx, \{ orgId: v\.orgId, sandboxId: sbx\.id \}\)/);
  });

  test('POST /v1/volumes with sandbox_id (the chained auto-attach)', () => {
    const block = volumesRoute.slice(volumesRoute.indexOf('attachCmdId = await db.transaction'));
    const guard = block.indexOf('assertLocalMountedLimitInTransaction');
    const insert = block.indexOf('tx.insert(volumeAttachments)');
    expect(guard).toBeGreaterThan(-1);
    // and it must run BEFORE the attachment row exists, or it counts itself.
    expect(guard).toBeLessThan(insert);
  });

  test('POST /v1/sandboxes mounts only JuiceFS volumes, under the entitlement limits', () => {
    // Local Volumes can no longer be mounted: volume_ids is refused outright
    // and a Local row named in volumes[] is refused as removed.
    expect(sandboxesRoute).toContain("code: 'volume_ids_removed'");
    expect(sandboxesRoute).not.toContain('const admitLocal =');
    expect(sandboxesRoute).toContain('await assertSandboxMountLimits(tx, auth.orgId, null, juicefsMounts)');
  });
});

describe('every create-time mount takes the volumes grant', () => {
  test('sandbox creation refuses an ungranted org and a removed driver', () => {
    expect(sandboxesRoute).toMatch(/if \(!volumesEntitlement\(auth\.orgId\)\.enabled \|\| !juicefsEnvironmentEnabled\(\)\) \{ outcome = \{ kind: 'volumes_disabled' \}/);
    expect(sandboxesRoute).toMatch(/if \(v\.driver !== 'juicefs'\) \{ outcome = \{ kind: 'volume_driver_removed'/);
    expect(sandboxesRoute).toMatch(/code: 'volume_driver_removed', volume_id: outcome\.volId,\n      \}, 410\)/);
  });
});

describe('host capacity does not charge written bytes twice', () => {
  const quota = read('./localVolumeQuota.ts');
  test('admission reserves the unwritten remainder, not the full declared size', () => {
    expect(quota).toMatch(/const unbackedGb = Math\.max\(0, committedGb - allocatedGb\)/);
    expect(quota).toMatch(/const projectedFree = freeGb - unbackedGb - input\.requestedGb/);
  });
  test('an absent or over-reporting allocation figure cannot manufacture capacity', () => {
    expect(quota).toMatch(/Math\.max\(0, Number\(host\.local_volume_allocated_gb \?\? 0\)\)/);
  });
});

describe('the Admin tier table shows what the backend will apply', () => {
  test('the panel mirrors every backend tier default exactly', () => {
    // Two copies of this table exist: the backend applies one, the panel
    // renders the other. Drift means an operator reads a number the backend
    // never uses, which is precisely the bug this guards.
    const start = adminApp.indexOf('const LOCAL_VOLUME_TIER_FALLBACK');
    const table = adminApp.slice(start, adminApp.indexOf('const localTierValue'));
    for (const [tier, defaults] of Object.entries(LOCAL_VOLUME_TIER_DEFAULTS)) {
      const row = table.slice(table.indexOf(`${tier}:`));
      for (const [field, value] of Object.entries(defaults)) {
        const found = new RegExp(`${field}: ${typeof value === 'boolean' ? value : value}\\b`).test(row.split('\n')[0]!);
        expect(found).toBe(true);
      }
    }
  });

  test('pro is present in the panel table, since the backend aliases it to t2', () => {
    expect(adminApp).toMatch(/pro:\s*\{ localVolumeMaxCount: 2/);
  });

  test('an inherited value is visually distinct from a configured zero', () => {
    expect(adminApp).toMatch(/inherited: true/);
    expect(adminApp).toMatch(/inherited from the built-in tier default/);
  });

  test('the panel client ceilings match the backend hard ceilings', () => {
    const start = adminApp.indexOf('const LOCAL_VOLUME_CLIENT_MAX');
    const table = adminApp.slice(start, start + 500);
    for (const [field, ceiling] of Object.entries(LOCAL_VOLUME_HARD_CEILINGS)) {
      expect(table).toContain(`${field}: ${ceiling}`);
    }
  });
});

describe('repository hygiene', () => {
  test('node_modules is ignored as a symlink, not only as a directory', () => {
    // `node_modules/` with a trailing slash matches a directory only, so a
    // symlink of that name slipped past it and was committed — which broke
    // every CI job that runs `bun install`.
    const ignore = read('../../../.gitignore');
    expect(ignore.split('\n').map((l) => l.trim())).toContain('node_modules');
  });
});
