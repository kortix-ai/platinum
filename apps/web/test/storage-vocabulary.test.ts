import test from 'node:test';
import assert from 'node:assert/strict';
import { userFacingStorageError, volumeKindLabel } from '../lib/storage-vocabulary';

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
