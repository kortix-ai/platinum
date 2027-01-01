/**
 * Live CPU and memory resize, up AND down, against a real host
 * (docs/internal/live-resize.md "Validation on a real host").
 *
 * One throwaway root-volume sandbox (`e2e-resize-<run>`) on a host with
 * PT_LIVE_RESIZE on. While a PTY shell and a memory-holding process run in it:
 *
 *   1. it boots at the size asked for, with a live range (floor..ceiling)
 *   2. grow CPU and RAM live: nproc / MemTotal follow, nothing restarted
 *   3. shrink CPU and RAM live down to the floor: the same
 *   4. shrink under memory pressure: lands `partial`, keeps what is in use,
 *      the guest stays healthy (no OOM kill, every process alive)
 *   5. outside the range (below the floor, above the ceiling): 409 with the
 *      reason and the stop-then-resize hint, nothing touched
 *   6. billing follows the landed size; host capacity moves by the delta
 *   7. stop + start (a root-volume start is a cold boot): it comes back at the
 *      size it last had, with headroom, and resizes live again
 *
 * Run:  PT_API=https://api-dev.platinum.dev PT_KEY=… bun verify/live-resize-e2e.ts
 *   PT_KEY: a key for an org with root volumes (an admin key also reads host
 *           capacity). Read it in-process; never pass it on a command line.
 *   PT_E2E_CPU / PT_E2E_RAM_MB: the boot size (default 4 / 16384).
 *   PT_E2E_BILLING=0 skips the billing hold (saves ~3 min).
 *   PT_E2E_HOST=<host id>: run on that host (a canary). Needs an admin key: the
 *           box is stopped and started there (`/start?host=`), a cold boot.
 * Exit 0 only when every check passed. The sandbox is deleted at the end.
 */

const API = process.env.PT_API ?? 'https://api-dev.platinum.dev';
const KEY = process.env.PT_KEY ?? '';
if (!KEY) { console.error('PT_KEY required'); process.exit(2); }
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'live-resize-e2e/1' };
const RUN = Date.now().toString(36).slice(-6);
const NAME = `e2e-resize-${RUN}`;
const CPU0 = Number(process.env.PT_E2E_CPU ?? 4);
const RAM0 = Number(process.env.PT_E2E_RAM_MB ?? 16384);
const BILLING = process.env.PT_E2E_BILLING !== '0';
const PIN = process.env.PT_E2E_HOST ?? '';

let pass = 0, fail = 0;
const failures: string[] = [];
const ok = (cond: boolean, label: string, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? `  (${detail})` : ''}`); }
  else { fail++; failures.push(label); console.log(`  ✗ ${label} ${detail}`); }
};
const note = (s: string) => console.log(`    · ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function j(path: string, init: RequestInit = {}, timeoutMs = 120_000): Promise<{ status: number; body: any; ms: number }> {
  const t0 = Date.now();
  const r = await fetch(`${API}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body, ms: Date.now() - t0 };
}
async function sh(id: string, cmd: string): Promise<string> {
  const r = await j(`/v1/sandboxes/${id}/exec`, { method: 'POST', body: JSON.stringify({ cmd: ['sh', '-c', cmd], timeout_ms: 60_000 }) }, 90_000);
  return String(r.body?.result?.stdout ?? r.body?.stdout ?? '');
}
type Guest = { boot: string; nproc: number; memTotalMb: number; memAvailMb: number; oom: number; holders: number; pty: number };
async function guest(id: string): Promise<Guest> {
  const out = await sh(id, [
    'cat /proc/sys/kernel/random/boot_id',
    'nproc',
    "awk '/MemTotal/{print int($2/1024)}' /proc/meminfo",
    "awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo",
    "dmesg 2>/dev/null | grep -c 'Out of memory' || true",
    // [e] so the pattern never matches this shell's own command line.
    'pgrep -fc "[e]2e-holder.py" || true',
    'pgrep -fc "[e]2e-pty-watch" || true',
  ].join('; '));
  const [boot, n, mt, ma, oom, holders, pty] = out.trim().split('\n');
  return { boot: boot ?? '', nproc: Number(n), memTotalMb: Number(mt), memAvailMb: Number(ma), oom: Number(oom), holders: Number(holders), pty: Number(pty) };
}
async function resize(id: string, body: Record<string, number>) {
  const r = await j(`/v1/sandboxes/${id}/resize`, { method: 'POST', body: JSON.stringify(body) }, 100_000);
  note(`resize ${JSON.stringify(body)} → ${r.status} in ${r.ms} ms: cpu=${r.body?.cpu} ram_mb=${r.body?.ram_mb} partial=${r.body?.partial} ${r.body?.code ?? ''} ${r.body?.live ? JSON.stringify(r.body.live) : ''}`);
  if (r.status === 202) {
    // A big shrink outlasting the request: wait for the claim to close.
    const t0 = Date.now();
    for (let i = 0; i < 80; i++) {
      await sleep(3000);
      const g = await j(`/v1/sandboxes/${id}`);
      if (g.body?.metadata?.liveResize?.inFlight === false) {
        note(`settled ${Date.now() - t0} ms later: ${JSON.stringify(g.body.metadata.liveResize.landed)}`);
        return { ...r, body: { ...r.body, cpu: g.body.cpu, ram_mb: g.body.ramMb ?? g.body.ram_mb, partial: g.body.metadata.liveResize.partial }, settled: true };
      }
    }
  }
  return r;
}
async function row(id: string) {
  const r = await j(`/v1/sandboxes/${id}`);
  return {
    state: r.body?.state, cpu: Number(r.body?.cpu), ram: Number(r.body?.ramMb ?? r.body?.ram_mb),
    live: r.body?.live_resize ?? null, hostId: r.body?.hostId ?? r.body?.host_id,
    // The host's own report (what the VM can do), before the API holds it to
    // the org's caps for `live_resize`. An admin key is not held to them.
    hostRange: r.body?.metadata?.liveResizeRange ?? null,
  };
}
async function hostAlloc(hostId: string): Promise<{ cpu: number; ram: number } | null> {
  const r = await j('/internal/admin/hosts.json').catch(() => null);
  const h = Array.isArray(r?.body) ? r!.body.find((x: any) => x.id === hostId) : null;
  return h ? { cpu: Number(h.cpuAllocated), ram: Number(h.ramAllocatedMb) } : null;
}
async function usage(id: string) {
  const r = await j(`/v1/sandboxes/${id}/usage?since_ms=${Date.now() - 3_600_000}`);
  return { at: Date.now(), cpuS: Number(r.body?.cpu_seconds ?? 0), ramMbS: Number(r.body?.ram_mb_seconds ?? 0) };
}

const HOLDER = `
import sys, time, os
mb = int(sys.argv[1]); blk = os.urandom(1 << 20)
a = [bytearray(blk) for _ in range(mb)]
while True:
    for i in range(0, mb, 64):
        a[i][0] = (a[i][0] + 1) % 256
    time.sleep(0.5)
`;
async function startHolder(id: string, mb: number) {
  return j(`/v1/sandboxes/${id}/processes`, { method: 'POST', body: JSON.stringify({ cmd: ['python3', '/tmp/e2e-holder.py', String(mb)] }) });
}

let id = '';
async function main() {
  console.log(`live-resize e2e against ${API} (${NAME}, boot ${CPU0}c/${RAM0}m)`);
  // ── 1. boot ──────────────────────────────────────────────────────────────
  const c = await j('/v1/sandboxes?wait_for_state=running&wait_timeout_ms=150000', {
    method: 'POST', body: JSON.stringify({ name: NAME, cpu: CPU0, ram_mb: RAM0, disk_gb: 10, root_volume: true }),
  }, 180_000);
  id = c.body?.id ?? '';
  ok(c.status === 201 && c.body?.state === 'running', 'boots running', `${c.status} in ${c.ms} ms on ${c.body?.host_id}`);
  if (!id) throw new Error(`create failed: ${JSON.stringify(c.body).slice(0, 300)}`);
  let hostId = c.body.host_id;
  if (PIN && hostId !== PIN) {
    // A root-volume box holds nothing on a host while stopped: its next start
    // can be placed on the canary.
    const st = await j(`/v1/sandboxes/${id}/stop?wait_for_state=stopped&wait_timeout_ms=120000`, { method: 'POST' }, 150_000);
    const sa = await j(`/v1/sandboxes/${id}/start?host=${encodeURIComponent(PIN)}&wait_for_state=running&wait_timeout_ms=150000`, { method: 'POST' }, 180_000);
    hostId = (await row(id)).hostId;
    ok(sa.status < 300 && hostId === PIN, `moved to ${PIN} for the run`, `stop ${st.status}, start ${sa.status}, on ${hostId}`);
    if (hostId !== PIN) throw new Error('could not place the box on the requested host');
  }
  let g = await guest(id);
  const boot0 = g.boot;
  ok(g.nproc === CPU0, `guest has ${CPU0} CPU`, `nproc=${g.nproc}`);
  ok(g.memTotalMb > RAM0 * 0.95 && g.memTotalMb <= RAM0, `guest has the ${RAM0} MB asked for`, `MemTotal=${g.memTotalMb} MB`);
  // The range arrives with the host's next resStats heartbeat (30 s).
  let live: any = null, hostRange: any = null;
  for (let i = 0; i < 25 && !live; i++) { ({ live, hostRange } = await row(id)); if (!live) await sleep(3000); }
  ok(live?.supported === true, 'the API shows its live range', JSON.stringify(live));
  // The VM's own limits drive the run (an admin key may go past the org caps).
  const floor = Number(hostRange?.minRamMb ?? live?.min_ram_mb ?? Math.max(2048, RAM0 / 4));
  const ceil = Number(hostRange?.maxRamMb ?? live?.max_ram_mb ?? RAM0 * 2);
  const maxCpu = Number(hostRange?.maxCpu ?? live?.max_cpu ?? CPU0 * 2);
  note(`range: 1..${maxCpu} vCPU, ${floor}..${ceil} MB`);
  ok(floor < RAM0 && ceil > RAM0, 'room both ways (floor below, ceiling above the boot size)');

  await sh(id, `cat > /tmp/e2e-holder.py <<'EOF'\n${HOLDER}\nEOF\nprintf 'while :; do nproc; sleep 1; done\\n' > /tmp/e2e-pty-watch.sh`);
  const pty = await j(`/v1/sandboxes/${id}/processes`, { method: 'POST', body: JSON.stringify({ cmd: ['sh', '/tmp/e2e-pty-watch.sh'], pty: true }) });
  ok(pty.status === 201, 'a PTY shell runs', pty.body?.handle);
  ok((await startHolder(id, 1024)).status === 201, 'a process holds 1 GB');
  await sleep(4000);

  const a0 = await hostAlloc(hostId);

  // ── 2. grow ──────────────────────────────────────────────────────────────
  const upCpu = Math.min(maxCpu, CPU0 * 2), upRam = Math.min(ceil, RAM0 * 2);
  let r: any = await resize(id, { cpu: upCpu, ram_mb: upRam });
  ok(r.status === 200 && r.body.cpu === upCpu && r.body.ram_mb === upRam && r.body.partial === false, `grow ${CPU0}c/${RAM0}m → ${upCpu}c/${upRam}m live`, `${r.ms} ms`);
  ok(r.ms < 10_000, 'a grow lands within 10 s', `${r.ms} ms`);
  let u1 = BILLING ? await usage(id) : null;
  g = await guest(id);
  ok(g.boot === boot0, 'nothing restarted (same boot id)');
  ok(g.nproc === upCpu, `guest nproc ${upCpu}`, `${g.nproc}`);
  ok(g.memTotalMb > upRam * 0.95, `guest MemTotal ~${upRam} MB`, `${g.memTotalMb}`);
  ok(g.holders === 1 && g.pty >= 1, 'the PTY shell and the holder are alive');
  const a1 = await hostAlloc(hostId);
  if (a0 && a1) ok(a1.cpu - a0.cpu === upCpu - CPU0 && a1.ram - a0.ram === upRam - RAM0, 'host capacity grew by the delta', `cpu ${a0.cpu}→${a1.cpu}, ram ${a0.ram}→${a1.ram}`);
  if (BILLING) { note('holding the grown size 75 s for the billing check'); await sleep(75_000); }

  // ── 3. shrink to the floor ───────────────────────────────────────────────
  r = await resize(id, { cpu: 2, ram_mb: floor });
  ok((r.status === 200 || r.settled) && r.body.cpu === 2 && r.body.ram_mb === floor, `shrink → 2c/${floor}m live (the floor)`, `${r.ms} ms, partial=${r.body.partial}`);
  const u2 = BILLING ? await usage(id) : null;
  g = await guest(id);
  ok(g.boot === boot0, 'nothing restarted');
  ok(g.nproc === 2, 'guest nproc 2', `${g.nproc}`);
  ok(g.memTotalMb <= floor && g.memTotalMb > floor * 0.9, `guest MemTotal ~${floor} MB`, `${g.memTotalMb}`);
  ok(g.holders === 1 && g.pty >= 1 && g.oom === 0, 'processes alive, no OOM kill');
  const a2 = await hostAlloc(hostId);
  if (a0 && a2) ok(a2.cpu - a0.cpu === 2 - CPU0 && a2.ram - a0.ram === r.body.ram_mb - RAM0, 'host capacity released down to the landed size', `cpu ${a2.cpu}, ram ${a2.ram}`);
  if (BILLING && u1 && u2) {
    const rate = (u2.ramMbS - u1.ramMbS) / ((u2.at - u1.at) / 1000);
    const cpuRate = (u2.cpuS - u1.cpuS) / ((u2.at - u1.at) / 1000);
    ok(Math.abs(rate - upRam) / upRam < 0.1, `billed at ${upRam} MB while grown`, `${rate.toFixed(0)} MB·s/s`);
    ok(Math.abs(cpuRate - upCpu) / upCpu < 0.1, `billed at ${upCpu} vCPU while grown`, `${cpuRate.toFixed(2)} vCPU·s/s`);
    note('holding the floor 75 s for the billing check'); await sleep(75_000);
  }

  // ── 4. shrink under pressure ─────────────────────────────────────────────
  r = await resize(id, { ram_mb: RAM0 });
  if (BILLING && u2) {
    const u3 = await usage(id);
    const rate = (u3.ramMbS - u2.ramMbS) / ((u3.at - u2.at) / 1000);
    ok(Math.abs(rate - floor) / floor < 0.1, `billed at ${floor} MB at the floor`, `${rate.toFixed(0)} MB·s/s`);
  }
  ok(r.status === 200 && r.body.ram_mb === RAM0, `grow back to ${RAM0} MB`);
  const hold = Math.round(RAM0 * 0.6);
  ok((await startHolder(id, hold)).status === 201, `a second process holds ${hold} MB`);
  // Until it has all of it (its use stops growing).
  let lastAvail = -1;
  for (let i = 0; i < 60; i++) { await sleep(2000); const a = (await guest(id)).memAvailMb; if (a < RAM0 - hold && Math.abs(a - lastAvail) < 32) break; lastAvail = a; }
  g = await guest(id);
  const inUse = g.memTotalMb - g.memAvailMb;
  r = await resize(id, { ram_mb: floor });
  ok(r.status === 200 || r.settled, 'a shrink under pressure answers', `${r.status}`);
  ok(r.body.partial === true && r.body.ram_mb > floor && r.body.ram_mb >= inUse, `lands partial, keeps what is in use`, `asked ${floor}, kept ${r.body.ram_mb}, in use ${inUse}, in_use_mb=${r.body?.live?.in_use_mb ?? 'n/a'}`);
  await sleep(5000);
  g = await guest(id);
  ok(g.boot === boot0 && g.holders === 2 && g.pty >= 1 && g.oom === 0, 'the guest stays healthy: every process alive, no OOM kill', `holders=${g.holders} oom=${g.oom} avail=${g.memAvailMb} MB`);
  const rw = await row(id);
  ok(rw.ram === r.body.ram_mb, 'the row records what the VM kept', `${rw.ram}`);
  await sh(id, 'pkill -f "e2e-holder.py ' + hold + '" || true');

  // ── 5. outside the range ─────────────────────────────────────────────────
  const below = await j(`/v1/sandboxes/${id}/resize`, { method: 'POST', body: JSON.stringify({ ram_mb: Math.max(1024, floor - 1024) }) });
  ok(below.status === 409 && below.body?.code === 'sandbox_not_resizable' && /below/.test(below.body?.live_resize?.reason ?? ''), 'below the floor: 409 with the reason', below.body?.live_resize?.reason);
  ok(below.body?.hint?.action === 'stop_then_resize', 'and the stop-then-resize hint');
  const above = await j(`/v1/sandboxes/${id}/resize`, { method: 'POST', body: JSON.stringify({ ram_mb: ceil + 1024 }) });
  ok(above.status === 409 || above.status === 400, 'above the ceiling: refused', `${above.status} ${above.body?.live_resize?.reason ?? above.body?.error ?? ''}`);
  g = await guest(id);
  ok(g.boot === boot0, 'a refused resize touched nothing');

  // ── 7. stop + start: cold boot at the last size, headroom again ──────────
  const last = await row(id);
  const st = await j(`/v1/sandboxes/${id}/stop?wait_for_state=stopped&wait_timeout_ms=120000`, { method: 'POST' }, 150_000);
  ok(st.status < 300, 'stops', `${st.status} in ${st.ms} ms`);
  const sa = await j(`/v1/sandboxes/${id}/start?wait_for_state=running&wait_timeout_ms=150000`, { method: 'POST' }, 180_000);
  ok(sa.status < 300 && sa.body?.state === 'running', 'starts', `${sa.status} in ${sa.ms} ms`);
  g = await guest(id);
  ok(g.nproc === last.cpu && Math.abs(g.memTotalMb - last.ram) < last.ram * 0.06, `comes back at ${last.cpu}c/${last.ram}m`, `nproc=${g.nproc} MemTotal=${g.memTotalMb}`);
  r = await resize(id, { cpu: Math.min(maxCpu, last.cpu + 2), ram_mb: Math.min(ceil, last.ram + 2048) });
  ok(r.status === 200 && r.body.partial === false, 'resizes live again after a restart', `${r.ms} ms`);
}

try {
  await main();
} catch (e: any) {
  fail++; failures.push(`threw: ${e?.message ?? e}`);
  console.log(`  ✗ threw: ${e?.stack ?? e}`);
} finally {
  if (id) {
    const d = await j(`/v1/sandboxes/${id}`, { method: 'DELETE' }).catch(() => null);
    console.log(`  cleanup: delete ${id} → ${d?.status ?? 'failed'}`);
  }
  console.log(`\n${pass} passed, ${fail} failed${failures.length ? `: ${failures.join('; ')}` : ''}`);
  process.exit(fail ? 1 : 0);
}
