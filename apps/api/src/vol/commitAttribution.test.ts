// on_behalf_of and message outside the routes (commitAttribution.int.test.ts
// drives them through the API): the commit.json mirror carries them only when
// a writer named them, the block commit shape defaults them to null, and a
// shared volume's commit shape always has both as null. Then the rules a
// value passes before it is stored: an over-long one is refused by its length
// before it is split into characters, and one with no visible character is
// blank.
import { expect, test } from 'bun:test';
import { commitJson, type CommitRow } from './format';
import { serializeCommit } from './service';
import { serializeSfsCommit } from './sharedfsHistory';
import { attributionFromBody, attributionFromQuery, parseMessage, parseOnBehalfOf } from './validate';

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
  const MI = 1024 * 1024;
  const huge = 'x'.repeat(96 * MI);
  const shorter = 'x'.repeat(4 * MI);
  // No fixed time bound: the refusal is compared with a reference measured in
  // this same run, so a slow or loaded machine slows both. The best of five
  // tries, so one pause (a collection, a descheduled thread) cannot decide it.
  let refusalMs = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    expect(() => attributionFromBody({ message: huge })).toThrow('message must be 1 to 2000 characters');
    expect(() => attributionFromBody({ on_behalf_of: { kind: 'user', id: 'u', label: huge } })).toThrow('on_behalf_of.label must be 1 to 200 characters');
    refusalMs = Math.min(refusalMs, performance.now() - t0);
  }
  // The reference: one split of a string 24 times shorter. Splitting the two
  // huge values would take about 48 times as long as it; refusing them by
  // their length must take less than a tenth of it.
  const t0 = performance.now();
  const points = [...shorter].length;
  const splitMs = performance.now() - t0;
  expect(points).toBe(4 * MI);
  expect(refusalMs * 10).toBeLessThan(splitMs);
  // At the limit in code points, past it in UTF-16 units: 2,000 emoji are 4,000 units.
  expect(attributionFromBody({ message: '\u{1F600}'.repeat(2000) }).message).toHaveLength(4000);
});

// A value is blank when nothing is left once every control, format,
// surrogate, private-use and separator code point (Unicode general
// categories Cc, Cf, Cs, Co and Z) and the five characters that are letters
// or symbols but draw nothing (the Hangul fillers and the blank braille
// pattern) are taken out.
const cp = (...points: number[]) => String.fromCodePoint(...points);
const refusal = (run: () => unknown): string => {
  try { run(); return 'accepted'; } catch (e) { return (e as Error).message; }
};
const WHO_OK = { kind: 'user', id: 'usr_1', label: 'Test User' };

test('a kind, id, label or message with no visible character is blank, whatever invisible characters it holds', () => {
  const invisible: Array<[string, string]> = [
    ['spaces', '   '],
    ['U+00A0 no-break space', cp(0x00A0)],
    ['U+3000 ideographic space', cp(0x3000)],
    ['U+FEFF zero width no-break space', cp(0xFEFF)],
    ['U+200B zero width space', cp(0x200B)],
    ['U+200B three times', cp(0x200B, 0x200B, 0x200B)],
    ['U+2060 word joiner', cp(0x2060)],
    ['U+00AD soft hyphen', cp(0x00AD)],
    ['U+200E and U+200F direction marks alone', cp(0x200E, 0x200F)],
    ['U+061C Arabic letter mark alone', cp(0x061C)],
    ['U+200C and U+200D joiners alone', cp(0x200C, 0x200D)],
    ['U+E0001 language tag', cp(0xE0001)],
    ['U+E000 private use', cp(0xE000)],
    ['U+115F Hangul choseong filler', cp(0x115F)],
    ['U+1160 Hangul jungseong filler', cp(0x1160)],
    ['U+3164 Hangul filler', cp(0x3164)],
    ['U+FFA0 halfwidth Hangul filler', cp(0xFFA0)],
    ['U+2800 blank braille pattern', cp(0x2800)],
    ['a mix of them', ` ${cp(0x200B, 0x3164, 0x2800, 0x00AD, 0x2060, 0x115F, 0x1160, 0xFFA0)} `],
  ];
  for (const [name, v] of invisible) {
    for (const field of ['kind', 'id', 'label'] as const) {
      expect([name, field, refusal(() => parseOnBehalfOf({ ...WHO_OK, [field]: v }))]).toEqual([name, field, `on_behalf_of.${field} must not be blank`]);
    }
    expect([name, refusal(() => parseMessage(v))]).toEqual([name, 'message must not be blank']);
  }
  // A message may hold newlines and tabs, but not only them.
  for (const v of ['\n', '\n\n', '\t', ' \n\t ', `\n${cp(0x200B)}\n`]) {
    expect([JSON.stringify(v), refusal(() => parseMessage(v))]).toEqual([JSON.stringify(v), 'message must not be blank']);
  }
  // The query form answers the same.
  const q = (m: Record<string, string>) => (k: string) => m[k];
  expect(refusal(() => attributionFromQuery(q({ on_behalf_of_kind: 'user', on_behalf_of_id: 'u', on_behalf_of_label: cp(0x2800) }))))
    .toBe('on_behalf_of_label must not be blank');
  expect(refusal(() => attributionFromQuery(q({ message: '  ' })))).toBe('message must not be blank');
});

test('one visible character is enough: direction marks, joiners and fillers beside it are kept as sent', () => {
  const visible: Array<[string, string]> = [
    ['U+200E left-to-right mark between letters', `a${cp(0x200E)}b`],
    ['U+200F right-to-left mark between letters', `a${cp(0x200F)}b`],
    ['U+061C Arabic letter mark between letters', `a${cp(0x061C)}b`],
    ['U+200C in a Persian word', cp(0x0645, 0x06CC, 0x200C, 0x062E, 0x0648, 0x0627, 0x0647, 0x0645)],
    ['U+200D in an emoji sequence', cp(0x1F469, 0x200D, 0x1F4BB)],
    ['one emoji', cp(0x1F600)],
    ['one letter among invisible characters', ` ${cp(0x200B, 0x3164)}x${cp(0x2800, 0x00AD)} `],
    ['a Hangul syllable beside a Hangul filler', cp(0xD55C, 0x3164)],
  ];
  for (const [name, v] of visible) {
    for (const field of ['kind', 'id', 'label'] as const) {
      expect([name, field, parseOnBehalfOf({ ...WHO_OK, [field]: v })![field]]).toEqual([name, field, v]);
    }
    expect([name, parseMessage(v)]).toEqual([name, v]);
  }
  expect(parseMessage('\n  indented\n\tand tabbed\n')).toBe('\n  indented\n\tand tabbed\n');
});

// The rule names categories whose members never change between Unicode
// versions. Before, it named all of C, whose unassigned part (Cn) shrinks with
// every version: a value of one code point Unicode had not assigned was blank
// on one runtime and not on the next one that assigned it.
test('every code point outside the named categories counts, whether or not the runtime\'s Unicode assigns it', () => {
  const counted: Array<[string, string]> = [
    ['U+0378, unassigned', cp(0x0378)],
    ['U+FFFE, a noncharacter', cp(0xFFFE)],
    ['U+FE0F variation selector alone', cp(0xFE0F)],
    ['U+034F combining grapheme joiner alone', cp(0x034F)],
  ];
  for (const [name, v] of counted) {
    for (const field of ['kind', 'id', 'label'] as const) {
      expect([name, field, refusal(() => parseOnBehalfOf({ ...WHO_OK, [field]: v }))]).toEqual([name, field, 'accepted']);
    }
    expect([name, refusal(() => parseMessage(v))]).toEqual([name, 'accepted']);
  }
});
