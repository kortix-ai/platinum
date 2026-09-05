import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const createDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeCreateModal('),
  dashboard.indexOf('function VolumeAttachModal('),
);
const attachDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeAttachModal('),
  dashboard.indexOf('function JuicefsGitWorkspacePanel('),
);

test('the dashboard never imports the removed name-slug deriver', () => {
  expect(dashboard).not.toContain('deriveVolumeMountPath');
  expect(dashboard).toContain("import { volumeMountPath, volumeMountPathsCollide, mountRootBlockedBy } from '@/lib/volume-mount-path'");
});

test('create drawer sends mount_path_policy for every driver and never sends mount_path', () => {
  const createBody = createDrawer.slice(createDrawer.indexOf('const createBody = {'), createDrawer.indexOf('const r = createdVolume'));
  expect(createBody).toContain("mount_path_policy: 'volume_id'");
  expect(createBody).not.toContain('mount_path:');
  // The create body has no per-driver branch that adds mount_path back in —
  // policy is unconditional, so this must not appear at all in the body.
  expect(createDrawer).not.toContain("...(type === 'local' ? { mount_path: mount } : {})");
});

test('create drawer never renders the literal string "null" for the unknown path', () => {
  expect(createDrawer).toContain("'aria-describedby': 'new-volume-mount-location'");
  expect(createDrawer).toContain("id: 'new-volume-mount-location'");
  expect(createDrawer).toContain('Assigned at create: /mnt/<volume id>');
  expect(createDrawer).not.toMatch(/available at \$\{mount\}/);
  // The hint renders a fixed string, not an interpolation — there is nothing
  // in scope yet to interpolate into "/mnt/null" or similar.
  const hint = createDrawer.slice(createDrawer.indexOf("id: 'new-volume-mount-location'"), createDrawer.indexOf("id: 'new-volume-mount-location'") + 160);
  expect(hint).not.toContain('${');
  expect(hint).not.toContain('null');
});

test('create drawer computes the real path from the create response id, inside submit, not from state', () => {
  // The `mount` used for attach bodies/toasts/intents is declared with the
  // create response in hand — never as a top-of-component const derived from
  // React state, which would still read null on the very first render.
  expect(createDrawer).toContain('const mount = volumeMountPath(r.id);');
  expect(createDrawer).not.toMatch(/const mount = volumeMountPath\(name\)/);
  expect(createDrawer).toContain("const attachBody = { sandbox_id: t.id, mount_path: mount, subpath: '', mode: t.mode }");
  expect(createDrawer).toContain('volume-attach:${r.id}:${t.id}:${mount}::${t.mode}');
  expect(createDrawer).toContain('Local Volume created · attached at ${mount}');
});

test('create drawer pre-create conflict check uses only the mount-root guard, never an exact-path check', () => {
  expect(createDrawer).toContain('mountRootBlockedBy(occupiedMounts.get(target.id))');
  expect(createDrawer).not.toContain('volumeMountPathsCollide(entry.path, mount)');
  expect(createDrawer).toContain('Choose another sandbox or detach the existing volume first.');
});

test('attach drawer resolves the settled path via the real settledMountPath helper', () => {
  expect(dashboard).toContain("import { loadOccupiedVolumeMounts, settledMountPath } from '@/lib/volume-mount-lookup'");
  expect(attachDrawer).toContain('const mount = settledMountPath({');
  expect(attachDrawer).toContain('volumeId: volume.id, shared,');
  expect(attachDrawer).toContain('localMountPath: volume.mountPath ?? volume.mount_path,');
  expect(attachDrawer).toContain('byVolume: mountsByVolume,');
  // Once the id is known, the full exact/parent/child collision check applies.
  expect(attachDrawer).toContain('volumeMountPathsCollide(entry.path, mount)');
  expect(attachDrawer).toContain('Detach it first or choose another sandbox.');
  expect(attachDrawer).toContain('disabled: busy || mountsLoading || mountsLoadFailed || !!mountConflict');
  expect(attachDrawer).toContain("if (e?.status === 409) toast.error(apiErrorSummary(e?.body)");
});

test('attach drawer still sends an explicit mount_path on the attach call', () => {
  expect(attachDrawer).toContain('const body = { sandbox_id: target, mount_path: mount, ...(shared ? { subpath: \'\', mode } : {}) }');
});

test('neither drawer keeps an editable mount-path or subpath control', () => {
  expect(createDrawer).not.toMatch(/'Mount path'|'mount path'/);
  expect(attachDrawer).not.toMatch(/'Mount path'|'mount path'/);
  expect(createDrawer).not.toMatch(/setSubpath|\[subpath,|>Subpath<|'Subpath'|'subpath'/);
  expect(attachDrawer).not.toMatch(/setSubpath|\[subpath,|>subpath<|'subpath'/);
});

test('size, default inode quota, sandbox selection, modes, partial retry, and durable identity remain wired', () => {
  expect(createDrawer).toContain('size_gb: Number(size)');
  // The inode quota is no longer an editable field — it is a fixed default
  // sent for every JuiceFS create, so advanced/server-side behaviour is
  // unchanged even though the customer-facing control is gone.
  expect(createDrawer).toContain('inode_quota: DEFAULT_JUICEFS_INODE_QUOTA');
  expect(createDrawer).toContain('sandbox_id: t.id');
  expect(createDrawer).toContain('mode: t.mode');
  expect(createDrawer).toContain('setCreatedVolume(r)');
  expect(createDrawer).toContain('juicefsRequestOpts(juicefsScope, attachIntent');
  expect(attachDrawer).toContain('volume-attach:${volume.id}:${target}:${mount}:');
  expect(attachDrawer).toContain('juicefsRequestOpts(juicefsScope, intent');
});

test('both drawers fail closed when attachment hydration fails, with a Retry that re-runs the lookup', () => {
  for (const drawer of [createDrawer, attachDrawer]) {
    expect(drawer).toContain('mountsLoadFailed');
    expect(drawer).toContain('setMountsLoadRevision');
    expect(drawer).toMatch(/onClick: \(\) => setMountsLoadRevision\(n => n \+ 1\)/);
    expect(drawer).toContain('retry');
    expect(drawer).toMatch(/Couldn.t verify existing mounts\. Retry before attaching\./);
  }
  // The submit handler itself refuses too — a click can beat hydration.
  expect(createDrawer).toContain('if (mountsUnverified)');
  expect(createDrawer).toContain('existing volume mounts could not be verified — retry before attaching');
  expect(attachDrawer).toContain('if (mountsLoadFailed)');
  expect(attachDrawer).toContain('existing volume mounts could not be verified — retry before attaching');
  // Retry has to do something: the effect that hydrates mounts must depend
  // on the revision counter the retry button bumps, in both drawers, or the
  // button would be a no-op decoration.
  expect(createDrawer).toMatch(/\}, \[volumes, api, mountsLoadRevision\]\);/);
  expect(attachDrawer).toMatch(/\}, \[api, volumes, mountsLoadRevision\]\);/);
});

test('both drawers hydrate mounts through the shared, real (not reimplemented) helper', () => {
  // The dashboard no longer defines its own copy of this lookup — both
  // drawers call the same imported, independently-tested implementation.
  expect(dashboard).not.toContain('async function loadOccupiedVolumeMounts(');
  expect(createDrawer).toContain('loadOccupiedVolumeMounts(api, volumes)');
  expect(attachDrawer).toContain('loadOccupiedVolumeMounts(api, volumes)');
});
