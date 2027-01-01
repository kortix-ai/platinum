// `pt app deploy .`: what of a folder is sent, and what its Dockerfile says about it.
import { spawn } from 'node:child_process';
import { constants, lstatSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { CliError } from '../context';
import { APP_FILE } from './appConfig';

/** Past this the upload is almost always something that was not meant to be in it. */
const MAX_BYTES = 1024 ** 3;
/** What the API accepts of a static site (apps/api/src/apps/siteUpload.ts): files, bytes of one, bytes of all, packed or not. */
const STATIC = { files: 10_000, fileBytes: 50 * 1024 ** 2, bytes: 250 * 1024 ** 2 } as const;

/** Whether the argument of `pt app deploy` is a folder rather than an app id: a path, as `cd` would read one. */
export const isFolder = (arg: string): boolean => /^\.{0,2}([\\/]|$)/.test(arg) || /^[A-Za-z]:[\\/]/.test(arg) || arg.includes('/');

/** The app a folder is deployed as when none is named: the folder's name as a DNS label. */
export function slugOf(dir: string): string {
  const slug = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 63).replace(/^-+|-+$/g, '');
  if (!slug) throw new CliError('this folder\'s name cannot be an app name', 'name the app with --app my-app');
  return slug;
}

/** Whether there is a folder, or a link to one: `current -> releases/42` is deployed as what it points at. */
export const isFolderHere = (dir: string): boolean => !!statSync(dir, { throwIfNoEntry: false })?.isDirectory();
export function mustBeFolder(dir: string): void {
  if (!isFolderHere(dir)) throw new CliError(`${dir} is not a folder`);
}

/** The Dockerfile's text, or null: with none, and none named, Railpack plans the build. `at`: where platinum.toml names it. */
export function dockerfileOf(dir: string, file?: string, at = ''): string | null {
  const name = file ?? 'Dockerfile', path = join(dir, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (file === undefined) return null;
    throw new CliError(`${at || '--'}dockerfile names a file that is not in the folder`, 'name one that is, or leave it out to deploy without a Dockerfile');
  }
  // It is there, and no Dockerfile: not a folder without one.
  const what = statSync(path, { throwIfNoEntry: false });
  if (!what?.isFile()) throw new CliError(`${name} is ${what?.isDirectory() ? 'a folder' : what ? 'no regular file' : 'a link to nothing'}, not a Dockerfile`, 'rename it, or name another file with --dockerfile');
  return readFileSync(path, 'utf8');
}

/** The Dockerfile must be among the files that are sent: without it something else would build the folder, or nothing. */
export function mustBeSent(files: string[], file = 'Dockerfile'): void {
  const name = posix.normalize(file);
  if (!files.includes(name)) throw new CliError(`${name} is in the folder but not among the files that are sent`, 'git ignores it, or spells its name another way: `git check-ignore -v` says which rule. Take it out of .gitignore');
}

/** The port of the last EXPOSE that is a number (`3000`, `3000/tcp`, the first of `3000-3010`), and is not one of `beside`: the
 *  ports it has beside its main one. In range or not is for the check of what is sent. */
export function exposedPort(dockerfile: string, beside: number[] = []): number | undefined {
  const ports = [...dockerfile.matchAll(/^\s*EXPOSE[ \t]+(\S+)/gim)].flatMap((m) => /^(\d+)(?:-\d+)?(?:\/\w+)?$/.exec(m[1]!)?.[1] ?? []).map(Number).filter((p) => !beside.includes(p));
  return ports.at(-1);
}

/** Files that hold credentials on a developer's machine. `.env.example` and its like are documentation. */
export const isEnvFile = (path: string): boolean => {
  const name = path.split('/').at(-1)!;
  return /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);
};

async function run(cmd: string, args: string[], cwd: string, input?: string): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((done, fail) => {
    // COPYFILE_DISABLE: macOS tar otherwise adds a ._ file beside every file with extended attributes.
    const p = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const out: Buffer[] = []; let err = '';
    p.stdout.on('data', (b) => out.push(b));
    p.stderr.on('data', (b) => { err += b; });
    p.on('error', fail);
    p.on('close', (code) => done({ code: code ?? 1, out: Buffer.concat(out), err }));
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}

/**
 * What to send, relative to `dir`: in a git checkout the files git would commit (so .gitignore holds), committed or
 * not; elsewhere everything but node_modules and .git. Never an env file, by its name or because it is `envFile`, the one the
 * deploy reads its variables from: those are set on the app.
 */
export async function filesOf(dir: string, envFile?: string): Promise<{ files: string[]; left: string[] }> {
  const git = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], dir).catch(() => null);
  let all: string[];
  if (git?.code === 0) {
    all = [...new Set(git.out.toString('utf8').split('\0').filter(Boolean))];
  } else {
    const walk = async (at: string): Promise<string[]> => (await Promise.all((await readdir(join(dir, at), { withFileTypes: true }))
      .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
      .map((e) => { const p = at ? `${at}/${e.name}` : e.name; return e.isDirectory() ? walk(p) : [p]; }))).flat();
    all = await walk('');
  }
  // git still lists a tracked file that was deleted.
  const there = all.filter((f) => lstatSync(join(dir, f), { throwIfNoEntry: false })).sort();
  // The file itself, under whatever name: a link to it, or a hard link, which is as much the file as the other.
  const idOf = (f: string) => { try { const s = statSync(f, { bigint: true }); return `${s.dev} ${s.ino}`; } catch { return null; } };
  const secret = envFile === undefined ? null : idOf(envFile), same = (f: string) => secret !== null && idOf(join(dir, f)) === secret;
  const left = there.filter((f) => isEnvFile(f) || same(f));
  return { files: there.filter((f) => !left.includes(f)), left };
}

/** The folder as the .tar.gz a build reads. */
export async function pack(dir: string, check: (files: string[]) => void = () => {}, envFile?: string): Promise<{ bytes: Buffer; files: number; left: string[] }> {
  const { files, left } = await filesOf(dir, envFile);
  if (!files.length) throw new CliError(`there is nothing to deploy in ${resolve(dir)}`);
  check(files);
  const tmp = await mkdtemp(join(tmpdir(), 'pt-app-'));
  try {
    const out = join(tmp, 'context.tar.gz');
    // Names on stdin, each under ./ so that none reads as an option.
    const r = await run('tar', ['-czf', out, '--null', '-T', '-'], dir, files.map((f) => `./${f}\0`).join(''))
      .catch((e) => { throw new CliError(`tar did not run: ${e.message}`); });
    if (r.code !== 0) throw new CliError(`packing the folder failed: ${r.err.trim().split('\n')[0] || `tar exited ${r.code}`}`);
    const { size } = await stat(out);
    if (size > MAX_BYTES) throw new CliError(`the folder packs to ${(size / 1024 ** 2).toFixed(0)} MB; the limit is ${MAX_BYTES / 1024 ** 2} MB`, 'leave large files out with .gitignore');
    return { bytes: await readFile(out), files: files.length, left };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

/** One regular file's tar header, and before it, when the name does not fit, a pax one that has it. */
function tarHeader(name: string, size: number, type = '0'): Buffer {
  const h = Buffer.alloc(512), long = Buffer.byteLength(name) > 100;
  h.write(long ? 'long-name' : name, 0);
  h.write('0000644\0' + '0000000\0'.repeat(2) + `${size.toString(8).padStart(11, '0')}\0` + `${'0'.repeat(11)}\0` + ' '.repeat(8) + type, 100, 'latin1');
  h.write('ustar\x0000', 257, 'latin1');
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  if (!long) return h;
  const rest = Buffer.byteLength(` path=${name}\n`);
  let n = rest + 1;
  while (String(n).length + rest !== n) n++;
  const record = Buffer.from(`${n} path=${name}\n`);
  return Buffer.concat([tarHeader('pax', record.length, 'x'), record, Buffer.alloc(-record.length & 511), h]);
}

const ONLY = 'deploy only the build output folder';
const tooMuch = () => new CliError(`the folder's files are more than ${STATIC.bytes / 1024 ** 2} MB, which is the limit`, ONLY);

/**
 * The files of a static site: every one in the folder, as a build output folder is usually one .gitignore names. More
 * than the API takes is refused on the way, before the rest is looked at or a byte is read. Left out, and named: env
 * files, the platinum.toml this deploy reads, and what is no regular file (a symbolic link could point anywhere).
 */
async function siteFilesOf(dir: string): Promise<{ files: string[]; left: string[]; links: string[] }> {
  const files: string[] = [], left: string[] = [], links: string[] = [];
  let bytes = 0;
  const walk = async (at: string): Promise<void> => {
    for (const e of (await readdir(join(dir, at), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const path = at ? `${at}/${e.name}` : e.name;
      if (e.isDirectory()) { await walk(path); continue; }
      if (path === APP_FILE || isEnvFile(path)) { left.push(path); continue; }
      if (!e.isFile()) { links.push(path); continue; }
      const { size } = lstatSync(join(dir, path));
      if (files.push(path) > STATIC.files) throw new CliError(`the folder has more than ${STATIC.files.toLocaleString('en')} files, which is the limit`, ONLY);
      if (size > STATIC.fileBytes) throw new CliError(`${path} is ${Math.ceil(size / 1024 ** 2)} MB; the limit is ${STATIC.fileBytes / 1024 ** 2} MB a file`);
      if ((bytes += size) > STATIC.bytes) throw tooMuch();
    }
  };
  await walk('');
  return { files, left, links };
}

/** A file as siteFilesOf found it: a build still running may have put a link, or something larger, in its place. */
async function readAsChecked(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const now = await file.stat();
    if (!now.isFile() || now.size > STATIC.fileBytes) throw new Error('it changed while the folder was read');
    return await file.readFile();
  } finally { await file.close(); }
}

/**
 * The files of a static site, served as they are, as the .tar.gz the API
 * unpacks. Written here and not by `tar`, whose archives differ: each file is
 * in it with its own bytes, one hard-linked to another too, and nothing else is.
 */
export async function packStatic(dir: string): Promise<{ bytes: Buffer; files: number; left: string[]; links: string[] }> {
  const { files, left, links } = await siteFilesOf(dir);
  if (!files.length) throw new CliError(`there is nothing to deploy in ${resolve(dir)}`);
  const out: Buffer[] = [];
  let size = 0, read = 0;
  await pipeline(async function* () {
    for (const f of files) {
      const bytes = await readAsChecked(join(dir, f)).catch((e) => { throw new CliError(`${f} cannot be read: ${e.code ?? e.message}`); });
      if ((read += bytes.length) > STATIC.bytes) throw tooMuch(); // they grew since they were looked at
      yield tarHeader(f, bytes.length);
      if (bytes.length) yield bytes;
      if (bytes.length & 511) yield Buffer.alloc(-bytes.length & 511);
    }
    yield Buffer.alloc(1024);
  }, createGzip(), async (gz) => {
    for await (const b of gz) {
      out.push(b as Buffer);
      size += (b as Buffer).length;
      // Files that do not compress come out a little larger than they are.
      if (size > STATIC.bytes) throw new CliError(`the folder packs to more than ${STATIC.bytes / 1024 ** 2} MB, which is the limit`, ONLY);
    }
  });
  return { bytes: Buffer.concat(out), files: files.length, left, links };
}
