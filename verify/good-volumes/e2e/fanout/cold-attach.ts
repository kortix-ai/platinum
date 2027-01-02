// Cold-node attach (P4 gate, docs/internal/volume-node-share-plan.md): how long
// the first metadata walk and the first full read of a session workspace take
// when the box that attaches it runs on a host whose block cache (L1) does not
// hold the volume, against one that does, and with a prewarm in front.
//
//   PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=<admin token> bun cold-attach.ts
//
// The token must be an admin token: the reader box is stopped, moved to the
// chosen host with POST /v1/sandboxes/:id/migrate and started there before the
// volume is attached, and the prewarm and L1 drop go through
// /internal/admin/vol/prewarm.
//
// A builder box writes FILES files (seeded per run, so no host has the blocks
// from an earlier run), saves and is deleted. For each case a bare box in the
// session shape lands on a host, the volume is hot-attached at /workspace,
// and the guest times `find /workspace | wc -l` (walk) and then
// `tar -cf - /workspace | wc -c` (full read):
//   warm     the builder's host: its commit left every block in L1
//   cold     another host, never shown the volume
//   again    that host once more, its L1 now holding the blocks (the
//            prewarm ceiling on that host)
//   prewarm  another host, after POST /internal/admin/vol/prewarm {wait: true}
//            (PREWARM=1; needs the P4 control plane and hosts)
//   race     another host, prewarm sent with the attach, not waited for
//            (PREWARM=1)
// With DROP=1 the cold host's L1 copy of the volume is dropped first (P4
// hosts), so `cold` can run on any host. Prints one RESULT JSON; deletes
// everything it creates.
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const FILES = Number(process.env.FILES ?? 72000);
const TEMPLATE = process.env.TEMPLATE ?? 'pt-base';
const PREWARM = process.env.PREWARM === '1';
const DROP = process.env.DROP === '1';
const ROUNDS = Number(process.env.ROUNDS ?? 1);
const run = `ca-${Date.now().toString(36)}`;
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
let jobSeq = 0;
const exec1 = async (id: string, sh: string) => (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['bash', '-c', sh], timeout_ms: 290_000 }, 330_000)).result;
// An exec's children die with it: a long step runs as a managed process.
const exec = async (id: string, sh: string) => {
  const j = `/tmp/job${++jobSeq}`;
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
const timed = async (id: string, sh: string) => Number(await exec(id, `s=$(date +%s%N); { ${sh}; } >/dev/null 2>&1; e=$(date +%s%N); echo $(( (e-s)/1000000 ))`));
const SHAPE = { template: TEMPLATE, cpu: 2, ram_mb: 4096 };
const create = (name: string, volumes?: Record<string, unknown>) => call('POST', '/v1/sandboxes?wait_for_state=running', { ...SHAPE, name, ...(volumes ? { volumes } : {}) });
const del = async (id: string) => { for (let k = 0; k < 8; k++) { try { return await call('DELETE', `/v1/sandboxes/${id}`); } catch (e: any) { if (e.status === 404) return; await sleep(2000 * (k + 1)); } } };
const hostOf = async (id: string) => (await call('GET', `/v1/sandboxes/${id}`)).hostId as string;

// depot-bars.ts's workspace, seeded by the run so its blocks are new.
const GEN = String.raw`
import os, random, sys
root, n, seed = sys.argv[1], int(sys.argv[2]), sys.argv[3]
random.seed(seed)
words = [("w%d%s" % (i, seed)).encode() * 3 for i in range(4000)]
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
print(total)
`;

const owned = new Set<string>();
const out: any = { run, files: FILES, shape: SHAPE, cases: [] as any[] };
try {
  const hostList: any[] = await call('GET', '/internal/admin/hosts.json');
  const ready = hostList.filter((h) => h.state === 'ready' && Number(h.volV ?? 0) >= 1).map((h) => h.id as string);
  const vol = await call('PUT', `/v1/volumes/${run}`, { sync_mode: 'git' });
  log('volume', vol.name, 'hosts', ready.length);
  const b = await create(`${run}-builder`, { '/workspace': { volume: run } }); owned.add(b.id);
  const builderHost = await hostOf(b.id);
  await exec(b.id, `cat > /tmp/gen.py <<'EOF'\n${GEN}\nEOF`);
  out.workspace_bytes = Number(await exec(b.id, `python3 /tmp/gen.py /workspace ${FILES} ${run}`));
  out.entries = Number(await exec(b.id, 'find /workspace | wc -l'));
  await timed(b.id, 'sync; pt-vol commit /workspace');
  await del(b.id); owned.delete(b.id);
  log('workspace', out.entries, 'entries', out.workspace_bytes, 'bytes, built on', builderHost);
  await sleep(5000);

  // One case: a bare box on `host`, the volume hot-attached, then walk + full read.
  const measure = async (name: string, host: string, before?: (id: string) => Promise<unknown>) => {
    const id = (await create(`${run}-${name}`)).id; owned.add(id);
    let on = await hostOf(id);
    if (on !== host) {
      await call('POST', `/v1/sandboxes/${id}/stop?wait_for_state=stopped`);
      for (let k = 0; ; k++) {
        try { await call('POST', `/v1/sandboxes/${id}/migrate`, { target_host_id: host }); break; } catch (e: any) {
          // The stop, or its snapshot's way to the object store, takes a while.
          if (k === 40 || !/sandbox_not_stopped|cross-host snapshot/.test(e.message)) throw e;
          await sleep(5000);
        }
      }
      await call('POST', `/v1/sandboxes/${id}/start?wait_for_state=running`);
      for (let k = 0; k < 120 && ((await call('GET', `/v1/sandboxes/${id}`)).state !== 'running'); k++) await sleep(1000);
      on = await hostOf(id);
    }
    const pre = before ? await before(id) : undefined;
    const s = Date.now();
    await call('POST', `/v1/sandboxes/${id}/volumes/_`, { mount_path: '/workspace', volume: run });
    const attach = Date.now() - s;
    const walk = await timed(id, 'find /workspace | wc -l');
    const full = await timed(id, 'tar -cf - /workspace | wc -c');
    await del(id); owned.delete(id);
    const r = { name, host: on, builder_host: on === builderHost, attach_ms: attach, walk_ms: walk, full_read_ms: full, ...(pre ? { prewarm: pre } : {}) };
    out.cases.push(r); log(name, JSON.stringify(r));
    return r;
  };
  const others = ready.filter((h) => h !== builderHost);
  const prewarm = (host: string, wait: boolean, drop = false) =>
    call('POST', '/internal/admin/vol/prewarm', { volume: run, host_id: host, wait, ...(drop ? { drop: true } : {}) });
  // The same reads on a box that boots with the volume mounted (depot-bars.ts's
  // restore), on whichever host placement picks: the hot-attach cases compare
  // against it.
  const boot = async (name: string) => {
    const s = Date.now();
    const id = (await create(`${run}-${name}`, { '/workspace': { volume: run } })).id; owned.add(id);
    const create_ms = Date.now() - s;
    const on = await hostOf(id);
    const walk = await timed(id, 'find /workspace | wc -l');
    const full = await timed(id, 'tar -cf - /workspace | wc -c');
    await del(id); owned.delete(id);
    const r = { name, host: on, builder_host: on === builderHost, create_ms, walk_ms: walk, full_read_ms: full };
    out.cases.push(r); log(name, JSON.stringify(r));
  };
  for (let round = 0; round < ROUNDS; round++) {
    if (process.env.BOOT !== '0') await boot(`boot${round}`);
    await measure(`warm${round}`, builderHost);
    // Each cold case takes a host that has not read the volume yet, unless
    // DROP=1 empties that host's copy first.
    const coldHost = DROP ? (others[0] ?? builderHost) : others[round * (PREWARM ? 3 : 1)];
    if (!coldHost) { log('no cold host left'); break; }
    await measure(`cold${round}`, coldHost, DROP ? () => prewarm(coldHost, true, true) : undefined);
    // The same host again, now that the cold box's reads left the blocks in
    // its L1: the most a prewarm there can win.
    await measure(`again${round}`, coldHost);
    if (PREWARM) {
      const h2 = DROP ? coldHost : others[round * 3 + 1];
      if (h2) await measure(`prewarm${round}`, h2, async () => {
        if (DROP) await prewarm(h2, true, true);
        const s = Date.now(); const r = await prewarm(h2, true); return { ...r, wall_ms: Date.now() - s };
      });
      const h3 = DROP ? coldHost : others[round * 3 + 2];
      if (h3) await measure(`race${round}`, h3, async () => { if (DROP) await prewarm(h3, true, true); return prewarm(h3, false); });
    }
  }
} catch (e: any) { out.fatal = e.message; log('FATAL', e.message); }
finally {
  for (const id of [...owned]) await del(id);
  await sleep(8000);
  for (let k = 0; k < 12; k++) { try { await call('DELETE', `/v1/volumes/${run}`); break; } catch { await sleep(10_000); } }
  out.wall_s = (Date.now() - t0) / 1000;
  console.log('RESULT ' + JSON.stringify(out, null, 2));
}

export {};
