import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const createDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeCreateModal('),
  dashboard.indexOf('function VolumeMountModal('),
);
const mountDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeMountModal('),
  dashboard.indexOf('function JuicefsGitWorkspacePanel('),
);

test('the dashboard never imports the removed name-slug deriver', () => {
  expect(dashboard).not.toContain('deriveVolumeMountPath');
  expect(dashboard).toContain("import { volumeMountPath, mountRootBlockedBy } from '@/lib/volume-mount-path'");
});

test('create drawer never renders the literal string "null" for the unknown path', () => {
  expect(createDrawer).toContain("id: 'new-volume-mount-location'");
  expect(createDrawer).toContain('Storage location is assigned automatically.');
  const hint = createDrawer.slice(createDrawer.indexOf("id: 'new-volume-mount-location'"), createDrawer.indexOf("id: 'new-volume-mount-location'") + 200);
  expect(hint).not.toContain('${');
  expect(hint).not.toContain('/mnt/null');
});

test('create drawer computes the real path from the create answer, inside submit, not from state', () => {
  expect(createDrawer).toContain('const mount = volumeMountPath(volume.id);');
  expect(createDrawer).not.toMatch(/const mount = volumeMountPath\(name\)/);
  expect(createDrawer).toContain("const mountBody = { sandbox_id: t.id, mount_path: mount, read_only: t.mode === 'ro' };");
});

test('create drawer pre-create conflict check uses only the mount-root guard, read from each sandbox manifest', () => {
  expect(createDrawer).toContain('mountRootBlockedBy(occupiedMounts.get(target.id))');
  expect(createDrawer).toContain('loadSandboxMounts(api, ids)');
  expect(createDrawer).not.toContain('volumeMountPathsCollide(entry.path, mount)');
});

test('mount drawer uses automatic allocation and sends the new mount body', () => {
  expect(mountDrawer).toContain('const mountPlan = automaticMountPlan({');
  expect(mountDrawer).toContain('mountVolumeAutomatically({');
  expect(mountDrawer).toContain("{ sandbox_id: target, mount_path: mountPath, read_only: mode === 'ro' }");
  expect(mountDrawer).toContain("mountPlan.kind !== 'available'");
});

test('neither drawer keeps an editable mount-path or sub-path control', () => {
  expect(createDrawer).not.toMatch(/'Mount path'|'mount path'/);
  expect(mountDrawer).not.toMatch(/'Mount path'|'mount path'/);
  expect(createDrawer).not.toMatch(/setSubpath|setSubPath|'sub path'/);
  expect(mountDrawer).not.toMatch(/setSubpath|setSubPath|'sub path'/);
});

test('both drawers fail closed when mount hydration fails, with a Retry that re-runs the lookup', () => {
  for (const drawer of [createDrawer, mountDrawer]) {
    expect(drawer).toContain('mountsLoadFailed');
    expect(drawer).toMatch(/onClick: \(\) => setMountsLoadRevision\(n => n \+ 1\)/);
    expect(drawer).toMatch(/Couldn.t verify existing mounts\. Retry before mounting\./);
  }
  // The submit handler itself refuses too: a click can beat hydration.
  expect(createDrawer).toContain('if (mountsUnverified)');
  expect(mountDrawer).toContain('if (mountsLoadFailed)');
  // Retry has to do something: the hydrating effect depends on the counter.
  expect(createDrawer).toMatch(/\}, \[targetKey, api, mountsLoadRevision\]\);/);
  expect(mountDrawer).toMatch(/\}, \[api, volume, target, mountsLoadRevision\]\);/);
});
