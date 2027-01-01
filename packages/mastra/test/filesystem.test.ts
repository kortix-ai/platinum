import { describe, expect, test } from 'bun:test';
import {
  DirectoryNotEmptyError, DirectoryNotFoundError, FileExistsError, FileNotFoundError, IsDirectoryError,
  NotDirectoryError, StaleFileError,
} from '@mastra/core/workspace';
import { PlatinumSandbox } from '../src/index.js';
import { MAX_UPLOAD_PART_BYTES } from '../src/filesystem.js';
import { FakePlatinumApi } from './fake-api.js';

function setup() {
  const api = new FakePlatinumApi();
  const sandbox = new PlatinumSandbox({ client: api.client() });
  return { api, sandbox, fs: sandbox.filesystem, disk: () => api.live()[0]! };
}

describe('PlatinumSandboxFilesystem', () => {
  test('starts the sandbox lazily; relative paths resolve against the working directory', async () => {
    const { fs, sandbox, disk } = setup();
    expect(sandbox.status).toBe('pending');
    await fs.writeFile('src/app.py', 'print("hi")\n');
    expect(sandbox.status).toBe('running');
    expect(disk().files.get('/workspace/src/app.py')!.toString()).toBe('print("hi")\n');
    expect(await fs.readFile('/workspace/src/app.py', { encoding: 'utf-8' })).toBe('print("hi")\n');
    const raw = await fs.readFile('src/app.py');
    expect(Buffer.isBuffer(raw)).toBe(true);
    expect(await fs.getCommandCwd()).toBe('/workspace');
  });

  test('stat, exists and readdir', async () => {
    const { fs } = setup();
    await fs.writeFile('/data/a.txt', 'aaa');
    await fs.writeFile('/data/b.py', 'b');
    await fs.mkdir('/data/sub');
    await fs.writeFile('/data/sub/c.txt', 'cc');
    expect(await fs.exists('/data/a.txt')).toBe(true);
    expect(await fs.exists('/data/nope')).toBe(false);
    expect(await fs.stat('/data/a.txt')).toMatchObject({ name: 'a.txt', path: '/data/a.txt', type: 'file', size: 3, mimeType: 'text/plain' });
    expect(await fs.stat('/data/sub')).toMatchObject({ type: 'directory', size: 0 });
    const top = await fs.readdir('/data');
    expect(top.map((e) => [e.name, e.type]).sort()).toEqual([['a.txt', 'file'], ['b.py', 'file'], ['sub', 'directory']]);
    expect((await fs.readdir('/data', { extension: '.txt' })).map((e) => e.name).sort()).toEqual(['a.txt', 'sub']);
    const all = await fs.readdir('/data', { recursive: true });
    expect(all.map((e) => e.name).sort()).toEqual(['a.txt', 'b.py', 'sub', 'sub/c.txt']);
    const walked = await fs.walk('/data');
    expect(walked.find((e) => e.path === 'sub/c.txt')).toMatchObject({ name: 'c.txt', type: 'file', size: 2 });
  });

  test('missing paths, directories and files map onto Mastra errors', async () => {
    const { fs } = setup();
    await fs.writeFile('/d/f.txt', 'x');
    await expect(fs.readFile('/d/missing.txt')).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(fs.readFile('/d')).rejects.toBeInstanceOf(IsDirectoryError);
    await expect(fs.stat('/d/missing')).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(fs.readdir('/nope')).rejects.toBeInstanceOf(DirectoryNotFoundError);
    await expect(fs.readdir('/d/f.txt')).rejects.toBeInstanceOf(NotDirectoryError);
    await expect(fs.readdir('/nope', { recursive: true })).rejects.toBeInstanceOf(DirectoryNotFoundError);
    await expect(fs.writeFile('/d', 'x')).rejects.toBeInstanceOf(IsDirectoryError);
    await expect(fs.writeFile('/d/f.txt/under', 'x')).rejects.toBeInstanceOf(NotDirectoryError);
    await expect(fs.writeFile('/new/dir/x.txt', 'x', { recursive: false })).rejects.toBeInstanceOf(DirectoryNotFoundError);
    await expect(fs.mkdir('/deep/a/b', { recursive: false })).rejects.toBeInstanceOf(DirectoryNotFoundError);
    await expect(fs.mkdir('/d/f.txt')).rejects.toBeInstanceOf(FileExistsError);
    await expect(fs.deleteFile('/d/missing')).rejects.toBeInstanceOf(FileNotFoundError);
    await fs.deleteFile('/d/missing', { force: true });
    await expect(fs.deleteFile('/d')).rejects.toBeInstanceOf(IsDirectoryError);
    await expect(fs.rmdir('/d')).rejects.toBeInstanceOf(DirectoryNotEmptyError);
    await expect(fs.rmdir('/d/f.txt')).rejects.toBeInstanceOf(NotDirectoryError);
    await expect(fs.rmdir('/gone')).rejects.toBeInstanceOf(DirectoryNotFoundError);
    await fs.rmdir('/gone', { force: true });
    await fs.rmdir('/d', { recursive: true });
    expect(await fs.exists('/d')).toBe(false);
  });

  test('no-clobber write, append, copy and move run as guest scripts', async () => {
    const { fs, disk } = setup();
    await fs.writeFile('/w/a.txt', 'one');
    await expect(fs.writeFile('/w/a.txt', 'two', { overwrite: false })).rejects.toBeInstanceOf(FileExistsError);
    await fs.writeFile('/w/b.txt', 'bee', { overwrite: false });
    expect(disk().files.get('/w/b.txt')!.toString()).toBe('bee');
    await fs.appendFile('/w/a.txt', '+more');
    expect(await fs.readFile('/w/a.txt', { encoding: 'utf-8' })).toBe('one+more');
    await expect(fs.appendFile('/w', 'x')).rejects.toBeInstanceOf(IsDirectoryError);
    await fs.copyFile('/w/a.txt', '/w2/copy.txt');
    expect(await fs.readFile('/w2/copy.txt', { encoding: 'utf-8' })).toBe('one+more');
    await expect(fs.copyFile('/w/missing', '/w/x')).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(fs.copyFile('/w', '/w3')).rejects.toBeInstanceOf(IsDirectoryError);
    await fs.copyFile('/w', '/w3', { recursive: true });
    expect(await fs.exists('/w3/b.txt')).toBe(true);
    await expect(fs.copyFile('/w/a.txt', '/w/b.txt', { overwrite: false })).rejects.toBeInstanceOf(FileExistsError);
    await fs.moveFile('/w/b.txt', '/w/moved.txt');
    expect(await fs.exists('/w/b.txt')).toBe(false);
    expect(await fs.readFile('/w/moved.txt', { encoding: 'utf-8' })).toBe('bee');
    await expect(fs.moveFile('/w/a.txt', '/w/moved.txt', { overwrite: false })).rejects.toBeInstanceOf(FileExistsError);
    // No temp files are left behind.
    expect([...disk().files.keys()].filter((f) => f.includes('mastra-tmp'))).toEqual([]);
  });

  test('a write with a stale expectedMtime is refused', async () => {
    const { fs } = setup();
    await fs.writeFile('/m.txt', 'v1');
    const { modifiedAt } = await fs.stat('/m.txt');
    await fs.writeFile('/m.txt', 'v2', { expectedMtime: modifiedAt });
    await expect(fs.writeFile('/m.txt', 'v3', { expectedMtime: new Date(1) })).rejects.toBeInstanceOf(StaleFileError);
  });

  test('a payload past one request is uploaded in parts and joined in the guest', async () => {
    const { api, fs, disk } = setup();
    const big = Buffer.alloc(MAX_UPLOAD_PART_BYTES + 10, 7);
    await fs.writeFile('/big.bin', big);
    expect(api.count('PUT', /\/files$/)).toBe(2);
    expect(disk().files.get('/big.bin')!.byteLength).toBe(big.byteLength);
    expect([...disk().files.keys()].some((f) => f.includes('part-'))).toBe(false);
  });
});
