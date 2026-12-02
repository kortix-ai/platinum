import { expect, test } from 'bun:test';
import { emptySourceForm, mountSnippet, mountsView, runSummary, sourceBody, sourceFormError, withProvider } from '../lib/volumes.ts';

test('presets decide which of region and endpoint are sent', () => {
  const aws = { ...emptySourceForm('aws'), bucket: 'b12', accessKeyId: 'id', secretAccessKey: 'sk' };
  expect(sourceBody(aws)).toEqual({ provider: 'aws', bucket: 'b12', region: 'us-east-1', access_key_id: 'id', secret_access_key: 'sk' });
  const gcs = withProvider(aws, 'gcs');
  expect(sourceBody(gcs)).toEqual({ provider: 'gcs', bucket: 'b12', access_key_id: 'id', secret_access_key: 'sk' });
  const r2 = withProvider(aws, 'r2');
  expect(sourceFormError(r2)).toBe('Enter the https endpoint.');
  expect(sourceBody({ ...r2, endpoint: 'https://acct.r2.cloudflarestorage.com/', prefix: ' in/ ' }))
    .toEqual({ provider: 'r2', bucket: 'b12', prefix: 'in/', endpoint: 'https://acct.r2.cloudflarestorage.com', access_key_id: 'id', secret_access_key: 'sk' });
  expect(sourceFormError({ ...withProvider(aws, 'custom'), endpoint: 'http://x' })).toBe('Enter the https endpoint.');
  expect(sourceFormError({ ...aws, secretAccessKey: '' })).toBe('Enter the secret.');
});

test('a run in a few words', () => {
  expect(runSummary({ copied: 3, conflicts: 1, skipped: 0 })).toBe('3 copied · 1 conflict');
  expect(runSummary(null)).toBe('');
});

test('the mount snippet', () => {
  expect(mountSnippet('datasets')).toBe('volumes: { "/mnt/data": "datasets" }');
});

test('the Mounts cell: sandboxes, people and the hover text', () => {
  expect(mountsView({ live_mounts: 0 })).toMatchObject({ sandboxes: 0, users: [], title: 'Not mounted' });
  // An API without mount_summary still gives the count.
  expect(mountsView({ live_mounts: 4 })).toMatchObject({ sandboxes: 4, userCount: 0, title: '4 sandboxes' });
  const allen = { id: 'u1', name: 'Allen Abraham', email: 'a@x.test', image: null, sandboxes: 101 };
  expect(mountsView({ live_mounts: 104, mount_summary: { sandboxes: 101, read_only: 3, user_count: 1, users: [allen] } }).title)
    .toBe('101 sandboxes · 1 person · 3 read-only\nAllen Abraham: 101 sandboxes');
  const gone = { id: 'u9', name: null, email: null, image: null, sandboxes: 1 };
  const v = mountsView({ mount_summary: { sandboxes: 250, read_only: 0, user_count: 7, users: [allen, gone] } });
  expect(v.userCount).toBe(7);
  expect(v.title.split('\n')).toEqual(['250 sandboxes · 7 people', 'Allen Abraham: 101 sandboxes', 'Former member: 1 sandbox', 'and 5 others']);
});
