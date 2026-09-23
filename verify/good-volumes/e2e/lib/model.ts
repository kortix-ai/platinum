// Reference model of the per-file last-writer-wins merge (contract s.8.2),
// restricted to regular files, which is what the many-writer, swarm and storm
// scenarios generate. It is the oracle: replay the server's own head chain
// (fast commits, then each merge's merged_from in order) and the result must
// equal what the gateway lists.

export type Entry = { content: string; vid: string };
export type State = Map<string, Entry>;
export type Change = { writes: Map<string, string>; deletes: Set<string> };
export type Report = { overwritten: { path: string; reason: string }[]; skipped: { path: string; reason: string }[] };

export class LwwModel {
  /** Snapshot after every commit id the model has seen: head commits and side commits (their M). */
  private snaps = new Map<string, State>();
  head: string;

  constructor(initCommit: string, init: State = new Map()) {
    this.snaps.set(initCommit, clone(init));
    this.head = initCommit;
  }

  has(commit: string) { return this.snaps.has(commit); }

  state(commit = this.head): State {
    const s = this.snaps.get(commit);
    if (!s) throw new Error(`model has no snapshot for ${commit}`);
    return s;
  }

  /** M = base + my changes, entries I changed get vid = commitId. */
  authored(commitId: string, baseId: string, ch: Change): State {
    const m = clone(this.state(baseId));
    for (const p of ch.deletes) m.delete(p);
    for (const [p, c] of ch.writes) m.set(p, { content: c, vid: commitId });
    this.snaps.set(commitId, m);
    return m;
  }

  /** Fast path: head == base, the commit becomes head as is. */
  fast(commitId: string) {
    this.head = commitId;
  }

  /** Apply side commits in FIFO order onto head, producing mergedId. */
  merge(mergedId: string, sides: { commitId: string; baseId: string }[]): Report[] {
    const h = clone(this.state());
    const reports: Report[] = [];
    for (const s of sides) {
      const b = this.state(s.baseId), m = this.state(s.commitId);
      const rep: Report = { overwritten: [], skipped: [] };
      const deletes = [...b.keys()].filter((p) => !m.has(p)).sort((x, y) => depth(y) - depth(x));
      const writes = [...m.keys()].filter((p) => !b.has(p) || b.get(p)!.vid !== m.get(p)!.vid).sort((x, y) => depth(x) - depth(y));
      for (const p of deletes) {
        const cur = h.get(p);
        if (!cur) continue;                                                      // R9
        if (cur.vid === b.get(p)!.vid) h.delete(p);                              // R7
        else rep.skipped.push({ path: p, reason: 'delete_lost_to_newer_remote' }); // R8
      }
      for (const p of writes) {
        const cur = h.get(p), was = b.get(p);
        if (!cur && was) rep.overwritten.push({ path: p, reason: 'resurrected' });                          // R1
        else if (cur && cur.vid !== was?.vid && cur.vid !== m.get(p)!.vid) rep.overwritten.push({ path: p, reason: 'newer_remote_replaced' }); // R2
        h.set(p, { ...m.get(p)! });                                              // R3, keeps M's vid
      }
      reports.push(rep);
    }
    this.snaps.set(mergedId, h);
    this.head = mergedId;
    return reports;
  }
}

const depth = (p: string) => p.split('/').length;
function clone(s: State): State { return new Map([...s].map(([k, v]) => [k, { ...v }])); }

/** Flatten a model state to {path: content} for comparison with a gateway listing. */
export function flatten(s: State): Record<string, string> {
  return Object.fromEntries([...s].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.content]));
}
