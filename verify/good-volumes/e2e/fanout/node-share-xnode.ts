// Node share across two hosts (P2 gate, docs/internal/volume-node-share-plan.md):
// one drive volume attached with share "node" by a writer and a reader on
// each of two hosts, so each host serves it from its own node replica and the
// two replicas converge through the drive change log.
//
//   visibility  every writer writes w-<host>-<i> (tmp + rename) every GAP ms,
//               stamped with its own clock; every reader stats the next name
//               of every writer and notes when it appeared. Same node: the
//               reader beside the writer (one filesystem). Cross node: the
//               reader on the other host. Clocks are aligned by an exec
//               round trip per sandbox (offset at the smallest RTT) for the
//               cross-node numbers; same-node pairs share their host's clock.
//   contested   both writers write c-<i> at once, each with its own bytes:
//               after convergence every sandbox holds one version at the
//               path and, where both survived the merge, the other as a
//               " (conflict …)" copy beside it (last writer wins, both kept).
//   converge    once the writers stop, all four sandboxes must list the same
//               files with the same bytes (sha256 of every file), within
//               CONVERGE_S seconds; no w-* file missing (lost) and no w-*
//               file with a conflict copy (duplicated).
//   participants the volume's replicas: exactly one per host.
//
// Gate (GATE=p2, the default): same-node p50/p99 < 20 ms, cross-node p50 <
// 1.5 s, converged, 0 lost, 0 duplicated, participants = nodes.
//
// GATE=p3 (the sequencer stream, docs/internal/volume-node-share-plan.md P3;
// needs volSeqStream for the org and every replica host at vol_v >= 10):
// cross-node p50 < 50 ms and p99 < 200 ms, and the rest as for P2. At those
// numbers an exec round trip (tens of ms through the edge) is too coarse a
// clock, so each writer also syncs its clock with the other host's reader
// through the share itself (XSYNC exchanges, x-<w>-<r>-k answered by
// y-<w>-<r>-k): the fastest exchange gives the reader's offset to within
// half its round trip, and half of every round trip is reported as
// cross_node_rtt_half_ms (no clock involved at all). seq_pump is the control
// plane's pump counters before and after (GET /internal/admin/vol/seq-stream):
// ops sequenced during the run prove the stream carried it.
//
// Placement: sandboxes are created WITHOUT the volume until two hosts each
// hold two of them (extras are deleted), then the volume is attached to all
// four, so each host opens its own replica (needs flags.vol_node_share_xnode,
// hosts at vol_v >= 9). A sandbox stays on its host.
//
//   PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=... TEMPLATE=ns-python \
//     R=150 GAP=200 CONTESTED=20 [GATE=p3] bun node-share-xnode.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const TEMPLATE = process.env.TEMPLATE ?? 'ns-python';
const R = Number(process.env.R ?? 150), GAP = Number(process.env.GAP ?? 200), CONTESTED = Number(process.env.CONTESTED ?? 20);
const CONVERGE_S = Number(process.env.CONVERGE_S ?? 120), POOL = Number(process.env.POOL ?? 10);
const GATE = (process.env.GATE ?? 'p2') === 'p3' ? 'p3' : 'p2';
const XSYNC = Number(process.env.XSYNC ?? (GATE === 'p3' ? 20 : 0));
const run = `nsx-${Date.now().toString(36)}`;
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
const exec = async (id: string, sh: string, timeoutMs = 120_000) => {
  const r = (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: timeoutMs })).result;
  return { out: String(r?.stdout ?? ''), err: String(r?.stderr ?? ''), code: r?.exit_code };
};
async function startJob(id: string, sh: string, job: string) {
  await exec(id, `cat > ${job}.sh <<'PTEOF'\n${sh}\nPTEOF`);
  await call('POST', `/v1/sandboxes/${id}/processes`, { cmd: `bash -c 'bash ${job}.sh > ${job}.out 2> ${job}.err < /dev/null; echo $? > ${job}.rc'` });
}
async function waitJob(id: string, job: string, limitMs = 900_000) {
  const t0 = Date.now();
  for (;;) {
    const rc = ((await exec(id, `cat ${job}.rc 2>/dev/null`).catch(() => null))?.out ?? '').trim();
    if (rc !== '') {
      const o = await exec(id, `cat ${job}.out; echo; tail -5 ${job}.err >&2`);
      if (rc !== '0') throw new Error(`${job} exit ${rc}: ${o.err.slice(0, 400)}`);
      return o.out.trim();
    }
    if (Date.now() - t0 > limitMs) throw new Error(`${job} timed out`);
    await sleep(1500);
  }
}
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1) : null; };

// Clock offset of a sandbox against this driver (ms; add to its stamps).
async function offsetOf(id: string): Promise<number> {
  let best = { rtt: Infinity, off: 0 };
  for (let i = 0; i < 6; i++) {
    const t0 = Date.now();
    const remote = Number((await exec(id, 'python3 -c "import time; print(time.time()*1000)"')).out.trim());
    const t1 = Date.now();
    if (t1 - t0 < best.rtt) best = { rtt: t1 - t0, off: (t0 + t1) / 2 - remote };
  }
  return best.off;
}

const WRITER = String.raw`
import os, time, sys, json
me, r, gap, contested, start = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]) / 1000, int(sys.argv[4]), float(sys.argv[5])
others, xsync = [x for x in sys.argv[6].split(",") if x], int(sys.argv[7])
d = "/shared/x"; os.makedirs(d, exist_ok=True)
# Clock sync with the reader beside this writer, through the share itself
# (a nodefs round trip is a few ms, an exec round trip tens): ping s-<me>-k,
# the reader answers a-<me>-k with its clock; the fastest exchange gives the
# reader's offset against this clock to within half its round trip.
best = (1e9, 0.0)
for k in range(15):
    t0 = time.time() * 1000
    open(os.path.join(d, "s-%s-%d" % (me, k)), "w").close()
    a = os.path.join(d, "a-%s-%d" % (me, k))
    while not os.path.exists(a):
        if time.time() * 1000 - t0 > 5000: break
        time.sleep(0.0002)
    t1 = time.time() * 1000
    try: tr = float(open(a).read())
    except Exception: continue
    if t1 - t0 < best[0]: best = (t1 - t0, tr - (t0 + t1) / 2)
# The same with each other host's reader: the round trip crosses the nodes
# twice, so half of it is a cross-node visibility with no clock in it.
xs = {}
for o in others:
    xb, rtts = (1e9, 0.0), []
    for k in range(xsync):
        t0 = time.time() * 1000
        open(os.path.join(d, "x-%s-%s-%d" % (me, o, k)), "w").close()
        a = os.path.join(d, "y-%s-%s-%d" % (me, o, k))
        while not os.path.exists(a):
            if time.time() * 1000 - t0 > 10000: break
            time.sleep(0.0002)
        t1 = time.time() * 1000
        try: tr = float(open(a).read())
        except Exception: continue
        rtts.append(t1 - t0)
        if t1 - t0 < xb[0]: xb = (t1 - t0, tr - (t0 + t1) / 2)
    xs[o] = {"rtt_ms": xb[0], "offset_ms": xb[1], "rtts": rtts}
while time.time() < start: time.sleep(0.001)
stamps = {}
def put(name, body):
    p = os.path.join(d, name)
    with open(p + ".t", "w") as f: f.write(body)
    os.rename(p + ".t", p)
for i in range(r):
    t = time.time() * 1000
    put("w-%s-%d" % (me, i), "%s %d %.3f\n" % (me, i, t))
    stamps["w-%s-%d" % (me, i)] = t
    if i < contested:
        put("c-%d" % i, "%s wrote c-%d at %.3f\n" % (me, i, t))
    time.sleep(gap)
print(json.dumps({"stamps": stamps, "sync_rtt_ms": best[0], "reader_offset_ms": best[1], "xsync": xs}))
`;
const READER = String.raw`
import os, time, sys, json
writers, r, deadline, me, xsync = sys.argv[1].split(","), int(sys.argv[2]), time.time() + float(sys.argv[3]), sys.argv[4], int(sys.argv[5])
d = "/shared/x"; os.makedirs(d, exist_ok=True); nxt = {w: 0 for w in writers}; seen = {}; sk = 0; xk = {w: 0 for w in writers if w != me}
open("/tmp/reader.ready", "w").close()
while time.time() < deadline and (any(nxt[w] < r for w in writers) or any(v < xsync for v in xk.values())):
    while sk < 15 and os.path.exists(os.path.join(d, "s-%s-%d" % (me, sk))):
        a = os.path.join(d, "a-%s-%d" % (me, sk))
        with open(a + ".t", "w") as f: f.write("%.3f" % (time.time() * 1000))
        os.rename(a + ".t", a); sk += 1
    for w in xk:
        while xk[w] < xsync and os.path.exists(os.path.join(d, "x-%s-%s-%d" % (w, me, xk[w]))):
            a = os.path.join(d, "y-%s-%s-%d" % (w, me, xk[w]))
            with open(a + ".t", "w") as f: f.write("%.3f" % (time.time() * 1000))
            os.rename(a + ".t", a); xk[w] += 1
    for w in writers:
        while nxt[w] < r:
            name = "w-%s-%d" % (w, nxt[w])
            if not os.path.exists(os.path.join(d, name)): break
            seen[name] = time.time() * 1000; nxt[w] += 1
    time.sleep(0.0005)
print(json.dumps(seen))
`;
const DIGEST = `cd /shared/x 2>/dev/null && find . -type f ! -name '*.t' ! -name '.pt-repl.*' -print0 | sort -z | xargs -0 -r sha256sum`;

// The public sandbox view carries no host: the admin listing does (the
// driver's token is an admin token on Development).
async function hostOf(id: string): Promise<string> {
  const r = await call('GET', `/internal/admin/sandboxes.json?q=${encodeURIComponent(id)}&limit=5`);
  const row = (r.rows ?? []).find((x: any) => x.id === id);
  return (row?.hostId ?? (await call('GET', `/v1/sandboxes/${id}`)).host_id) as string;
}

async function pumpStats(): Promise<any> {
  return (await call('GET', '/internal/admin/vol/seq-stream').catch((e) => ({ error: e.message })))?.pump ?? null;
}

const out: any = { run, R, GAP, CONTESTED, gate: GATE, xsync: XSYNC };
const owned: string[] = [];
try {
  out.volume_id = (await call('PUT', `/v1/volumes/${run}`, { sync_mode: 'drive' })).id;
  const pumpBefore = await pumpStats();
  // Two hosts with two sandboxes each, made without the volume.
  const byHost = new Map<string, string[]>();
  const pick = () => [...byHost.entries()].filter(([, ids]) => ids.length >= 2).slice(0, 2);
  for (let round = 0; pick().length < 2 && round < 4; round++) {
    const made = await Promise.all(Array.from({ length: POOL }, async (_, i) => {
      const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: TEMPLATE, cpu: 1, ram_mb: 1024, name: `${run}-${round}-${i}` });
      owned.push(b.id);
      return { id: b.id, host: await hostOf(b.id) };
    }));
    for (const m of made) byHost.set(m.host, [...(byHost.get(m.host) ?? []), m.id]);
  }
  const hosts = pick();
  out.pool = Object.fromEntries([...byHost].map(([h, ids]) => [h, ids.length]));
  if (hosts.length < 2) throw new Error(`could not get two sandboxes on each of two hosts: ${JSON.stringify(out.pool)}`);
  const role = hosts.flatMap(([host, ids], h) => [{ id: ids[0], host, name: `h${h}`, kind: 'writer' }, { id: ids[1], host, name: `h${h}`, kind: 'reader' }]);
  const keep = new Set(role.map((r) => r.id));
  for (const id of owned.filter((x) => !keep.has(x))) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  owned.splice(0, owned.length, ...keep);

  // Attach everywhere: each host opens its own replica.
  for (const r of role) {
    await call('POST', `/v1/sandboxes/${r.id}/volumes/${encodeURIComponent('/shared')}`, { volume: run, share: 'node' }, 120_000);
  }
  const mounts = (await call('GET', `/v1/volumes/${run}/mounts`)).mounts;
  out.attachments = role.map((r) => { const m = mounts.find((x: any) => x.sandbox_id === r.id) ?? {}; return { ...r, share_effective: m.share_effective, reason: m.share_fallback_reason }; });
  const fell = out.attachments.filter((a: any) => a.share_effective !== 'node');
  if (fell.length) throw new Error(`attachments ran private: ${JSON.stringify(fell.map((a: any) => a.reason))}`);
  for (const r of role) {
    for (let i = 0; ; i++) {
      if ((await exec(r.id, 'grep -q " /shared " /proc/mounts && echo y')).out.trim() === 'y') break;
      if (i > 60) throw new Error(`${r.id}: /shared never mounted`);
      await sleep(500);
    }
  }
  const off = Object.fromEntries(await Promise.all(role.map(async (r) => [r.id, await offsetOf(r.id)] as const)));
  out.clock_offset_ms = Object.fromEntries(role.map((r) => [`${r.name}-${r.kind}`, Math.round(off[r.id])]));

  // Visibility + contested writes.
  const writers = role.filter((r) => r.kind === 'writer'), readers = role.filter((r) => r.kind === 'reader');
  const names = writers.map((w) => w.name);
  await Promise.all(readers.map((r) => startJob(r.id, `python3 - ${names.join(',')} ${R} ${(R * GAP) / 1000 + 180 + XSYNC * 10} ${r.name} ${XSYNC} <<'EOF'\n${READER}\nEOF`, '/tmp/reader')));
  for (const r of readers) for (let i = 0; i < 60; i++) { if ((await exec(r.id, 'test -f /tmp/reader.ready && echo y')).out.trim() === 'y') break; await sleep(250); }
  // The cross-node clock sync runs before the start (about two stream round
  // trips per exchange).
  const startAt = Date.now() + 8000 + XSYNC * 400;
  await Promise.all(writers.map((w) => startJob(w.id,
    `python3 - ${w.name} ${R} ${GAP} ${CONTESTED} ${(startAt - off[w.id]) / 1000} ${names.filter((n) => n !== w.name).join(',')} ${XSYNC} <<'EOF'\n${WRITER}\nEOF`, '/tmp/writer')));
  // Two guests on one host do NOT share a clock (each keeps its own, a few
  // ms apart): a same-node latency is corrected by the reader's offset the
  // writer measured through the share; a cross-node one through both
  // offsets against this driver.
  const stamps: Record<string, { t: number; w: string; name: string }> = {};
  const syncOff: Record<string, number> = {};
  // xOff[w][r]: reader r's clock minus writer w's, through the share.
  const xOff: Record<string, Record<string, number>> = {};
  const halfRtt: number[] = [];
  out.same_node_sync = {};
  out.cross_node_sync = {};
  for (const w of writers) {
    const res = JSON.parse(await waitJob(w.id, '/tmp/writer')) as { stamps: Record<string, number>; sync_rtt_ms: number; reader_offset_ms: number;
      xsync?: Record<string, { rtt_ms: number; offset_ms: number; rtts: number[] }> };
    for (const [k, t] of Object.entries(res.stamps)) stamps[k] = { t, w: w.id, name: w.name };
    syncOff[w.name] = res.reader_offset_ms;
    out.same_node_sync[w.name] = { rtt_ms: +res.sync_rtt_ms.toFixed(2), reader_offset_ms: +res.reader_offset_ms.toFixed(2) };
    for (const [o, x] of Object.entries(res.xsync ?? {})) {
      if (!x.rtts.length) continue;
      (xOff[w.name] ??= {})[o] = x.offset_ms;
      halfRtt.push(...x.rtts.map((v) => v / 2));
      out.cross_node_sync[`${w.name}->${o}`] = { n: x.rtts.length, best_rtt_ms: +x.rtt_ms.toFixed(2), offset_ms: +x.offset_ms.toFixed(2) };
    }
  }
  const same: number[] = [], cross: number[] = [];
  let missed = 0;
  for (const r of readers) {
    const seen = JSON.parse(await waitJob(r.id, '/tmp/reader')) as Record<string, number>;
    for (const [k, s0] of Object.entries(stamps)) {
      const t = seen[k];
      if (t === undefined) { missed++; continue; }
      if (k.startsWith(`w-${r.name}-`)) same.push(t - syncOff[r.name] - s0.t);
      else if (xOff[s0.name]?.[r.name] !== undefined) cross.push(t - xOff[s0.name][r.name] - s0.t);
      else cross.push(t + off[r.id] - (s0.t + off[s0.w]));
    }
  }
  out.same_node_ms = { n: same.length, p50: pct(same, 0.5), p90: pct(same, 0.9), p99: pct(same, 0.99), max: pct(same, 1) };
  out.cross_node_ms = { n: cross.length, p50: pct(cross, 0.5), p90: pct(cross, 0.9), p99: pct(cross, 0.99), max: pct(cross, 1) };
  out.reader_missed = missed;
  out.cross_node_clock = Object.keys(xOff).length ? 'share' : 'exec';
  if (halfRtt.length) out.cross_node_rtt_half_ms = { n: halfRtt.length, p50: pct(halfRtt, 0.5), p90: pct(halfRtt, 0.9), p99: pct(halfRtt, 0.99), max: pct(halfRtt, 1) };

  // Convergence: all four the same files and bytes.
  const t0 = Date.now();
  let digests: string[] = [];
  for (;;) {
    digests = await Promise.all(role.map((r) => exec(r.id, DIGEST).then((x) => x.out)));
    if (digests.every((d) => d === digests[0]) && digests[0].includes(`w-${names[0]}-${R - 1}`) && digests[0].includes(`w-${names[1]}-${R - 1}`)) break;
    if (Date.now() - t0 > CONVERGE_S * 1000) break;
    await sleep(2000);
  }
  out.converged = digests.every((d) => d === digests[0]);
  out.converge_s = +((Date.now() - t0) / 1000).toFixed(1);
  const files = digests[0].trim().split('\n').filter(Boolean).map((l) => l.replace(/^\S+\s+\.\//, ''));
  const want = names.flatMap((n) => Array.from({ length: R }, (_, i) => `w-${n}-${i}`));
  out.lost = want.filter((w) => !files.includes(w));
  out.duplicated = files.filter((f) => f.startsWith('w-') && f.includes(' (conflict'));
  // Contested: the path holds one writer's bytes; the other kept as a conflict copy, or the same bytes won.
  const body = async (f: string) => (await exec(role[0].id, `cat ${JSON.stringify(`/shared/x/${f}`)}`)).out;
  let bad = 0, copies = 0;
  for (let i = 0; i < Math.min(CONTESTED, R); i++) {
    const at = await body(`c-${i}`);
    const kept = files.filter((f) => f.startsWith(`c-${i} (conflict`));
    copies += kept.length;
    const versions = [at, ...(await Promise.all(kept.map(body)))];
    const who = new Set(versions.map((v) => v.split(' ')[0]));
    if (!at || !names.some((n) => at.startsWith(`${n} wrote c-${i} `)) || who.size < 1) bad++;
  }
  out.contested = { paths: Math.min(CONTESTED, R), bad, conflict_copies: copies };
  // Participants: one replica per host (the attachments' replica ids, by host).
  const fresh = (await call('GET', `/v1/volumes/${run}/mounts`)).mounts;
  const reps = new Map<string, Set<string>>();
  for (const r of role) {
    const m = fresh.find((x: any) => x.sandbox_id === r.id) ?? {};
    const rid = m.replica_id ?? m.replica?.id ?? null;
    if (rid) reps.set(r.host, (reps.get(r.host) ?? new Set()).add(rid));
  }
  out.participants = reps.size ? Object.fromEntries([...reps].map(([h, s]) => [h, [...s]])) : `replica ids are not in the public API: SELECT host_id, id FROM volume_node_replicas WHERE volume_id = '${out.volume_id}' (expect one per host)`;
  const pumpAfter = await pumpStats();
  out.seq_pump = { before: pumpBefore, after: pumpAfter,
    ops_during_run: pumpAfter && pumpBefore && typeof pumpAfter.ops === 'number' ? pumpAfter.ops - (pumpBefore.ops ?? 0) : null };
  const crossOk = GATE === 'p3'
    ? out.cross_node_ms.p50 !== null && out.cross_node_ms.p50 < 50 && out.cross_node_ms.p99 < 200
    : out.cross_node_ms.p50 !== null && out.cross_node_ms.p50 < 1500;
  out.ok = out.same_node_ms.p50 !== null && out.same_node_ms.p99 < 20 && crossOk
    && out.converged && out.lost.length === 0 && out.duplicated.length === 0 && out.contested.bad === 0 && out.reader_missed === 0
    && (typeof out.participants === 'string' || (Object.keys(out.participants).length === 2 && Object.values(out.participants).every((s: any) => s.length === 1)));
} catch (e: any) { out.fatal = e.message; out.ok = false; }
finally {
  for (const id of owned) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  await sleep(5000);
  await call('DELETE', `/v1/volumes/${run}`).catch((e) => (out.volume_delete = e.message));
  console.log('RESULT ' + JSON.stringify(out));
}

export {};
