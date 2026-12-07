// Full-profile archives (browsers/profileArchive.ts): what is refused on the way in, what is never
// kept, the Chromium downgrade rule, and the seal. Pure: no database, no guest.

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

import { describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ArchiveError, PRUNED, archiveAad, archiveLimits, checkedPath, compareChromiumVersions, decryptStream, encryptStream,
  inspectArchive, newDataKey, openDataKey, prunePatterns, prunedBy, refuseDowngrade, sealDataKey, sealedSize,
  type ArchiveLimits,
} from './profileArchive';
import { secretsKeyId } from '../secrets';
import { header, tar, zst, userDataDir, type TarEntry } from '../test/profileArchiveFixture';
import { constants as zc, createZstdCompress } from 'node:zlib';


const PROFILE: TarEntry[] = userDataDir();
const LIMITS: ArchiveLimits = { maxArchiveBytes: 1 << 20, maxUnpackedBytes: 4 << 20, maxEntries: 100, versionsKept: 3 };

async function refusal(bytes: Uint8Array, limits = LIMITS, chunk = 4096): Promise<ArchiveError> {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += chunk) parts.push(bytes.subarray(i, i + chunk));
  try { await inspectArchive(parts, limits); } catch (e) { if (e instanceof ArchiveError) return e; throw e; }
  throw new Error('the archive was accepted');
}

describe('an archive on the way in', () => {
  test('a Chromium user-data-dir passes, with its Chromium version, counts and digest', async () => {
    const bytes = zst(tar(PROFILE));
    const facts = await inspectArchive([bytes.subarray(0, 7), bytes.subarray(7)], LIMITS);
    expect(facts.chromiumVersion).toBe('155.0.8059.84');
    expect(facts.files).toBe(4);
    expect(facts.dirs).toBe(4);
    expect(facts.pruned).toBe(0);
    expect(facts.archiveBytes).toBe(bytes.length);
    expect(facts.unpackedBytes).toBe(tar(PROFILE).length);
    expect(facts.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  test('a path that leaves the profile directory is refused: .., nested .., absolute', async () => {
    for (const name of ['../evil', './Default/../../evil', 'Default/IndexedDB/../../../etc/cron.d/x', '/etc/passwd']) {
      const e = await refusal(zst(tar([...PROFILE, { name, body: 'x' }])));
      expect(e.status).toBe(400);
      expect(e.code).toBe('archive_invalid');
      expect(e.message).toMatch(/leaves the profile directory|absolute path/);
    }
    // The same through a pax path and a GNU long name, which override the header's own name.
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/ok', body: 'x', pax: { path: '../../evil' } }])))).message).toMatch(/leaves/);
    expect((await refusal(zst(tar([...PROFILE, { name: `Default/${'a'.repeat(120)}/../../../../evil`, body: 'x', gnuLong: true }])))).message).toMatch(/leaves/);
  });

  test('links are refused, symbolic or hard, wherever they point, Singleton links included', async () => {
    for (const [type, link] of [['2', '/etc/shadow'], ['2', '../../outside'], ['2', 'Cookies'], ['1', 'Default/Cookies']]) {
      const e = await refusal(zst(tar([...PROFILE, { name: 'Default/link', type, link }])));
      expect(e.code).toBe('archive_invalid');
      expect(e.message).toMatch(type === '2' ? /symbolic link/ : /hard link/);
    }
    // A running Chromium's Singleton links too: an archive is made from a closed browser.
    expect((await refusal(zst(tar([...PROFILE, { name: './SingletonLock', type: '2', link: 'host-1234' }])))).message).toMatch(/symbolic link/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/SingletonLock', type: '2', link: '/etc' }])))).message).toMatch(/symbolic link/);
  });

  test('device files, FIFOs, sparse files and setuid files are refused', async () => {
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/mem', type: '3' }])))).message).toMatch(/device file/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sda', type: '4' }])))).message).toMatch(/device file/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/pipe', type: '6' }])))).message).toMatch(/FIFO/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sparse', type: 'S' }])))).message).toMatch(/sparse/);
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/sh', body: '#!/bin/sh', mode: 0o4755 }])))).message).toMatch(/setuid/);
  });

  test('size caps: the compressed archive, what it unpacks to (a zstd bomb), and the entry count', async () => {
    const big = randomBytes(1_200_000);
    const over = await refusal(zst(tar([...PROFILE, { name: 'Default/noise', body: big }])), { ...LIMITS, maxUnpackedBytes: 64 << 20 });
    expect([over.status, over.code]).toEqual([413, 'payload_too_large']);
    expect(over.message).toMatch(/over the 1048576 bytes/);

    // 64 MiB of zeros compresses to a few KiB and is cut off once it passes 4 MiB unpacked.
    const bomb = zst(tar([...PROFILE, { name: 'Default/zeros', body: new Uint8Array(64 << 20) }]));
    expect(bomb.length).toBeLessThan(LIMITS.maxArchiveBytes);
    const unpacked = await refusal(bomb);
    expect([unpacked.status, unpacked.code]).toEqual([413, 'payload_too_large']);
    expect(unpacked.message).toMatch(/unpacks to more than the 4194304 bytes/);

    const many = Array.from({ length: 101 }, (_, i) => ({ name: `Default/f${i}`, body: 'x' }));
    expect((await refusal(zst(tar([...PROFILE, ...many])))).message).toMatch(/more than 100 entries/);
  });

  test('not a tar.zst, or not a profile: each says what to do', async () => {
    expect((await refusal(tar(PROFILE))).message).toMatch(/not zstd-compressed/);
    expect((await refusal(gzipSync(tar(PROFILE)))).message).toMatch(/it is gzip/);
    expect((await refusal(zst(tar(PROFILE.filter((e) => e.name !== './Last Version'))))).message).toMatch(/Last Version/);
    expect((await refusal(zst(tar([...PROFILE.filter((e) => e.name !== './Last Version'), { name: 'Last Version', body: 'banana' }])))).message).toMatch(/Last Version/);
    expect((await refusal(zst(tar([{ name: 'Local State', body: '{}' }, { name: 'Last Version', body: '155.0.8059.84' }])))).message).toMatch(/no Default\//);
    const nested = PROFILE.filter((e) => e.name !== './').map((e) => ({ ...e, name: e.name.replace('./', 'user-data/') }));
    expect((await refusal(zst(tar(nested)))).message).toMatch(/one top-level directory \("user-data"\).*tar -C <dir> -cf - \./);
  });

  test('a corrupt header and a cut-off archive are refused', async () => {
    const t = tar(PROFILE);
    const bad = Buffer.from(t);
    bad[512 + 10] ^= 0xff;
    expect((await refusal(zst(bad))).message).toMatch(/checksum/);
    expect((await refusal(zst(t.subarray(0, 512 * 6 + 100)))).message).toMatch(/middle of a file/);
  });

  test('a long path in a pax header is read whole', async () => {
    const long = `Default/IndexedDB/${'d'.repeat(150)}/000003.log`;
    const facts = await inspectArchive([zst(tar([...PROFILE, { name: 'short', body: 'x', pax: { path: long } }]))], LIMITS);
    expect(facts.files).toBe(5);
    expect(checkedPath('./Default/IndexedDB/x')).toBe('Default/IndexedDB/x');
    expect(checkedPath('./')).toBe('');
  });
});

describe('what a profile archive never keeps', () => {
  test('caches, crash reports, components and lock files are dropped at any depth; the stores a login lives in are kept', () => {
    for (const p of ['Default/Cache/Cache_Data/f_000001', 'Default/Code Cache/js/index', 'Default/GPUCache/data_0', 'GPUPersistentCache/index', 'ShaderCache/data_1',
      'GrShaderCache/x', 'GraphiteDawnCache/x', 'Default/DawnWebGPUCache/x', 'Crashpad/settings.dat', 'BrowserMetrics/x.pma',
      'SingletonLock', 'SingletonCookie', 'Default/Local Storage/leveldb/LOCK', 'Default/IndexedDB/a.indexeddb.leveldb/LOCK',
      'component_crx_cache/x', 'Default/blob_storage/uuid/x', '.org.chromium.Chromium.aBc12']) {
      expect([p, prunedBy(p)]).toEqual([p, expect.any(String)]);
    }
    for (const p of ['Local State', 'Last Version', 'Default/Cookies', 'Default/Login Data', 'Default/Web Data', 'Default/Preferences',
      'Default/Local Storage/leveldb/000003.log', 'Default/IndexedDB/https_x_0.indexeddb.leveldb/000003.log',
      'Default/IndexedDB/https_x_0.indexeddb.blob/1/00/1', 'Default/Service Worker/Database/MANIFEST-000001',
      'Default/Service Worker/ScriptCache/index', 'Default/Session Storage/000003.log', 'Default/TransportSecurity', 'Default/Extensions/abc/1.0/manifest.json']) {
      expect([p, prunedBy(p)]).toEqual([p, null]);
    }
    expect(PRUNED).toContain('Cache');
  });

  test('the Cache API storage goes unless a save keeps it; registrations and scripts stay either way', () => {
    expect(prunedBy('Default/Service Worker/CacheStorage/abc/index', prunePatterns())).toBe('CacheStorage');
    expect(prunedBy('Default/WebStorage/1/CacheStorage/x', prunePatterns())).toBe('CacheStorage');
    expect(prunedBy('Default/Service Worker/CacheStorage/abc/index', prunePatterns(true))).toBeNull();
    expect(prunedBy('Default/Service Worker/ScriptCache/index', prunePatterns())).toBeNull();
  });
});

describe('the Chromium that wrote a profile', () => {
  test('a profile never loads into an older Chromium', () => {
    expect(compareChromiumVersions('155.0.8059.84', '155.0.8059.84')).toBe(0);
    expect(compareChromiumVersions('155.0.8059.84', '155.0.8059.100')).toBeLessThan(0);
    expect(compareChromiumVersions('156.0.1.0', '155.9.9999.99')).toBeGreaterThan(0);
    expect(() => refuseDowngrade('155.0.8059.84', '155.0.8059.84')).not.toThrow();
    expect(() => refuseDowngrade('154.0.7000.1', '155.0.8059.84')).not.toThrow();
    let e: unknown;
    try { refuseDowngrade('159.0.8154.6', '155.0.8059.84'); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(ArchiveError);
    expect([(e as ArchiveError).status, (e as ArchiveError).code]).toEqual([409, 'profile_chromium_newer']);
    expect((e as ArchiveError).message).toMatch(/Chromium 159\.0\.8154\.6, newer than this browser's Chromium 155\.0\.8059\.84/);
  });
});

describe('the seal', () => {
  const pipe = async (data: Uint8Array, t: TransformStream<Uint8Array, Uint8Array>, chunk = 7777) => {
    const parts: Uint8Array[] = [];
    for (let i = 0; i < data.length; i += chunk) parts.push(data.subarray(i, i + chunk));
    const out = new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }).pipeThrough(t));
    return new Uint8Array(await out.arrayBuffer());
  };
  const SEG = 4096;
  const plain = new Uint8Array(3 * SEG + 123).map((_, i) => (i * 31) & 0xff);

  test('round trip under the version\'s AAD, at any length, the stored size as computed', async () => {
    const key = newDataKey();
    const aad = archiveAad('org_a', 'bpf_1', 3);
    for (const n of [0, 1, SEG, 2 * SEG, plain.length]) {
      const sealed = await pipe(plain.subarray(0, n), encryptStream(key, aad, SEG));
      expect(sealed.length).toBe(sealedSize(n, SEG));
      expect(Buffer.from(await pipe(sealed, decryptStream(key, aad)))).toEqual(Buffer.from(plain.subarray(0, n)));
    }
  });

  test('another org, profile or version does not open it; nor does a changed, cut or reordered object', async () => {
    const key = newDataKey();
    const sealed = await pipe(plain, encryptStream(key, archiveAad('org_a', 'bpf_1', 3), SEG));
    for (const aad of [archiveAad('org_b', 'bpf_1', 3), archiveAad('org_a', 'bpf_2', 3), archiveAad('org_a', 'bpf_1', 2)]) {
      await expect(pipe(sealed, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    }
    const aad = archiveAad('org_a', 'bpf_1', 3);
    const flipped = Buffer.from(sealed); flipped[100] ^= 1;
    await expect(pipe(flipped, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    // Cut at a segment boundary: what is left would decrypt, but its last segment is not marked last.
    const cut = sealed.subarray(0, 19 + 2 * (SEG + 16));
    await expect(pipe(cut, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    const s1 = sealed.subarray(19, 19 + SEG + 16), s2 = sealed.subarray(19 + SEG + 16, 19 + 2 * (SEG + 16));
    const swapped = Buffer.concat([sealed.subarray(0, 19), s2, s1, sealed.subarray(19 + 2 * (SEG + 16))]);
    await expect(pipe(swapped, decryptStream(key, aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
    await expect(pipe(sealed, decryptStream(newDataKey(), aad))).rejects.toMatchObject({ code: 'profile_archive_corrupt' });
  });

  test('the data key is sealed with the secrets keyring under the same AAD, and names the keyring key', () => {
    const key = newDataKey();
    const aad = archiveAad('org_a', 'bpf_1', 1);
    const sealed = sealDataKey(key, aad);
    expect(sealed.kid).toMatch(/^[0-9a-f]{16}$/);
    expect(sealed.kid).toBe(secretsKeyId());
    expect(sealed.dek.v).toBe(2);
    expect(JSON.stringify(sealed)).not.toContain(key.toString('base64'));
    expect(openDataKey(sealed.dek, aad).equals(key)).toBe(true);
    expect(() => openDataKey(sealed.dek, archiveAad('org_a', 'bpf_1', 2))).toThrow();
    expect(() => openDataKey(sealed.dek, archiveAad('org_b', 'bpf_1', 1))).toThrow();
  });
});

test('limits: defaults, and each one configurable', () => {
  expect(archiveLimits({})).toEqual({ maxArchiveBytes: 256 << 20, maxUnpackedBytes: 1024 << 20, maxEntries: 200_000, versionsKept: 3 });
  expect(archiveLimits({ PT_BROWSER_PROFILE_ARCHIVE_MAX_BYTES: '1000', PT_BROWSER_PROFILE_UNPACKED_MAX_BYTES: '2000', PT_BROWSER_PROFILE_VERSIONS: '5', PT_BROWSER_PROFILE_MAX_ENTRIES: 'x' }))
    .toEqual({ maxArchiveBytes: 1000, maxUnpackedBytes: 2000, maxEntries: 200_000, versionsKept: 5 });
});

test('the archives the giga check uploads are what it says: two usable profiles and one with a path outside', async () => {
  const src = readFileSync(join(import.meta.dir, '../../../../verify/giga/checks_browsers_full_profile.py'), 'utf8');
  const blob = (name: string) => Buffer.from(new RegExp(`${name} = base64\\.b64decode\\(\\s*"([A-Za-z0-9+/=]+)"\\)`).exec(src)![1], 'base64');
  for (const name of ['_ARCHIVE_A', '_ARCHIVE_B']) expect((await inspectArchive([blob(name)], LIMITS)).chromiumVersion).toBe('155.0.8059.84');
  expect((await refusal(blob('_ARCHIVE_TRAVERSAL'))).message).toMatch(/leaves the profile directory/);
});

// ── review findings: what GNU tar would read differently, and decompression cost ──

/** Two entries GNU tar would unpack if the parser skipped them as a body: a link out of the profile and a hidden file. */
const hidden = Buffer.concat([header('Default/evil', '2', 0, 0o777, '/etc'), header('Default/smuggled', '0', 0, 0o644)]);

describe('archives GNU tar reads differently from the checker are refused', () => {
  test('(a) a directory entry with a size: GNU tar reads its "body" as more entries', async () => {
    const e = await refusal(zst(tar([...PROFILE, { name: 'Default/x/', type: '5', size: hidden.length, raw: hidden }])));
    expect([e.code, e.message]).toEqual(['archive_invalid', expect.stringMatching(/"Default\/x" is a directory with a size/)]);
  });
  test('(b) a top-level Singleton link with a size, and Singleton links at all', async () => {
    expect((await refusal(zst(tar([...PROFILE, { name: 'SingletonLock', type: '2', link: 'host-1', size: hidden.length, raw: hidden }])))).message)
      .toMatch(/symbolic link/);
    expect((await refusal(zst(tar([...PROFILE, { name: './SingletonLock', type: '2', link: 'host-1234' }])))).message)
      .toMatch(/symbolic link.*close Chromium before archiving/);
  });
  test('(c) a pax path and a GNU long name on one entry', async () => {
    const e = await refusal(zst(tar([...PROFILE, { name: 'SingletonLock', type: '0', body: 'x', pax: { path: 'Default/evil' }, gnuLong: true }])));
    expect(e.message).toMatch(/both a pax path and a GNU long name/);
  });
  test('(d) a global pax header', async () => {
    const e = await refusal(zst(tar([...PROFILE, { name: 'Default/after', body: 'x', pax: { path: 'Default/evil' }, paxGlobal: true }])));
    expect(e.message).toMatch(/global pax header/);
  });
  test('(e) GNU sparse and other GNU pax keys', async () => {
    const e = await refusal(zst(tar([...PROFILE, { name: 'Default/ok', body: 'x', pax: { path: 'Default/ok', 'GNU.sparse.name': 'Default/renamed' } }])));
    expect(e.message).toMatch(/pax key GNU\.sparse\.name/);
  });
  test('a regular file whose name ends in a slash (old tars read it as a directory) and a second long name', async () => {
    expect((await refusal(zst(tar([...PROFILE, { name: 'Default/d/', type: '0', size: hidden.length, raw: hidden }])))).message).toMatch(/ends in a slash/);
    const twoNames = Buffer.concat([tar(PROFILE, false), header('././@LongLink', 'L', 8, 0o644), Buffer.from('Default/a'.padEnd(512, '\0')),
      header('././@LongLink', 'L', 8, 0o644), Buffer.from('Default/b'.padEnd(512, '\0')), header('x', '0', 0, 0o644), Buffer.alloc(1024)]);
    expect((await refusal(zst(twoNames))).message).toMatch(/two GNU long names/);
  });
});

describe('decompression stays cheap', () => {
  test('a zstd frame with a window over 8 MiB (zstd --long, --ultra) is refused before it is decoded', async () => {
    const z = createZstdCompress({ params: { [zc.ZSTD_c_windowLog]: 27, [zc.ZSTD_c_enableLongDistanceMatching]: 1 } });
    const parts: Buffer[] = [];
    z.on('data', (d: Buffer) => parts.push(d));
    const ended = new Promise((r) => z.on('end', r));
    z.end(tar(PROFILE));
    await ended;
    const e = await refusal(Buffer.concat(parts));
    expect(e.message).toMatch(/window over 8 MiB.*zstd -19 or lower/);
  });
  test('padding after the end of the archive is capped at one tar record (10 KiB): a stream of zeros is refused', async () => {
    expect((await inspectArchive([zst(Buffer.concat([tar(PROFILE), Buffer.alloc(10240 - 1024)]))], LIMITS)).files).toBe(4);
    const e = await refusal(zst(Buffer.concat([tar(PROFILE), Buffer.alloc(2 << 20)])), { ...LIMITS, maxUnpackedBytes: 64 << 20 });
    expect(e.message).toMatch(/more than 10240 bytes follow the end of the archive/);
  });
  test('an archive the way a capture writes it (node zstd, level 3, no size given) passes', async () => {
    const z = createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 3 } });
    const parts: Buffer[] = [];
    z.on('data', (d: Buffer) => parts.push(d));
    const ended = new Promise((r) => z.on('end', r));
    z.end(tar([...PROFILE, { name: 'Default/blob', body: randomBytes(3 << 20) }]));
    await ended;
    expect((await inspectArchive([Buffer.concat(parts)], { ...LIMITS, maxArchiveBytes: 8 << 20, maxUnpackedBytes: 16 << 20 })).files).toBe(5);
  });
});

// ── second review: strict pax records and dot components ──

/** A raw pax header body, exactly as given (the fixture's writer would make it well formed). */
const rawPax = (records: string) => {
  const b = Buffer.from(records);
  return Buffer.concat([header('PaxHeader', 'x', b.length, 0o644), b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
};
const withPax = (records: string) => zst(Buffer.concat([tar(PROFILE, false), rawPax(records), header('Default/f', '0', 0, 0o644), hidden, Buffer.alloc(1024)]));

describe('pax records are read strictly, as GNU tar reads them', () => {
  test('a record without key=value, a size that is not decimal digits, a length that does not match, a key twice: each refused', async () => {
    expect((await refusal(withPax('8 nokey\n13 size=1024\n'))).message).toMatch(/pax record has no key=value/);
    expect((await refusal(withPax('15 size=0x0400\n'))).message).toMatch(/pax size "0x0400" is not a decimal number/);
    expect((await refusal(withPax('99 size=1024\n'))).message).toMatch(/pax record is malformed/);
    expect((await refusal(withPax('13 size=1024\n13 size=1536\n'))).message).toMatch(/pax key size twice/);
  });
  test('a well-formed pax header still reads', async () => {
    const long = `Default/IndexedDB/${'d'.repeat(150)}/000003.log`;
    expect((await inspectArchive([zst(tar([...PROFILE, { name: 'short', body: 'x', pax: { path: long, mtime: '1764700000.5' } }]))], LIMITS)).files).toBe(5);
  });
});

describe('dot components', () => {
  test('a "." or ".." anywhere but a leading ./ is refused, a trailing /. included', async () => {
    for (const name of ['Default/d/.', 'Default/./x', 'Default//x', './Default/../x']) {
      expect([name, (await refusal(zst(tar([...PROFILE, { name, body: 'x' }])))).code]).toEqual([name, 'archive_invalid']);
    }
    expect(() => checkedPath('Default/d/.')).toThrow(/"\." component/);
  });
});

test('a decompression ratio over 200 past the first 64 MiB is refused (a large file of zeros inside the tar)', async () => {
  const e = await refusal(zst(Buffer.concat([tar(PROFILE, false), header('Default/zeros', '0', 96 << 20, 0o644), Buffer.alloc(96 << 20), Buffer.alloc(1024)])), { ...LIMITS, maxUnpackedBytes: 512 << 20 }, 1 << 20);
  expect(e.message).toMatch(/unpacks to more than 200 times its size/);
});
