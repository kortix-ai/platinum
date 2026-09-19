import test from 'node:test';
import assert from 'node:assert/strict';
import {
  userFacingStorageError, volumeKindLabel, volumeKindBadge, volumeKindCode, volumePlacement,
} from '../lib/storage-vocabulary';

test('the badge names the two product kinds, never the engine behind a shared volume', () => {
  // Both shared engines have to read the same, which is the point of the change.
  assert.equal(volumeKindLabel({ type: 'shared', driver: 'juicefs' }), 'shared');
  assert.equal(volumeKindLabel({ type: 'shared', driver: 'object_fuse' }), 'shared');
  assert.equal(volumeKindLabel({ type: 'local', driver: 'local' }), 'local');
});

test('a row whose type is missing or unknown reads local, never shared', () => {
  // Fail towards local: labelling a local row "shared" would advertise
  // detach-many and checkpoints that its backing storage cannot perform.
  assert.equal(volumeKindLabel({}), 'local');
  assert.equal(volumeKindLabel(null), 'local');
  assert.equal(volumeKindLabel(undefined), 'local');
  assert.equal(volumeKindLabel({ type: 'Shared' }), 'local');
  assert.equal(volumeKindLabel({ driver: 'juicefs' }), 'local');
});

test('the delete failure seen in the volumes table becomes an actionable sentence', () => {
  const copy = userFacingStorageError('juicefs_host_command_failed');
  assert.match(copy, /host could not complete/i);
  assert.doesNotMatch(copy, /juicefs/i);
});

test('an engine code with no mapping collapses to one generic line rather than leaking', () => {
  // The default has to be safe: a code added to the API later must not reach a
  // user just because nobody remembered to map it here.
  const copy = userFacingStorageError('juicefs_some_code_added_next_quarter');
  assert.doesNotMatch(copy, /juicefs/i);
  assert.doesNotMatch(copy, /some_code/);
  assert.match(copy, /shared storage/i);
});

test('every mapped code is free of the engine name', () => {
  const codes = [
    'juicefs_volume_not_empty', 'juicefs_write_locked', 'juicefs_emergency_write_lock',
    'juicefs_filesystem_recovery_active', 'juicefs_volume_not_found', 'juicefs_snapshot_not_ready',
    'juicefs_configuration_unavailable', 'juicefs_resize_in_progress',
  ];
  for (const code of codes) {
    const copy = userFacingStorageError(code);
    assert.doesNotMatch(copy, /juicefs/i, `${code} leaked the engine name`);
    assert.notEqual(copy, code);
  }
});

test('a delete parked for manual recovery reads as something a human is on, not as silence', () => {
  // The rig showed `{"state":"deleting","deletion_error":null}` for ever, which
  // renders as a spinner and says "nothing is wrong" about a volume that needs
  // an operator. The code now carried on deletion_error has to become a
  // sentence that says both halves: your data is safe, and we know.
  const copy = userFacingStorageError('volume_delete_awaiting_recovery');
  assert.match(copy, /attention/i);
  assert.match(copy, /preserved/i);
  assert.doesNotMatch(copy, /juicefs/i);
  assert.notEqual(copy, 'volume_delete_awaiting_recovery');

  const abandoned = userFacingStorageError('volume_delete_abandoned');
  assert.match(abandoned, /returned the volume to service/i);
  assert.doesNotMatch(abandoned, /juicefs/i);
});

test('the volume cap distinguishes "delete one" from "some are held for us"', () => {
  // Same ceiling, different advice: at a cap held by parked deletes, deleting
  // another volume is the obvious move and the one that cannot help.
  const plain = userFacingStorageError('juicefs_volume_max_count');
  assert.match(plain, /delete a volume/i);
  assert.doesNotMatch(plain, /juicefs/i);

  const held = userFacingStorageError('juicefs_volume_max_count_manual_recovery');
  assert.match(held, /held by a delete/i);
  assert.doesNotMatch(held, /juicefs/i);
  assert.notEqual(held, plain);
});

test('server prose naming the engine is rewritten in place, keeping the sentence', () => {
  assert.equal(
    userFacingStorageError('the JuiceFS mount is busy'),
    'the shared storage mount is busy',
  );
  // Opening the sentence, the substitution has to be re-capitalised.
  assert.equal(
    userFacingStorageError('JuiceFS is unavailable'),
    'Shared storage is unavailable',
  );
});

test('repeated calls agree — the engine-word check must not carry regex state', () => {
  // A single shared /g regex advances lastIndex between .test() calls, so the
  // second identical call would answer false and pass the name straight through.
  assert.equal(userFacingStorageError('JuiceFS is unavailable'), 'Shared storage is unavailable');
  assert.equal(userFacingStorageError('JuiceFS is unavailable'), 'Shared storage is unavailable');
  assert.equal(userFacingStorageError('the JuiceFS mount is busy'), 'the shared storage mount is busy');
  assert.equal(userFacingStorageError('the JuiceFS mount is busy'), 'the shared storage mount is busy');
});

test('messages that never mention storage pass through untouched', () => {
  assert.equal(userFacingStorageError('name: lowercase + . _ - only'), 'name: lowercase + . _ - only');
  assert.equal(userFacingStorageError('HTTP 500'), 'HTTP 500');
  assert.equal(userFacingStorageError(''), '');
  assert.equal(userFacingStorageError(null), '');
  assert.equal(userFacingStorageError(undefined), '');
});

// ── one product, one word ──────────────────────────────────────────────────

test('a legacy row is badged legacy, and the badge never names what is under it', () => {
  for (const kind of ['local-legacy', 'shared-object-legacy']) {
    const badge = volumeKindBadge({ kind, driver: 'juicefs', type: 'shared' });
    assert.equal(badge.label, 'legacy');
    assert.equal(badge.legacy, true);
    assert.match(badge.detail, /before volumes were unified/i);
  }
  const unified = volumeKindBadge({ kind: 'volume', driver: 'juicefs' });
  assert.equal(unified.label, 'volume');
  assert.equal(unified.legacy, false);
});

test('a row with no kind falls back to the words the table has always shown', () => {
  // The API adds `kind` in its own deploy. Until it lands — and for anything
  // cached from before it — every row would otherwise read "legacy", which
  // would mark the entire list as historical a deploy too early.
  assert.equal(volumeKindCode({ type: 'shared' }), null);
  assert.equal(volumeKindBadge({ type: 'shared', driver: 'juicefs' }).label, 'shared');
  assert.equal(volumeKindBadge({ type: 'local' }).label, 'local');
  assert.equal(volumeKindBadge({}).label, 'local');
  assert.equal(volumeKindBadge(null).label, 'local');
  assert.equal(volumeKindBadge({ type: 'shared' }).legacy, false);
  // An unknown future code is not trusted as a kind either.
  assert.equal(volumeKindCode({ kind: 'something-new' }), null);
});

test('a pinned volume is explained by where sandboxes have to run, not by its storage', () => {
  const pinned = volumePlacement({ kind: 'volume', placement: { pinned: true } });
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.label, 'One machine');
  assert.equal(pinned.detail, 'Runs on one machine — sandboxes using it are placed there.');
  const free = volumePlacement({ kind: 'volume', placement: { pinned: false } });
  assert.equal(free.pinned, false);
  assert.equal(free.label, 'Any machine');
});

test('a known placement reason adds a sentence; an unknown one is dropped, never humanised', () => {
  const known = volumePlacement({ placement: { pinned: true, reason: 'host_pinned' } });
  assert.match(known.detail, /Its files live on that machine\./);
  const unknown = volumePlacement({ placement: { pinned: true, reason: 'juicefs_host_affinity' } });
  assert.equal(unknown.detail, 'Runs on one machine — sandboxes using it are placed there.');
  assert.doesNotMatch(unknown.detail, /juicefs|affinity/i);
});

test('placement falls back to the legacy kind before the API ships the field', () => {
  assert.equal(volumePlacement({ type: 'local' }).pinned, true);
  assert.equal(volumePlacement({ type: 'shared', driver: 'juicefs' }).pinned, false);
  assert.equal(volumePlacement({ kind: 'local-legacy' }).pinned, true);
  assert.equal(volumePlacement({ kind: 'shared-object-legacy' }).pinned, false);
  // A malformed placement is not a placement.
  assert.equal(volumePlacement({ type: 'local', placement: { pinned: 'yes' } }).pinned, true);
});

test('no customer-facing volume string names an engine, a backend or a driver', () => {
  const banned = /juicefs|lix|\bnfs\b|object_fuse|virtiofs|driver/i;
  const rows = [
    {}, null, { type: 'local' }, { type: 'shared', driver: 'juicefs' }, { type: 'shared', driver: 'object_fuse' },
    { kind: 'volume' }, { kind: 'local-legacy' }, { kind: 'shared-object-legacy' },
    { kind: 'volume', placement: { pinned: true, reason: 'legacy_local' } },
    { kind: 'volume', placement: { pinned: true, reason: 'host_pinned' } },
    { kind: 'volume', placement: { pinned: true, reason: 'attached' } },
    { kind: 'volume', placement: { pinned: false } },
  ];
  for (const row of rows) {
    const badge = volumeKindBadge(row);
    const placement = volumePlacement(row);
    for (const text of [badge.label, badge.detail, placement.label, placement.detail]) {
      assert.doesNotMatch(text, banned, `${JSON.stringify(row)} -> ${text}`);
    }
  }
});
