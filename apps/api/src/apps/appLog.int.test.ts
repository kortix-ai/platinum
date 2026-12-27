// An app's own log at each place that reads it: the app's route, its VM's, and what a failed release keeps. The calls are
// the real ones, to a guest agent on the VM's socket that is stood in for: it runs the command here, on a file of the
// test's, and holds a reply to the cap it is given, as the real one does (invm-agent execcap.go).
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

const LOG = '/var/log/pt-app.log';
const dir = mkdtempSync(join(tmpdir(), 'pt-applog-')), file = join(dir, 'log');
const asked: string[][] = [], servers: Server[] = [];
let noShell = false;
function run(cmd: string[], cap: number): object {
  asked.push(cmd);
  if (noShell && cmd[0] === 'sh') return { ok: false, exit_code: 127, error: 'exec: "sh": executable file not found in $PATH' };
  const p = Bun.spawnSync(cmd.map((a) => (a.startsWith('/var/log/') ? file : a)));
  const said = { ok: true, exit_code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  return JSON.stringify(said).length > cap ? { ok: false, error: 'output_too_large', output_too_large: true, output_bytes: p.stdout.length, exit_code: p.exitCode } : said;
}
/** From here on the VM has an agent. */
async function agentOf(vm: string): Promise<void> {
  mkdirSync(join(dir, vm));
  const server = createServer((sock) => sock.once('data', () => {
    sock.write('OK 18047\n');
    let got = Buffer.alloc(0);
    sock.on('data', (d) => {
      got = Buffer.concat([got, d as Buffer]);
      if (got.length < 4 || got.length < 4 + got.readUInt32BE(0)) return;
      const ask = JSON.parse(got.toString('utf8', 4)), reply = Buffer.from(JSON.stringify(run(ask.cmd, ask.max_output_bytes))), len = Buffer.alloc(4);
      len.writeUInt32BE(reply.length);
      sock.write(Buffer.concat([len, reply]));
    });
    sock.on('error', () => {});
  }));
  servers.push(server);
  await new Promise<void>((r) => server.listen(join(dir, vm, 'vsock.sock'), r));
}

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let platform: typeof import('./platform').platform;
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  process.env.PT_VM_DATA_ROOT = dir;
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  ({ platform } = await import('./platform'));
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); for (const s of servers) s.close(); rmSync(dir, { recursive: true, force: true }); });

dbTest('each reader passes on the end of the log, that it was cut, and why it could not be read', async () => {
  const a = await rig.create('web:1', 'one');
  expect((await rig.ended(a.d)).status).toBe('live');
  const [app] = await pg`SELECT current_sandbox_id AS vm FROM apps WHERE id = ${a.id}`;
  const vm = app!.vm as string;
  await agentOf(vm);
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
    writeFileSync(file, ''); truncateSync(file, 64 << 20); appendFileSync(file, `cut\n${'x'.repeat(16 << 20)}\nlast\n`);
    expect((await ofApp(50)).body).toMatchObject({ logs: 'last\n', truncated: true });
    expect((await ofVm(50)).body).toMatchObject({ lines: ['last'], truncated: true });
    expect(await platform.appLog(vm, 50)).toBe('last\n');
  }

  // What is before the lines asked for is not sent, however long it is: it would not go through one reply.
  writeFileSync(file, `${'x'.repeat(20 << 20)}\nready\n`);
  for (let i = 1; i < 3; i++) expect((await ofApp(1)).body).toMatchObject({ logs: 'ready\n', truncated: true });
  expect((await ofVm(1)).body).toMatchObject({ lines: ['ready'], truncated: true });
  expect(await platform.appLog(vm, 1)).toBe('ready\n');
  // Lines asked for that would not go through come cut, and marked; control characters take six bytes each in a reply.
  for (const [said, end] of [['x', 'x'], ['a b ', 'a b '], ['\u0001', '\u0001']]) {
    writeFileSync(file, `first\n${said!.repeat((20 << 20) / said!.length)}`);
    const { status, body } = await ofApp(3);
    expect([status, body.truncated]).toEqual([200, true]);
    expect(body.logs.startsWith('…') && body.logs.endsWith(end!)).toBe(true);
    expect(body.logs.length).toBeGreaterThan(2 << 20);
  }
  // As much as one reply holds comes whole, as it did.
  const long = `${'y'.repeat(5 << 20)}\n`.repeat(3);
  writeFileSync(file, `first\n${long}`);
  expect((await ofApp(3)).body).toMatchObject({ logs: long, truncated: true });
  expect((await ofApp(4)).body).toMatchObject({ logs: `first\n${long}`, truncated: false });

  noShell = true;
  writeFileSync(file, '1\n2\n');
  expect(await platform.appLog(vm, 1)).toBe('2\n');
  expect((await ofApp(1)).body).toMatchObject({ logs: '2\n', truncated: true });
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
  await agentOf(app!.vm);
  asked.length = 0;
  await rig.sandbox('GET', `/${app!.vm}/logs?source=celld&tail=7`);
  expect(asked).toEqual([tailArgv('/var/log/celld-0.log', 7)]);
  await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${app!.vm}`;
  await rig.call('DELETE', `/${a.id}`);
});
