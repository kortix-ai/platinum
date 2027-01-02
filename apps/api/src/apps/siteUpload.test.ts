// What an uploaded static site may hold. Run: bun test src/apps/siteUpload.test.ts
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { files, pax, records, tarball, type Entry } from './siteTar.fixture';
import { MAX_STATIC_BUNDLE_BYTES, MAX_STATIC_FILES, MAX_STATIC_FILE_BYTES, MAX_STATIC_TOTAL_BYTES, SiteUploadError, contentTypeOf, isForeignUpload, readSiteBundle, sanitizeSitePath, uploadExpired, uploadKey } from './siteUpload';
import { ulid } from 'ulid';

const read = async (entries: Entry[]) => {
  const got: string[] = [];
  await readSiteBundle(new Blob([tarball(entries)]).stream(), async (f) => { await f.read(); got.push(f.path); });
  return got;
};
const refused = async (entries: Entry[] | Buffer): Promise<string> => {
  try {
    await readSiteBundle(new Blob([Buffer.isBuffer(entries) ? entries : tarball(entries)]).stream(), async (f) => { await f.read(); });
  } catch (e: any) {
    expect(e).toBeInstanceOf(SiteUploadError);
    return e.message;
  }
  throw new Error('the bundle was accepted');
};

describe('a static bundle', () => {
  test('is read file by file, with ./ and folders left out', async () => {
    expect(await read([{ name: './', type: '5' }, { name: './a/', type: '5' }, ...files({ './index.html': 'i', 'a/b.txt': 'b', './.env.example': 'K=' })]))
      .toEqual(['index.html', 'a/b.txt', '.env.example']);
  });

  test('refuses tar-slip, links, devices, env files, and duplicate names', async () => {
    expect(await refused(files({ '../etc/passwd': 'x' }))).toContain('".." is not allowed');
    expect(await refused(files({ 'a/../../x': 'x' }))).toContain('".." is not allowed');
    expect(await refused(files({ '/etc/passwd': 'x' }))).toContain('absolute paths');
    expect(await refused(files({ 'a\\b': 'x' }))).toContain('backslashes');
    expect(await refused([{ name: 'link', type: '2', link: '/etc/passwd' }])).toContain('links are not allowed');
    expect(await refused([{ name: 'hard', type: '1', link: 'index.html' }])).toContain('links are not allowed');
    expect(await refused([{ name: 'fifo', type: '6' }])).toContain('only regular files');
    expect(await refused([{ name: 'dev', type: '3' }])).toContain('only regular files');
    expect(await refused(files({ 'app/.env': 'KEY=1' }))).toContain('env files are never served');
    expect(await refused(files({ '.env.production': 'KEY=1' }))).toContain('env files are never served');
    expect(await refused(files({ 'a.txt': '1', './a.txt': '2' }))).toContain('twice');
    expect(await refused([{ name: '../up', type: '5' }])).toContain('".." is not allowed');
  });

  // The host agent refuses the same of a site it builds, before it uploads it: build_folder_test.go reads this list too.
  test('has the limits the host agent knows', async () => {
    const is = JSON.parse(readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/testdata/site-limits.json'), 'utf8'));
    expect([is.maxFiles, is.maxFileBytes, is.maxBytes, is.maxPackedBytes]).toEqual([MAX_STATIC_FILES, MAX_STATIC_FILE_BYTES, MAX_STATIC_TOTAL_BYTES, MAX_STATIC_BUNDLE_BYTES]);
    for (const { files: names, times = 1, says } of is.names as { files: string[]; times?: number; says: string }[]) {
      // As the host packs them, with a pax header for a name that needs one.
      const entries = names.flatMap((n) => { const name = n.repeat(times); return [{ name: 'pax', type: 'x', data: pax('path', name) }, { name: 'x', data: '' }]; });
      if (says) expect(await refused(entries)).toContain(says);
      else expect(await read(entries)).toHaveLength(names.length);
    }
  });

  test('refuses past its caps, before reading what is over them', async () => {
    expect(await refused([{ name: 'huge.bin', size: MAX_STATIC_FILE_BYTES + 1 }])).toContain('larger than 50 MiB');
    const many = Array.from({ length: MAX_STATIC_FILES + 1 }, (_, i) => ({ name: `f${i}.txt`, data: '' }));
    expect(await refused(many)).toContain(`more than ${MAX_STATIC_FILES} files`);
    // Compresses to almost nothing, unpacks past the total: refused at the header that crosses it.
    const zeros = Buffer.alloc(45 * 1024 * 1024);
    expect(await refused(Array.from({ length: 6 }, (_, i) => ({ name: `z${i}.bin`, data: zeros })))).toContain('add up to more than 250 MiB');
    expect(await refused(Buffer.from('not gzip at all'))).toContain('not a .tar.gz');
    expect(await refused(files({}))).toContain('no files');
  });

  test('refuses an archive that was cut short, or that goes on after its end', async () => {
    const one = files({ 'index.html': 'x' });
    const whole = tarball(one), end = Buffer.alloc(1024);
    expect(await refused(whole.subarray(0, -8))).toContain('cut short');           // no gzip trailer
    const flipped = Buffer.from(whole); flipped[flipped.length - 8]! ^= 0xff;
    expect(await refused(flipped)).toContain('damaged');                           // a trailer that does not match
    expect(await refused(gzipSync(records(one)))).toContain('no end marker');
    expect(await refused(gzipSync(Buffer.concat([records(one), Buffer.alloc(512)])))).toContain('end marker is incomplete');
    expect(await refused(gzipSync(Buffer.concat([records(one), end, records(files({ 'b.txt': 'b' })), end])))).toContain('data after its end');
    expect(await refused(Buffer.concat([whole, tarball(files({ 'b.txt': 'b' }))]))).toContain('data after its end');
    expect(await refused(gzipSync(Buffer.concat([records(one).subarray(0, 700)])))).toContain('truncated');
    // The zero padding every archiver writes is not data.
    const padded: string[] = [];
    await readSiteBundle(new Blob([gzipSync(Buffer.concat([records(one), Buffer.alloc(10 * 1024 * 1024)]))]).stream(), async (f) => { await f.read(); padded.push(f.path); });
    expect(padded).toEqual(['index.html']);
    // Padding without end is still counted.
    expect(await refused(gzipSync(Buffer.concat([records(one), Buffer.alloc(330 * 1024 * 1024)])))).toContain('unpacks to more than');
  });

  test('refuses pax and long-name headers that are malformed or name nothing', async () => {
    const long = `${'d'.repeat(120)}/file.txt`;
    expect(await read([{ name: 'x', type: 'x', data: pax('path', long) + pax('mtime', '1.5') }, { name: 'short', data: 'x' }])).toEqual([long]);
    expect(await read([{ name: 'x', type: 'L', data: `${long}\0` }, { name: 'short', data: 'x' }])).toEqual([long]);
    expect(await read([{ name: 'g', type: 'g', data: pax('comment', 'abc') }, ...files({ 'a.txt': 'a' })])).toEqual(['a.txt']);
    for (const data of ['garbage', '8 path=a\n', '12 path=a\n', '09 path=a\n', '7 =abc\n', '11 pathabc\n', '12 path=abc ', pax('size', '-1')]) {
      expect(await refused([{ name: 'x', type: 'x', data }, { name: 'a', data: 'x' }]), data).toContain('malformed pax header');
    }
    expect(await refused([{ name: 'g', type: 'g', data: pax('path', 'every.txt') }, { name: 'a', data: 'x' }])).toContain('malformed pax header');
    expect(await refused([{ name: 'x', type: 'x', data: pax('GNU.sparse.major', '1') }, { name: 'a', data: 'x' }])).toContain('sparse files');
    expect(await refused([...files({ 'a.txt': 'a' }), { name: 'x', type: 'L', data: 'dangling.txt\0' }])).toContain('no file after it');
    expect(await refused([...files({ 'a.txt': 'a' }), { name: 'x', type: 'x', data: pax('path', 'dangling.txt') }])).toContain('no file after it');
    // A pax path is held to the same rules as any other.
    expect(await refused([{ name: 'x', type: 'x', data: pax('path', '../up') }, { name: 'a', data: 'x' }])).toContain('".." is not allowed');
  });

  test('hands over each file\'s own bytes and hash, however the stream was cut', async () => {
    const want = { 'a.bin': Buffer.alloc(200_001, 'abc'), 'empty.txt': Buffer.alloc(0), 'b.bin': Buffer.alloc(70_000, 7) };
    const gz = tarball(files(want));
    const cut = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < gz.length; i += 37) c.enqueue(new Uint8Array(gz.subarray(i, i + 37))); c.close(); } });
    const got: Record<string, Buffer> = {};
    await readSiteBundle(cut, async (f) => {
      const { bytes, sha256 } = await f.read();
      expect([f.size, sha256]).toEqual([bytes.length, createHash('sha256').update(bytes).digest('hex')]);
      got[f.path] = bytes;
    });
    expect(Object.keys(got)).toEqual(Object.keys(want));
    for (const [k, b] of Object.entries(want)) expect(got[k]!.equals(b)).toBe(true);
  });
});

test('a file is named the one way it is served', () => {
  expect(sanitizeSitePath('./a/./b.js')).toBe('a/b.js');
  expect(() => sanitizeSitePath('a//b')).toThrow('empty path segment');
  expect(() => sanitizeSitePath('a\0b')).toThrow('control characters');
  // In bytes: what is stored is indexed by them.
  expect(sanitizeSitePath('é'.repeat(512))).toHaveLength(512);
  expect(() => sanitizeSitePath('é'.repeat(513))).toThrow('limited to 1024 bytes');
  // The sender chose the name, and how long it is.
  for (const bad of [`${'x'.repeat(60_000)}\\`, `/${'x'.repeat(60_000)}`, `${'x/'.repeat(30_000)}../y`, `${'x'.repeat(60_000)}`]) {
    try { sanitizeSitePath(bad); throw new Error('accepted'); } catch (e: any) { expect([e.message.length < 200, e.message.includes('…')]).toEqual([true, true]); }
  }
  // Names every object has are no extensions.
  for (const name of ['a.constructor', 'a.__proto__', 'a.toString', 'a.hasOwnProperty']) expect([name, contentTypeOf(name)]).toEqual([name, 'application/octet-stream']);
  expect([contentTypeOf('a/b.HTML'), contentTypeOf('.htaccess'), contentTypeOf('x.unknown')]).toEqual(['text/html; charset=utf-8', 'application/octet-stream', 'application/octet-stream']);
});

test('an upload is its organization\'s, for less than a day', () => {
  const HOUR = 3600_000, now = Date.now();
  expect([isForeignUpload({ orgId: 'org_a' }, uploadKey('org_a')), isForeignUpload({ orgId: 'org_a' }, uploadKey('org_b')), isForeignUpload({ orgId: 'org_a' }, 'static-bundles/org_a/../x')]).toEqual([false, true, true]);
  expect([22, 23.5].map((h) => uploadExpired(uploadKey('org_a', ulid(now - h * HOUR)), now))).toEqual([false, true]);
});
