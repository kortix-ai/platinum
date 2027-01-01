// Space when sessions do NOT share a base: S fresh volumes, each written by its
// own box with the same files in a different order (separate installs of the
// same packages). File-level dedup stores those files once; block-level dedup
// only shares what lands in identical 1 MiB-aligned blocks. MODE=same writes
// them in the same order (the best case for blocks) for comparison.
//
//   PT_API_URL=... PT_TOKEN=... S=10 FILES=20000 MODE=shuffled bun depot-indep.ts
//
// Every session saves at the same moment, as independent sessions do: with
// volume format 2 (flags.vol_chunked_format, or the org's volChunked) they
// share the files' chunks through the chunk catalog even then. Measured per
// session: the save's time in the guest and its uploaded bytes (commit
// history). Then the org's block sweep runs and RESULT.stored has what the
// volumes store (depot-stored.ts; STORED=0 skips it). Leaves the volumes
// (names in RESULT) for depot-chunks.ts; delete them after.
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
import { storedBytes } from './depot-stored';
const S = Number(process.env.S ?? 10), FILES = Number(process.env.FILES ?? 20000), MODE = process.env.MODE ?? 'shuffled';
const run = `di-${MODE.slice(0, 2)}-${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, timeoutMs = 900_000): Promise<any> {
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
// Same content for every session (seed 7); the order files are written in is
// the session's own unless MODE=same.
const GEN = String.raw`
import os, random, sys
root, n, order_seed = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
random.seed(7)
words = [("w%d" % i).encode() * 3 for i in range(4000)]
def blob(k):
    out, size = [], 0
    while size < k:
        w = random.choice(words); out.append(w); size += len(w) + 1
    return b" ".join(out)[:k]
files = []
for i in range(n):
    k = int(random.lognormvariate(8.6, 1.0))
    if i % 250 == 0: k = random.randint(1 << 20, 8 << 20)
    files.append(("node_modules/pkg%d/lib/sub%d/f%d.js" % (i // 64, i % 8, i), blob(k)))
if order_seed >= 0: random.Random(order_seed).shuffle(files)
for p, b in files:
    p = os.path.join(root, p); os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f: f.write(b)
print(sum(len(b) for _, b in files))
`;
const out: any = { run, S, FILES, MODE, volumes: [] as string[], logical: 0, saves: [] as unknown[] };
const owned: string[] = [];
try {
  await Promise.all(Array.from({ length: S }, async (_, i) => {
    const name = `${run}-${i}`; await call('PUT', `/v1/volumes/${name}`, { sync_mode: 'git' }); out.volumes.push(name);
    const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: 'pt-base', cpu: 1, ram_mb: 1024, name: `${name}-b`, volumes: { '/workspace': { volume: name } } }); owned.push(b.id);
    await exec(b.id, `cat > /tmp/gen.py <<'EOF'\n${GEN}\nEOF`);
    await exec(b.id, `python3 /tmp/gen.py /workspace ${FILES} ${MODE === 'same' ? -1 : i + 1} > /dev/null`);
    // The save, timed in the guest; its uploaded bytes from the commit it made.
    const saveMs = Number(await exec(b.id, `s=$(date +%s%N); pt-vol commit /workspace >/dev/null; e=$(date +%s%N); echo $(( (e-s)/1000000 ))`));
    const h = await call('GET', `/v1/volumes/${name}/commits?limit=1`).catch(() => null);
    const c = h?.commits?.[0] ?? h?.data?.[0] ?? null;
    out.saves.push({ volume: name, save_ms: saveMs, uploaded_bytes: c?.stats?.uploaded_bytes ?? null, uploaded_blocks: c?.stats?.uploaded_blocks ?? null, dirty_blocks: c?.stats?.dirty_blocks ?? null });
    await call('DELETE', `/v1/sandboxes/${b.id}`);
  }));
  await sleep(10_000);
  const vols = await Promise.all(out.volumes.map((n: string) => call('GET', `/v1/volumes/${n}`)));
  out.logical = vols.reduce((a: number, v: any) => a + Number(v.logical_bytes), 0);
  if (process.env.STORED !== '0') out.stored = await storedBytes(out.volumes, { orgId: process.env.ORG_ID || undefined });
} catch (e: any) { out.fatal = e.message; }
finally {
  for (const id of owned) await call('DELETE', `/v1/sandboxes/${id}`).catch(() => {});
  console.log('RESULT ' + JSON.stringify(out));
}

export {};
