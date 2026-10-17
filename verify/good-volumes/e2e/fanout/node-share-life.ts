// Node share across pause → resume (P1d gate): a child holds a file open on a
// node attachment and appends a numbered line every 50 ms; the parent watches
// the same file. Each cycle pauses the child (a memory snapshot) and resumes it,
// alternating with the parent every ALT-th cycle, then checks:
//
//   alive     the writer process survived the snapshot (same pid)
//   flowing   the parent sees the file grow again within 5 s of the resume
//   d_state   no guest process is stuck in D (an I/O wait on a dead relay)
//   share     the attachment is still served from the node replica
//
// and at the end that the log is exactly the numbers 0..n-1, one per line: no
// write lost, duplicated or torn across any of the snapshots.
//
//   PT_API_URL=... PT_TOKEN=... CYCLES=100 ALT=5 TEMPLATE=ns-python bun node-share-life.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const CYCLES = Number(process.env.CYCLES ?? 100), ALT = Number(process.env.ALT ?? 5);
// MODE=restore: each cycle takes a snapshot, waits a second, then restores it.
// POST /snapshot is DISK-ONLY for every sandbox (host-agent snapshot.go: two
// CH v52 bugs), so a restore is a cold boot of a point-in-time disk and no
// process survives it; the memory path is pause → resume. Restore mode checks
// that the cold-booted sandbox gets its node share back (nodefs mounted,
// share_effective node, nothing in D) and that a writer started again flows.
// The log check is skipped: the restarted writer counts from 0 again.
const MODE = process.env.MODE ?? 'pause';
const TEMPLATE = process.env.TEMPLATE ?? 'pt-base';
const run = `nsl-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 330_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`);
    return j;
  }
}
const exec = async (id: string, sh: string) => {
  const r = (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: 60_000 })).result;
  return String(r?.stdout ?? '').trim();
};
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const size = async (id: string) => Number(await exec(id, 'stat -c %s /shared/log 2>/dev/null || echo 0'));
// A process in D in two samples 2 s apart: one stuck on I/O (a dead relay
// leaves a FUSE request unanswered forever), not one passing through a disk
// wait (jbd2 committing the root disk's journal shows D for a moment).
const dState = (id: string) => exec(id, `d() { for s in /proc/[0-9]*/stat; do awk '$3=="D"{print $1, $2}' $s 2>/dev/null; done | sort; }; a=$(d); [ -z "$a" ] && exit 0; sleep 2; comm -12 <(echo "$a") <(d) | head -5`);
const shareOf = async (id: string) => ((await call('GET', `/v1/volumes/${run}/mounts`)).mounts.find((m: any) => m.sandbox_id === id) ?? {});
const WRITER = String.raw`
import os, time
f = open("/shared/log", "a", buffering=1)
open("/root/writer.pid", "w").write(str(os.getpid()))
i = 0
while True:
    f.write("%d\n" % i); f.flush(); i += 1
    time.sleep(0.05)
`;

const out: any = { run, CYCLES, ALT, TEMPLATE, MODE, failures: [] as any[] };
const owned: string[] = [];
const spec = { '/shared': { volume: run, share: 'node' } };
try {
  await call('PUT', `/v1/volumes/${run}`, {});
  // Parent first: its attach opens the replica, and the child is placed next to it.
  const boot = (n: string) => call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-${n}`, volumes: spec });
  const parent = await boot('p'); const child = await boot('c');
  owned.push(parent.id, child.id);
  for (const s of [parent, child]) {
    const m = await shareOf(s.id);
    if (m.share_effective !== 'node') throw new Error(`${s.id} runs private: ${m.share_fallback_reason}`);
  }
  await exec(child.id, `cat > /root/writer.py <<'EOF'\n${WRITER}\nEOF\necho ok`);
  await call('POST', `/v1/sandboxes/${child.id}/processes`, { cmd: `python3 /root/writer.py` });
  await sleep(1500);
  let pid = await exec(child.id, 'pgrep -f "[w]riter.py" | head -1');
  if (!pid) throw new Error('writer did not start');
  const pauseMs: number[] = [], resumeMs: number[] = [], flowMs: number[] = [];
  for (let c = 0; c < CYCLES; c++) {
    const who = ALT > 0 && c % ALT === ALT - 1 ? parent : child;
    const t0 = Date.now();
    let t1: number;
    if (MODE === 'restore') {
      const snap = await call('POST', `/v1/sandboxes/${who.id}/snapshot`, {});
      t1 = Date.now(); await sleep(1000);
      await call('POST', `/v1/sandboxes/${who.id}/restore`, { snapshot_id: snap.id });
      for (let i = 0; ; i++) {
        const st = (await call('GET', `/v1/sandboxes/${who.id}`)).state;
        if (st === 'running' && i > 0) break;
        if (st === 'error' || st === 'failed' || i > 600) throw new Error(`restore of ${who.id} ended ${st}`);
        await sleep(250);
      }
      await call('DELETE', `/v1/sandboxes/${who.id}/snapshots/${snap.id}`).catch(() => {});
    } else {
      await call('POST', `/v1/sandboxes/${who.id}/pause?wait_for_state=stopped`);
      t1 = Date.now();
      await call('POST', `/v1/sandboxes/${who.id}/resume?wait_for_state=running`);
    }
    const t2 = Date.now(); pauseMs.push(t1 - t0); resumeMs.push(t2 - t1 - (MODE === 'restore' ? 1000 : 0));
    const fail = (what: string, detail?: unknown) => out.failures.push({ cycle: c, who: who === child ? 'child' : 'parent', what, detail });
    if (MODE === 'restore') {
      if (!(await exec(who.id, 'grep " /shared fuse.nodefs " /proc/mounts'))) fail('mounted', 'no nodefs at /shared after restore');
      if (who === child) {
        await call('POST', `/v1/sandboxes/${child.id}/processes`, { cmd: `python3 /root/writer.py` }).catch((e) => fail('alive', e.message));
        pid = await exec(child.id, 'sleep 0.5; pgrep -f "[w]riter.py" | head -1');
      }
    }
    const before = await size(parent.id);
    let grown = -1;
    for (const t3 = Date.now(); Date.now() - t3 < 5000;) { if ((await size(parent.id)) > before) { grown = Date.now() - t2; break; } await sleep(100); }
    if (grown < 0) fail('flowing'); else flowMs.push(grown);
    const live = await exec(child.id, 'pgrep -f "[w]riter.py" | head -1');
    if (live !== pid) fail('alive', { was: pid, now: live });
    for (const s of [parent, child]) { const d = await dState(s.id); if (d) fail('d_state', d); }
    const m = await shareOf(who.id); if (m.share_effective !== 'node') fail('share', m.share_fallback_reason);
    if (c % 10 === 9) console.log(`cycle ${c + 1}: failures ${out.failures.length}, pause p50 ${pct(pauseMs, 0.5)} ms, resume p50 ${pct(resumeMs, 0.5)} ms`);
  }
  await exec(child.id, 'kill $(cat /root/writer.pid)'); await sleep(500);
  const check = await exec(parent.id, `python3 -c "
ls=open('/shared/log').read().split('\\n')[:-1]
bad=[(i,l) for i,l in enumerate(ls) if l!=str(i)]
print(len(ls), len(bad), bad[:3])"`);
  out.log = check;
  out.pause_ms = { p50: pct(pauseMs, 0.5), p99: pct(pauseMs, 0.99) };
  out.resume_ms = { p50: pct(resumeMs, 0.5), p99: pct(resumeMs, 0.99) };
  out.flowing_after_resume_ms = { p50: pct(flowMs, 0.5), p99: pct(flowMs, 0.99) };
  out.ok = out.failures.length === 0 && (MODE === 'restore' || / 0 \[\]$/.test(check));
} catch (e: any) { out.fatal = e.message; out.ok = false; }
finally {
  for (const id of owned) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  // A deleted sandbox's attachment detaches on its own schedule: retry the
  // volume delete while it is still busy, for up to a minute.
  for (let i = 0; i < 12; i++) {
    await sleep(5000);
    const e = await call('DELETE', `/v1/volumes/${run}`).then(() => null, (e) => e.message as string);
    out.volume_delete = e; if (!e || !/volume_busy/.test(e)) break;
  }
  console.log('RESULT ' + JSON.stringify(out));
}

export {};
