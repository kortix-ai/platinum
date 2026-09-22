import { expect, test } from 'bun:test';

const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const sandboxes = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();

test('gated Shared Volumes are hidden from discovery but delete remains explicit cleanup', () => {
  const list = volumes.slice(volumes.indexOf(".get('/',"), volumes.indexOf(".get('/:id/attachments'"));
  const detail = volumes.slice(volumes.indexOf(".get('/:id',"), volumes.indexOf(".patch('/:id'"));
  const remove = volumes.slice(volumes.indexOf(".delete('/:id'"));
  // Driver-aware discovery keeps the original object-FUSE gate while making
  // the default-off JuiceFS gate independently enforceable.
  expect(list).toContain('volumeReadableForOrg(row, auth.role === \'admin\')');
  expect(detail).toContain('volumeReadableForOrg(v, auth.role === \'admin\')');
  expect(remove).not.toContain("sharedVolumesEnabled(v.orgId");
});

test('gated-off reattach is denied before placement and rechecked while locked', () => {
  const start = sandboxes.indexOf('async function sharedReattachPlans');
  const lockedStart = sandboxes.indexOf('async function lockedSharedReattachPlans', start);
  const end = sandboxes.indexOf('async function assertReattachMountLimits', lockedStart);
  const paths = [sandboxes.slice(start, lockedStart), sandboxes.slice(lockedStart, end)];
  for (const path of paths) expect(path).toContain('assertReattachableManifest(orgId, manifest);');
  const gate = sandboxes.slice(sandboxes.indexOf('function assertReattachableManifest'), start);
  expect(gate).toContain('if (!volumesEntitlement(orgId).enabled)');
  expect(gate).toContain("new VolumePolicyError('volumes_disabled'");
  // Only JuiceFS volumes can be reattached at all.
  expect(gate).toContain("new VolumePolicyError(\n      'volume_driver_removed'");
});
