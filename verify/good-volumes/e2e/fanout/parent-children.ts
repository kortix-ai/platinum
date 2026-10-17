// Parent/children fan-out E2E against a live lane, raw REST (no SDK).
//
//   PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=... \
//     bun verify/good-volumes/e2e/fanout/parent-children.ts
//
// Env: N1 (first wave, 96), N2 (second wave, 20), X (max live children, 40),
// STEPS (progress writes per child, 3), MODE=subdir|whole (what each child
// mounts), RAM_MB (per sandbox; the template default when unset). Prints one RESULT JSON with lag percentiles and a `checks` map;
// every check must be true. It deletes what it creates.
//
// One parent sandbox, N child sandboxes (max X live), all sharing
// semi-persistent volumes that are attached only after each sandbox is running, at paths chosen at runtime.
//   results: children write (each into its own subdir), parent reads live          (N writers -> 1 reader)
//   tasks:   parent writes task.json, every child reads it from a read-only mount  (1 writer -> N readers)
import { randomUUID } from 'node:crypto';
const API = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const TOKEN = process.env.PT_TOKEN!;
const N1 = Number(process.env.N1 ?? 96), N2 = Number(process.env.N2 ?? 20), X = Number(process.env.X ?? 40);
const run = `zg-${Date.now().toString(36)}`;
const t0 = Date.now();
const now = () => Date.now();
const ts = () => ((now() - t0) / 1000).toFixed(1);
const log = (...a: unknown[]) => console.log(`[${ts()}s]`, ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rpath = (p: string) => `/work/${p}-${randomUUID().slice(0, 8)}`; // decided at runtime, never before boot

async function call(method: string, path: string, body?: unknown, timeoutMs = 240_000): Promise<any> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    // A rate limit is backed off for up to 5 min, not failed: at 40 children
    // the harness's own execs exceed the org's 20 writes/s, which says more
    // about an exec-driven harness than about volumes. Counted in the report.
    if (r.status === 429 && j.code === 'rate_limited' && Date.now() - started < 300_000) { retried429++; await sleep(1000 * (j.retry_after_seconds ?? 1) + Math.random() * 1000); continue; }
    // A retryable 503 (the API says "retry"): back off and retry, as the SDKs do. Counted, so the report shows them.
    if (r.status === 503 && j.code === 'unavailable' && attempt < 6) { retried503++; const k = `${method} ${path.split('?')[0].replace(/sbx_\w+/, ':id').replace(/vm_\w+/, ':m')} ${String(j.error).slice(0, 70)}`; why503[k] = (why503[k] ?? 0) + 1; await sleep(500 * 2 ** attempt + Math.random() * 500); continue; }
    if (!r.ok) { const e: any = new Error(`${method} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 300)}`); e.status = r.status; e.body = j; throw e; }
    return j;
  }
}
type R = { stdout: string; stderr: string; exit_code: number };
const exec = async (id: string, sh: string, timeout_ms = 120_000): Promise<R> => (await call('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['sh', '-c', sh], timeout_ms }, timeout_ms + 30_000)).result;
// Every exec's wall time, so a slow or failed step says how long it took (a
// 504 from the edge means the API took ~100 s to answer).
const execMs: number[] = []; const slowExecs: string[] = [];
const mustExec = async (id: string, sh: string, timeout_ms?: number) => {
  const s = now();
  try {
    const r = await exec(id, sh, timeout_ms); if (r.exit_code !== 0) throw new Error(`exit ${r.exit_code}: ${r.stderr.slice(0, 300)}`); return r.stdout;
  } catch (e: any) { throw new Error(`after ${now() - s} ms: ${String(e.message).slice(0, 200)} [${sh.slice(0, 80)}]`); }
  finally { const ms = now() - s; execMs.push(ms); if (ms > 10_000) slowExecs.push(`${(ms / 1000).toFixed(1)}s ${id} from ${new Date(s).toISOString()} ${sh.slice(0, 60)}`); }
};
// Spawn pacing: the API allows 5 creates/s per IP (burst 20); stay under it instead of eating 429s.
let nextSpawn = 0;
async function create(name: string) {
  const wait = Math.max(0, nextSpawn - now()); nextSpawn = Math.max(now(), nextSpawn) + 250; if (wait) await sleep(wait);
  // RAM_MB sizes each sandbox (the default when unset): a children-heavy run on
  // a small lane fits in less, and the workload itself writes a few KiB.
  const ram = process.env.RAM_MB ? { cpu: 1, ram_mb: Number(process.env.RAM_MB) } : {};
  return call('POST', '/v1/sandboxes?wait_for_state=running', { template: 'pt-base', name, ...ram });
}
const attach = (id: string, mount_path: string, spec: Record<string, unknown>) => call('POST', `/v1/sandboxes/${id}/volumes/_`, { mount_path, ...spec }, 120_000);
const mountsOf = async (id: string) => (await call('GET', `/v1/sandboxes/${id}/volumes`)).mounts as any[];
const detach = async (id: string, path: string) => { const m = (await mountsOf(id)).find((x) => x.mount_path === path); await call('DELETE', `/v1/sandboxes/${id}/volumes/${m.id}`, undefined, 180_000); };
// A delete that fails is retried for about a minute: a leaked child holds its
// mounts, and with them the volume, past the run.
const del = async (id: string) => {
  for (let k = 0; ; k++) {
    try { return await call('DELETE', `/v1/sandboxes/${id}`); }
    catch (e: any) { if (e.status === 404) return; if (k >= 8) return log('delete failed', id, e.message); await sleep(1000 * 2 ** Math.min(k, 3)); }
  }
};
const liveMounts = async (vol: string) => { const v = await call('GET', `/v1/volumes/${vol}`); return Number(v.live_mounts ?? v.mounts ?? v.mount_count ?? NaN); };
async function waitState(id: string, want: string, ms = 300_000) { const end = now() + ms; for (;;) { const s = (await call('GET', `/v1/sandboxes/${id}`)).state; if (s === want) return; if (now() > end) throw new Error(`${id} stuck in ${s}`); await sleep(1500); } }
async function pool<T>(items: T[], limit: number, fn: (t: T) => Promise<void>) { let i = 0; await Promise.all(Array.from({ length: limit }, async () => { while (i < items.length) await fn(items[i++]!); })); }
const pct = (xs: number[], ps = [0.5, 0.9, 0.99, 1]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Object.fromEntries(ps.map((p) => [p === 1 ? 'max' : `p${p * 100}`, s[Math.min(s.length - 1, Math.floor(p * s.length))]])) : null; };

let retried503 = 0; let retried429 = 0; const why503: Record<string, number> = {};
const STEPS = Number(process.env.STEPS ?? 3);
const RES = `${run}-results`, TASKS = `${run}-tasks`;
const owned = new Set<string>();
// A 1 s ticker: a gap means this process was paused (a laptop asleep), and
// every latency measured across it is the client's, not the platform's.
let clientPausedMs = 0; let lastTick = Date.now();
const ticker = setInterval(() => { const gap = Date.now() - lastTick - 1000; if (gap > 3000) clientPausedMs += gap; lastTick = Date.now(); }, 1000);
const checks: Record<string, boolean | string> = {};
const out: any = { run, N1, N2, X, mode: process.env.MODE ?? 'subdir' };

// Parent-side observation state (client clock for every timestamp, so no VM clock skew).
const wrote = new Map<string, number>();     // `${child}:${step}` -> when the child's write+sync returned
const seenRW = new Map<string, number>();    // first time the parent's read/write mount showed it
const seenRO = new Map<string, number>();    // first time the parent's read-only view showed it
let parent = ''; let parentRW = ''; let parentRO = ''; let watching = false; let switching = false;

async function watch() {
  // A child's state is `<child> <step>` from progress.json, plus `R` once result.json exists.
  const snap = (p: string) => `for d in ${p}/children/*/; do [ -d "$d" ] || continue; c=$(basename "$d"); s=$(sed -n 's/.*"step":\\([0-9]*\\).*/\\1/p' "$d/progress.json" 2>/dev/null); [ -f "$d/result.json" ] && r=R || r=-; echo "$c \${s:-0} $r"; done`;
  while (watching) {
    if (!switching) {
      const [rw, ro] = await Promise.all([exec(parent, snap(parentRW)).catch(() => null), exec(parent, snap(parentRO)).catch(() => null)]);
      const t = now();
      for (const [r, seen] of [[rw, seenRW], [ro, seenRO]] as const) for (const line of (r?.stdout ?? '').split('\n').filter(Boolean)) {
        const [c, step, res] = line.split(' ');
        for (let k = 1; k <= Number(step); k++) if (!seen.has(`${c}:${k}`)) seen.set(`${c}:${k}`, t);
        if (res === 'R' && !seen.has(`${c}:R`)) seen.set(`${c}:R`, t);
      }
    }
    await sleep(400);
  }
}

let liveChildren = 0, peakChildren = 0; const childErrors: string[] = [];
const taskVersions: { child: string; attachedAt: number; version: number }[] = [];
let v2At = Infinity;
let wave1Done = false;

async function child(name: string) {
  let id = '';
  try {
    const sb = await create(`${run}-${name}`); id = sb.id; owned.add(id);
    liveChildren++; peakChildren = Math.max(peakChildren, liveChildren);
    const mnt = rpath('out'), tasks = rpath('tasks');
    // MODE=whole: mount the whole volume and write into children/<name>; default: mount only that subdir.
    const whole = process.env.MODE === 'whole';
    await attach(id, mnt, whole ? { volume: RES } : { volume: RES, subdir: `/children/${name}` });
    const out = whole ? `${mnt}/children/${name}` : mnt;
    if (whole) await mustExec(id, `mkdir -p ${out}`);
    const attachedAt = now();
    await attach(id, tasks, { volume: TASKS, read_only: true });
    const task = JSON.parse(await mustExec(id, `cat ${tasks}/task.json`));
    taskVersions.push({ child: name, attachedAt, version: task.version });
    const ro = await exec(id, `touch ${tasks}/x 2>&1`); if (ro.exit_code === 0) throw new Error('read-only tasks mount accepted a write');
    for (let k = 1; k <= STEPS; k++) {
      await mustExec(id, `printf '{"child":"${name}","step":${k},"task":${task.version}}' > ${out}/progress.json.tmp && mv ${out}/progress.json.tmp ${out}/progress.json && sync`);
      wrote.set(`${name}:${k}`, now());
      await sleep(1500);
    }
    await mustExec(id, `head -c 1M /dev/urandom > ${out}/payload.bin && s=$(sha256sum ${out}/payload.bin | cut -c1-64) && printf '{"child":"${name}","sha":"%s","done":true}' "$s" > ${out}/result.json.tmp && mv ${out}/result.json.tmp ${out}/result.json && sync`);
    wrote.set(`${name}:R`, now());
  } catch (e: any) { childErrors.push(`${name}: ${e.message}`); log('CHILD FAIL', name, e.message); }
  finally { if (id) { liveChildren--; await del(id); owned.delete(id); } } // deleted without detaching: delete commits
}

async function verifyAll(sbx: string, root: string, expect: number) {
  // Every result.json's sha must match the payload next to it.
  const r = await mustExec(sbx, `cd ${root}/children && n=0; ok=0; for c in */; do c=\${c%/}; [ -f $c/result.json ] || continue; n=$((n+1)); want=$(sed -n 's/.*"sha":"\\([0-9a-f]*\\)".*/\\1/p' $c/result.json); have=$(sha256sum $c/payload.bin | cut -c1-64); [ "$want" = "$have" ] && ok=$((ok+1)); done; echo "$n $ok"`, 180_000);
  const [n, ok] = r.trim().split(' ').map(Number);
  // A child whose last exec failed ambiguously (a 504 after the write landed)
  // can still have its result there: extra results are fine, a missing or
  // corrupt one is not.
  return { results: n, sha_ok: ok, expected: expect, pass: n >= expect && ok === n };
}

try {
  // ── 0. Volumes and a bare parent. Nothing is declared at create.
  await call('PUT', `/v1/volumes/${RES}`, { sync_mode: 'drive' });
  await call('PUT', `/v1/volumes/${TASKS}`, { sync_mode: 'drive' });
  const p = await create(`${run}-parent`); parent = p.id; owned.add(parent);
  checks.parent_created_without_mounts = (p.volume_mounts ?? []).length === 0;
  parentRW = rpath('results'); parentRO = rpath('results-ro'); const parentTasks = rpath('tasks');
  await attach(parent, parentRW, { volume: RES });
  await attach(parent, parentRO, { volume: RES, read_only: true });   // same volume twice on one sandbox
  await attach(parent, parentTasks, { volume: TASKS });
  await mustExec(parent, `mkdir -p ${parentRW}/children && echo '{"version":1,"job":"summarize"}' > ${parentTasks}/task.json && sync`);
  await sleep(6000); // let the first task commit land before children read it
  log('parent', parent, 'mounted', parentRW, parentRO, parentTasks);

  // ── 1. Wave 1: N1 children, at most X alive. Parent watches live; mid-wave it changes its own mounts.
  watching = true; const watcher = watch();
  let liveMax: Record<string, number> = { [RES]: 0, [TASKS]: 0 }; let sampling = true;
  const sampler = (async () => { while (sampling) { for (const v of [RES, TASKS]) liveMax[v] = Math.max(liveMax[v], await liveMounts(v).catch(() => 0)); await sleep(2000); } })();
  const midWave = (async () => {
    // a) at ~1/3: publish task v2 (1 writer -> N readers).
    while (wrote.size < N1 && !wave1Done) await sleep(500);
    await mustExec(parent, `echo '{"version":2,"job":"summarize-v2"}' > ${parentTasks}/task.json && sync`); v2At = now();
    log('parent published task v2');
    // b) at ~2/3: detach the read/write results mount and re-attach it at a brand-new path, mid-flight.
    while (wrote.size < N1 * 2.2 && !wave1Done) await sleep(500);
    switching = true; const old = parentRW; const s = now();
    await detach(parent, old); parentRW = rpath('results-moved'); await attach(parent, parentRW, { volume: RES });
    switching = false; out.parent_remount_ms = now() - s;
    log('parent moved its results mount', old, '->', parentRW, `${out.parent_remount_ms}ms`);
  })();
  const w1 = now();
  await pool(Array.from({ length: N1 }, (_, i) => `c${String(i).padStart(3, '0')}`), X, child);
  // A wave whose children failed early never writes enough to trigger the
  // mid-wave steps: they then run now instead of waiting forever.
  wave1Done = true;
  out.wave1_s = (now() - w1) / 1000;
  await midWave;
  const end = now() + 120_000;
  // Both views: the read-only one trails the read/write one, and stopping at
  // the first would count its tail as missing.
  while (now() < end && [...wrote.keys()].some((k) => !seenRW.has(k) || !seenRO.has(k))) await sleep(1000);
  await sleep(4000);
  watching = false; sampling = false; await watcher; await sampler;

  // A view still behind after the wait: which paths, and does it converge or stay stuck?
  const roDiff = async () => (await exec(parent, `cd ${parentRW}/children && n=0; for c in */; do c=\${c%/}; for f in progress.json result.json; do a=$(cat $c/$f 2>/dev/null | md5sum | cut -c1-8); b=$(cat ${parentRO}/children/$c/$f 2>/dev/null | md5sum | cut -c1-8); [ "$a" = "$b" ] || { n=$((n+1)); [ $n -le 5 ] && echo "$c/$f"; }; done; done; echo "n=$n"`, 60_000)).stdout.trim().split('\n');
  out.ro_view_missing_keys = [...wrote.keys()].filter((k) => !seenRO.has(k)).slice(0, 10);
  out.ro_view_diff = await roDiff();
  if (out.ro_view_missing_keys.length) { await sleep(60_000); out.ro_view_diff_after_60s = await roDiff(); }
  const lag = (seen: Map<string, number>, f: (k: string) => boolean) => pct([...wrote].filter(([k]) => f(k) && seen.has(k)).map(([k, t]) => Math.max(0, seen.get(k)! - t)));
  const missing = (seen: Map<string, number>) => [...wrote.keys()].filter((k) => !seen.has(k));
  out.wave1 = {
    children_ok: N1 - childErrors.length, peak_live_children: peakChildren,
    peak_live_mounts: { results: liveMax[RES], tasks: liveMax[TASKS] },
    parent_rw_lag_ms: { progress: lag(seenRW, (k) => !k.endsWith(':R')), result: lag(seenRW, (k) => k.endsWith(':R')), missing: missing(seenRW).length },
    parent_ro_view_lag_ms: { progress: lag(seenRO, (k) => !k.endsWith(':R')), result: lag(seenRO, (k) => k.endsWith(':R')), missing: missing(seenRO).length },
    task_versions_read: { v1: taskVersions.filter((t) => t.version === 1).length, v2: taskVersions.filter((t) => t.version === 2).length,
      stale_after_v2_plus_10s: taskVersions.filter((t) => t.attachedAt > v2At + 10_000 && t.version !== 2).length },
  };
  // MIN_SHARED lowers the bar only for a lane too small to hold 32 (dev: two
  // hosts); the report says which bar a run was held to.
  const minShared = Number(process.env.MIN_SHARED ?? 32); out.min_shared = minShared;
  checks.ge_32_sandboxes_on_one_volume = liveMax[RES] >= minShared && liveMax[TASKS] >= minShared;
  checks.max_concurrency_respected = peakChildren <= X;
  checks.parent_saw_every_write_rw = missing(seenRW).length === 0;
  checks.parent_saw_every_write_ro = missing(seenRO).length === 0 || `${missing(seenRO).length} missing`;
  checks.readers_got_new_task = out.wave1.task_versions_read.stale_after_v2_plus_10s === 0;
  checks.wave1_payloads = (out.wave1.verify = await verifyAll(parent, parentRW, N1 - childErrors.length)).pass;
  log('wave1', JSON.stringify(out.wave1));

  // ── 2. Wave 2: a different N, same parent, same volume.
  const e1 = childErrors.length;
  await pool(Array.from({ length: N2 }, (_, i) => `d${String(i).padStart(3, '0')}`), X, child);
  await sleep(10_000);
  checks.wave2_payloads = (out.wave2 = await verifyAll(parent, parentRW, N1 + N2 - childErrors.length)).pass;
  out.wave2.children_ok = N2 - (childErrors.length - e1);

  // ── 3. Semi-persistence: parent stop/start, then a brand-new parent, then no sandbox at all.
  const total = N1 + N2 - childErrors.length;
  let s = now(); await call('POST', `/v1/sandboxes/${parent}/stop`, {}); await waitState(parent, 'stopped');
  await call('POST', `/v1/sandboxes/${parent}/start`, {}); await waitState(parent, 'running'); out.parent_stop_start_ms = now() - s;
  out.after_restart_mounts = (await mountsOf(parent)).map((m) => `${m.mount_path}:${m.state}`);
  checks.survives_parent_restart = (out.after_restart = await verifyAll(parent, parentRW, total)).pass;
  await del(parent); owned.delete(parent);
  const p2 = await create(`${run}-parent2`); owned.add(p2.id);
  const p2path = rpath('inherited'); s = now(); await attach(p2.id, p2path, { volume: RES, read_only: true }); out.parent2_attach_ms = now() - s;
  checks.survives_parent_deletion = (out.parent2 = await verifyAll(p2.id, p2path, total)).pass;
  const listing = await call('GET', `/v1/volumes/${RES}/files?path=/children&recursive=true&limit=10000`);
  const entries = listing.entries ?? listing.files ?? listing.items ?? [];
  out.file_api_results = entries.filter((e: any) => String(e.path ?? e.name).endsWith('result.json')).length;
  checks.readable_with_no_sandbox = out.file_api_results >= total;
  await del(p2.id); owned.delete(p2.id);
  out.child_errors = childErrors;
  // Every child must finish: one that failed is a sandbox an agent lost.
  checks.every_child_succeeded = childErrors.length === 0 || `${childErrors.length} failed`;
} catch (e: any) { out.fatal = e.message; log('FATAL', e.stack ?? e.message); }
finally {
  watching = false;
  await pool([...owned], 8, del);
  for (const v of [RES, TASKS]) for (let k = 0; k < 24; k++) { try { await call('DELETE', `/v1/volumes/${v}`); break; } catch { await sleep(10_000); } }
  clearInterval(ticker);
  out.client_paused_ms = clientPausedMs;
  checks.client_never_paused = clientPausedMs === 0 || `paused ${Math.round(clientPausedMs / 1000)} s: the run is void`;
  out.wall_s = (now() - t0) / 1000; out.retried_503 = retried503; out.why_503 = why503; out.retried_429 = retried429; out.exec_ms = pct(execMs); out.slow_execs = slowExecs.slice(0, 30); out.checks = checks;
  console.log('RESULT ' + JSON.stringify(out, null, 2));
  // Exit non-zero unless every check held, so a loop or CI cannot miss one.
  const failed = Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k);
  if (out.fatal || failed.length || Object.keys(checks).length === 0) { console.error('FAILED', out.fatal ?? '', failed.join(', ')); process.exit(1); }
}
