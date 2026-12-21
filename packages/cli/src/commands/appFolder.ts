// `pt app deploy .`: what of a folder is sent, and what its Dockerfile says about it.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { CliError } from '../context';

/** Past this the upload is almost always something that was not meant to be in it. */
const MAX_BYTES = 1024 ** 3;
/** What the API accepts of a static site's .tar.gz (apps/api/src/apps/staticSites.ts). */
const MAX_STATIC_BYTES = 250 * 1024 ** 2;

/** Whether the argument of `pt app deploy` is a folder rather than an app id: a path, as `cd` would read one. */
export const isFolder = (arg: string): boolean => /^\.{0,2}([\\/]|$)/.test(arg) || /^[A-Za-z]:[\\/]/.test(arg) || arg.includes('/');

/** The app a folder is deployed as when none is named: the folder's name as a DNS label. */
export function slugOf(dir: string): string {
  const slug = basename(resolve(dir)).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 63).replace(/^-+|-+$/g, '');
  if (!slug) throw new CliError('this folder\'s name cannot be an app name', 'name the app with --app my-app');
  return slug;
}

/** The Dockerfile's text. The build needs one: a folder is not looked at for a framework. */
export function dockerfileOf(dir: string, file = 'Dockerfile'): string {
  if (!existsSync(dir) || !lstatSync(resolve(dir)).isDirectory()) throw new CliError(`${dir} is not a folder`);
  const path = join(dir, file);
  if (!existsSync(path)) throw new CliError(`there is no ${file} in ${resolve(dir)}`, 'add one (a coding agent can write it), or name another with --dockerfile');
  return readFileSync(path, 'utf8');
}

/** The port of the last EXPOSE that names one as a number. */
export function exposedPort(dockerfile: string): number | undefined {
  const ports = [...dockerfile.matchAll(/^\s*EXPOSE\s+(\d+)/gim)].map((m) => Number(m[1]));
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
 * not; elsewhere everything but node_modules and .git. Never an env file: those are set with --secret.
 * `git: false` (a static site): every file, as a build output folder is usually one .gitignore names.
 */
export async function filesOf(dir: string, o: { git?: boolean } = {}): Promise<{ files: string[]; left: string[] }> {
  const git = o.git === false ? null : await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], dir).catch(() => null);
  let all: string[];
  if (git?.code === 0) {
    all = [...new Set(git.out.toString('utf8').split('\0').filter(Boolean))];
  } else {
    const { readdir } = await import('node:fs/promises');
    const walk = async (at: string): Promise<string[]> => (await Promise.all((await readdir(join(dir, at), { withFileTypes: true }))
      .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
      .map((e) => { const p = at ? `${at}/${e.name}` : e.name; return e.isDirectory() ? walk(p) : [p]; }))).flat();
    all = await walk('');
  }
  // git still lists a tracked file that was deleted.
  const there = all.filter((f) => lstatSync(join(dir, f), { throwIfNoEntry: false })).sort();
  return { files: there.filter((f) => !isEnvFile(f)), left: there.filter(isEnvFile) };
}

/**
 * The folder as the .tar.gz a build reads. `static`: the files of a static site, served as they are; only regular
 * files, so a link (which the API refuses) is left out and named in `links`.
 */
export async function pack(dir: string, o: { static?: boolean } = {}): Promise<{ bytes: Buffer; files: number; left: string[]; links: string[] }> {
  if (!existsSync(dir) || !lstatSync(resolve(dir)).isDirectory()) throw new CliError(`${dir} is not a folder`);
  const all = await filesOf(dir, { git: !o.static });
  const links = o.static ? all.files.filter((f) => !lstatSync(join(dir, f)).isFile()) : [];
  const files = links.length ? all.files.filter((f) => !links.includes(f)) : all.files;
  const left = all.left;
  if (!files.length) throw new CliError(`there is nothing to deploy in ${resolve(dir)}`);
  const max = o.static ? MAX_STATIC_BYTES : MAX_BYTES;
  const tmp = await mkdtemp(join(tmpdir(), 'pt-app-'));
  try {
    const out = join(tmp, 'context.tar.gz');
    // Names on stdin, each under ./ so that none reads as an option.
    const r = await run('tar', ['-czf', out, '--null', '-T', '-'], dir, files.map((f) => `./${f}\0`).join(''))
      .catch((e) => { throw new CliError(`tar did not run: ${e.message}`); });
    if (r.code !== 0) throw new CliError(`packing the folder failed: ${r.err.trim().split('\n')[0] || `tar exited ${r.code}`}`);
    const { size } = await stat(out);
    if (size > max) throw new CliError(`the folder packs to ${(size / 1024 ** 2).toFixed(0)} MB; the limit is ${max / 1024 ** 2} MB`, o.static ? 'deploy only the build output folder' : 'leave large files out with .gitignore');
    return { bytes: await readFile(out), files: files.length, left, links };
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
