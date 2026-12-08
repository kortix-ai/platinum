// `pt vol mount`: the ptfs binary it runs is the release build for this
// machine, verified against the release's SHA256SUMS before it is installed,
// and the API key never appears in ptfs's arguments.
import { describe, test, expect, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findPtfs, mountState, ptfsArgs, ptfsAsset, sumFor } from '../src/commands/volumeMount';

describe('ptfsAsset', () => {
  test('names the build for each supported machine', () => {
    expect(ptfsAsset('darwin', 'arm64')).toBe('ptfs-darwin-arm64');
    expect(ptfsAsset('darwin', 'x64')).toBe('ptfs-darwin-amd64');
    expect(ptfsAsset('linux', 'x64')).toBe('ptfs-linux-amd64');
    expect(ptfsAsset('linux', 'arm64')).toBe('ptfs-linux-arm64');
  });
  test('refuses the rest', () => {
    expect(() => ptfsAsset('win32', 'x64')).toThrow(/no ptfs build/);
    expect(() => ptfsAsset('linux', 'ia32')).toThrow(/no ptfs build/);
  });
});

test('sumFor reads sha256sum output', () => {
  const sums = `${'a'.repeat(64)}  ptfs-linux-amd64\n${'b'.repeat(64)} *ptfs-darwin-arm64\n`;
  expect(sumFor(sums, 'ptfs-linux-amd64')).toBe('a'.repeat(64));
  expect(sumFor(sums, 'ptfs-darwin-arm64')).toBe('b'.repeat(64));
  expect(sumFor(sums, 'ptfs-linux-arm64')).toBeNull();
});

describe('findPtfs from a release', () => {
  const dirs: string[] = [];
  const saved = process.env.PT_PTFS_BIN;
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    if (saved === undefined) delete process.env.PT_PTFS_BIN; else process.env.PT_PTFS_BIN = saved;
  });
  const release = (files: Record<string, Uint8Array | string>, seen: string[]) => (async (url: string) => {
    seen.push(url);
    const name = url.split('/').pop()!;
    const body = files[name];
    return body === undefined ? new Response('nope', { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;

  test('downloads, verifies and installs the build once', async () => {
    delete process.env.PT_PTFS_BIN;
    const dir = mkdtempSync(join(tmpdir(), 'ptfs-install-')); dirs.push(dir);
    const bin = new TextEncoder().encode('#!/bin/sh\necho ptfs\n');
    const asset = ptfsAsset();
    const seen: string[] = [];
    const f = release({ SHA256SUMS: `${createHash('sha256').update(bin).digest('hex')}  ${asset}\n`, [asset]: bin }, seen);
    const path = await findPtfs({ version: '9.9.9', base: 'https://example.test/dl', fetchImpl: f, dir });
    expect(path).toBe(join(dir, 'ptfs'));
    expect(readFileSync(path, 'utf8')).toBe('#!/bin/sh\necho ptfs\n');
    expect(statSync(path).mode & 0o111).not.toBe(0);
    expect(seen).toEqual(['https://example.test/dl/ptfs-v9.9.9/SHA256SUMS', `https://example.test/dl/ptfs-v9.9.9/${asset}`]);
    await findPtfs({ version: '9.9.9', base: 'https://example.test/dl', fetchImpl: f, dir });
    expect(seen.length).toBe(2); // cached: no second download
  });

  test('a build that does not match its checksum is not installed', async () => {
    delete process.env.PT_PTFS_BIN;
    const dir = mkdtempSync(join(tmpdir(), 'ptfs-install-')); dirs.push(dir);
    const asset = ptfsAsset();
    const f = release({ SHA256SUMS: `${'0'.repeat(64)}  ${asset}\n`, [asset]: 'tampered' }, []);
    await expect(findPtfs({ version: '9.9.9', base: 'https://example.test/dl', fetchImpl: f, dir })).rejects.toThrow(/does not match its checksum/);
    expect(existsSync(join(dir, 'ptfs'))).toBe(false);
  });

  test('a release without this build says so', async () => {
    delete process.env.PT_PTFS_BIN;
    const dir = mkdtempSync(join(tmpdir(), 'ptfs-install-')); dirs.push(dir);
    const f = release({ SHA256SUMS: `${'0'.repeat(64)}  ptfs-plan9-mips\n` }, []);
    await expect(findPtfs({ version: '9.9.9', base: 'https://example.test/dl', fetchImpl: f, dir })).rejects.toThrow(/does not list/);
  });

  test('PT_PTFS_BIN wins', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptfs-install-')); dirs.push(dir);
    process.env.PT_PTFS_BIN = process.execPath;
    expect(await findPtfs({ dir, fetchImpl: (() => { throw new Error('no download'); }) as any })).toBe(process.execPath);
  });
});

test('ptfs arguments carry the volume and folder, never the key', () => {
  const argv = ptfsArgs({ apiUrl: 'https://api.example.test' }, 'data', '/tmp/data', { readOnly: true, at: 'v1' });
  expect(argv).toEqual(['mount', '--api', 'https://api.example.test', '--read-only', '--at', 'v1', 'data', '/tmp/data']);
  expect(argv.join(' ')).not.toMatch(/pt_live|key|token/i);
});

test('each mount folder has its own state folder', () => {
  expect(mountState('/tmp/a')).not.toBe(mountState('/tmp/b'));
  expect(mountState('/tmp/a')).toBe(mountState('/tmp/a/'));
});
