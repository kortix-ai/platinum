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
  const baseCache = new Map<string, string>();
  const baseOf = async (id: string) => {
    if (!baseCache.has(id)) { const c = await api.commit(v, id); baseCache.set(id, c.base_id ?? c.parent_id ?? ''); }
    return baseCache.get(id)!;
  };
  const first = chain[0];
  const model = new LwwModel(first.id, new Map(Object.entries(init).map(([p, c]) => [p, { content: c, vid: first.id }])));
  const ensure = async (id: string): Promise<void> => {
    if (model.has(id)) return;
    const ch = authored.get(id);
    if (!ch) throw new Error(`commit ${id} is not one the harness authored and not yet on the model's chain`);
    const base = await baseOf(id);
    await ensure(base);
    model.authored(id, base, ch);
  };
  const seen = new Set<string>();
  for (const c of chain.slice(1)) {
    if (c.kind === 'merge') {
      const sides = [];
      for (const s of c.merged_from) { await ensure(s); sides.push({ commitId: s, baseId: await baseOf(s) }); seen.add(s); }
      model.merge(c.id, sides);
    } else if (authored.has(c.id)) {
      await ensure(c.id); model.fast(c.id); seen.add(c.id);
    } else {
      throw new Error(`head commit ${c.id} kind=${c.kind} was not authored by this run`);
    }
  }
  const lost = [...authored.keys()].filter((id) => !seen.has(id));
  const want = flatten(model.state());
  const got = await snapshot(api, v);
  return { want, got, lost, chainLength: chain.length };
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
