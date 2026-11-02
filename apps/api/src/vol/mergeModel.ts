// Reference model of the per-file last-writer-wins merge (contract section 8).
//
// The merge that ships runs on the gateway host over real images; this is the
// same rule table over flat path→entry maps. It is the oracle the host's merge
// is checked against: the table-driven tests below it pin every rule, and the
// many-writers e2e replays its FIFO job order through this function to predict
// the final index.
//
// Paths are relative to the volume root (no leading slash; the root itself is
// implicit and never an entry) and compared bytewise.

export type EntryType = 'file' | 'dir' | 'symlink' | 'other';
export type Entry = { type: EntryType; vid: string; meta?: unknown };
export type Tree = Map<string, Entry>;
export type Report = { path: string; reason: string };
export type MergeOutcome = { head: Tree; overwritten: Report[]; skipped: Report[]; overwrittenCount: number };

export const OVERWRITTEN_CAP = 1000;

const depth = (p: string) => (p === '' ? 0 : p.split('/').length);
const bytewise = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const parent = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (prefix: string, p: string) => (prefix ? (p ? `${prefix}/${p}` : prefix) : p);

function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let a = parent(p); a !== ''; a = parent(a)) out.unshift(a);
  return out;
}

function descendants(tree: Tree, p: string): string[] {
  const pre = `${p}/`;
  const out: string[] = [];
  for (const k of tree.keys()) if (k.startsWith(pre)) out.push(k);
  return out.sort(bytewise);
}

function hasChildren(tree: Tree, p: string): boolean {
  const pre = p === '' ? '' : `${p}/`;
  for (const k of tree.keys()) if (k !== p && k.startsWith(pre)) return true;
  return false;
}

/**
 * Fold one side commit M (computed against base B) onto head H. B and M are
 * rooted at the mount's sub_path; `subPath` re-roots them onto H. H is not
 * mutated; the merged tree is returned.
 */
export function mergeOne(B: Tree, M: Tree, H: Tree, subPath = ''): MergeOutcome {
  const head: Tree = new Map(H);
  const overwritten: Report[] = [];
  const skipped: Report[] = [];
  let overwrittenCount = 0;
  const over = (path: string, reason: string) => {
    overwrittenCount++;
    if (overwritten.length < OVERWRITTEN_CAP) overwritten.push({ path, reason });
  };

  const deletes: string[] = [];
  const writes: string[] = [];
  for (const [p, m] of M) {
    const b = B.get(p);
    if (!b || b.vid !== m.vid) writes.push(p);
  }
  for (const p of B.keys()) if (!M.has(p)) deletes.push(p);
  deletes.sort((a, b) => depth(b) - depth(a) || bytewise(a, b));
  writes.sort((a, b) => depth(a) - depth(b) || bytewise(a, b));

  // ── deletes, deepest first ──
  for (const p of deletes) {
    const at = join(subPath, p);
    const b = B.get(p)!;
    const h = head.get(at);
    if (!h) continue; // R9
    if (b.type === 'dir') {
      if (h.type !== 'dir') { skipped.push({ path: at, reason: 'delete_lost_to_newer_remote' }); continue; } // R8 (type differs)
      if (!hasChildren(head, at)) {
        // R10, as R7/R8 for a file: only the folder this writer removed, not
        // one made again (a new version) after its base.
        if (h.vid === b.vid) head.delete(at);
        else skipped.push({ path: at, reason: 'delete_lost_to_newer_remote' });
        continue;
      }
      // R10: children that survived are either ones my base never saw (kept,
      // reported here) or ones whose own delete lost (already reported).
      const unseen = descendants(head, at).some((d) => !B.has(d.slice(subPath ? subPath.length + 1 : 0)));
      if (unseen) skipped.push({ path: at, reason: 'dir_kept_unseen_children' });
      continue;
    }
    if (h.vid === b.vid && h.type === b.type) head.delete(at); // R7
    else skipped.push({ path: at, reason: 'delete_lost_to_newer_remote' }); // R8
  }

  // Folders a change was made in (their times moved with it).
  const kidChanged = new Set([...writes, ...deletes].filter((p) => p !== '').map((p) => p.split('/').slice(0, -1).join('/')));

  // ── writes, shallowest first ──
  for (const p of writes) {
    const at = join(subPath, p);
    const m = M.get(p)!;
    const b0 = B.get(p);
    if (b0?.type === 'dir' && m.type === 'dir' && JSON.stringify(b0.meta) === JSON.stringify(m.meta)) {
      // The same folder as the base had, only its times moved (its own
      // metadata, meta, the same; a folder made again has other meta here).
      // Head keeps its version (R12); one head removed is not brought back
      // for a change made in it (a child written under it is, R4).
      const h0 = head.get(at);
      if (h0?.type === 'dir' || (!h0 && kidChanged.has(p))) continue;
    }
    // R4 / R5: make the ancestor chain directories, with M's metadata.
    for (const a of ancestors(p)) {
      const aAt = join(subPath, a);
      const ha = head.get(aAt);
      const ma = M.get(a) ?? { type: 'dir' as const, vid: m.vid };
      if (!ha) {
        head.set(aAt, ma);
        if (B.has(a)) over(aAt, 'resurrected');
      } else if (ha.type !== 'dir') {
        head.set(aAt, ma);
        over(aAt, 'type_change');
      }
    }
    // The mount root of a sub_path mount must be a directory in H as well.
    if (subPath) {
      for (const a of [...ancestors(subPath), subPath]) {
        const ha = head.get(a);
        if (!ha) head.set(a, { type: 'dir', vid: m.vid });
        else if (ha.type !== 'dir') { head.set(a, { type: 'dir', vid: m.vid }); over(a, 'type_change'); }
      }
    }
    const h = head.get(at);
    const b = B.get(p);
    if (!h) {
      if (b) over(at, 'resurrected'); // R1
      head.set(at, m); // R3 / R13
      continue;
    }
    if (h.type === 'dir' && m.type !== 'dir') {
      // R6: the later commit wins; H's subtree is dropped (kept in history).
      over(at, 'type_change');
      for (const d of descendants(head, at)) { head.delete(d); over(d, 'type_change'); }
      head.set(at, m);
      continue;
    }
    if (h.type !== 'dir' && m.type === 'dir') {
      over(at, 'type_change'); // the later commit wins the other way too
      head.set(at, m);
      continue;
    }
    if (h.type === 'dir') {
      // R12 for a directory: only its own metadata, never its children.
      if (b && h.vid !== b.vid && h.vid !== m.vid) over(at, 'newer_remote_replaced');
      head.set(at, m);
      continue;
    }
    // Both non-directories: R2 or R3.
    if (h.vid !== m.vid && (!b || h.vid !== b.vid)) over(at, 'newer_remote_replaced');
    head.set(at, m);
  }
  return { head, overwritten, skipped, overwrittenCount };
}

/** Group commit: fold jobs in FIFO order into one result, later jobs winning. */
export function mergeBatch(H: Tree, jobs: Array<{ base: Tree; side: Tree; subPath?: string }>): { head: Tree; perJob: MergeOutcome[] } {
  let head = H;
  const perJob: MergeOutcome[] = [];
  for (const j of jobs) {
    const r = mergeOne(j.base, j.side, head, j.subPath ?? '');
    perJob.push(r);
    head = r.head;
  }
  return { head, perJob };
}

/** Test and e2e helper: a tree from `{"path": "file:vid" | "dir:vid"}`. */
export function tree(spec: Record<string, string>): Tree {
  const t: Tree = new Map();
  for (const [p, v] of Object.entries(spec)) {
    const [type, vid, meta] = v.split(':') as [EntryType, string, string?];
    t.set(p, meta === undefined ? { type, vid } : { type, vid, meta });
  }
  return t;
}

export function treeSpec(t: Tree): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [...t.keys()].sort(bytewise)) out[k] = `${t.get(k)!.type}:${t.get(k)!.vid}`;
  return out;
}
