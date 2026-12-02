// on_behalf_of and message outside the routes (commitAttribution.int.test.ts
// drives them through the API): the commit.json mirror carries them only when
// a writer named them, the block commit shape defaults them to null, and a
// shared volume's commit shape always has both as null.
import { expect, test } from 'bun:test';
import { commitJson, type CommitRow } from './format';
import { serializeCommit } from './service';
import { serializeSfsCommit } from './sharedfsHistory';
import { attributionFromBody, attributionFromQuery } from './validate';

const row = (extra: Partial<CommitRow> = {}): CommitRow => ({
  id: 'vc_1', volumeId: 'vol_1', orgId: 'org_1', seq: 2, onHead: true, kind: 'api', parentId: 'vc_0', baseId: 'vc_0', mergedFrom: [],
  authorKind: 'api_key', authorId: 'key_1', sandboxId: null, mountId: null,
  imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 1, logicalBytes: 1, fileCount: 1, stats: {}, overwrittenCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z', ...extra,
});
const WHO = { kind: 'agent', id: 'agt_1', label: 'Config agent' };

test('commit.json is unchanged for a commit without them, and carries both when a writer named them', () => {
  const plain = JSON.parse(commitJson(row()));
  expect(plain).not.toHaveProperty('onBehalfOf');
  expect(plain).not.toHaveProperty('message');
  expect(commitJson(row({ onBehalfOf: null, message: null }))).toBe(commitJson(row()));
  const named = JSON.parse(commitJson(row({ onBehalfOf: WHO, message: 'Edit kortix.yaml' })));
  expect(named).toMatchObject({ author: { kind: 'api_key', id: 'key_1' }, onBehalfOf: WHO, message: 'Edit kortix.yaml' });
});

test('the block commit shape returns both, null when the row has none', () => {
  const base = { ...row(), createdAt: new Date('2026-12-01T00:00:00Z'), overwritten: [], purgedAt: null, expiredAt: null } as any;
  expect(serializeCommit(base)).toMatchObject({ author: { kind: 'api_key', id: 'key_1', mount_id: null }, on_behalf_of: null, message: null });
  expect(serializeCommit({ ...base, onBehalfOf: WHO, message: 'why' })).toMatchObject({ on_behalf_of: WHO, message: 'why' });
});

test('a shared volume commit has both as null: its history keeps no commit record to hold them', () => {
  const c = serializeSfsCommit({ id: 'vol_s' }, { stamp: '1'.repeat(20), snaps: [{ name: 'api-1', stamp: '1'.repeat(20), kind: 'api', ns: 1 }] }, null);
  expect(c).toMatchObject({ on_behalf_of: null, message: null });
});

test('absent and null read as nothing said; the query form takes the three parts together', () => {
  expect(attributionFromBody({})).toEqual({ onBehalfOf: null, message: null });
  expect(attributionFromBody({ on_behalf_of: null, message: null })).toEqual({ onBehalfOf: null, message: null });
  const q = (m: Record<string, string>) => (k: string) => m[k];
  expect(attributionFromQuery(q({}))).toEqual({ onBehalfOf: null, message: null });
  expect(attributionFromQuery(q({ on_behalf_of_kind: 'agent', on_behalf_of_id: 'agt_1', on_behalf_of_label: 'Config agent', message: 'm' })))
    .toEqual({ onBehalfOf: WHO, message: 'm' });
});

test('an over-long value is refused by its length before it is split into characters', () => {
  // 96 Mi UTF-16 units: split into code points it cost the control plane's
  // one thread hundreds of milliseconds and gigabytes before the refusal.
  const huge = 'x'.repeat(96 * 1024 * 1024);
  const t0 = performance.now();
  expect(() => attributionFromBody({ message: huge })).toThrow('message must be 1 to 2000 characters');
  expect(() => attributionFromBody({ on_behalf_of: { kind: 'user', id: 'u', label: huge } })).toThrow('on_behalf_of.label must be 1 to 200 characters');
  expect(performance.now() - t0).toBeLessThan(100);
  // At the limit in code points, past it in UTF-16 units: 2,000 emoji are 4,000 units.
  expect(attributionFromBody({ message: '\u{1F600}'.repeat(2000) }).message).toHaveLength(4000);
});
