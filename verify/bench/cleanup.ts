// The cleanup sweep the runner does after every suite (run.ts).
import { Api, sleep } from './lib.ts';
import type { Suite } from './suites.ts';

// ─── cleanup sweep ──────────────────────────────────────────────────────────

/**
 * Deletes the sandboxes and volumes of this suite's run that still exist after
 * the harness ended (killed on timeout, crashed before its finally, or a create
 * that was accepted after the harness gave up on it). It matches by the run id
 * the harness reported; without one, by the harness's name prefix and a run id
 * whose timestamp falls inside this suite's window, so nobody else's run is touched.
 */
export async function sweep(api: Api, s: Pick<Suite, 'prefix'>, runIds: string[], window: [number, number], extraVolumes: string[]) {
  const errors: string[] = [];
  const re = new RegExp(`^${s.prefix}-(?:[a-z]{2}-)?([0-9a-z]{8})(?:-|$)`);
  const ours = (name: string) => {
    if (!name) return false;
    if (runIds.some((r) => name === r || name.startsWith(`${r}-`))) return true;
    if (runIds.length) return false;
    const m = name.match(re);
    const t = m ? parseInt(m[1], 36) : NaN;
    return Number.isFinite(t) && t >= window[0] - 2000 && t <= window[1];
  };
  let sandboxes = 0, volumes = 0;
  // Sandboxes, newest first; stop once a page is older than the window.
  const doomed: string[] = [];
  try {
    for (let offset = 0, page = 0; page < 40; page++, offset += 200) {
      const j = await api.json('GET', `/v1/sandboxes?paginated=true&limit=200&offset=${offset}`);
      const rows: any[] = Array.isArray(j) ? j : (j.rows ?? j.sandboxes ?? []);
      for (const b of rows) if (ours(String(b.name ?? '')) && !/^(deleted|deleting)$/.test(String(b.state ?? ''))) doomed.push(b.id);
      const oldest = rows.length ? Math.min(...rows.map((b) => Date.parse(b.created_at ?? b.createdAt ?? '') || Infinity)) : 0;
      if (!rows.length || (Array.isArray(j) ? rows.length < 200 : !j.has_more) || oldest < window[0] - 60_000) break;
    }
  } catch (e: any) { errors.push(`list sandboxes: ${e.message}`); }
  for (const id of doomed) {
    try { await api.json('DELETE', `/v1/sandboxes/${id}`); sandboxes++; }
    catch (e: any) { if (e.status !== 404) errors.push(`delete ${id}: ${e.message}`); }
  }
  // Volumes: the run's own, and any the harness left on purpose.
  const names = new Set(extraVolumes);
  try {
    for (const q of runIds.length ? runIds : [s.prefix]) {
      const j = await api.json('GET', `/v1/volumes?limit=200&q=${encodeURIComponent(q)}`);
      for (const v of (j.volumes ?? j.rows ?? j.data ?? []) as any[]) if (ours(String(v.name ?? ''))) names.add(v.name);
    }
  } catch (e: any) { errors.push(`list volumes: ${e.message}`); }
  if (doomed.length && names.size) await sleep(5000);
  for (const name of names) {
    let last = '';
    for (let k = 0; k < 24; k++) {
      try { await api.json('DELETE', `/v1/volumes/${encodeURIComponent(name)}`); volumes++; last = ''; break; }
      catch (e: any) { if (e.status === 404) { last = ''; break; } last = e.message; if (!/volume_busy|409|503/.test(last)) break; await sleep(5000); }
    }
    if (last) errors.push(`delete volume ${name}: ${last}`);
  }
  return { sandboxes, volumes, errors };
}

