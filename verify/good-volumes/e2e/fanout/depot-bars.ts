// The Depots benchmark's bars, measured on Volumes (raw REST, no SDK).
//
//   PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=... bun verify/good-volumes/e2e/fanout/depot-bars.ts
//
// One session workspace on a volume: a builder box writes a large workspace
// (FILES files in ~16k folders, symlinks and hard links, ~1.15 GiB like the
// Depots "large" case), saves it, and is deleted. New boxes in the Kortix shape
// (2 vCPU, 4 GiB) then start with the volume mounted at /workspace, the way a
// returning user's box would. Measured:
//   - turn-end save: `pt-vol commit` after editing 3 files / nothing / 500 new
//     files, its time in the guest and the bytes it uploaded (commit history:
//     whole 1 MiB blocks in format 1, changed chunks and recipes in format 2)
//   - restore: box create → running with the volume mounted, against a box with none
//   - first touch on the restored box: metadata walk, 2,000 random reads, full read
//   - space: N sessions forked from the saved workspace, each a turn of its own
// Prints one RESULT JSON; deletes what it creates (KEEP=1 keeps the volumes
// for the space measurement).
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const FILES = Number(process.env.FILES ?? 72000);
const RESTORES = Number(process.env.RESTORES ?? 5);
const SESSIONS = Number(process.env.SESSIONS ?? 10);
const run = `dv-${Date.now().toString(36)}`;
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, body?: unknown, timeoutMs = 600_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) { const e: any = new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`); e.status = r.status; throw e; }
    return j;
  }
}
// exec caps a call at 300 s; a step that may run longer (writing a 1 GiB
// workspace, its first save) runs as a managed process and is polled. Timings
// come from inside the guest, so the poll does not show in them.
let jobSeq = 0;
const exec1 = async (id: string, sh: string) => (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: 290_000 }, 330_000)).result;
const exec = async (id: string, sh: string) => {
  const j = `/tmp/job${++jobSeq}`;
  // An exec's children die with it: the job runs as a managed process.
  await exec1(id, `cat > ${j}.sh <<'PTEOF'\n${sh}\nPTEOF\necho ok`);
  await call('POST', `/v1/sandboxes/${id}/processes`, { cmd: `bash -c 'bash ${j}.sh > ${j}.out 2> ${j}.err < /dev/null; echo $? > ${j}.rc'` });
  for (;;) {
    const r = await exec1(id, `[ -f ${j}.rc ] || { sleep 1; [ -f ${j}.rc ] || exit 9; }; cat ${j}.rc`).catch(() => null);
    if (r && r.exit_code === 0) {
      const rc = Number(String(r.stdout).trim());
      const o = await exec1(id, `cat ${j}.out; echo; cat ${j}.err >&2`);
      if (rc !== 0) throw new Error(`exit ${rc}: ${String(o.stderr).slice(0, 400)}`);
      return String(o.stdout).trim();
    }
    await sleep(1000);
  }
};
// The Kortix session shape.
const SHAPE = { template: 'pt-base', cpu: 2, ram_mb: 4096 };
const create = (name: string, volumes?: Record<string, unknown>) => call('POST', '/v1/sandboxes?wait_for_state=running', { ...SHAPE, name, ...(volumes ? { volumes } : {}) });
const del = async (id: string) => { for (let k = 0; k < 8; k++) { try { return await call('DELETE', `/v1/sandboxes/${id}`); } catch (e: any) { if (e.status === 404) return; await sleep(2000 * (k + 1)); } } };
const pct = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? { p50: s[Math.floor(s.length / 2)], p90: s[Math.min(s.length - 1, Math.floor(s.length * 0.9))], n: s.length } : null; };
const ms = async (f: () => Promise<unknown>) => { const s = Date.now(); await f(); return Date.now() - s; };
// Seconds as the guest measures them (no API round trip in the number).
const timed = async (id: string, sh: string) => Number(await exec(id, `s=$(date +%s%N); { ${sh}; } >/dev/null 2>&1; e=$(date +%s%N); echo $(( (e-s)/1000000 ))`));

// A workspace shaped like the Depots "large" case: many small files in deep
// folders, a few large ones, symlinks and pnpm-style hard links. Text-like
// content (compressible like source and node_modules), seeded, so every run is the same.
const GEN = String.raw`
import os, random, sys
root, n = sys.argv[1], int(sys.argv[2])
random.seed(7)
words = [("w%d" % i).encode() * 3 for i in range(4000)]
def blob(k):
    out, size = [], 0
    while size < k:
        w = random.choice(words); out.append(w); size += len(w) + 1
    return b" ".join(out)[:k]
dirs = [os.path.join(root, "node_modules", "pkg%d" % (i // 8), "lib", "sub%d" % (i % 8)) for i in range(16000)]
for d in dirs: os.makedirs(d, exist_ok=True)
total = 0
for i in range(n):
    d = dirs[i % len(dirs)]
    k = int(random.lognormvariate(8.6, 1.0))
    if i % 250 == 0: k = random.randint(1 << 20, 8 << 20)
    p = os.path.join(d, "f%d.js" % i)
    with open(p, "wb") as f: f.write(blob(k))
    total += k
    if i % 13 == 0: os.symlink("f%d.js" % i, os.path.join(d, "l%d.js" % i))
    if i % 3 == 0: os.link(p, os.path.join(d, "h%d.js" % i))
os.makedirs(os.path.join(root, "src"), exist_ok=True)
for j in range(200):
    with open(os.path.join(root, "src", "m%d.ts" % j), "wb") as f: f.write(blob(4000))
print(total)
`;

const owned = new Set<string>();
const out: any = { run, files: FILES, shape: SHAPE };
try {
  const vol = await call('PUT', `/v1/volumes/${run}`, { sync_mode: 'git' });
  log('volume', vol.name);

  // ── a session builds its workspace and saves at turn end
  const b = await create(`${run}-builder`, { '/workspace': { volume: run } }); owned.add(b.id);
  await exec(b.id, `cat > /tmp/gen.py <<'EOF'\n${GEN}\nEOF`);
  let s = Date.now();
  out.workspace_bytes = Number(await exec(b.id, `python3 /tmp/gen.py /workspace ${FILES}`));
  out.generate_ms = Date.now() - s;
  out.entries = Number(await exec(b.id, `find /workspace | wc -l`));
  out.du = await exec(b.id, `du -sh /workspace | cut -f1`);
  log('workspace', out.entries, 'entries', out.du, `${out.generate_ms} ms`);
  // What the save just made uploaded (0 for a save that committed nothing).
  let lastHead = '';
  const uploaded = async () => {
    const h = await call('GET', `/v1/volumes/${run}/commits?limit=1`).catch(() => null);
    const c = h?.commits?.[0];
    if (!c || c.id === lastHead) return 0;
    lastHead = c.id;
    return Number(c.stats?.uploaded_bytes ?? 0);
  };
  out.save_first_ms = await timed(b.id, 'pt-vol commit /workspace');
  out.save_first_bytes = await uploaded();
  const editMs: number[] = [], noopMs: number[] = [], addMs: number[] = [];
  const editB: number[] = [], noopB: number[] = [], addB: number[] = [];
  for (let i = 0; i < 10; i++) { editMs.push(await timed(b.id, `for j in 1 2 3; do echo "// turn ${i} edit $j" >> /workspace/src/m$((j*7+${i})).ts; done; pt-vol commit /workspace`)); editB.push(await uploaded()); }
  for (let i = 0; i < 10; i++) { noopMs.push(await timed(b.id, 'pt-vol commit /workspace')); noopB.push(await uploaded()); }
  for (let i = 0; i < 3; i++) { addMs.push(await timed(b.id, `mkdir -p /workspace/node_modules/new${i} && for k in $(seq 1 500); do head -c 3000 /workspace/src/m$((k%200)).ts > /workspace/node_modules/new${i}/x$k.js; done; pt-vol commit /workspace`)); addB.push(await uploaded()); }
  out.save_ms = { first_full: out.save_first_ms, edit3: pct(editMs), nothing: pct(noopMs), add500: pct(addMs) };
  out.save_uploaded_bytes = { first_full: out.save_first_bytes, edit3: pct(editB), nothing: pct(noopB), add500: pct(addB) };
  log('saves', JSON.stringify(out.save_ms), JSON.stringify(out.save_uploaded_bytes));
  s = Date.now(); await del(b.id); owned.delete(b.id); out.builder_delete_ms = Date.now() - s;
  await sleep(5000);
  out.volume_after_save = (({ logical_bytes, unique_bytes, file_count }) => ({ logical_bytes, unique_bytes, file_count }))(await call('GET', `/v1/volumes/${run}`));

  // ── a returning user: a new box with the workspace mounted, against a box with none
  const bare: number[] = [], withVol: number[] = [], walk: number[] = [], rand: number[] = [], full: number[] = [], attach: number[] = [];
  for (let i = 0; i < RESTORES; i++) {
    let id = ''; let t = Date.now();
    id = (await create(`${run}-bare${i}`)).id; owned.add(id); bare.push(Date.now() - t);
    // the same box shape, hot-attaching the workspace after boot
    attach.push(await ms(() => call('POST', `/v1/sandboxes/${id}/volumes/_`, { mount_path: '/workspace', volume: run })));
    await del(id); owned.delete(id);
    t = Date.now(); id = (await create(`${run}-ret${i}`, { '/workspace': { volume: run } })).id; owned.add(id); withVol.push(Date.now() - t);
    walk.push(await timed(id, 'find /workspace | wc -l'));
    rand.push(await timed(id, 'find /workspace/node_modules -name "f*.js" | shuf -n 2000 --random-source=<(yes) | xargs cat | wc -c'));
    full.push(await timed(id, 'tar -cf - /workspace | wc -c'));
    await del(id); owned.delete(id);
    log(`restore ${i}`, { bare: bare.at(-1), withVol: withVol.at(-1), attach: attach.at(-1), walk: walk.at(-1), rand: rand.at(-1), full: full.at(-1) });
  }
  out.restore_ms = { box_boot_no_volume: pct(bare), box_boot_with_workspace: pct(withVol), hot_attach_after_boot: pct(attach), first_metadata_walk: pct(walk), first_2000_random_reads: pct(rand), first_full_read: pct(full) };

  // ── space: SESSIONS sessions forked from the saved workspace, each running a turn
  const forks: string[] = [];
  for (let i = 0; i < SESSIONS; i++) { const f = await call('POST', `/v1/volumes/${run}/fork`, { name: `${run}-s${i}` }); forks.push(f.name); }
  // Sessions three at a time in small boxes: the space they leave does not depend on the box.
  let next = 0;
  await Promise.all([0, 1, 2].map(async () => { for (let i = next++; i < forks.length; i = next++) { const name = forks[i];
    const id = (await call('POST', '/v1/sandboxes?wait_for_state=running', { template: 'pt-base', cpu: 1, ram_mb: 1024, name: `${run}-sess${i}`, volumes: { '/workspace': { volume: name } } })).id; owned.add(id);
    // a turn: edit sources, add a dependency (~2 MiB of new files), write a log
    await exec(id, `for j in 1 2 3; do echo "// session ${i}" >> /workspace/src/m$j.ts; done; mkdir -p /workspace/node_modules/dep${i}; for k in $(seq 1 600); do head -c 3500 /workspace/src/m$((k%200)).ts | sed "s/w/s${i}/g" > /workspace/node_modules/dep${i}/y$k.js; done; head -c 1000000 /dev/urandom | base64 > /workspace/turn.log; pt-vol commit /workspace`);
    await del(id); owned.delete(id);
  } }));
  // Raw is every session's latest workspace in full. What is stored is measured
  // by the block sweep (it bills each shared block once, to the oldest live
  // volume): run it (POST /internal/admin/vol/gc/run with wait:true, or poll the 202's run id) and sum unique_bytes over
  // out.space.volumes. KEEP=1 leaves the volumes for that.
  const vols = await Promise.all(forks.map((n) => call('GET', `/v1/volumes/${n}`)));
  out.space = { sessions: SESSIONS, raw_latest_bytes: vols.reduce((a, v) => a + Number(v.logical_bytes), 0), volumes: [run, ...forks] };
  log('space', JSON.stringify(out.space));
  if (process.env.KEEP !== '1') for (const n of forks) await call('DELETE', `/v1/volumes/${n}`).catch(() => {});
} catch (e: any) { out.fatal = e.message; log('FATAL', e.message); }
finally {
  for (const id of [...owned]) await del(id);
  await sleep(8000);
  if (process.env.KEEP !== '1') for (let k = 0; k < 12; k++) { try { await call('DELETE', `/v1/volumes/${run}`); break; } catch { await sleep(10_000); } }
  out.wall_s = (Date.now() - t0) / 1000;
  console.log('RESULT ' + JSON.stringify(out, null, 2));
}

export {};
