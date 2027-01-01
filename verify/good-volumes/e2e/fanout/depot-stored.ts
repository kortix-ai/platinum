// What a set of volumes really stores, from the API (P5 bars,
// docs/internal/volume-node-share-plan.md): runs the org's block sweep, then
// reads each volume's format, logical bytes and billed unique bytes. The
// sweep bills each stored object once, to the oldest volume that reaches it,
// so for sessions that wrote the same files the oldest one's bytes are what
// one session costs alone, and the rest is what each further session added.
//
//   PT_API_URL=... PT_TOKEN=<admin> VOLUMES=a,b,c [ORG_ID=org_...] [SWEEP=0] bun depot-stored.ts
//
// Prints one RESULT JSON:
//   stored_ratio  logical / stored, compression included (what billing sees)
//   dedup         N x the largest volume's stored bytes / all stored bytes:
//                 how many sessions share one session's storage
//   per_session_added  stored bytes the other sessions added, on average
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const VOLUMES = (process.env.VOLUMES ?? '').split(',').filter(Boolean);
const ORG_ID = process.env.ORG_ID || undefined;
const SWEEP = process.env.SWEEP !== '0';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, body?: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(1_800_000) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if ((r.status === 429 || r.status === 502 || (r.status === 503 && /capacity|unavailable/.test(text))) && attempt < 40) { await sleep(3000); continue; }
    if (!r.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`);
    return j;
  }
}

/** Stored bytes of `volumes` per the API, after a sweep unless sweep is false. */
export async function storedBytes(volumes: string[], opts: { orgId?: string; sweep?: boolean } = {}) {
  const r = await call('POST', '/internal/admin/vol/storage', { volumes, org_id: opts.orgId, sweep: opts.sweep ?? true });
  const vols: Array<{ name: string; format: number; logical_bytes: number; unique_bytes: number; file_count: number }> = r.volumes;
  const stored = vols.reduce((a, v) => a + v.unique_bytes, 0);
  const logical = vols.reduce((a, v) => a + v.logical_bytes, 0);
  const largest = Math.max(0, ...vols.map((v) => v.unique_bytes));
  const n = vols.length;
  return {
    org_id: r.org_id, sweep: r.sweep ? { ran: r.sweep.ran, reason: r.sweep.reason ?? null, listed: r.sweep.listed, live: r.sweep.live } : null,
    volumes: vols.map((v) => ({ name: v.name, format: v.format, logical_bytes: v.logical_bytes, stored_bytes: v.unique_bytes, files: v.file_count })),
    formats: [...new Set(vols.map((v) => v.format))].sort(),
    logical_bytes: logical, stored_bytes: stored,
    stored_ratio: stored ? +(logical / stored).toFixed(2) : null,
    dedup: stored ? +(n * largest / stored).toFixed(2) : null,
    one_session_bytes: largest,
    per_session_added: n > 1 ? Math.round((stored - largest) / (n - 1)) : null,
  };
}

if (import.meta.main) {
  if (!VOLUMES.length) { console.error('VOLUMES=a,b,c is required'); process.exit(2); }
  const out = await storedBytes(VOLUMES, { orgId: ORG_ID, sweep: SWEEP });
  console.log('RESULT ' + JSON.stringify(out, null, 2));
}
