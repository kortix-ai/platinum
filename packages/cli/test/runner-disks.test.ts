// pt runner disks: what it lists, and that a disk is deleted only when that was confirmed.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { onTerminal } from './on-terminal';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const disk = { id: 'rsd_1', repo: 'acme/app', key: 'docker', volume_id: 'vol_1', generation: 4, committed_at: '2026-12-21T15:17:33.000Z', last_used_at: '2026-12-22T08:00:00.000Z', created_at: '2026-12-01T00:00:00.000Z' };
const view = { mount_path: '/mnt/sticky', disks: [disk, { ...disk, id: 'rsd_2', generation: 0, committed_at: null }], copies: [] };
let seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/v1/')) return new Response(null, { status: 404 });
    seen.push(`${req.method} ${path}`);
    if (path === '/v1/runners/sticky') return Response.json(view);
    if (path === '/v1/runners/sticky/disks/rsd_1') return Response.json({ ok: true });
    return Response.json({ error: 'sticky disk not found', code: 'not_found' }, { status: 404 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; });

async function pt(...args: string[]) {
  const { PLATINUM_OUTPUT: _, ...env } = process.env;
  const p = Bun.spawn([process.execPath, MAIN, 'runner', 'disks', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('ls prints the disks, and -o json the whole answer', async () => {
  const rows = (await pt('ls')).out.trim().split('\n').slice(1).map((l) => l.trim().split(/\s{2,}/));
  expect(rows).toEqual([['rsd_1', 'acme/app', 'docker', '4', '2026-12-21 15:17:33', '2026-12-22 08:00:00'], ['rsd_2', 'acme/app', 'docker', '0', '-', '2026-12-22 08:00:00']]);
  expect(JSON.parse((await pt('ls', '-o', 'json')).out)).toEqual(view);
});

test('rm without a terminal needs --yes', async () => {
  const r = await pt('rm', 'rsd_1');
  expect([r.code, r.err.includes('pass --yes'), seen]).toEqual([1, true, []]);
  expect(await pt('rm', 'rsd_1', '--yes')).toMatchObject({ code: 0, err: '✓ rsd_1 deleted\n' });
  expect((await pt('rm', 'rsd_9', '-y')).err).toContain('(404) sticky disk not found [not_found]');
  expect(seen).toEqual(['DELETE /v1/runners/sticky/disks/rsd_1', 'DELETE /v1/runners/sticky/disks/rsd_9']);
});

test('rm asks first on a terminal, naming the disk and what happens to running jobs', async () => {
  const env = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: undefined, NO_COLOR: '1' };
  const rm = (reply: string, id: string) => onTerminal(reply, [process.execPath, MAIN, 'runner', 'disks', 'rm', id], env);
  for (const reply of ['n\n', '\n']) {
    const r = await rm(reply, 'rsd_1');
    expect([r.code, r.shown.includes('nothing was deleted')]).toEqual([1, true]);
    for (const s of ['Delete sticky disk rsd_1 (acme/app, key docker)? [y/N]', 'keep their copy, but its changes will not be saved']) expect(r.shown).toContain(s);
  }
  expect((await rm('y\n', 'rsd_9')).shown).toContain('this organization has no sticky disk rsd_9');
  expect(seen).toEqual(Array(3).fill('GET /v1/runners/sticky'));
  expect((await rm('y\n', 'rsd_1')).code).toBe(0);
  expect(seen.at(-1)).toBe('DELETE /v1/runners/sticky/disks/rsd_1');
}, 30_000);

test('rm with a flag or a word it does not know deletes nothing', async () => {
  for (const args of [
    ...['rm', 'delete'].flatMap((c) => [['-dry-run'], ['--dry-run', '--yes'], ['--yes=no'], ['--yes=false'], ['--no-yes'], ['-yes'], ['-yn'], ['--yes', 'rsd_2'], ['--yes', '--', 'rsd_2'], ['--yes', '-o', 'jsn'], ['-y', '--yes']].map((more) => [c, 'rsd_1', ...more])),
    ['--yes', 'rm', 'rsd_1'], ['rm', '--yes'], ['rm', '', '--yes'], ['rm', 'sbx_1', '--yes'], ['rm', 'rsd_', '--yes'], ['rm', 'RSD_1', '--yes'],
  ]) expect([args, (await pt(...args)).code]).toEqual([args, 1]);
  expect(seen).toEqual([]);
});
