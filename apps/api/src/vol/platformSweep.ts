// The _platform block sweep's IO: what decides that an object under
// <P>/vol/_platform/{blocks,maps,idx}/ is live.
//
// _platform holds the objects no org owns: the canonical empty images
// (_platform/empty/<GiB>/) and the root-volume seeds (_platform/rootfs/<key>/,
// vol/rootVolume.ts), whose blocks, map segments and index pages every volume
// made from them shares. No org sweep lists _platform, so before this nothing
// was ever reclaimed there: a seed the reaper retired lost its image.json and
// index.bin and kept its blocks for good (prod 2026-11-05: ~1.43 TB, 4.7 M
// objects under _platform/blocks, for two live root volumes).
//
// THE REFERENCE RULE. A _platform object is live when any of these names it:
//
//   1. a seed or an empty image there is: every dir under _platform/rootfs/
//      and _platform/empty/ with an image.json, whatever its region_state row
//      says (a retired seed keeps its dir a grace period, rootVolume.ts
//      seedGraceMs, so a create that read its row just before it was retired
//      is a volume long before the dir goes);
//   2. a retained commit (or live sub_path image) of ANY volume of ANY org,
//      deleted ones within the trash window included: a root volume's commit
//      names its seed's map segments for every segment it never rewrote, and
//      the segments it did rewrite (under the org) still name the seed's
//      blocks for every block it never wrote (service.ts forkVolume, grow.ts);
//      an empty image's segments and blocks are named by every volume made
//      from it the same way;
//   3. held state of any org: inline metadata not in S3 yet, whose map
//      segments may name _platform blocks.
//
// Every org's volumes are walked with that org's own sweep IO (gc.ts
// orgSweepIO): the same roots, the same metadata fallback, and the reach
// records the org sweeps keep (read only here; this sweep writes none). The
// engine is the org sweep's (sweep.ts sweepSharded): an object is a candidate
// only when unreferenced, past the trash window and older than the oldest
// active intent of any org; it is copied to _platform/trash/ and the original
// deleted only if its LastModified did not move (a seed build's dedup refresh
// is a claim); trash a live commit names again is restored; any read or list
// error aborts before a shard deletes anything.
//
// Nothing under _platform is ever written by a commit: hosts upload a commit's
// blocks to its org (volimg putObject), and only the gateway's mkrootfs and
// mkempty write here, under the uploader rules (fresh, or refreshed when a
// day old), so what they write is never older than the trash window.

import { getObject, listObjects, platformObjKey, platformTrashKey, statObject, copyObject, deleteObject, volRoot, PLATFORM_ORG, type ObjKind, type VolS3 } from './s3';
import { mapSegmentRaw, parseImageJson, parseIndexRoot } from './format';
import type { ParsedRoot, SweepIO, SweepListed, SweepProgress, SweepRoot, SweepVolume } from './sweep';

/** The pseudo-volume that holds the seeds' and the empty images' roots. */
export const PLATFORM_ROOTS_VOLUME = PLATFORM_ORG;

/** A volume as the _platform sweep walks it: the org it belongs to, none for the platform's own roots. */
type PlatformVolume = SweepVolume & { org?: string };

export type PlatformSweepDeps = {
  /** Every org that has (or had) volumes. */
  orgs(): Promise<string[]>;
  /** That org's sweep IO (gc.ts orgSweepIO): its volumes, their retained roots, and how its walk reads them. */
  orgIO(org: string): SweepIO;
  /** The oldest active commit intent of any org. */
  oldestIntentMs(): Promise<number | null>;
  loadProgress(): Promise<SweepProgress | null>;
  saveProgress(p: SweepProgress): Promise<void>;
  /** Told how many seed and empty image roots the listing found. */
  onRoots?(n: number): void;
};

/**
 * Rule 1: every seed and empty image dir under _platform that has an
 * image.json, as roots. A dir with no index.bin yet is a seed being built:
 * rooted by its image alone (its index pages are younger than the window).
 */
export async function platformRoots(s3: VolS3): Promise<SweepRoot[]> {
  const base = `${volRoot(s3.cfg)}${PLATFORM_ORG}/`;
  const dirs = new Map<string, Set<string>>();
  for (const sub of ['rootfs/', 'empty/']) {
    for await (const o of listObjects(s3, `${base}${sub}`)) {
      const at = o.key.lastIndexOf('/');
      const dir = o.key.slice(0, at + 1);
      let files = dirs.get(dir);
      if (!files) dirs.set(dir, files = new Set());
      files.add(o.key.slice(at + 1));
    }
  }
  const roots: SweepRoot[] = [];
  for (const [dir, files] of [...dirs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!files.has('image.json')) continue;
    roots.push({ imageKey: `${dir}image.json`, indexKey: `${dir}index.bin`, indexPending: !files.has('index.bin') });
  }
  return roots;
}

/**
 * The sweep engine's IO for _platform. Its volumes are one pseudo-volume
 * holding the platform's own roots, then every org's volumes as that org's
 * sweep sees them. The candidates are _platform's own objects only.
 */
export function platformSweepIO(s3: VolS3, deps: PlatformSweepDeps): SweepIO {
  const ios = new Map<string, SweepIO>();
  const orgIO = (org: string): SweepIO => {
    let io = ios.get(org);
    if (!io) ios.set(org, io = deps.orgIO(org));
    return io;
  };
  let orgList: Promise<string[]> | null = null;
  const orgs = () => (orgList ??= deps.orgs());
  /** Which org's IO reads a root, by the root object the engine hands back. */
  const rootOrg = new WeakMap<SweepRoot, string>();
  let own: SweepRoot[] = [];
  const base = `${volRoot(s3.cfg)}${PLATFORM_ORG}/`;
  const list = async function* (prefix: string): AsyncGenerator<SweepListed> { yield* listObjects(s3, prefix); };
  return {
    async *volumes() {
      // Listed before any org's volumes are read: a seed retired after this
      // listing keeps its dir a grace period, and a create that copied it
      // before it was retired inserted its volume long before that.
      own = await platformRoots(s3);
      deps.onRoots?.(own.length);
      const pv: PlatformVolume = { id: PLATFORM_ROOTS_VOLUME, ageKey: `0|${PLATFORM_ROOTS_VOLUME}`, deleted: false, chunked: false };
      yield [pv];
      for (const org of await orgs()) {
        for await (const page of orgIO(org).volumes()) {
          // No dedup figure here (head), and the org's format so the org's
          // reach record (of its own version) is the one read.
          yield page.map((v): PlatformVolume => ({ id: v.id, ageKey: v.ageKey, deleted: v.deleted, chunked: v.chunked, org }));
        }
      }
    },
    async roots(v) {
      const org = (v as PlatformVolume).org;
      if (!org) return own;
      const roots = await orgIO(org).roots(v);
      for (const r of roots) rootOrg.set(r, org);
      return roots;
    },
    async readRoot(r): Promise<ParsedRoot | null> {
      const org = rootOrg.get(r);
      if (org) return orgIO(org).readRoot(r);
      const [img, idx] = await Promise.all([getObject(s3, r.imageKey), getObject(s3, r.indexKey)]);
      // Deleted since it was listed (a retired seed past its grace): it roots nothing.
      if (!img) return { segments: [], pages: [] };
      const segments = parseImageJson(img).segments;
      if (!idx) return { segments, pages: [] };
      const root = parseIndexRoot(idx);
      return { segments, pages: [...root.pages, ...root.inoPages] };
    },
    async readMap(sha, v) {
      const org = v ? (v as PlatformVolume).org : undefined;
      // An org's segment is read where that org's walk reads it: the org,
      // _platform, its trash, its held metadata, _platform's trash (gc.ts).
      if (org) return orgIO(org).readMap(sha, v);
      const body = await getObject(s3, platformObjKey(s3.cfg, 'maps', sha))
        ?? await getObject(s3, platformTrashKey(s3.cfg, 'maps', sha));
      return body ? mapSegmentRaw(body) : null;
    },
    // _platform has no recipes or packs: a seed's and an empty image's blocks are stored whole.
    async chunked() { return false; },
    async held() {
      const out = new Set<string>();
      for (const org of await orgs()) for (const s of await orgIO(org).held()) out.add(s);
      return out;
    },
    oldestIntentMs: () => deps.oldestIntentMs(),
    listObjects: (kind: ObjKind, shard: string) => list(`${base}${kind}/${shard}`),
    listTrash: (kind: ObjKind, shard: string) => list(`${base}trash/${kind}/${shard}`),
    objKey: (kind, sha) => platformObjKey(s3.cfg, kind, sha),
    trashKey: (kind, sha) => platformTrashKey(s3.cfg, kind, sha),
    stat: (key) => statObject(s3, key),
    copy: async (src, dst) => { await copyObject(s3, src, dst); },
    del: async (key) => { await deleteObject(s3, key); },
    loadProgress: () => deps.loadProgress(),
    saveProgress: (p) => deps.saveProgress(p),
    // The org sweeps' records, read only: a record is used only when its
    // roots are exactly the volume's retained roots now (sweep.ts).
    async loadReach(v, dst) {
      const org = (v as PlatformVolume).org;
      const io = org ? orgIO(org) : null;
      return io?.loadReach ? io.loadReach(v, dst) : false;
    },
  };
}
