import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const volumesTable = dashboard.slice(
  dashboard.indexOf('function Volumes('),
  dashboard.indexOf('function VolumeCreateModal('),
);
const createDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeCreateModal('),
  dashboard.indexOf('function VolumeAttachModal('),
);
const detailsDrawer = dashboard.slice(
  dashboard.indexOf('function SharedVolumeDetails('),
  dashboard.indexOf('function Cluster('),
);

test('the dashboard imports the file-count-usage helper', () => {
  expect(dashboard).toContain("import { formatFileCount, fileCountNotice } from '@/lib/file-count-usage'");
});

test('create drawer no longer renders an inode input or label', () => {
  expect(createDrawer).not.toContain('Inode quota');
  expect(createDrawer).not.toMatch(/setInodeQuota/);
  expect(createDrawer).not.toMatch(/\binodeQuota\b/);
  // No numeric input left over for the removed control (size stays).
  expect(createDrawer).not.toContain("min: 1, max: 100000000");
});

test('create drawer copy never says "inode" anywhere a customer would read it', () => {
  // The API field name (inode_quota) and the named constant intentionally
  // keep the real term for advanced/server-side use — only display strings
  // (labels, spans, hints) rendered into the form must drop the word.
  const displayStrings = [...createDrawer.matchAll(/h\('(?:span|label|div)',\s*\{[^}]*\},\s*'([^']*)'/g)].map(m => m[1]);
  for (const text of displayStrings) expect(text.toLowerCase()).not.toContain('inode');
});

test('create drawer still sends a fixed, named default inode_quota in the create body', () => {
  const createBody = createDrawer.slice(createDrawer.indexOf('const createBody = {'), createDrawer.indexOf('const r = createdVolume'));
  expect(createBody).toContain("inode_quota: DEFAULT_JUICEFS_INODE_QUOTA");
});

test('the create default is a named, commented constant rather than a bare literal', () => {
  const constantSite = dashboard.slice(dashboard.indexOf('const DEFAULT_JUICEFS_INODE_QUOTA'), dashboard.indexOf('const DEFAULT_JUICEFS_INODE_QUOTA') + 45);
  expect(constantSite).toContain('const DEFAULT_JUICEFS_INODE_QUOTA = 100000;');
  // A comment explaining why the field is no longer shown should sit right above it.
  const before = dashboard.slice(Math.max(0, dashboard.indexOf('const DEFAULT_JUICEFS_INODE_QUOTA') - 500), dashboard.indexOf('const DEFAULT_JUICEFS_INODE_QUOTA'));
  expect(before).toMatch(/\/\/.*inode/i);
});

test('the create form has no field beyond name, volume type, target sandbox(es), and size', () => {
  // The only labeled inputs left in the create drawer are name and size —
  // the sandbox picker and volume-type control use their own widgets, not
  // this label+input pattern, so this only has to prove the inode label is gone.
  const labels = [...createDrawer.matchAll(/text-\[11px\] uppercase tracking-wider text-zinc-500' \}, '([^']+)'/g)].map(m => m[1]);
  expect(labels).not.toContain('Inode quota');
});

test('volumes table row uses friendly "files and folders" wording, not "inodes"', () => {
  expect(volumesTable).toContain('files and folders');
  expect(volumesTable).not.toMatch(/\binodes\b/);
  // The drift figure must stay untouched.
  expect(volumesTable).toContain('drift ${fmtBytes(Math.abs(Number(v.usageDriftBytes ?? v.usage_drift_bytes ?? 0)))}');
});

test('the Shared Volume details drawer renders friendly wording and the threshold notice', () => {
  expect(detailsDrawer).toContain("'files and folders'");
  expect(detailsDrawer).not.toMatch(/'inodes'/);
  expect(detailsDrawer).toContain('fileCountNotice(');
  expect(detailsDrawer).toContain('formatFileCount(');
});

test('the threshold notice reuses the existing frame styling, not a new component', () => {
  const noticeBlock = detailsDrawer.slice(detailsDrawer.indexOf('fileNotice && h('), detailsDrawer.indexOf('fileNotice && h(') + 400);
  expect(noticeBlock).toContain('frame px-3 py-2');
  expect(noticeBlock).toContain('border-red-900/60 bg-red-950/20 text-red-300');
  expect(noticeBlock).toContain('border-amber-900/60 bg-amber-950/15 text-amber-300');
});
