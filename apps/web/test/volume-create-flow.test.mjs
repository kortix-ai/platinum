import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const spawnModal = readFileSync(new URL('../components/spawn-sandbox-modal.tsx', import.meta.url), 'utf8');
const createDrawer = dashboard.slice(
  dashboard.indexOf('function VolumeCreateModal('),
  dashboard.indexOf('function VolumeAttachModal('),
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
  expect(labels.filter((l) => l !== 'Name' && !l.startsWith('Requested capacity') && !l.startsWith('Attach to'))).toEqual([]);
});

test('the storage-type choice is gone from the creation flow', () => {
  // The picker asked a customer to rank properties of our fleet, permanently
  // — the choice is not reversible after create.
  expect(dashboard).not.toContain('VOLUME_TYPES');
  expect(dashboard).not.toContain("'aria-label': 'Volume type'");
  expect(createDrawer).not.toContain('setDriver');
  expect(createDrawer).not.toContain('Local Volume');
  expect(createDrawer).not.toContain('Shared Volume');
  // One illustration remains, as an illustration: it states what the volume
  // will do and has no click handler.
  expect(createDrawer).toContain('h(VolumeTopologyIcon, { shared: multiSandbox })');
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

test('choosing target sandboxes up front still creates and attaches in one flow', () => {
  expect(createDrawer).toContain('Attach to sandboxes');
  expect(createDrawer).toContain('const createBody = {');
  expect(createDrawer).toContain('Create + attach (${targets.length})');
  expect(createDrawer).toContain('Volume created and attached');
});

test('the table carries no kind or placement column', () => {
  // There is only one kind now, so a column that prints it on every row is
  // noise. Placement still matters, but it belongs in the detail view next to
  // the attachments it constrains, not as a column repeated down the table.
  expect(volumesTable).not.toContain("h('th', null, 'kind')");
  expect(volumesTable).not.toContain("h('th', null, 'placement')");
  expect(volumesTable).not.toContain('const kind = volumeKindBadge(v);');
  expect(volumesTable).not.toContain('const placement = volumePlacement(v);');
  // The helpers survive — the detail drawer and the per-sandbox panel still
  // explain a pinned volume in plain language.
  expect(dashboard).toContain("volumeKindBadge, volumePlacement } from '@/lib/storage-vocabulary'");
  expect(dashboard).toContain('volumePlacement(volume)');
  // The old two-word label is still never read directly by the dashboard.
  expect(dashboard).not.toContain('volumeKindLabel');
  // And the backing storage is still never printed anywhere in the table.
  expect(volumesTable).not.toContain('object storage · S3');
  expect(volumesTable).not.toContain('distributed · compatible hosts');
});

test('capacity and usage are labelled with their unit', () => {
  // The header carries an alignment class now, so assert the label rather than
  // the exact call shape — the unit is what this test is about.
  expect(volumesTable).toContain("'usage / capacity (GiB)'");
  expect(volumesTable).toContain('GiB`');
});

test('the detail view is reachable for every volume, and keeps the history controls', () => {
  expect(volumesTable).toContain("h('button', { onClick: () => setDetailsFor(v), className: 'btn-ghost text-[11px] mr-1' }, 'details')");
  expect(volumesTable).not.toContain("v.type === 'shared' && h('button', { onClick: () => setDetailsFor(v)");
  const details = dashboard.slice(dashboard.indexOf('function SharedVolumeDetails('), dashboard.indexOf('function Cluster('));
  expect(details).toContain('checkpoints');
  expect(details).toContain('h(VolumeFilesPanel, { api, volume })');
});

test('the file browser feature-detects and needs no running sandbox', () => {
  const panel = dashboard.slice(dashboard.indexOf('function VolumeFilesPanel('), dashboard.indexOf('function SharedVolumeDetails('));
  expect(panel).toContain('/files?path=');
  expect(panel).toContain('if ([404, 409, 501].includes(e?.status)) { setSupported(false); return; }');
  expect(panel).toContain('if (supported === false) return null;');
  expect(panel).toContain('Readable without a running sandbox.');
  expect(panel).toContain('userFacingStorageError(');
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
