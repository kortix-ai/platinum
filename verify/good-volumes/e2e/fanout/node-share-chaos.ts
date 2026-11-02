// Node share under operator events (P1d gates), run from an operator machine
// with ssh to the Development hosts:
//
//   restart  host-agent restarts on the replica's host while a child writes
//            through its share: both shares come back (nodefs mounted, node),
//            nothing is stuck in D, what was written is still there, and a new
//            writer flows again.
//   drain    POST /internal/admin/vol/node-share/drain {volume_id}: every node
//            attachment of the volume becomes a private disk (share_effective
//            private, ext4 at the same path), with the same content.
//
//   PT_API_URL=... PT_TOKEN=... SSH_KEY=~/.ssh/... TEMPLATE=ns-python bun node-share-chaos.ts
import { spawnSync } from 'node:child_process';
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const TEMPLATE = process.env.TEMPLATE ?? 'pt-base';
const SSH_KEY = process.env.SSH_KEY ?? `${process.env.HOME}/.ssh/platinum-dev-scaleway-ed25519`;
const run = `nsc-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 330_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || r.status === 503) && attempt < 60) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`);
    return j;
  }
}
const exec = async (id: string, sh: string) => {
  const r = (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: 60_000 })).result;
  return String(r?.stdout ?? '').trim();
};
const ssh = (ip: string, cmd: string) => spawnSync('ssh', ['-i', SSH_KEY, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `ubuntu@${ip}`, cmd], { encoding: 'utf8', timeout: 120_000 });
const mountOf = async (id: string) => ((await call('GET', `/v1/volumes/${run}/mounts`)).mounts.find((m: any) => m.sandbox_id === id) ?? {});
const dState = (id: string) => exec(id, `d() { for s in /proc/[0-9]*/stat; do awk '$3=="D"{print $1, $2}' $s 2>/dev/null; done | sort; }; a=$(d); [ -z "$a" ] && exit 0; sleep 2; comm -12 <(echo "$a") <(d) | head -5`);
const fsAt = (id: string) => exec(id, `awk '$2=="/shared"{print $3}' /proc/mounts`);
const lines = async (id: string) => Number(await exec(id, 'wc -l < /shared/log 2>/dev/null || echo 0'));
async function until<T>(what: string, fn: () => Promise<T | null | false | undefined | ''>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await fn().catch(() => null); if (v) return v as T; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(1000); }
}
const WRITER = String.raw`
import time
f = open("/shared/log", "a", buffering=1)
i = 0
while True:
    f.write("%d\n" % i); f.flush(); i += 1
    time.sleep(0.05)
`;
const startWriter = async (id: string) => {
  await exec(id, `cat > /tmp/writer.py <<'EOF'\n${WRITER}\nEOF\necho ok`);
  await call('POST', `/v1/sandboxes/${id}/processes`, { cmd: 'python3 /tmp/writer.py' });
};

const out: any = { run, TEMPLATE, checks: {} as Record<string, unknown> };
const owned: string[] = [];
const spec = { '/shared': { volume: run, share: 'node' } };
try {
  const vol = await call('PUT', `/v1/volumes/${run}`, {});
  const boot = (n: string) => call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-${n}`, volumes: spec });
  const parent = await boot('p'); owned.push(parent.id);
  const child = await boot('c'); owned.push(child.id);
  for (const s of [parent, child]) if ((await mountOf(s.id)).share_effective !== 'node') throw new Error(`${s.id} runs private: ${(await mountOf(s.id)).share_fallback_reason}`);
  // The public sandbox view has no host: find the host that runs the child's VM.
  const hosts = await call('GET', '/v1/admin/hosts');
  const ip = (hosts.hosts ?? hosts).map((h: any) => h.public_ip as string)
    .find((h: string) => ssh(h, `sudo test -d /var/platinum/data/vms/${child.id} && echo y`).stdout.trim() === 'y');
  if (!ip) throw new Error(`no host runs ${child.id}`);
  out.host = { ip };
  await startWriter(child.id); await sleep(2000);

  // ── restart ──
  const before = await lines(parent.id);
  const t0 = Date.now();
  const r = ssh(ip, 'sudo systemctl restart platinum-host-agent && systemctl is-active platinum-host-agent');
  if (r.status !== 0) throw new Error(`restart failed: ${r.stderr}`);
  await until('shares remounted', async () => (await fsAt(parent.id)) === 'fuse.nodefs' && (await fsAt(child.id)) === 'fuse.nodefs' && (await exec(child.id, 'ls /shared/log >/dev/null && echo y')) === 'y');
  out.checks.restart_remount_ms = Date.now() - t0;
  const after = await lines(parent.id);
  out.checks.restart_kept_lines = { before, after, ok: after >= before };
  out.checks.restart_writer_survived = (await exec(child.id, 'pgrep -f "[w]riter.py" | head -1')) !== '';
  out.checks.restart_d_state = [await dState(parent.id), await dState(child.id)].filter(Boolean);
  out.checks.restart_share = [(await mountOf(parent.id)).share_effective, (await mountOf(child.id)).share_effective];
  if (!out.checks.restart_writer_survived) await startWriter(child.id);
  const n0 = await lines(parent.id); await sleep(2000);
  out.checks.restart_flowing = (await lines(parent.id)) > n0;

  // ── drain ──
  await exec(child.id, 'pkill -f "[w]riter.py"; true'); await sleep(500);
  const content = await exec(parent.id, 'sha256sum /shared/log | cut -d" " -f1');
  const t1 = Date.now();
  out.checks.drain_response = await call('POST', '/internal/admin/vol/node-share/drain', { volume_id: vol.id ?? vol.volume?.id, force: true });
  await until('drained to private', async () => {
    const ms = (await call('GET', `/v1/volumes/${run}/mounts`)).mounts;
    return ms.length === 2 && ms.every((m: any) => m.share_effective === 'private' && m.state === 'mounted');
  }, 180_000);
  out.checks.drain_ms = Date.now() - t1;
  out.checks.drain_fs = [await fsAt(parent.id), await fsAt(child.id)];
  // A private mount sees the volume as of its own mount: both read the drained content.
  out.checks.drain_content = { before: content, parent: await exec(parent.id, 'sha256sum /shared/log | cut -d" " -f1'), child: await exec(child.id, 'sha256sum /shared/log | cut -d" " -f1') };
  out.checks.drain_d_state = [await dState(parent.id), await dState(child.id)].filter(Boolean);

  const c = out.checks;
  out.ok = c.restart_kept_lines.ok && c.restart_d_state.length === 0 && c.restart_share.every((s: string) => s === 'node') && c.restart_flowing
    && c.drain_fs.every((f: string) => f && f !== 'fuse.nodefs') && c.drain_content.parent === content && c.drain_content.child === content && c.drain_d_state.length === 0;
} catch (e: any) { out.fatal = e.message; out.ok = false; }
finally {
  for (const id of owned) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  for (let i = 0; i < 12; i++) {
    await sleep(5000);
    const e = await call('DELETE', `/v1/volumes/${run}`).then(() => null, (e) => e.message as string);
    out.volume_delete = e; if (!e || !/volume_busy/.test(e)) break;
  }
  console.log('RESULT ' + JSON.stringify(out));
}

export {};
