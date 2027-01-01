// Swarm city: N sandboxes on ONE shared filesystem build a city together.
//
// A recreation of Archil's agent-swarm demo (704 sandboxes, one shared file
// system, a city built on it) on Platinum node share. Every sandbox mounts the
// same volume at /city with share "node" (one replica per host, P1/P2), boots
// the template's entrypoint, which runs the agent passed in $SWARM_AGENT:
//
//   1. wait for /city to be mounted
//   2. read the buildings already standing on its 8 neighbouring lots
//   3. join the district most of them belong to (or found one) and pick a
//      height from theirs, so districts and skylines emerge from what the
//      sandboxes see of each other on the shared filesystem
//   4. write its building atomically to /city/b/<x>-<y>.json
//
// An observer sandbox on the same volume counts finished buildings every
// 100 ms, so "N/N built" is timed by the filesystem the agents share.
//
// Measured: launch (first create request → last create accepted), built
// (first create request → every building visible on the shared FS), per
// sandbox create latency and boot→mount→built, hosts used, share fallbacks,
// collaboration (neighbour reads), correctness (one valid building per lot).
// Writes a run record (JSON) and an HTML render of the city to OUT_DIR, and
// appends the record to RESULTS (JSONL) for continuous comparison.
//
//   PT_TOKEN=<admin> N=704 bun city.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const N = Number(process.env.N ?? 704);
const TEMPLATE = process.env.TEMPLATE ?? 'swarm-city';
const RAM_MB = Number(process.env.RAM_MB ?? 256);
// A city agent writes one small file: a 2 GiB root disk (the template minimum) keeps a host's disk
// commitment (scheduler disk_commitment_limit) from capping the swarm.
const DISK_GB = Number(process.env.DISK_GB ?? 2);
const CONC = Number(process.env.CONC ?? 96);
const BUILD_TIMEOUT_S = Number(process.env.BUILD_TIMEOUT_S ?? 300);
const OUT_DIR = process.env.OUT_DIR ?? `${import.meta.dir}/../../../bench/results`;
const RESULTS = process.env.RESULTS ?? `${OUT_DIR}/swarm-city.jsonl`;
const KEEP = process.env.KEEP === '1';
// ATTACH=hot: boot without the volume (a stateful template then forks from its
// memory snapshot, ~0.4 s; any mount at create forces a cold boot) and attach
// /city right after. ATTACH=create mounts it at create (cold boot).
const ATTACH = process.env.ATTACH ?? 'hot';
const SIDE = Math.ceil(Math.sqrt(N));
const run = `city-${Date.now().toString(36)}`;
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) { if (attempt < 8) { await sleep(500 * (attempt + 1)); continue; } throw e; }
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || r.status === 503) && attempt < 60) { await sleep(Math.min(5000, 250 * (attempt + 1))); continue; }
    if (!r.ok) { const e: any = new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 2000)}`); e.status = r.status; throw e; }
    return j;
  }
}
const exec = async (id: string, sh: string, ms = 60_000) => String((await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: ms }, ms + 30_000)).result?.stdout ?? '').trim();
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : null; };
async function pool<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); } }));
  return out;
}

// The agent each sandbox boots with. Guest clocks are only compared within
// one guest (boot → mount → built); cross-sandbox timing comes from the observer.
const AGENT = String.raw`
import os, time, json, random
t0 = time.time()
X, Y, SIDE = int(os.environ["X"]), int(os.environ["Y"]), int(os.environ["SIDE"])
D = "/city"; B = D + "/b"
while not (os.path.ismount(D) and os.path.isdir(B)):
    if time.time() - t0 > 300: raise SystemExit("no /city")
    time.sleep(0.01)
t_mount = time.time()
DISTRICTS = ["brick", "glass", "sand", "slate", "jade", "plum", "ochre"]
nb = []
for dx in (-1, 0, 1):
    for dy in (-1, 0, 1):
        if dx == 0 and dy == 0: continue
        try:
            with open("%s/%d-%d.json" % (B, X + dx, Y + dy)) as f: nb.append(json.load(f))
        except Exception: pass
rnd = random.Random(X * 7919 + Y)
if nb:
    votes = {}
    for b in nb: votes[b["district"]] = votes.get(b["district"], 0) + 1
    district = max(sorted(votes), key=lambda k: votes[k])
    if rnd.random() < 0.08: district = rnd.choice(DISTRICTS)
    base = sum(b["floors"] for b in nb) / len(nb)
else:
    district = DISTRICTS[(X // 6 + Y // 6 * 3 + rnd.randrange(2)) % len(DISTRICTS)]
    base = 3
cx = cy = (SIDE - 1) / 2
center = 1 - (((X - cx) ** 2 + (Y - cy) ** 2) ** 0.5) / (SIDE * 0.75)
floors = max(1, min(14, round(base * 0.6 + center * 7 + rnd.uniform(-1.5, 2.5))))
kind = "park" if rnd.random() < 0.07 else "building"
rec = {"x": X, "y": Y, "district": district, "floors": 0 if kind == "park" else floors, "kind": kind,
       "neighbours_seen": len(nb), "host": os.uname().nodename,
       "boot_to_mount_ms": round((t_mount - t0) * 1000, 1)}
p = "%s/%d-%d.json" % (B, X, Y)
rec["mount_to_built_ms"] = round((time.time() - t_mount) * 1000, 1)
with open(p + ".tmp", "w") as f: json.dump(rec, f)
os.rename(p + ".tmp", p)
`;

// The observer: counts finished buildings every 100 ms on the shared FS.
const OBSERVER = String.raw`
import os, time, json, sys
n, limit = int(sys.argv[1]), float(sys.argv[2])
B = "/city/b"; tl = []; t0 = time.time(); last = -1
open("/tmp/obs.ready", "w").close()
while time.time() - t0 < limit:
    c = sum(1 for e in os.listdir(B) if e.endswith(".json"))
    if c != last: tl.append([round(time.time() * 1000, 1), c]); last = c
    if c >= n: break
    time.sleep(0.1)
json.dump(tl, open("/tmp/timeline.json", "w"))
`;

const out: any = { suite: 'swarm-city', run, at: new Date().toISOString(), api: API, N, side: SIDE, template: TEMPLATE, attach: ATTACH, ram_mb: RAM_MB, disk_gb: DISK_GB, conc: CONC };
const owned: string[] = [];
let observer = '';
try {
  out.git = (Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD']).stdout.toString() || '').trim();
  const vol = await call('PUT', `/v1/volumes/${run}`, {});
  out.volume_id = vol.id ?? vol.volume?.id;
  const spec = { '/city': { volume: run, share: 'node' } };

  // Warm-up: a template's guest caps are recorded from its first mount, so a
  // fresh template would run its first node attach private. One boot with a
  // private mount records them.
  const wu = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 512, name: `${run}-warmup`, volumes: { '/w': { volume: run } } });
  owned.push(wu.id);
  await call('DELETE', `/v1/sandboxes/${wu.id}`).catch(() => null);
  await sleep(3000);

  // Observer first: its attach opens the first replica, and it lays out /city/b.
  const ob = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 512, name: `${run}-observer`, volumes: spec });
  observer = ob.id; owned.push(observer);
  for (let i = 0; i < 120 && (await exec(observer, 'python3 -c "import os;print(\'y\' if os.path.ismount(\'/city\') else \'n\')"')) !== 'y'; i++) await sleep(500);
  await exec(observer, 'mkdir -p /city/b && echo ok');
  await exec(observer, `cat > /tmp/obs.py <<'EOF'\n${OBSERVER}\nEOF\necho ok`);
  await call('POST', `/v1/sandboxes/${observer}/processes`, { cmd: `python3 /tmp/obs.py ${N} ${BUILD_TIMEOUT_S}` });
  for (let i = 0; i < 40 && (await exec(observer, 'test -f /tmp/obs.ready && echo y')) !== 'y'; i++) await sleep(250);
  // Observer clock against this driver (offset at the fastest of a few exec RTTs).
  let best = { rtt: Infinity, off: 0 };
  for (let i = 0; i < 5; i++) {
    const a = Date.now(); const g = Number(await exec(observer, 'python3 -c "import time;print(time.time()*1000)"')); const b = Date.now();
    if (b - a < best.rtt) best = { rtt: b - a, off: (a + b) / 2 - g };
  }
  out.observer_clock = { rtt_ms: best.rtt, offset_ms: Math.round(best.off) };

  // Launch the swarm.
  const lots = Array.from({ length: N }, (_, i) => ({ x: i % SIDE, y: Math.floor(i / SIDE) }));
  const t0 = Date.now();
  const created = await pool(lots, CONC, async (l, i) => {
    const s = Date.now();
    try {
      // The template's entrypoint is not started by pt-init, so each agent is
      // started as a managed process once its sandbox runs; its env (the agent
      // and its lot) comes from the create.
      const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: RAM_MB, disk_gb: DISK_GB, name: `${run}-${l.x}-${l.y}`,
        ...(ATTACH === 'create' ? { volumes: spec } : {}),
        env: { SWARM_AGENT: AGENT, X: String(l.x), Y: String(l.y), SIDE: String(SIDE) }, auto_delete_days: 1 }, 300_000);
      owned.push(b.id);
      // wait_for_state answers after its own timeout with whatever state the
      // sandbox is in; under a burst a restore can still be queued, so poll.
      for (let st = b.state; st !== 'running';) {
        if (st === 'error' || st === 'failed' || Date.now() - s > 300_000) throw new Error(`sandbox ${b.id} ended ${st}`);
        await sleep(250);
        st = (await call('GET', `/v1/sandboxes/${b.id}`)).state;
      }
      const running = Date.now() - s;
      if (ATTACH !== 'create') await call('POST', `/v1/sandboxes/${b.id}/volumes/_`, { mount_path: '/city', volume: run, share: 'node' }, 120_000);
      const attached = Date.now() - s;
      await call('POST', `/v1/sandboxes/${b.id}/processes`, { cmd: `bash -c 'exec python3 -c "$SWARM_AGENT"'` });
      return { i, id: b.id, ms: running, attached_ms: attached, started_ms: Date.now() - s, at: Date.now() - t0 };
    } catch (e: any) { return { i, err: String(e.message).slice(0, 1500), ms: Date.now() - s, at: Date.now() - t0 }; }
  });
  const launchMs = Date.now() - t0;
  const ok = created.filter((c: any) => c.id);
  out.launch = { ms: launchMs, accepted: ok.length, failed: created.length - ok.length,
    create_to_running_ms: { p50: pct(ok.map((c: any) => c.ms), 0.5), p99: pct(ok.map((c: any) => c.ms), 0.99) },
    create_to_attached_ms: { p50: pct(ok.map((c: any) => c.attached_ms), 0.5), p99: pct(ok.map((c: any) => c.attached_ms), 0.99) },
    create_to_agent_started_ms: { p50: pct(ok.map((c: any) => c.started_ms), 0.5), p99: pct(ok.map((c: any) => c.started_ms), 0.99) },
    errors: [...new Set(created.filter((c: any) => c.err).map((c: any) => c.err))].slice(0, 8) };
  console.log(`launched ${ok.length}/${N} in ${launchMs} ms`);

  // Wait for the observer: every building visible on the shared FS.
  let timeline: Array<[number, number]> = [];
  for (const end = Date.now() + (BUILD_TIMEOUT_S + 30) * 1000; Date.now() < end;) {
    const r = await exec(observer, 'test -f /tmp/timeline.json && cat /tmp/timeline.json').catch(() => '');
    if (r) { timeline = JSON.parse(r); break; }
    await sleep(2000);
  }
  const tl = timeline.map(([t, c]) => [Math.round(t + best.off - t0), c] as [number, number]);
  const builtAt = (k: number) => tl.find(([, c]) => c >= k)?.[0] ?? null;
  out.built = { n: tl.length ? tl[tl.length - 1][1] : 0, first_ms: builtAt(1), half_ms: builtAt(Math.ceil(N / 2)), p90_ms: builtAt(Math.ceil(N * 0.9)), all_ms: builtAt(N) };
  out.timeline = tl;
  console.log(`built ${out.built.n}/${N}, all at ${out.built.all_ms} ms`);

  // Collect the city from the shared FS.
  const raw = await exec(observer, `cd /city/b && python3 -c "
import json,os
print(json.dumps([json.load(open(f)) for f in sorted(os.listdir('.')) if f.endswith('.json')]))"`, 120_000);
  const city: any[] = raw ? JSON.parse(raw) : [];
  const lotsSeen = new Set(city.map((b) => `${b.x}-${b.y}`));
  out.correctness = { buildings: city.length, unique_lots: lotsSeen.size, expected: N, missing: N - lotsSeen.size,
    invalid: city.filter((b) => typeof b.floors !== 'number' || !b.district).length };
  out.collaboration = { with_neighbours: city.filter((b) => b.neighbours_seen > 0).length, mean_neighbours_seen: +(city.reduce((a, b) => a + b.neighbours_seen, 0) / Math.max(1, city.length)).toFixed(2),
    districts: Object.fromEntries(Object.entries(city.reduce((m: any, b) => (m[b.district] = (m[b.district] ?? 0) + 1, m), {})).sort()) };
  out.in_guest_ms = { boot_to_mount: { p50: pct(city.map((b) => b.boot_to_mount_ms), 0.5), p99: pct(city.map((b) => b.boot_to_mount_ms), 0.99) },
    mount_to_built: { p50: pct(city.map((b) => b.mount_to_built_ms), 0.5), p99: pct(city.map((b) => b.mount_to_built_ms), 0.99) } };

  // Placement and share: every attachment must be served by its host's replica.
  const mounts = (await call('GET', `/v1/volumes/${run}/mounts`)).mounts as any[];
  out.share = { attachments: mounts.length, node: mounts.filter((m) => m.share_effective === 'node').length,
    fallbacks: Object.fromEntries(Object.entries(mounts.filter((m) => m.share_effective !== 'node').reduce((m: any, x) => (m[x.share_fallback_reason ?? 'unknown'] = (m[x.share_fallback_reason ?? 'unknown'] ?? 0) + 1, m), {}))) };
  // Hosts that ran the swarm (the guest's own hostname is the template's):
  // the admin listing matches one sandbox id per query.
  const ids = created.filter((c: any) => c.id).map((c: any) => c.id as string);
  const hostCount: Record<string, number> = {};
  await pool(ids, 24, async (id) => {
    const r = await call('GET', `/internal/admin/sandboxes.json?q=${encodeURIComponent(id)}&limit=5`).catch(() => null);
    const h = (r?.rows ?? []).find((x: any) => x.id === id)?.hostId ?? 'unknown';
    hostCount[h] = (hostCount[h] ?? 0) + 1;
  });
  out.hosts = hostCount;

  out.ok = out.launch.accepted === N && out.built.all_ms !== null && out.correctness.missing === 0 && out.correctness.invalid === 0 && out.share.node === mounts.length;
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(`${OUT_DIR}/${run}.html`, render(city, out));
  out.render = `${OUT_DIR}/${run}.html`;
} catch (e: any) { out.fatal = String(e.message); out.ok = false; }
finally {
  if (!KEEP) {
    const t = Date.now();
    await pool([...owned], CONC, (id) => call('DELETE', `/v1/sandboxes/${id}`).catch(() => null));
    out.teardown_ms = Date.now() - t;
    for (let i = 0; i < 24; i++) {
      await sleep(5000);
      const err = await call('DELETE', `/v1/volumes/${run}`).then(() => null, (e) => String(e.message));
      out.volume_delete = err; if (!err || !/volume_busy/.test(err)) break;
    }
  }
  const { timeline, ...record } = out;
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(`${OUT_DIR}/${run}.json`, JSON.stringify(out, null, 2));
  appendFileSync(RESULTS, JSON.stringify(record) + '\n');
  console.log('RESULT ' + JSON.stringify(record));
}

function render(city: any[], o: any): string {
  const COLORS: Record<string, string[]> = { brick: ['#c97b63', '#a8604b', '#e49a80'], glass: ['#7fa9c9', '#5f87a6', '#a3c6e0'], sand: ['#d9c08a', '#b9a06b', '#efd9a7'],
    slate: ['#9aa3ad', '#7b848e', '#b9c1ca'], jade: ['#7cb38f', '#5e9372', '#9fd0ad'], plum: ['#a98bc0', '#8a6ca1', '#c6aad9'], ochre: ['#d39b4e', '#b37f36', '#ebb86c'] };
  const tw = 14, th = 7, fh = 4.2, W = (SIDE + SIDE) * tw + 40, H = (SIDE + SIDE) * th + 15 * fh + 60;
  const ox = SIDE * tw + 20, oy = 15 * fh + 30;
  const iso = (x: number, y: number) => [ox + (x - y) * tw, oy + (x + y) * th];
  const cells: string[] = [];
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
    const [px, py] = iso(x, y);
    cells.push(`<polygon points="${px},${py} ${px + tw},${py + th} ${px},${py + 2 * th} ${px - tw},${py + th}" fill="#5b6b4a" stroke="#4c5b3e" stroke-width="0.5"/>`);
  }
  const blds = [...city].sort((a, b) => (a.x + a.y) - (b.x + b.y) || a.x - b.x).map((b) => {
    const [px, py] = iso(b.x, b.y);
    if (b.kind === 'park') return `<circle cx="${px}" cy="${py + th - 3}" r="4" fill="#4f8a46"/><circle cx="${px - 4}" cy="${py + th}" r="3" fill="#5d9a53"/>`;
    const [top, left, right] = COLORS[b.district] ?? COLORS.slate; const h = b.floors * fh; const s = 0.78;
    const t = (dx: number, dy: number) => `${px + dx * s},${py + th + dy * s - h}`;
    return `<g><polygon points="${px - tw * s},${py + th} ${px},${py + th + th * s} ${px},${py + th + th * s - h} ${px - tw * s},${py + th - h}" fill="${left}"/>`
      + `<polygon points="${px},${py + th + th * s} ${px + tw * s},${py + th} ${px + tw * s},${py + th - h} ${px},${py + th + th * s - h}" fill="${right}"/>`
      + `<polygon points="${t(0, -th)} ${t(tw, 0)} ${t(0, th)} ${t(-tw, 0)}" fill="${top}"/></g>`;
  }).join('');
  const built = new Set(city.map((b) => `${b.x}-${b.y}`));
  const status = Array.from({ length: N }, (_, i) => `<span class="c ${built.has(`${i % SIDE}-${Math.floor(i / SIDE)}`) ? 'ok' : 'no'}"></span>`).join('');
  const secs = o.built?.all_ms != null ? (o.built.all_ms / 1000).toFixed(1) + 's' : 'incomplete';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Swarm city</title>
<style>:root{--bg:#0f1512;--fg:#eef2ea;--mut:#9fb39a;--acc:#cfe39a}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif}
.w{max-width:980px;margin:0 auto;padding:20px 16px}h1{font-size:44px;margin:4px 0 0}h2{color:var(--acc);font-weight:500;margin:2px 0 14px}
.top{display:flex;justify-content:space-between;align-items:flex-start}.t{font-size:34px;font-weight:600}svg{width:100%;height:auto}
.g{display:flex;flex-wrap:wrap;gap:2px}.c{width:9px;height:9px;border-radius:2px}.ok{background:#a7c27a}.no{background:#5a3b3b}
.m{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:16px 0}.m div{background:#18201b;border-radius:8px;padding:10px}
.m b{display:block;font-size:20px}.m span{color:var(--mut);font-size:12px}</style></head><body><div class="w">
<div class="top"><div><div style="color:var(--mut)">PLATINUM · node share</div><h1>${o.built?.n ?? 0} sandboxes</h1><h2>One shared filesystem</h2></div><div class="t">${secs}</div></div>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="isometric city">${cells.join('')}${blds}</svg>
<div class="top"><div>Individual sandbox status</div><div>${o.built?.n ?? 0}/${N} built</div></div><div class="g">${status}</div>
<div class="m"><div><b>${(o.launch.ms / 1000).toFixed(1)}s</b><span>launch: ${o.launch.accepted} sandboxes running, agents started</span></div>
<div><b>${o.built?.half_ms != null ? (o.built.half_ms / 1000).toFixed(1) + 's' : '—'}</b><span>half the city built</span></div>
<div><b>${o.in_guest_ms?.boot_to_mount?.p50 ?? '—'} ms</b><span>guest boot → /city mounted (p50)</span></div>
<div><b>${o.collaboration?.mean_neighbours_seen ?? '—'}</b><span>neighbour buildings read per agent</span></div>
<div><b>${o.share?.node ?? 0}/${o.share?.attachments ?? 0}</b><span>attachments served by the node replica</span></div>
<div><b>${o.git ?? ''}</b><span>${o.run} · ${o.at}</span></div></div></div></body></html>`;
}

export {};
