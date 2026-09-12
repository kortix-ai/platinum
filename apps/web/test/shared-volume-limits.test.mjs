import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { patchOrgOverride } from '../app/admin/org-override-client.ts';
import { resolvedTierBoolean, resolvedTierNumber } from '../app/admin/volume-tier-defaults.ts';

const source = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');

test('Admin Shared Volumes renders every effective limit and master switch', () => {
  for (const field of [
    'sharedVolumeMaxCount', 'sharedVolumeMaxTotalGiB', 'sharedVolumeMaxSizeGiB',
    'sharedVolumeMaxSnapshotsPerVolume', 'sharedVolumeMaxMountedPerSandbox',
    'sharedVolumeMaxRwAttachments', 'sharedVolumeCreatePerMinute',
    'sharedVolumeCreatePerHour', 'sharedVolumeSnapshotPerTenMinutes',
    'sharedVolumeSnapshotPerDay',
  ]) assert.match(source, new RegExp(field));
  for (const key of [
    'flags.shared_volume_creation_enabled', 'flags.shared_volume_rw_mounts_enabled',
    'flags.shared_volume_snapshots_enabled', 'flags.shared_volume_emergency_write_lock',
  ]) assert.match(source, new RegExp(key.replaceAll('.', '\\.')));
});

test('Admin Shared Volumes uses a field-scoped grant and override mutation path', () => {
  assert.match(source, /const invalid = validateDraft\(\)/);
  assert.match(source, /finite non-negative integer/);
  assert.match(source, /hard safety maximum/);
  assert.match(source, /maximum GiB per volume cannot exceed aggregate GiB/);
  assert.match(source, /setMsg\(\{ ok: false, text: `\$\{label\}: \$\{e\.message\}` \}\)/);
  assert.match(source, /grant shared volumes/);
  assert.match(source, /revoke shared volumes/);
  assert.match(source, /sharedVolumes: value/);
  assert.match(source, /patchOrgOverride\(apiFetch, token/);
  assert.doesNotMatch(source, /putKey\('limits\.org_overrides'/);
  assert.match(source, /reset to tier defaults/);
});

test('legacy tier rows display and edit the same inherited Shared defaults enforced by the backend', () => {
  const defaults = {
    free: { sharedVolumeMaxCount: 0, sharedVolumeMaxMountedPerSandbox: 4, sharedVolumeAllowRwMount: false },
    t2: { sharedVolumeMaxCount: 3, sharedVolumeMaxMountedPerSandbox: 4, sharedVolumeAllowRwMount: false },
  };
  const legacy = { inflight: 25, templates: 50 };
  assert.deepEqual(resolvedTierNumber('t2', legacy, defaults, 'sharedVolumeMaxCount'), { value: 3, inherited: true });
  assert.deepEqual(resolvedTierNumber('t2', { ...legacy, sharedVolumeMaxCount: 0 }, defaults, 'sharedVolumeMaxCount'), { value: 0, inherited: false });
  assert.deepEqual(resolvedTierNumber('custom', legacy, defaults, 'sharedVolumeMaxMountedPerSandbox'), { value: 4, inherited: true });
  assert.equal(resolvedTierBoolean('t2', legacy, defaults, 'sharedVolumeAllowRwMount'), false);
  assert.equal(resolvedTierBoolean('t2', { ...legacy, sharedVolumeAllowRwMount: true }, defaults, 'sharedVolumeAllowRwMount'), true);
  assert.match(source, /inherited from the built-in tier default/);
});

test('org override client sends atomic field patches and preserves unrelated state', async () => {
  const orgId = 'org/example';
  const token = '__cookie__';
  let entry = {
    tier: 'enterprise',
    volumes: 42,
    localVolumes: true,
    localVolumeMaxSizeGiB: 20,
    sharedVolumes: false,
    sharedVolumeMaxTotalGiB: 500,
    sharedVolumeAllowRwMount: false,
    futurePolicy: { keep: true },
  };
  const requests = [];
  const apiFetch = async (path, receivedToken, options) => {
    requests.push({ path, token: receivedToken, options });
    const body = JSON.parse(options.body);
    entry = { ...entry, ...body.set };
    for (const field of body.unset) delete entry[field];
    return new Response(JSON.stringify({ ok: true, org_id: orgId, entry }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const unrelated = () => ({
    tier: entry.tier,
    volumes: entry.volumes,
    localVolumes: entry.localVolumes,
    localVolumeMaxSizeGiB: entry.localVolumeMaxSizeGiB,
    futurePolicy: entry.futurePolicy,
  });

  await patchOrgOverride(apiFetch, token, orgId, { set: { sharedVolumes: true }, unset: [] });
  assert.equal(entry.sharedVolumes, true);
  assert.deepEqual(unrelated(), {
    tier: 'enterprise', volumes: 42, localVolumes: true,
    localVolumeMaxSizeGiB: 20, futurePolicy: { keep: true },
  });

  await patchOrgOverride(apiFetch, token, orgId, { set: { sharedVolumes: false }, unset: [] });
  await patchOrgOverride(apiFetch, token, orgId, { set: { sharedVolumeMaxTotalGiB: 900 }, unset: [] });
  assert.equal(entry.sharedVolumeMaxTotalGiB, 900);
  await patchOrgOverride(apiFetch, token, orgId, {
    set: { tier: 'team' },
    unset: ['volumes'],
  });
  assert.equal(entry.tier, 'team');
  assert.equal('volumes' in entry, false);
  assert.equal(entry.localVolumes, true);
  assert.deepEqual(entry.futurePolicy, { keep: true });

  await patchOrgOverride(apiFetch, token, orgId, {
    set: {},
    unset: ['sharedVolumes', 'sharedVolumeMaxTotalGiB', 'sharedVolumeAllowRwMount'],
  });
  assert.equal('sharedVolumes' in entry, false);
  assert.equal('sharedVolumeMaxTotalGiB' in entry, false);
  assert.equal('sharedVolumeAllowRwMount' in entry, false);
  assert.equal(entry.localVolumes, true);
  assert.equal(entry.localVolumeMaxSizeGiB, 20);
  assert.deepEqual(entry.futurePolicy, { keep: true });

  assert.equal(requests.length, 5);
  assert.equal(requests[0].path, '/internal/admin/org-overrides/org%2Fexample');
  assert.equal(requests[0].token, token);
  assert.equal(requests[0].options.method, 'PATCH');
  assert.deepEqual(JSON.parse(requests[0].options.body), { set: { sharedVolumes: true }, unset: [] });
});

test('org override client surfaces API errors and malformed responses', async () => {
  const errorFetch = async () => new Response(JSON.stringify({ error: 'stale admin session' }), { status: 409 });
  await assert.rejects(
    patchOrgOverride(errorFetch, '__cookie__', 'org_1', { set: { sharedVolumes: true } }),
    /stale admin session/,
  );
  const malformedFetch = async () => new Response('not json', { status: 503 });
  await assert.rejects(
    patchOrgOverride(malformedFetch, '__cookie__', 'org_1', { set: {}, unset: [] }),
    /HTTP 503/,
  );
});
