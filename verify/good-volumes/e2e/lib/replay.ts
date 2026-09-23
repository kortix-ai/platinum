// Replays a volume's head chain through the LWW model and compares it with the
// gateway. Writers record what they changed per commit; the server supplies the
// order (seq) and each commit's base and merged_from.
import type { Api, Commit } from './api';
import { flatten, LwwModel, type Change } from './model';
import { snapshot } from './util';

export type Authored = Map<string, Change>; // commit id -> what that writer changed

export async function headChain(api: Api, v: string): Promise<Commit[]> {
  const out: Commit[] = []; let before: string | undefined;
  do {
    const p = await api.history(v, { limit: 200, before });
    out.push(...p.commits); before = p.next_cursor ?? undefined;
  } while (before);
  return out.filter((c) => c.on_head).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

export async function replayAndCompare(api: Api, v: string, authored: Authored, init: Record<string, string> = {}) {
  const chain = await headChain(api, v);
  if (!chain.length) throw new Error('empty head chain');
  const meta = new Map<string, Commit>();
  const metaOf = async (id: string) => {
    if (!meta.has(id)) meta.set(id, await api.commit(v, id));
    return meta.get(id)!;
  };
  const baseOf = async (id: string) => { const c = await metaOf(id); return c.base_id ?? c.parent_id ?? ''; };
  const diff = new Differ(api, v);
  const first = chain[0];
  const model = new LwwModel(first.id, new Map(Object.entries(init).map(([p, c]) => [p, { content: c, vid: first.id }])));
  // What each commit carried is read back from the server (the diff against
  // its base), because the platform cuts commits of its own: a flush or
  // background commit can take part of a writer's round, and the explicit
  // commit after it then carries only the rest. The model applies the merge
  // rules to those real deltas in the server's order; separately, every
  // write a harness writer made must show up in a commit of its mount.
  const carried = new Map<string, Change>();
  const ensure = async (id: string): Promise<void> => {
    if (model.has(id)) return;
    const base = await baseOf(id);
    await ensure(base);
    const ch = await diff.change(id, base);
    carried.set(id, ch);
    model.authored(id, base, ch);
  };
  const seen = new Set<string>();
  for (const c of chain.slice(1)) {
    if (c.kind === 'merge') {
      const sides = [];
      for (const s of c.merged_from) { await ensure(s); sides.push({ commitId: s, baseId: await baseOf(s) }); seen.add(s); }
      model.merge(c.id, sides);
    } else if (authored.has(c.id) || c.kind === 'fast') {
      await ensure(c.id); model.fast(c.id); seen.add(c.id);
    } else {
      throw new Error(`head commit ${c.id} kind=${c.kind} was not authored by this run`);
    }
  }
  const lost = [...authored.keys()].filter((id) => !seen.has(id));
  // Every authored write lands in some commit of the same mount.
  const byMount = new Map<string, Map<string, Set<string>>>();
  for (const [id, ch] of carried) {
    const m = (await metaOf(id)).author?.mount_id ?? '';
    const paths = byMount.get(m) ?? new Map<string, Set<string>>();
    byMount.set(m, paths);
    for (const [p, c] of ch.writes) (paths.get(p) ?? paths.set(p, new Set()).get(p)!).add(c);
  }
  const uncovered: string[] = [];
  for (const [id, ch] of authored) {
    if (!seen.has(id)) continue;
    const m = (await metaOf(id)).author?.mount_id ?? '';
    for (const [p, c] of ch.writes) if (!byMount.get(m)?.get(p)?.has(c)) uncovered.push(`${id}:${p}`);
  }
  const want = flatten(model.state());
  const got = await snapshot(api, v);
  return { want, got, lost, uncovered, chainLength: chain.length };
}

/** Per-commit file deltas from listings (size, mtime), reading only what changed. */
class Differ {
  private lists = new Map<string, Promise<Map<string, string>>>();
  constructor(private api: Api, private v: string) {}
  private list(id: string) {
    let p = this.lists.get(id);
    if (!p) {
      p = this.api.lsAll(this.v, '/', id).then((es) => new Map(es.filter((e) => e.type === 'file').map((e) => [e.path, `${e.size}:${e.mtime}`])));
      this.lists.set(id, p);
    }
    return p;
  }
  async change(id: string, base: string): Promise<Change> {
    const [after, before] = await Promise.all([this.list(id), this.list(base)]);
    const ch: Change = { writes: new Map(), deletes: new Set() };
    const changed = [...after].filter(([p, k]) => before.get(p) !== k).map(([p]) => p);
    const texts = await Promise.all(changed.map((p) => this.api.readText(this.v, p, id)));
    changed.forEach((p, i) => ch.writes.set(p, texts[i]));
    for (const p of before.keys()) if (!after.has(p)) ch.deletes.add(p);
    return ch;
  }
}

/** Waits until every id is on the head chain or folded into a merge (the merge queue drained for them). */
export async function awaitFolded(api: Api, v: string, ids: Iterable<string>, timeoutMs = 120_000) {
  const want = new Set(ids);
  const end = Date.now() + timeoutMs;
  let missing: string[] = [];
  while (Date.now() < end) {
    const chain = await headChain(api, v);
    const seen = new Set(chain.flatMap((c) => [c.id, ...c.merged_from]));
    missing = [...want].filter((id) => !seen.has(id));
    if (!missing.length) return;
    await Bun.sleep(500);
  }
  throw new Error(`${missing.length} commit(s) never reached head: ${missing.slice(0, 5).join(', ')}`);
}

