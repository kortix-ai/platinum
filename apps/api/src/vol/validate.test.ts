// The Volumes API's request parsing: every value the API used to coerce into
// something the caller did not mean (a decimal mode, a truthy string, a
// garbage cursor) is now read exactly or refused with a 400.
import { describe, expect, test } from 'bun:test';
import { boolField, isLostFound, parseModeParam, parseModeValue, parseMtimeValue, pinCursor, unpinCursor, usableRange, jsonObjectBody } from './validate';
import { validTagName, validVolumeName, volumeNameProblem, VOLUME_NAME_RULE } from './paths';
import { normalizePlan } from './files';
import { parseSandboxVolumes } from './mounts';

const SHA = 'ab'.repeat(32);
const refused = (fn: () => unknown) => {
  try { fn(); } catch (e: any) { return e?.status === 400 || e?.name === 'VolPathError'; }
  return false;
};

describe('mode query parameter', () => {
  test.each([
    ['755', 0o755], ['0755', 0o755], ['0o755', 0o755], ['0O755', 0o755], ['644', 0o644], ['0644', 0o644],
    ['0', 0], ['7777', 0o7777], ['04755', 0o4755], ['00644', 0o644],
  ])('%s is octal %o', (raw, want) => expect(parseModeParam(raw)).toBe(want));
  test('absent is the default', () => expect(parseModeParam(undefined)).toBe(0o644));
  test.each(['0999', '999', '0x1ff', '1e3', '', ' 755', '755 ', '-1', '17777', '0o', 'abc', '7.5', '+644'])('%j is refused', (raw) => {
    expect(refused(() => parseModeParam(raw))).toBe(true);
  });
});

describe('mode and mtime in an upload plan', () => {
  test('mode: an integer permission or an octal string', () => {
    expect(parseModeValue(420, 'mode')).toBe(0o644);
    expect(parseModeValue('755', 'mode')).toBe(0o755);
    for (const v of ['abc', 1.5, -1, 0o10000, null, true, {}, '0x1ff']) expect(refused(() => parseModeValue(v, 'mode'))).toBe(true);
  });
  test('mtime: unix ms the host can hold', () => {
    expect(parseMtimeValue(1_600_000_000_000, 'mtime')).toBe(1_600_000_000_000);
    expect(parseMtimeValue(0, 'mtime')).toBe(0);
    for (const v of ['x', '1600000000000', 1.5, -1, 1e20, NaN, Infinity, null]) expect(refused(() => parseMtimeValue(v, 'mtime'))).toBe(true);
  });
});

describe('boolean body fields', () => {
  test('absent or null is the default; booleans pass', () => {
    expect(boolField(undefined, 'x')).toBe(false);
    expect(boolField(null, 'x', true)).toBe(true);
    expect(boolField(true, 'x')).toBe(true);
    expect(boolField(false, 'x', true)).toBe(false);
  });
  test('a string, number, object or array is refused, never coerced', () => {
    for (const v of ['true', 'false', 1, 0, 'yes', {}, []]) expect(refused(() => boolField(v, 'read_only'))).toBe(true);
  });
  test('sandbox create: read_only must be a boolean in both shapes', () => {
    expect(parseSandboxVolumes({ '/d': { volume: 'v', read_only: true } })[0]!.readOnly).toBe(true);
    expect(refused(() => parseSandboxVolumes({ '/d': { volume: 'v', read_only: 'true' } }))).toBe(true);
    expect(refused(() => parseSandboxVolumes([{ volume_id: 'v', mount_path: '/d', read_only: 'true' }]))).toBe(true);
    expect(parseSandboxVolumes([{ volume_id: 'v', mount_path: '/d', mode: 'ro' }])[0]!.readOnly).toBe(true);
  });
});

describe('legacy mounted CREATE defaults', () => {
  test('one drive at two subpaths stays required, private and read/write', () => {
    const specs = parseSandboxVolumes([
      { volume_id: 'drive', mount_path: '/drive/company', subpath: '/Company' },
      { volume_id: 'drive', mount_path: '/drive/me', subpath: '/Users/probe' },
    ]);
    expect(specs.map(({ mountPath, volume, subdir, readOnly }) => ({ mountPath, volume, subdir, readOnly }))).toEqual([
      { mountPath: '/drive/company', volume: 'drive', subdir: 'Company', readOnly: false },
      { mountPath: '/drive/me', volume: 'drive', subdir: 'Users/probe', readOnly: false },
    ]);
    for (const spec of specs) {
      expect(spec.required).toBeUndefined(); // absent means required, never optional
      expect(spec.share).toBeUndefined(); // absent means private, never node-share
      expect(spec.shareFallback).toBeUndefined();
    }
  });
});

describe('JSON bodies', () => {
  const req = (text: string) => ({ text: async () => text });
  test('an object, or empty when allowed', async () => {
    expect(await jsonObjectBody(req('{"a":1}'))).toEqual({ a: 1 });
    expect(await jsonObjectBody(req(''))).toEqual({});
  });
  test.each(['not json', '[]', '"s"', '3', 'null'])('%j is a 400', async (t) => {
    await expect(jsonObjectBody(req(t))).rejects.toMatchObject({ status: 400 });
  });
  test('empty is a 400 when a body is required', async () => {
    await expect(jsonObjectBody(req('  '), { allowEmpty: false })).rejects.toMatchObject({ status: 400 });
  });
});

describe('Range header', () => {
  test.each([
    ['bytes=0-99', 'bytes=0-99'], ['bytes=5-', 'bytes=5-'], ['bytes=-10', 'bytes=-10'], ['Bytes = 1 - 2', 'bytes=1-2'],
  ])('%j is forwarded', (h, want) => expect(usableRange(h)).toBe(want));
  test.each(['garbage', 'bytes=', 'bytes=-', 'bytes=0-1,4-5', 'items=0-1', 'bytes=9-3', 'bytes=a-b', undefined])('%j is ignored (whole file)', (h) => {
    expect(usableRange(h)).toBeUndefined();
  });
});

describe('files.list cursor pin', () => {
  const C = 'vc_01M3RPAKBQ6J155Y51S53P3XFY';
  test('a page cursor carries its commit and round-trips', () => {
    expect(pinCursor(C, null)).toBeNull();
    const cur = pinCursor(C, '/a/b:c')!;
    expect(unpinCursor(cur)).toEqual({ commitId: C, cursor: '/a/b:c' });
  });
  test('a bare gateway cursor has no pin; anything else is refused', () => {
    expect(unpinCursor('/a/b')).toEqual({ commitId: null, cursor: '/a/b' });
    expect(unpinCursor(undefined)).toEqual({ commitId: null, cursor: undefined });
    expect(refused(() => unpinCursor('garbage'))).toBe(true);
  });
});

describe('lost+found and tag names', () => {
  test('lost+found and everything in it, only at the root', () => {
    expect(isLostFound('lost+found')).toBe(true);
    expect(isLostFound('lost+found/x')).toBe(true);
    expect(isLostFound('a/lost+found')).toBe(false);
    expect(isLostFound('lost+found2')).toBe(false);
  });
  test.each(['head', 'HEAD', 'Head', 'vc_01M3RPAKBQ6J155Y51S53P3XFY', 'VC_x', 'vc_'])('tag %s is refused (a ref already means it)', (t) => {
    expect(validTagName(t)).toBe(false);
  });
  test.each(['v1', 'release-2026.09', 'headless', 'vcx'])('tag %s is fine', (t) => expect(validTagName(t)).toBe(true));
});

describe('upload plan body', () => {
  const file = (o: Record<string, unknown> = {}) => ({ path: '/f', size: 5, blocks: [SHA], ...o });
  test('a plain plan normalizes', () => {
    const p = normalizePlan({ files: [file({ mode: 0o755, mtime: 1_600_000_000_000 })], overwrite: true });
    expect(p).toMatchObject({ overwrite: true, files: [{ path: '/f', size: 5, mode: 0o755, mtime: 1_600_000_000_000 }], dirs: [] });
  });
  test.each([
    ['an array body', []],
    ['no files and no dirs', {}],
    ['files not an array', { files: 'x' }],
    ['a string size', { files: [file({ size: '5' })] }],
    ['a string mode', { files: [file({ mode: 'abc' })] }],
    ['a string mtime', { files: [file({ mtime: 'x' })] }],
    ['an out-of-range size', { files: [file({ size: 1e30 })] }],
    ['an out-of-range mode', { files: [file({ mode: 1e30 })] }],
    ['a path in lost+found', { files: [file({ path: '/lost+found/x' })] }],
    ['a dir that is lost+found', { dirs: ['/lost+found'] }],
    ['a non-boolean overwrite', { files: [file()], overwrite: 'true' }],
    ['a path that is not a string', { files: [file({ path: 5 })] }],
  ])('refuses %s', (_what, body) => expect(refused(() => normalizePlan(body))).toBe(true));
});

describe('volume names', () => {
  test.each(['my-data', 'a', 'Data.v2_x', 'x'.repeat(63)])('%s is fine', (n) => {
    expect(volumeNameProblem(n)).toBeNull();
    expect(validVolumeName(n)).toBe(true);
  });
  test('the reason names the rule that was broken, not a pattern', () => {
    expect(volumeNameProblem('vol_foo')).toBe('name "vol_foo" is reserved: names starting with vol_ are volume ids');
    expect(volumeNameProblem('TMP-x')).toBe('name "TMP-x" is reserved: names starting with tmp- are reserved for temporary volumes');
    expect(volumeNameProblem('Limits')).toBe('"limits" is reserved');
    for (const n of ['', '-x', '.x', 'a b', 'x'.repeat(64), 7, null]) expect(volumeNameProblem(n)).toBe(VOLUME_NAME_RULE);
  });
});
