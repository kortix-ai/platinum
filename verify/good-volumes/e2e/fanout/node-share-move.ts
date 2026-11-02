// Node share moves (P7 gate, docs/internal/volume-node-share-plan.md): a
// writer appends a numbered line every 50 ms to a log on a node share while
// it is moved between two hosts with POST /v1/sandboxes/:id/move.
//
// Placement: the writer and an anchor on one host, an anchor on another (one
// is migrated there when placement packs them together). MODE=replica (the default) attaches an
// anchor on each host, so each host serves the volume from its own replica
// (needs volNodeShareXnode for the org, hosts at vol_v >= 11), and every move
// is `to: "replica"`: the writer goes next to the other host's replica.
// MODE=host has no anchor on the second host, and each move names the other
// host (an admin token): the move opens a replica there, and the one left
// behind closes.
//
// The writer opens, appends and closes for every line, and retries a line
// that fails, so it never skips a number; each line it wrote is recorded on
// its root disk (/root/acked). It also keeps one file on the share open for
// the whole run (/shared/held), to show what an open handle does across a move.
//
// Per move:
//   move_ms   the POST /move round trip (pause, S3 snapshot, rehome, resume)
//   gap_ms    the writer's own longest pause between two successful appends
//   flowing   a sandbox on the target host sees the log grow within 5 s
//   alive     the writer process survived (same pid: the memory image resumed)
//   share     the attachment is still node, served on the target host
//   d_state   no process stuck in D on the writer or the anchors
// At the end: the log holds 0..n-1 once each (no write lost, duplicated or
// torn) and every acknowledged line is in it.
//
// Gate: move_ms p50 < 5000, 0 lost, gapless, share node, no D state.
//
//   PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=<admin token> TEMPLATE=ns-python \
//     CYCLES=10 [MODE=replica|host] bun node-share-move.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const TEMPLATE = process.env.TEMPLATE ?? 'ns-python';
const CYCLES = Number(process.env.CYCLES ?? 10);
const MODE = process.env.MODE === 'host' ? 'host' : 'replica';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 3000);
const run = `nsm-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 330_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 400)}`);
    return Object.assign(j, { _status: r.status });
  }
}
const exec = async (id: string, sh: string, timeoutMs = 60_000) => {
  const r = (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: timeoutMs })).result;
  return String(r?.stdout ?? '').trim();
};
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
async function hostOf(id: string): Promise<string> {
  const r = await call('GET', `/internal/admin/sandboxes.json?q=${encodeURIComponent(id)}&limit=5`);
  const row = (r.rows ?? []).find((x: any) => x.id === id);
  return (row?.hostId ?? (await call('GET', `/v1/sandboxes/${id}`)).host_id) as string;
}
const lines = async (id: string) => Number(await exec(id, 'wc -l < /shared/log 2>/dev/null || echo 0'));
// A process in D in two samples 2 s apart (see node-share-life.ts).
const dState = (id: string) => exec(id, `d() { for s in /proc/[0-9]*/stat; do awk '$3=="D"{print $1, $2}' $s 2>/dev/null; done | sort; }; a=$(d); [ -z "$a" ] && exit 0; sleep 2; comm -12 <(echo "$a") <(d) | head -5`);
const shareOf = async (id: string) => ((await call('GET', `/v1/volumes/${run}/mounts`)).mounts.find((m: any) => m.sandbox_id === id) ?? {});

const WRITER = String.raw`
import os, time, json
open("/root/writer.pid", "w").write(str(os.getpid()))
held = open("/shared/held", "a", buffering=1)
held_errors = 0
ev = open("/root/events", "a", buffering=1)
i, errors, last_ok, max_gap, first_err = 0, 0, time.time(), 0.0, None
while not os.path.exists("/root/writer.stop"):
    try:
        with open("/shared/log", "a") as f:
            f.write("%d\n" % i)
            f.flush()
            os.fsync(f.fileno())
            fst = os.fstat(f.fileno())
    except OSError as e:
        errors += 1
        ev.write("err %d %.3f %s\n" % (i, time.time(), e.errno))
        first_err = first_err or repr(e)
        time.sleep(0.02)
        continue
    now = time.time()
    ev.write("ok %d %.3f ino=%d size=%d\n" % (i, now, fst.st_ino, fst.st_size))
    max_gap = max(max_gap, now - last_ok); last_ok = now
    with open("/root/acked.tmp", "w") as a:
        json.dump({"acked": i + 1, "errors": errors, "max_gap_ms": round(max_gap * 1000), "held_errors": held_errors, "first_err": first_err}, a)
    os.replace("/root/acked.tmp", "/root/acked")
    i += 1
    try:
        held.write("%d\n" % i)
    except OSError:
        held_errors += 1
    time.sleep(0.05)
`;
const stats = async (id: string) => JSON.parse((await exec(id, 'cat /root/acked 2>/dev/null')) || '{}');

const out: any = { run, MODE, CYCLES, TEMPLATE, moves: [] as any[], failures: [] as any[] };
const owned: string[] = [];
try {
  await call('PUT', `/v1/volumes/${run}`, { sync_mode: 'drive' });
  // Two hosts: sandboxes are made without the volume; when placement packs
  // them onto one host (Development packs onto its emptiest), one moves to
  // another ready host at vol_v >= 11 with the admin /migrate.
  const byHost = new Map<string, string[]>();
  const need = MODE === 'replica' ? 3 : 1;
  const made = await Promise.all(Array.from({ length: need }, async (_, i) => {
    const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-${i}` });
    owned.push(b.id);
    return { id: b.id, host: await hostOf(b.id) };
  }));
  for (const m of made) byHost.set(m.host, [...(byHost.get(m.host) ?? []), m.id]);
  let two = [...byHost.entries()].sort((a, b) => b[1].length - a[1].length);
  // Placement spread them one per host: bring a second one next to the writer.
  if (MODE === 'replica' && two.length >= 2 && two[0]![1].length < 2) {
    const extra = two[2] ?? two[1]!;
    const mover = extra[1][0]!;
    await call('POST', `/v1/sandboxes/${mover}/migrate`, { target_host_id: two[0]![0] }, 300_000);
    byHost.set(two[0]![0], [...two[0]![1], mover]);
    byHost.set(extra[0], extra[1].slice(1));
    two = [...byHost.entries()].filter(([, v]) => v.length).sort((a, b) => b[1].length - a[1].length);
  }
  if (two.length < 2) {
    const hl: any = await call('GET', '/v1/admin/hosts');
    const rows: any[] = Array.isArray(hl) ? hl : (hl.hosts ?? hl.rows ?? []);
    const other = rows.find((h) => h.state === 'ready' && h.id !== two[0]![0] && Number(h.vol_v ?? h.volV ?? 0) >= 11);
    if (!other) throw new Error('no second ready host at vol_v >= 11');
    if (MODE === 'replica') {
      const mover = two[0]![1].pop()!;
      await call('POST', `/v1/sandboxes/${mover}/migrate`, { target_host_id: other.id }, 300_000);
      two = [two[0]!, [other.id, [mover]]];
    } else {
      two = [two[0]!, [other.id, []]];
    }
  }
  if (two[0]![1].length < (MODE === 'replica' ? 2 : 1)) throw new Error(`could not place: ${JSON.stringify(two)}`);
  const [h0, h1] = [two[0]![0], two[1]![0]];
  const writer = two[0]![1][0]!;
  const anchors = MODE === 'replica' ? [two[0]![1][1]!, two[1]![1][0]!] : [two[0]![1][1] ?? null].filter(Boolean) as string[];
  const keep = new Set([writer, ...anchors]);
  for (const id of owned.filter((x) => !keep.has(x))) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  owned.splice(0, owned.length, ...keep);
  out.hosts = [h0, h1];
  for (const id of [...anchors, writer]) {
    await call('POST', `/v1/sandboxes/${id}/volumes/${encodeURIComponent('/shared')}`, { volume: run, share: 'node' }, 120_000);
    for (let i = 0; ; i++) {
      if ((await exec(id, 'grep -q " /shared fuse.nodefs " /proc/mounts && echo y')) === 'y') break;
      if (i > 60) throw new Error(`${id}: /shared never mounted`);
      await sleep(500);
    }
    const m = await shareOf(id);
    if (m.share_effective !== 'node') throw new Error(`${id} runs private: ${m.share_fallback_reason}`);
  }
  await exec(writer, `cat > /root/writer.py <<'EOF'\n${WRITER}\nEOF\nrm -f /root/writer.stop /root/acked; echo ok`);
  await call('POST', `/v1/sandboxes/${writer}/processes`, { cmd: 'python3 /root/writer.py' });
  await sleep(2000);
  const pid = await exec(writer, 'cat /root/writer.pid');
  if (!(await stats(writer)).acked) throw new Error('writer did not start');

  const moveMs: number[] = [], wallMs: number[] = [], gapMs: number[] = [], flowMs: number[] = [];
  let at = h0;
  for (let c = 0; c < CYCLES; c++) try {
    const target = at === h0 ? h1 : h0;
    const before = await stats(writer);
    const t0 = Date.now();
    out.moves_at = [...(out.moves_at ?? []), { cycle: c, start: t0 / 1000 }];
    const res = await call('POST', `/v1/sandboxes/${writer}/move`, { to: MODE === 'replica' ? 'replica' : target }, 300_000);
    let ms = Date.now() - t0;
    if (res._status === 202) { // still moving: wait for it
      for (;;) { const s = await call('GET', `/v1/sandboxes/${writer}`); if (s.state === 'running' && s.metadata?.nodeShareMove?.state !== 'moving') break; await sleep(250); }
      ms = Date.now() - t0;
    }
    const fail = (what: string, detail?: unknown) => out.failures.push({ cycle: c, what, detail });
    const now = await hostOf(writer);
    if (now !== target) fail('host', { want: target, got: now });
    at = now;
    // Flow: a sandbox on the target host (the writer itself in MODE=host) sees the log grow.
    const watcher = MODE === 'replica' ? anchors[target === h0 ? 0 : 1]! : writer;
    const n0 = await lines(watcher);
    let grown = -1;
    for (const t1 = Date.now(); Date.now() - t1 < 5000;) { if ((await lines(watcher)) > n0) { grown = Date.now() - t0 - ms; break; } await sleep(100); }
    if (grown < 0) fail('flowing'); else flowMs.push(grown);
    await sleep(SETTLE_MS);
    const after = await stats(writer);
    if (!(after.acked > before.acked)) fail('writer_stalled', { before, after });
    // The same python process (its pid file is written once, at start).
    const live = await exec(writer, `cat /root/writer.pid; kill -0 ${pid} 2>/dev/null && echo " alive"`);
    if (live !== `${pid} alive`) fail('alive', { was: pid, now: live });
    for (const s of [writer, ...anchors]) { const d = await dState(s); if (d) fail('d_state', { sandbox: s, d }); }
    const m = await shareOf(writer);
    if (m.share_effective !== 'node') fail('share', m.share_fallback_reason);
    // The server's own time (pause to running on the target); the wall time
    // also counts admission retries (a 503 while the swarm fills the hosts).
    moveMs.push(typeof res.ms === 'number' ? res.ms : ms); wallMs.push(ms); gapMs.push(after.max_gap_ms ?? 0);
    out.moves.push({ cycle: c, to: target, move_ms: res.ms ?? ms, wall_ms: ms, phases: res.phases, rehome: res.rehome, errors: after.errors, held_errors: after.held_errors, first_err: after.first_err });
    console.log(`move ${c + 1}/${CYCLES} -> ${target}: ${ms} ms ${JSON.stringify(res.phases ?? {})} errors=${after.errors} failures=${out.failures.length}`);
  } catch (e: any) {
    // A refused move (the target filled up) ends the moves; the log is still checked.
    out.moves_ended = { cycle: c, error: e.message }; console.log(`moves end at ${c}: ${e.message}`);
    break;
  }
  await exec(writer, 'touch /root/writer.stop'); await sleep(1500);
  const fin = await stats(writer);
  out.acked = fin.acked;
  out.writer = fin;
  // Every reader converges to the same gapless log.
  const check = `python3 -c "
ls=open('/shared/log').read().split('\\n')[:-1]
bad=[(i,l) for i,l in enumerate(ls) if l!=str(i)]
print(len(ls), len(bad), bad[:3])"`;
  out.log = {};
  for (const s of [writer, ...anchors]) {
    let last = '';
    for (let i = 0; i < 40; i++) { last = await exec(s, check); if (Number(last.split(' ')[0]) >= fin.acked) break; await sleep(500); }
    out.log[s === writer ? 'writer' : `anchor-${anchors.indexOf(s)}`] = last;
  }
  // Diagnostics for a gap: the writer's events around each missing line, and what else is on the share.
  const missing = await exec(writer, `python3 -c "
ls=[int(x) for x in open('/shared/log').read().split()]
s=set(ls); print(' '.join(str(i) for i in range(max(ls)+1) if i not in s))"`);
  out.missing = missing;
  if (missing) {
    out.missing_events = {};
    for (const m of missing.split(' ').slice(0, 5)) out.missing_events[m] = await exec(writer, `grep -n -E "^(ok|err) (${Number(m) - 2}|${Number(m) - 1}|${m}|${Number(m) + 1}) " /root/events | head -20`);
    out.share_files = await exec(writer, 'ls -la /shared | head -20');
  }
  const good = Object.values(out.log).every((l: any) => / 0 \[\]$/.test(l) && Number(l.split(' ')[0]) >= fin.acked);
  out.move_ms = { p50: pct(moveMs, 0.5), p99: pct(moveMs, 0.99), max: Math.max(...moveMs) };
  out.wall_ms = { p50: pct(wallMs, 0.5), p99: pct(wallMs, 0.99), max: Math.max(...wallMs) };
  out.writer_gap_ms = { p50: pct(gapMs, 0.5), max: Math.max(...gapMs) };
  out.flowing_after_move_ms = { p50: pct(flowMs, 0.5), p99: pct(flowMs, 0.99) };
  out.held_fd_survived = (fin.held_errors ?? 0) === 0;
  out.moved = moveMs.length;
  out.gate = { moved: moveMs.length > 0, move_under_5s: (out.move_ms.p50 ?? Infinity) < 5000, lost_0: good, failures_0: out.failures.length === 0 };
  out.ok = Object.values(out.gate).every(Boolean);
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
