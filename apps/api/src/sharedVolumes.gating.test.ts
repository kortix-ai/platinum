import { expect, test } from 'bun:test';

const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const sandboxes = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();

test('private-beta Shared Volumes are hidden from discovery but delete remains explicit cleanup', () => {
  const list = volumes.slice(volumes.indexOf(".get('/',"), volumes.indexOf(".get('/:id/attachments'"));
  const detail = volumes.slice(volumes.indexOf(".get('/:id',"), volumes.indexOf(".patch('/:id'"));
  const remove = volumes.slice(volumes.indexOf(".delete('/:id'"));
  expect(list).toContain("row.type !== 'shared' || sharedVolumesEnabled(row.orgId");
  expect(detail).toContain("v.type === 'shared' && !sharedVolumesEnabled(v.orgId");
  expect(remove).not.toContain("sharedVolumesEnabled(v.orgId");
});

test('beta-off reattach is denied before placement and rechecked while locked', () => {
  const helpers = sandboxes.slice(sandboxes.indexOf('async function sharedReattachPlans'), sandboxes.indexOf('function volumePolicyResponse'));
  expect(helpers.match(/if \(!sharedVolumesEnabled\(orgId, false\)\)/g)).toHaveLength(2);
  expect(helpers).toContain("new VolumePolicyError('shared_volumes_disabled'");
});
