// A host for a control plane that has none, so that the live checks of verify/giga can deploy apps on it: testRig.ts's
// host as a program of its own. A build is a word; a VM is a log file, a boot id and the guest agent's socket. What the
// app in it is asked for over HTTP it prints as a web server does, and answers 200 at / and 404 anywhere else. An exec runs here,
// with the variables of the app, so point nothing but the checks at it. Its program runs for good, unless the app is started with the command `true`.
//
// It proves nothing about a build, a boot or a real guest. It is the control plane, the telemetry process and the store
// that are real.
//
// Run beside the control plane, with its environment:
//   bun src/apps/standInHost.fixture.ts <api key file, written>   with PT_EDGE_PORT, PT_VM_DATA_ROOT, DATABASE_URL
// For a shell in an app, both with PT_VSOCK_PROXY_PORT, PT_VSOCK_PROXY_TOKEN and PT_VSOCK_PROXY_CA, a certificate for
// 127.0.0.1 that signs itself; its key is beside it, as <that file>.key. Such a shell is one of this machine.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../crypto';
import { makeOrg } from '../test/factories';
import { intPg } from '../test/integration';
import { Rig } from './testRig';

const LOG = '/var/log/pt-app.log', root = process.env.PT_VM_DATA_ROOT!;
const pg = intPg(4), rig = new Rig(pg), org = await makeOrg(pg), run = process.pid.toString(36);
await pg`INSERT INTO bauth_user (id, email, email_verified, name) VALUES (${`usr_${run}`}, ${`usr_${run}@rig.invalid`}, true, 'rig')`;
await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${run}`}, ${org}, ${`usr_${run}`}, 'owner')`;
const key = `pt_live_rig${run}_${crypto.randomUUID().replaceAll('-', '')}`;
await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name) VALUES (${`key_${run}`}, ${org}, ${`usr_${run}`}, ${`pt_live_rig${run}`}, ${await sha256Hex(key)}, ${pg.json(['*'])}, 'rig')`;
writeFileSync(process.argv[2]!, key, { mode: 0o600 });

type Conn = { open: boolean; rest: Buffer | null };
class Vm {
  private boot: string = crypto.randomUUID();
  private dir: string; readonly log: string;
  private sock: { stop(force?: boolean): void } | null = null;
  constructor(readonly id: string, readonly env: Record<string, string>) { this.dir = join(root, id); this.log = join(this.dir, 'pt-app.log'); mkdirSync(this.dir, { recursive: true }); writeFileSync(this.log, ''); }
  up(cold: boolean): void {
    if (this.sock) return;
    if (cold) { this.boot = crypto.randomUUID(); writeFileSync(this.log, ''); }
    const send = (s: Bun.Socket<Conn>) => { const b = s.data.rest; if (!b) return; const n = s.write(b); if (n < b.length) { s.data.rest = b.subarray(n); return; } s.data.rest = null; s.end(); };
    rmSync(join(this.dir, 'vsock.sock'), { force: true });
    this.sock = Bun.listen<Conn>({ unix: join(this.dir, 'vsock.sock'), socket: {
      open(s) { s.data = { open: false, rest: null }; }, drain: send,
      data: async (s, d) => {
        if (!s.data.open) { s.data.open = true; s.write('OK 1\n'); d = d.subarray(d.indexOf(10) + 1); if (!d.length) return; }
        const [ack, body] = await this.answer(JSON.parse(d.toString('utf8', 4))), a = Buffer.from(JSON.stringify(ack)), h = Buffer.alloc(4);
        h.writeUInt32BE(a.length);
        s.data.rest = Buffer.concat([h, a, body]);
        send(s);
      },
    } });
  }
  private async answer(q: any): Promise<[object, Buffer]> {
    const none = Buffer.alloc(0);
    if (q.op === 'read_file' && q.path.endsWith('boot_id')) return [{ ok: true }, Buffer.from(`${this.boot}\n`)];
    if (q.op === 'read_file' && q.path === LOG) { const b = Buffer.from(await Bun.file(this.log).slice(q.offset ?? 0, (q.offset ?? 0) + q.limit).arrayBuffer()); return [{ ok: true, size: statSync(this.log).size, returned: b.length, eof: true }, b]; }
    // As in a VM with nginx alone in it, and not what listens here.
    if (q.op === 'exec' && q.cmd.includes('/proc/net/tcp')) return [{ ok: true, exit_code: 0, stdout: '   0: 00000000:0050 00000000:0000 0A 00000000:00000000\n', stderr: '' }, none];
    if (q.op === 'exec') {
      // What the platform runs around a command of the app's (health.ts, releaseCmd.ts) reads what only a real VM has.
      if (q.cmd[3] === 'pt-alive') return [{ ok: true, exit_code: 0, stdout: this.env.PT_APP_CMD === "'true'" ? 'ended' : 'up', stderr: '' }, none];
      const cmd: string[] = q.cmd[3] === 'pt-release' ? q.cmd.slice(4) : q.cmd;
      const p = Bun.spawn(cmd.map((x: string) => x.replaceAll(LOG, this.log)), { env: { ...process.env, ...this.env }, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return [{ ok: true, exit_code: await p.exited, stdout, stderr }, none];
    }
    return [{ ok: true }, none];
  }
  down(): void { this.sock?.stop(true); this.sock = null; }
}
const vms = new Map<string, Vm>();
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ').replaceAll('-', '/');
let asked = 0;
rig.answers.set('*', { on: 80 });
// As nginx: a line for each request, and one more for a file it has not got.
// It answers 503 once a command has made the file /var/log/pt-app.log.down (checks_apps_vm_detail.py).
rig.answer = (id, req) => {
  const path = new URL(req.url).pathname, log = vms.get(id)?.log, status = log && existsSync(`${log}.down`) ? 503 : path === '/' ? 200 : 404;
  if (log && existsSync(log)) appendFileSync(log, (status === 404 ? `${stamp()} [error] 29#29: *${++asked} open() "/usr/share/nginx/html${path}" failed (2: No such file or directory), request: "GET ${path} HTTP/1.1"\n` : '')
    + `10.0.0.1 - - "GET ${path} HTTP/1.1" ${status} 153 "-" "${req.headers.get('user-agent') ?? '-'}"\n`);
  return status;
};
// The terminal tunnel of a host-agent, as server.ts opens one: an upgrade, a framed answer, and then the bytes of the terminal.
const ca = process.env.PT_VSOCK_PROXY_CA;
type Tunnel = { head: string; sh: Bun.Subprocess | null };
if (ca) Bun.listen<Tunnel>({ hostname: '127.0.0.1', port: Number(process.env.PT_VSOCK_PROXY_PORT), tls: { cert: readFileSync(ca), key: readFileSync(`${ca}.key`) }, socket: {
  open(s) { s.data = { head: '', sh: null }; },
  close(s) { s.data.sh?.kill('SIGHUP'); },
  data(s, chunk) {
    if (s.data.sh) { s.data.sh.terminal!.write(chunk); return; }
    s.data.head += chunk.toString('latin1');
    if (!s.data.head.includes('\r\n\r\n')) return;
    const vm = vms.get(/vsock-rpc-pty\/(\S+)/.exec(s.data.head)?.[1] ?? '');
    if (!vm || !s.data.head.includes(process.env.PT_VSOCK_PROXY_TOKEN!)) { s.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const ack = Buffer.from('{"ok":true,"exit_code":0}'), size = Buffer.alloc(4);
    size.writeUInt32BE(ack.length);
    s.write(Buffer.concat([Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: aec-pty\r\nConnection: Upgrade\r\n\r\n'), size, ack]));
    // What a full socket does not take at once goes with the next of it.
    let rest = Buffer.alloc(0);
    const out = (b: Uint8Array) => { rest = Buffer.concat([rest, b]); rest = rest.subarray(Math.max(0, s.write(rest))); };
    s.data.sh = Bun.spawn(['sh'], { env: { ...process.env, ...vm.env }, terminal: { cols: 80, rows: 24, data: (_, b) => out(b) } });
    void s.data.sh.exited.then(async () => { for (let i = 0; i < 200 && rest.length; i++) { await Bun.sleep(50); out(Buffer.alloc(0)); } s.end(); });
  },
} });
// An image that no registry has.
rig.builds.set('docker.io/library/nginx:giga-no-such-tag', { fail: 'manifest unknown' });
// What podman prints for verify/giga/fixtures/expose.
rig.builds.set('https://github.com/kortix-ai/platinum', { log: 'STEP 1/2: FROM nginx:1.27-alpine\nSTEP 2/2: EXPOSE 80\n' });
await rig.upHost(org, Number(process.env.PT_EDGE_PORT));
setInterval(async () => {
  const rows = await pg`SELECT s.id, s.state, s.deleted_at, COALESCE(s.env_vars, '{}') AS env, (SELECT payload->>'discardMemory' FROM host_commands c WHERE c.sandbox_id = s.id AND c.op = 'sandbox.stop' ORDER BY c.created_at DESC LIMIT 1) AS cold FROM sandboxes s WHERE s.host_id = ${rig.host}`;
  for (const s of rows) {
    if (s.state === 'running' && !s.deleted_at) { if (!vms.has(s.id)) vms.set(s.id, new Vm(s.id, s.env)); vms.get(s.id)!.up(s.cold === 'true'); }
    else if (['stopped', 'deleted'].includes(s.state)) { vms.get(s.id)?.down(); if (s.state === 'deleted') { vms.delete(s.id); rmSync(join(root, s.id), { recursive: true, force: true }); } }
  }
}, 100);
console.log(`a stand-in host ${rig.host} for ${org}`);
