// How much of a set of volumes dedups at each chunk size, from their raw
// images: each volume is mounted read-only in a box, its block device is read
// whole and hashed in fixed windows (4 KiB = the ext4 block, where every file's
// data starts; 64 KiB; 1 MiB = today's volume block). All-zero windows are
// skipped, as the volume store skips them. Reports raw bytes, the bytes left
// after dedup across all the volumes at each size, and the ratio.
//
//   PT_API_URL=... PT_TOKEN=... VOLUMES=a,b,c bun depot-chunks.ts
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const VOLUMES = (process.env.VOLUMES ?? '').split(',').filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(330_000) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`);
    return j;
  }
}
// Prints one line per window size: "<size> <hex hash> ..." for the non-zero
// windows, 8 bytes of sha256 each (collisions are negligible at this count).
const HASH = String.raw`
import hashlib, sys
dev = [l.split()[0] for l in open('/proc/mounts') if l.split()[1] == '/workspace'][0]
sizes = [4096, 65536, 1 << 20]
seen = {s: [] for s in sizes}
zero = {s: bytes(s) for s in sizes}
with open(dev, 'rb', buffering=0) as f:
    while True:
        big = f.read(1 << 20)
        if not big: break
        for s in sizes:
            for o in range(0, len(big), s):
                w = big[o:o + s]
                if w != zero[s][:len(w)]: seen[s].append(hashlib.sha256(w).hexdigest()[:16])
for s in sizes: print(s, ' '.join(seen[s]))
`;
const out: any = { volumes: VOLUMES, per_size: {} };
const sets: Record<number, Set<string>> = {}; const raw: Record<number, number> = {};
for (const v of VOLUMES) {
  const b = await call('POST', '/v1/sandboxes?wait_for_state=running', { template: 'pt-base', cpu: 1, ram_mb: 1024, name: `dc-${v}`, volumes: { '/workspace': { volume: v, read_only: true } } });
  try {
    await call('POST', `/v1/sandboxes/${b.id}/exec`, { cmd: ['bash', '-c', `cat > /tmp/h.py <<'EOF'\n${HASH}\nEOF\necho ok`], timeout_ms: 60_000 });
    // An exec's children die with it: the hash runs as a managed process.
    await call('POST', `/v1/sandboxes/${b.id}/processes`, { cmd: `bash -c 'python3 /tmp/h.py > /tmp/h.out 2> /tmp/h.err < /dev/null; echo $? > /tmp/h.rc'` });
    for (;;) {
      const r = (await call('POST', `/v1/sandboxes/${b.id}/exec`, { cmd: ['bash', '-c', 'cat /tmp/h.rc 2>/dev/null'], timeout_ms: 30_000 }).catch(() => null))?.result;
      const rc = String(r?.stdout ?? '').trim();
      if (rc !== '') {
        if (rc !== '0') throw new Error(`hash ${v} exit ${rc}: ${(await call('POST', `/v1/sandboxes/${b.id}/exec`, { cmd: ['bash', '-c', 'tail -3 /tmp/h.err'], timeout_ms: 30_000 })).result.stdout}`);
        break;
      }
      await sleep(3000);
    }
    const dl = await fetch(`${API}/v1/sandboxes/${b.id}/files?path=/tmp/h.out`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    for (const line of (await dl.text()).split('\n').filter(Boolean)) {
      const [s, ...hs] = line.split(' '); const n = Number(s);
      (sets[n] ??= new Set()); raw[n] = (raw[n] ?? 0) + hs.length * n;
      for (const h of hs) sets[n].add(h);
    }
    console.log(`hashed ${v}`, Object.fromEntries(Object.entries(raw).map(([k, x]) => [k, x])));
  } finally { await call('DELETE', `/v1/sandboxes/${b.id}`).catch(() => {}); }
}
for (const [s, set] of Object.entries(sets)) {
  const n = Number(s);
  out.per_size[`${n / 1024} KiB`] = { raw_nonzero_bytes: raw[n], unique_bytes: set.size * n, ratio: +(raw[n] / (set.size * n)).toFixed(2) };
}
console.log('RESULT ' + JSON.stringify(out, null, 2));

export {};
