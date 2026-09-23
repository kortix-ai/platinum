import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const spawnModal = readFileSync(new URL('../components/spawn-sandbox-modal.tsx', import.meta.url), 'utf8');
const createDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeCreateModal('),
  dashboard.indexOf('function VolumeMountModal('),
);
const volumesTable = dashboard.slice(
  dashboard.indexOf('function Volumes('),
  dashboard.indexOf('function VolumeCreateModal('),
);
// Everything a customer can reach on the volumes surface: the table, both
// drawers, the detail view and the file browser.
const customerVolumeSurface = dashboard.slice(
  dashboard.indexOf('function Volumes('),
  dashboard.indexOf('function Cluster('),
);

test('the create form asks for a name and a capacity, and nothing else', () => {
  const labels = [...createDrawer.matchAll(/text-\[11px\] uppercase tracking-wider text-zinc-500' \}, '([^']+)'/g)].map((m) => m[1]);
  expect(labels).toContain('Name');
  expect(labels).toContain('Requested capacity (GiB)');
  // The sandbox picker is a widget, not a labelled input, and carries the only
  // other label in the drawer.
  expect(labels.filter((l) => l !== 'Name' && !l.startsWith('Requested capacity') && !l.startsWith('Mount in sandboxes'))).toEqual([]);
});

test('the storage-type choice is gone from the creation flow', () => {
  // The picker asked a customer to rank properties of our fleet, permanently
  // — the choice is not reversible after create.
  expect(dashboard).not.toContain('VOLUME_TYPES');
  expect(dashboard).not.toContain("'aria-label': 'Volume type'");
  expect(createDrawer).not.toContain('setDriver');
  expect(createDrawer).not.toContain('driver');
  expect(createDrawer).not.toContain('Local Volume');
  expect(createDrawer).not.toContain('Shared Volume');
  expect(createDrawer).not.toContain('VolumeTopologyIcon');
  expect(createDrawer).not.toContain('vol-card');
  expect(createDrawer).not.toContain('One sandbox at a time, on the same host.');
});

test('no advanced or branching control appears in the basic creation flow', () => {
  // Checked against what the drawer RENDERS, not its source: history,
  // checkpoints and branching belong to a volume that already exists.
  const rendered = [...createDrawer.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1]);
  const advanced = /checkpoint|snapshot|branch|restore|\bfork\b|inode/i;
  expect(rendered.filter((text) => advanced.test(text))).toEqual([]);
});

test('the capacity ceiling is read from the server, with a documented fallback', () => {
  expect(dashboard).toContain("from '@/lib/volume-capacity'");
  expect(createDrawer).toContain('loadVolumeCapacityLimits(api)');
  expect(createDrawer).toContain('setCapacityLimits(limits)');
  // The field is seeded from the server's default and only while untouched.
  expect(createDrawer).toContain("setSize((current) => (current === '' ? String(limits.defaultGib) : current))");
  // No compiled-in ceiling: the input's max comes from the loaded policy.
  expect(createDrawer).toContain('max: (capacityLimits ?? FALLBACK_VOLUME_CAPACITY).maxGib');
  expect(createDrawer).not.toContain('min: 1, max: 500');
});

test('the client mirrors the limit before the request and the server still decides', () => {
  expect(createDrawer).toContain('const capacityCheck = validateVolumeCapacity(size, capacityLimits)');
  // Blocks the button …
  expect(createDrawer).toContain('capacityCheck.ok &&');
  // … and re-checks inside submit, where a click that beat the fetch lands.
  expect(createDrawer).toContain('if (!capacityCheck.ok) { toast.error(capacityCheck.message); return; }');
  // The message is rendered inline, not only as a toast.
  expect(createDrawer).toContain("id: 'new-volume-capacity-hint'");
  expect(createDrawer).toContain('capacityError || volumeCapacityHint(capacityLimits)');
});

test('the create body is exactly the volumes API shape, and a retry never creates twice', () => {
  expect(createDrawer).toContain("const createBody = { name: name.trim(), size_gib: Number(size) };");
  expect(createDrawer).toContain("api.post('/v1/volumes', createBody, { quiet: true })");
  // 202 creating: the drawer waits on the volume before mounting it.
  expect(createDrawer).toContain('volume = await waitForVolumeReady(api, volume);');
  expect(createDrawer).toContain('let volume = createdVolume;');
  expect(createDrawer).toContain("e?.body?.code === 'already_exists'");
});

test('choosing target sandboxes up front still creates and mounts in one flow', () => {
  expect(createDrawer).toContain('Mount in sandboxes (optional)');
  expect(createDrawer).toContain('Create + mount (${targets.length})');
  expect(createDrawer).toContain('Volume created and mounted in');
  expect(createDrawer).toContain('`/v1/volumes/${encodeURIComponent(volume.id)}/mounts`');
});

test('the table reads VolumeInfo and carries no kind or placement column', () => {
  expect(volumesTable).toContain('list.value?.volumes');
  expect(volumesTable).toContain("v.used_bytes == null ? '—' : fmtBytes(v.used_bytes)");
  expect(volumesTable).not.toContain("h('th', null, 'kind')");
  expect(volumesTable).not.toContain("h('th', null, 'placement')");
  expect(volumesTable).not.toContain('volumeKindBadge(');
  expect(volumesTable).not.toContain('volumePlacement(');
  expect(volumesTable).not.toContain('object storage · S3');
});

test('rename and resize go through PATCH; delete explains a mounted volume', () => {
  expect(volumesTable).toContain("{ name: String(value).trim() }");
  expect(volumesTable).toContain('{ size_gib: sizeGib }');
  expect(volumesTable).toContain("e?.body?.code === 'in_use'");
  expect(volumesTable).toContain('Unmount it from every sandbox first.');
});

test('capacity and usage are labelled with their unit', () => {
  // The header carries an alignment class now, so assert the label rather than
  // the exact call shape — the unit is what this test is about.
  expect(volumesTable).toContain("'usage / capacity (GiB)'");
  expect(volumesTable).toContain('GiB`');
});

test('the detail view is reachable for every volume, and keeps mounts, snapshots and files', () => {
  expect(volumesTable).toContain("h('button', { onClick: () => setDetailsFor(v), className: 'btn-ghost text-[11px] mr-1' }, 'details')");
  const details = dashboard.slice(dashboard.indexOf('function VolumeDetails('), dashboard.indexOf('function Cluster('));
  expect(details).toContain('`${base}/mounts`');
  expect(details).toContain('`${base}/snapshots`');
  // A snapshot restores into a new volume through the create route.
  expect(details).toContain("api.post('/v1/volumes', { name: String(name).trim(), from_snapshot: snapshot.id }");
  expect(details).toContain('h(VolumeFilesPanel, { api, volume })');
});

test('the file browser feature-detects, reads content and deletes by query', () => {
  const panel = dashboard.slice(dashboard.indexOf('function VolumeFilesPanel('), dashboard.indexOf('function VolumeDetails('));
  expect(panel).toContain('`${base}?path=${encodeURIComponent(cwd)}`');
  expect(panel).toContain('`${base}/content?path=${encodeURIComponent(entry.path)}`');
  expect(panel).toContain("`${base}?path=${encodeURIComponent(entry.path)}${folder ? '&recursive=true' : ''}`");
  expect(panel).toContain('if (supported === false) return null;');
  expect(panel).toContain('Readable without a running sandbox.');
});

test('empty, loading and error states survive the rewrite', () => {
  expect(volumesTable).toContain('No volumes yet.');
  expect(volumesTable).toContain('SkelRows(');
  expect(volumesTable).toContain('userFacingStorageError(');
  // No text-character art in an empty state — the illustration is an SVG.
  expect(volumesTable).toContain('EaArt.db()');
});

test('no rollout-status label reaches the customer frontend', () => {
  expect(`${dashboard}\n${spawnModal}`).not.toMatch(/private[ -]beta/i);
  expect(dashboard).not.toContain('Portable Volume');
});

test('no customer-facing string on the volumes surface names an engine or a driver', () => {
  // A superset scan: every quoted literal in the volumes surface that contains
  // whitespace, comments stripped. Machine-readable tokens ('juicefs',
  // 'object_fuse') have no whitespace and are intentionally not caught — they
  // are the wire contract, not copy.
  const code = customerVolumeSurface.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const quoted = [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1]);
  const templates = [...code.matchAll(/`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, ' '));
  const banned = /juicefs|\blix\b|\bnfs\b|object_fuse|virtiofs|driver/i;
  const prose = [...quoted, ...templates].filter((text) => /\s/.test(text) && text.length > 12 && !text.includes('/v1/'));
  expect(prose.length).toBeGreaterThan(100);
  const leaks = prose.filter((text) => banned.test(text));
  expect(leaks).toEqual([]);
});
