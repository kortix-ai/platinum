// `--env-file`: what a .env file sets on an app, and what is refused, by its line and never with a word of it.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDotenv } from '../../../apps/web/lib/dotenv';
import { parseEnvFile } from '../src/commands/appEnvFile';

const refusal = (text: string) => { try { parseEnvFile(text, '.env'); return null; } catch (e: any) { return `${e.message} | ${e.hint ?? ''}`; } };

test('a file reads as the same text pasted into the dashboard', () => {
  const text = ['\uFEFF# the shop', '', 'A=1', 'export B="x y" # note', "C='$HOME #1'", 'D=a=b', 'E=1 # trailing', 'F="say \\"hi\\"\\nbye"', ' G = spaced ', 'H=hello world', 'I=#5', 'J=', 'K="A=1 B=2"'].join('\r\n');
  const read = parseEnvFile(text, '.env');
  expect(read).toEqual({ A: '1', B: 'x y', C: '$HOME #1', D: 'a=b', E: '1', F: 'say "hi"\nbye', G: 'spaced', H: 'hello world', I: '#5', J: '', K: 'A=1 B=2' });
  expect(Object.fromEntries(parseDotenv(text.slice(1))!.map((p) => [p.key, p.value]))).toEqual(read);
});

test('in double quotes \\n, \\" and \\\\ stand for a line break, a quote and a backslash, each read once; nothing else does', () => {
  const B = '\\';
  for (const [written, value] of [
    [`C:${B}${B}new`, `C:${B}new`], [`a${B}nb`, 'a\nb'], [`a${B}${B}${B}nb`, `a${B}\nb`], [`a${B}${B}${B}${B}nb`, `a${B}${B}nb`],
    [`say ${B}"hi${B}"`, 'say "hi"'], [`end${B}${B}`, `end${B}`], [`${B}${B}${B}"`, `${B}"`], [`${B}t${B}d${B}$`, `${B}t${B}d${B}$`],
  ] as const) expect([written, parseEnvFile(`A="${written}"\nB=1`, '.env')]).toEqual([written, { A: value, B: '1' }]);
  expect(parseEnvFile(`A='C:${B}${B}new${B}n'\nB=C:${B}${B}new${B}n`, '.env')).toEqual({ A: `C:${B}${B}new${B}n`, B: `C:${B}${B}new${B}n` });
});

test('a value in quotes goes on over lines, as they are, and the lines after it keep their numbers', () => {
  const key = '-----BEGIN KEY-----\n  MIIabc==  \n# not a comment\n-----END KEY-----';
  expect(parseEnvFile(`PEM="${key}" # mine\nNEXT= # nothing yet\nONE='${key}\n'\nLAST=1`, '.env')).toEqual({ PEM: key, NEXT: '', ONE: `${key}\n`, LAST: '1' });
  expect(refusal(`PEM="${key}"\nNEXT=1\nHUNTER2`)).toStartWith('.env line 6: this is not KEY=value');
});

test('a line that is no certain variable is refused by its number, without a word of it', () => {
  const refused = [
    ['HUNTER2', 'this is not KEY=value'], ['=HUNTER2', 'cannot be the name'], ['HUNTER2==', null], ['HUNTER-2=x', 'cannot be the name'], ['2HUNTER=x', 'cannot be the name'], ['__proto__=HUNTER2', 'cannot be the name'],
    ['K="HUNTER2', 'never closed'], ["K='HUNTER2\nB=2", 'never closed'], ['K="HUNTER2" HUNTER2', 'something follows'], ['K="HUNTER2\nB="HUNTER2"', 'something follows'],
    ['K=HUNTER2 B=HUNTER2', 'more than one'], ['K= B=HUNTER2', 'more than one'], ['K=HUNTER2\0', 'NUL'], [`K=${'HUNTER2'.repeat(9999)}`, 'the most is 65536'],
    ['PT_APP_CMD=HUNTER2', 'PT_APP_CMD is a name the platform uses itself'], ['PT_APP_AFTER=HUNTER2', 'the platform uses itself'], ['A=HUNTER2', 'A is there twice, first on line 1'],
  ] as const;
  for (const [line, says] of refused) {
    const said = refusal(`A=1\n\n${line}\nZ=1`);
    if (says === null) { expect(said).toBeNull(); continue; }   // a name, and `=` for its value
    expect([line, said?.startsWith('.env line 3: '), said?.includes(says), said?.includes('HUNTER')]).toEqual([line, true, true, false]);
  }
  expect(refusal('# nothing\n')).toStartWith('.env has no variable in it');
});

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>, dir: string, calls: { method: string; path: string; body: any }[] = [], uploaded = Buffer.alloc(0), mine: unknown[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-env-file-'));
  server = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/upload') { uploaded = Buffer.from(await req.arrayBuffer()); return new Response(''); }
    const body = req.method === 'GET' ? null : await req.json().catch(() => null);
    if (req.method !== 'GET') calls.push({ method: req.method, path: u.pathname, body });
    if (u.pathname.endsWith('/presign')) return Response.json({ context_s3_key: 'k', upload_url: `http://127.0.0.1:${server.port}/upload` });
    if (u.pathname === '/v1/apps' && req.method === 'GET') return Response.json(mine);
    return Response.json({ id: 'app_1', slug: 'shop', deployment: { id: 'dpl_1', seq: 1, status: 'queued' } }, { status: 202 });
  } });
});
afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { calls = []; mine = []; });
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json', PT_APP_ACCESS_SECRET: '' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, err, all: out + err };
}
const FILE = 'DATABASE_URL=postgres://u:HUNTER2@db/shop\nLOG_LEVEL=info\nMAILER="HUNTER2"\n';
const secret = (value: string) => ({ value, secret: true });

test('pt app env sets all of the file, each a secret but those of --plain; a flag wins, and only names are said', async () => {
  writeFileSync(join(dir, 'prod.env'), FILE);
  const r = await pt('env', 'app_1', '--env-file', 'prod.env', '--plain', 'LOG_LEVEL', '--secret', 'MAILER=mine', '--unset', 'OLD', '--debug');
  expect([r.code, calls]).toEqual([0, [{ method: 'PATCH', path: '/v1/apps/app_1', body: { env_mode: 'merge', runtime_env: {
    DATABASE_URL: secret('postgres://u:HUNTER2@db/shop'), LOG_LEVEL: { value: 'info' }, MAILER: secret('mine'), OLD: null } } }]]);
  expect(r.err).toContain('set from prod.env: DATABASE_URL (secret); LOG_LEVEL (plain)');
  expect(r.all).not.toContain('HUNTER2');
});

test('what is wrong with the file or --plain sends nothing', async () => {
  writeFileSync(join(dir, 'prod.env'), FILE); writeFileSync(join(dir, 'bad.env'), `${FILE}HUNTER2\n`); writeFileSync(join(dir, 'latin.env'), Buffer.from([0x41, 0x3d, 0xe9]));
  const seen = await Promise.all(([
    [['--env-file', 'bad.env'], 'bad.env line 4: this is not KEY=value'], [['--env-file', 'none.env'], 'none.env cannot be read'], [['--env-file', '.'], 'cannot be read'], [['--env-file', 'latin.env'], 'not UTF-8'],
    [['--env-file', 'prod.env', '--plain', 'LOG_LEVEL,LOGLEVEL'], '--plain: LOGLEVEL is not in prod.env'], [['--plain', 'LOG_LEVEL'], '--plain goes with --env-file'],
  ] as const).map(async ([args, says]) => { const r = await pt('env', 'app_1', ...args); return [says, r.code !== 0, r.err.includes(says), r.all.includes('HUNTER2')]; }));
  expect(seen).toEqual(seen.map(([says]) => [says, true, true, false]));
  expect(calls).toEqual([]);
});

test('create and a folder deploy take it too, over platinum.toml, and the file stays out of what is uploaded', async () => {
  writeFileSync(join(dir, 'prod.env'), FILE);
  await pt('create', 'shop', '--image', 'nginx:1.27', '--port', '80', '--env-file', 'prod.env');
  expect(calls[0]!.body.runtime_env).toEqual({ DATABASE_URL: secret('postgres://u:HUNTER2@db/shop'), LOG_LEVEL: secret('info'), MAILER: secret('HUNTER2') });
  const app = join(dir, 'shop');
  mkdirSync(app, { recursive: true });
  // The same file under two more names: a hard link, and a link.
  writeFileSync(join(app, 'Dockerfile'), 'FROM scratch\nEXPOSE 80\n'); writeFileSync(join(app, 'prod.env'), FILE); linkSync(join(app, 'prod.env'), join(app, 'notes.txt')); symlinkSync('prod.env', join(app, 'vars')); writeFileSync(join(app, 'platinum.toml'), '[env]\nLOG_LEVEL = "debug"\nMODE = "a"\n');
  for (const there of [[], [{ id: 'app_1', slug: 'shop', source: { kind: 'source' }, runtime_env: { LOG_LEVEL: { secret: false, value: 'debug' }, MODE: { secret: false, value: 'a' } } }]]) {
    calls = []; mine = there;
    const r = await pt('deploy', './shop', '--env-file', 'shop/prod.env');
    expect([r.code, r.all.includes('HUNTER2')]).toEqual([0, false]);
    expect(calls.find((c) => c.body?.runtime_env)!.body.runtime_env).toEqual({ MODE: there.length ? { keep: true } : { value: 'a' }, DATABASE_URL: secret('postgres://u:HUNTER2@db/shop'), LOG_LEVEL: secret('info'), MAILER: secret('HUNTER2') });
    expect(r.err).toContain('set from shop/prod.env: DATABASE_URL, LOG_LEVEL, MAILER (secret)');
    expect(r.err).toContain('left out notes.txt, prod.env, vars');
    const files = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(uploaded)));
    expect([files.includes('./Dockerfile'), files.includes('HUNTER2')]).toEqual([true, false]);
  }
  expect((await pt('deploy', './shop', '--static', '--env-file', 'prod.env')).err).toContain('--env-file: a static site runs no process');
});
