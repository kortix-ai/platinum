// User snapshot caps: the env knobs, the 409 body, and the count statement.
// Route-level refusal: src/api/sandboxes.snapshot-limit.test.ts. Against real
// rows: src/snapshotLimits.int.test.ts.
//
// Run: cd apps/api && bun test src/snapshotLimits.test.ts

import { test, expect } from 'bun:test';
import { SQL, Param } from 'drizzle-orm';
import {
  SNAPSHOTS_PER_ORG_DEFAULT, SNAPSHOTS_PER_SANDBOX_DEFAULT, countUserSnapshots, snapshotLimitRefusal,
  snapshotsPerOrgMax, snapshotsPerSandboxMax, SnapshotLimitError,
  ALL_SNAPSHOTS_PER_ORG_DEFAULT, ALL_SNAPSHOTS_PER_SANDBOX_DEFAULT, allSnapshotLimitRefusal, allSnapshotsPerOrgMax,
  allSnapshotsPerSandboxMax, countAllSnapshots,
} from './snapshotLimits';

test('defaults are 32 per sandbox and 256 per org (prod max today: 10 and 10)', () => {
  expect(SNAPSHOTS_PER_SANDBOX_DEFAULT).toBe(32);
  expect(SNAPSHOTS_PER_ORG_DEFAULT).toBe(256);
  expect(snapshotsPerSandboxMax({})).toBe(32);
  expect(snapshotsPerOrgMax({})).toBe(256);
});

test('the env overrides them; a bad value falls back to the default', () => {
  expect(snapshotsPerSandboxMax({ PT_SNAPSHOTS_PER_SANDBOX_MAX: '5' })).toBe(5);
  expect(snapshotsPerOrgMax({ PT_SNAPSHOTS_PER_ORG_MAX: '1000' })).toBe(1000);
  expect(snapshotsPerSandboxMax({ PT_SNAPSHOTS_PER_SANDBOX_MAX: '7.9' })).toBe(7);
  for (const bad of ['', '  ', 'abc', '0', '-3', 'NaN', 'Infinity', '0.5']) {
    expect(snapshotsPerSandboxMax({ PT_SNAPSHOTS_PER_SANDBOX_MAX: bad }), bad).toBe(32);
    expect(snapshotsPerOrgMax({ PT_SNAPSHOTS_PER_ORG_MAX: bad }), bad).toBe(256);
  }
});

test('the knobs are read per call, not at module load', () => {
  const was = process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX;
  try {
    process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX = '3';
    expect(snapshotsPerSandboxMax()).toBe(3);
    expect(snapshotLimitRefusal({ sandbox: 3, org: 3 })?.limit).toBe(3);
  } finally {
    if (was === undefined) delete process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX; else process.env.PT_SNAPSHOTS_PER_SANDBOX_MAX = was;
  }
});

test('refusal body: under both caps is null; at a cap is 409-ready with limit, used and scope', () => {
  const limits = { sandbox: 32, org: 256 };
  expect(snapshotLimitRefusal({ sandbox: 31, org: 255 }, limits)).toBeNull();
  expect(snapshotLimitRefusal({ sandbox: 0, org: 0 }, limits)).toBeNull();

  const sbx = snapshotLimitRefusal({ sandbox: 32, org: 40 }, limits)!;
  expect(sbx).toMatchObject({ code: 'snapshot_limit', limit: 32, used: 32, scope: 'sandbox' });
  expect(sbx.error).toContain('delete one');

  const org = snapshotLimitRefusal({ sandbox: 3, org: 256 }, limits)!;
  expect(org).toMatchObject({ code: 'snapshot_limit', limit: 256, used: 256, scope: 'org' });

  // Over both: the sandbox is named, it is the narrower thing to fix.
  expect(snapshotLimitRefusal({ sandbox: 40, org: 300 }, limits)!.scope).toBe('sandbox');
  expect(Object.keys(sbx).sort()).toEqual(['code', 'error', 'limit', 'scope', 'used']);
});

test('SnapshotLimitError carries the body the route answers with', () => {
  const body = snapshotLimitRefusal({ sandbox: 32, org: 0 }, { sandbox: 32, org: 256 })!;
  const e = new SnapshotLimitError(body);
  expect(e.body).toBe(body);
  expect(e.message).toBe(body.error);
});

/** Flatten a drizzle sql`` to text + params (interpolations are raw values in queryChunks). */
function render(node: any): { text: string; params: any[] } {
  const parts: string[] = []; const params: any[] = [];
  const walk = (n: any): void => {
    if (n == null) return;
    if (n instanceof SQL) { n.queryChunks.forEach(walk); return; }
    if (n instanceof Param) { params.push(n.value); parts.push(`$${params.length}`); return; }
    if (typeof n === 'object' && Array.isArray(n.value)) { parts.push(n.value.join('')); return; }
    params.push(n); parts.push(`$${params.length}`);
  };
  walk(node);
  return { text: parts.join('').replace(/\s+/g, ' '), params };
}

test('countUserSnapshots: one statement, user snapshots + queued user captures, live sandboxes only for the org', async () => {
  let seen: { text: string; params: any[] } | null = null;
  const tx = { execute: async (q: any) => { seen = render(q); return [{ sandbox_used: '4', org_used: '9' }]; } };
  expect(await countUserSnapshots(tx, 'sbx_1', 'org_1')).toEqual({ sandbox: 4, org: 9 });
  const { text, params } = seen!;
  expect(params).toEqual(['sbx_1', 'sbx_1', 'org_1']);
  // Deleted snapshots are deleted rows (DELETE /:id/snapshots/:snapId); only user ones count.
  expect(text).toContain("FROM snapshots WHERE sandbox_id = $1 AND kind = 'user'");
  // A capture still on the host has no row yet: counted from its command.
  expect(text).toContain("op = 'sandbox.snapshot'");
  expect(text).toContain("status IN ('pending', 'in_progress')");
  expect(text).toContain("payload->>'snapshotKind' = 'user'");
  // A deleted sandbox's snapshots went with it.
  expect(text).toContain('sb.deleted_at IS NULL');
  expect(text).toContain("s.kind = 'user'");
});

test('countUserSnapshots: an empty answer counts as zero', async () => {
  expect(await countUserSnapshots({ execute: async () => [] }, 's', 'o')).toEqual({ sandbox: 0, org: 0 });
});

// ── the all-kinds cap a fork checks ──

test('all-kinds defaults are 64 per sandbox and 2048 per org; the env overrides them', () => {
  expect(ALL_SNAPSHOTS_PER_SANDBOX_DEFAULT).toBe(64);
  expect(ALL_SNAPSHOTS_PER_ORG_DEFAULT).toBe(2048);
  expect(allSnapshotsPerSandboxMax({})).toBe(64);
  expect(allSnapshotsPerOrgMax({})).toBe(2048);
  expect(allSnapshotsPerSandboxMax({ PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX: '10' })).toBe(10);
  expect(allSnapshotsPerOrgMax({ PT_ALL_SNAPSHOTS_PER_ORG_MAX: '9000' })).toBe(9000);
  for (const bad of ['', 'abc', '0', '-1']) {
    expect(allSnapshotsPerSandboxMax({ PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX: bad }), bad).toBe(64);
    expect(allSnapshotsPerOrgMax({ PT_ALL_SNAPSHOTS_PER_ORG_MAX: bad }), bad).toBe(2048);
  }
});

test("all-kinds cap: today's prod maxima (32 per sandbox, 736 per org) stay allowed; 64 / 2048 refuse", () => {
  const limits = { sandbox: 64, org: 2048 };
  expect(allSnapshotLimitRefusal({ sandbox: 32, org: 736 }, limits)).toBeNull();
  expect(allSnapshotLimitRefusal({ sandbox: 63, org: 2047 }, limits)).toBeNull();
  expect(allSnapshotLimitRefusal({ sandbox: 64, org: 64 }, limits)).toMatchObject({ code: 'snapshot_limit', scope: 'sandbox', limit: 64, used: 64 });
  expect(allSnapshotLimitRefusal({ sandbox: 1, org: 2048 }, limits)).toMatchObject({ code: 'snapshot_limit', scope: 'org', limit: 2048, used: 2048 });
});

test('countAllSnapshots: one statement, every kind, every queued capture, live sandboxes only for the org', async () => {
  let seen: { text: string; params: any[] } | null = null;
  const tx = { execute: async (q: any) => { seen = render(q); return [{ sandbox_used: '21', org_used: '700' }]; } };
  expect(await countAllSnapshots(tx, 'sbx_1', 'org_1')).toEqual({ sandbox: 21, org: 700 });
  const { text, params } = seen!;
  expect(params).toEqual(['sbx_1', 'sbx_1', 'org_1']);
  expect(text).toContain('FROM snapshots WHERE sandbox_id = $1)');
  expect(text).toContain("op = 'sandbox.snapshot'");
  expect(text).toContain("status IN ('pending', 'in_progress')");
  expect(text).toContain('sb.deleted_at IS NULL');
  // No kind filter anywhere: a fork's NULL-kind snapshot counts.
  expect(text).not.toContain('kind');
  expect(await countAllSnapshots({ execute: async () => [] }, 's', 'o')).toEqual({ sandbox: 0, org: 0 });
});
