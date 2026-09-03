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

test('both dashboard drawers derive one informational mount location with no editable path control', () => {
  expect(createDrawer).toContain('const mount = deriveVolumeMountPath(name)');
  expect(createDrawer).toContain('This volume will be available at ${mount}');
  expect(createDrawer).toContain("'aria-describedby': 'new-volume-mount-location'");
  expect(attachDrawer).toContain('const mount = settledVolumeMountPath(volume.id, volume.name || volume.id, settledMounts)');
  expect(attachDrawer).toContain("'This volume will be available at '");
  expect(createDrawer).not.toMatch(/'Mount path'|'mount path'/);
  expect(attachDrawer).not.toMatch(/'Mount path'|'mount path'/);
});

test('dashboard create and later attach retain derived mount_path and root subpath payloads', () => {
  // Local create uses createBody; JuiceFS creation and existing Shared-volume
  // attachments use attachBody. Object-FUSE is no longer offered for creation.
  expect(createDrawer).toContain("...(type === 'local' ? { mount_path: mount } : {})");
  expect(createDrawer).toContain("const attachBody = { sandbox_id: t.id, mount_path: mount, subpath: '', mode: t.mode }");
  expect(attachDrawer).toContain("const body = { sandbox_id: target, mount_path: mount, ...(shared ? { subpath: '', mode } : {}) }");

  // The dashboard no longer keeps or renders a subpath control.
  expect(createDrawer).not.toMatch(/setSubpath|\[subpath,|>Subpath<|'Subpath'|'subpath'/);
  expect(attachDrawer).not.toMatch(/setSubpath|\[subpath,|>subpath<|'subpath'/);
});

test('size, inode quota, sandbox selection, modes, partial retry, and durable identity remain wired', () => {
  expect(createDrawer).toContain('size_gb: Number(size)');
  expect(createDrawer).toContain("inode_quota: Number(inodeQuota)");
  expect(createDrawer).toContain('sandbox_id: t.id');
  expect(createDrawer).toContain('mode: t.mode');
  expect(createDrawer).toContain('setCreatedVolume(r)');
  expect(createDrawer).toContain('juicefsRequestOpts(juicefsScope, attachIntent');
  expect(createDrawer).toContain('volume-attach:${r.id}:${t.id}:${mount}::${t.mode}');
  expect(attachDrawer).toContain('volume-attach:${volume.id}:${target}:${mount}:');
  expect(attachDrawer).toContain('juicefsRequestOpts(juicefsScope, intent');
});

test('slug collisions stay sandbox-local and are explained before submission', () => {
  expect(createDrawer).toContain('volumeMountPathsCollide(entry.path, mount)');
  expect(createDrawer).toContain('Choose another sandbox or detach the existing volume first.');
  expect(attachDrawer).toContain('volumeMountPathsCollide(entry.path, mount)');
  expect(attachDrawer).toContain('Detach it first or choose another sandbox.');
  expect(attachDrawer).toContain('disabled: busy || mountsLoading || mountsLoadFailed || !!mountConflict');
  expect(attachDrawer).toContain("if (e?.status === 409) toast.error(apiErrorSummary(e?.body)");
});
