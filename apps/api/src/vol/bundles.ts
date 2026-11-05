/**
 * Recipe bundles (hosts/host-agent/internal/volimg/bundle.go).
 *
 * A bundle is a read accelerator: the stored bytes of the recipes of one group
 * of blocks of an image, at `<org>/rbundles/<xx>/<key>`, so a cold read of a
 * format 2 volume fetches recipes a group at a time instead of one request
 * per block. It is derived from `recipes/<sha>`, which stays the only copy
 * the sweep, dedupe and every writer use: a bundle never makes a pack or a
 * block reachable, a host that cannot read one reads the recipes, and a host
 * that finds one stale or damaged drops it for them. So the sweep neither
 * lists nor reads this namespace (sweep.ts lists blocks, maps, idx, recipes,
 * packs and locs), and nothing here can hold back a delete.
 *
 * What they cost is storage: a commit writes one per group it changed and the
 * keys name the group's contents, so every change leaves its group's earlier
 * bundle behind. They are dropped by age, with no reachability walk: the
 * first host that reads a group whose bundle is gone writes it again from the
 * recipes it read (volimg noteFill), so dropping one never costs more than
 * the group's next cold read.
 */
import { deleteObject, listObjects, type VolS3 } from './s3';
import { eachLimit } from './sweep';

/** How long a bundle is kept after it was written. */
export const BUNDLE_TTL_MS = 14 * 24 * 3_600_000;
/** Most bundles one reap deletes: a big org's backlog goes over several sweeps. */
export const BUNDLE_REAP_MAX = 20_000;
const REAP_PARALLEL = 16;

export type BundleReapIO = {
  list(prefix: string): AsyncIterable<{ key: string; mtimeMs: number }>;
  del(key: string): Promise<void>;
};

export type BundleReapResult = { listed: number; deleted: number; kept: number };

/**
 * Deletes the org's bundles older than the ttl. `prefix` is the org's
 * `rbundles/` prefix: nothing outside it is ever listed or deleted. An object
 * whose age is unknown is kept.
 */
export async function reapRecipeBundles(io: BundleReapIO, prefix: string, now: number, opts: { ttlMs?: number; max?: number } = {}): Promise<BundleReapResult> {
  if (!prefix.endsWith('/rbundles/')) throw new Error(`refusing to reap outside an rbundles prefix: ${prefix}`);
  const ttl = opts.ttlMs ?? BUNDLE_TTL_MS;
  const max = opts.max ?? BUNDLE_REAP_MAX;
  const res: BundleReapResult = { listed: 0, deleted: 0, kept: 0 };
  let batch: string[] = [];
  const flush = async () => {
    const keys = batch;
    batch = [];
    await eachLimit(keys, REAP_PARALLEL, async (k) => { await io.del(k); res.deleted++; });
  };
  for await (const o of io.list(prefix)) {
    if (!o.key.startsWith(prefix)) continue;
    res.listed++;
    if (!Number.isFinite(o.mtimeMs) || now - o.mtimeMs < ttl) { res.kept++; continue; }
    if (res.deleted + batch.length >= max) { res.kept++; continue; }
    batch.push(o.key);
    if (batch.length >= 256) await flush();
  }
  await flush();
  return res;
}

/** The reaper over the volume store. */
export function volBundleReapIO(s3: VolS3): BundleReapIO {
  return { list: (prefix) => listObjects(s3, prefix), del: (key) => deleteObject(s3, key) };
}
