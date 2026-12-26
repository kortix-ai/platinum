// An app's own log at each place that reads it: the app's route, its VM's, and what a failed release keeps. The guest is
// stood in for by this machine: the command runs here, on a file of the test's.
import { afterAll, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

const real = { ...(await import('../invmAgent')) };
const LOG = '/var/log/pt-app.log';
const dir = mkdtempSync(join(tmpdir(), 'pt-applog-')), file = join(dir, 'log');
const asked: string[][] = [];
let noShell = false;
mock.module('../invmAgent', () => ({
  ...real,
  execInvm: async (_vm: string, cmd: string[]) => {
    asked.push(cmd);
    if (noShell && cmd[0] === 'sh') return { ok: false, exit_code: 127, error: 'exec: "sh": executable file not found in $PATH' };
    const p = Bun.spawnSync(cmd.map((a) => (a.startsWith('/var/log/') ? file : a)));
    return { ok: true, exit_code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  },
}));

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let platform: typeof import('./platform').platform;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ platform } = await import('./platform'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); rmSync(dir, { recursive: true, force: true }); });

dbTest('each reader passes on the end of the log, that it was cut, and why it could not be read', async () => {
  const a = await rig.create('web:1', 'one');
  expect((await rig.ended(a.d)).status).toBe('live');
  const [app] = await pg`SELECT current_sandbox_id AS vm FROM apps WHERE id = ${a.id}`;
  const vm = app!.vm as string;
  const ofApp = (n: number) => rig.call('GET', `/${a.id}/logs?lines=${n}`);
  const ofVm = (n: number) => rig.sandbox('GET', `/${vm}/logs?tail=${n}`);

  expect((await ofApp(5)).body).toMatchObject({ logs: '', truncated: false, exit_code: 0 });
  expect((await ofVm(5)).body).toMatchObject({ exists: false, lines: [], truncated: false });

  writeFileSync(file, '1\n2\n3\n');
  expect((await ofApp(5)).body).toMatchObject({ logs: '1\n2\n3\n', truncated: false });
  expect((await ofApp(2)).body).toMatchObject({ logs: '2\n3\n', truncated: true });
  expect((await ofVm(2)).body).toMatchObject({ exists: true, path: LOG, lines: ['2', '3'], truncated: true });
  expect(await platform.appLog(vm, 2)).toBe('2\n3\n');

  if (process.platform === 'linux') { // the guest is; `stat -c` is not on a Mac
    writeFileSync(file, ''); truncateSync(file, 64 << 20); appendFileSync(file, `cut\n${'x'.repeat(4 << 20)}\nlast\n`);
    expect((await ofApp(50)).body).toMatchObject({ logs: 'last\n', truncated: true });
    expect((await ofVm(50)).body).toMatchObject({ lines: ['last'], truncated: true });
    expect(await platform.appLog(vm, 50)).toBe('last\n');
  }

  noShell = true;
  writeFileSync(file, '1\n2\n');
  expect(await platform.appLog(vm, 1)).toBe('2\n');
  noShell = false;

  rmSync(file); mkdirSync(file);
  for (const r of [await ofApp(5), await ofVm(5)]) {
    expect([r.status, r.body.code]).toEqual([502, 'guest_command_failed']);
    expect(r.body.error).toContain('not a regular file');
  }
  expect(await platform.appLog(vm)).toContain('not a regular file');
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('a cell\'s log is read by `tail` alone, as before', async () => {
  const { tailArgv } = await import('../sandboxLogs');
  const a = await rig.create('web:2', 'cell');
  expect((await rig.ended(a.d)).status).toBe('live');
  const [app] = await pg`SELECT current_sandbox_id AS vm FROM apps WHERE id = ${a.id}`;
  await pg`UPDATE sandboxes SET runtime = 'cell' WHERE id = ${app!.vm}`;
  asked.length = 0;
  await rig.sandbox('GET', `/${app!.vm}/logs?source=celld&tail=7`);
  expect(asked).toEqual([tailArgv('/var/log/celld-0.log', 7)]);
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${app!.vm}`;
  await rig.call('DELETE', `/${a.id}`);
});
