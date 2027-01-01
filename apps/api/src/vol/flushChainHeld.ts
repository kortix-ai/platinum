// What a `peer` mount's outstanding flush chains still need (host-agent
// vold/flushchain.go, flushdur.go). A peer flush acknowledges an fsync
// before a commit holds its blocks: its manifest, the manifest's parts and
// the blocks it names are stored as ordinary objects (blocks/), and only the
// chain under <volume>/flushchain/ names them. No commit reaches them, so the
// block sweep must count them live until a commit of their epoch lands or the
// chain is dropped (its generation settled) or pruned (a replay committed it).
//
//   <volume>/flushchain/<mount>/g<gen>/<seq, 20 digits>   a link: {kind, seq, head, epoch}
//   <volume>/flushchain/<mount>/g<gen>/c/<commitId>       a commit marker: {epoch}
//
// Per chain the walk goes down from the newest link and stops at the first
// flush whose epoch a landed commit of that generation holds (its marker
// names the epoch). A manifest that is not in the store yet (only the L2 took
// it) is skipped: the host copies it, and the blocks it names, to the store
// fresh before its pin runs out (vold/flushkeep.go), younger than any
// quarantine. Anything else it cannot read aborts the sweep (fail closed).

import { decodeEnvelope } from './s3';

export type FlushChainIO = {
  /** Keys under a prefix. */
  list(prefix: string): AsyncIterable<{ key: string }>;
  /** A chain object (link or marker) by key; null when absent. Throws on any other failure. */
  get(key: string): Promise<Uint8Array | null>;
  /** A block-namespace object by sha (the org's, or its trash), as stored; null when absent. */
  readBlock(sha: string): Promise<Uint8Array | null>;
  /** Of these commit ids of the volume, the newest one that landed, or null. */
  newestLanded(volumeId: string, ids: string[]): Promise<string | null>;
};

const SEQ = /^\d{20}$/;
const SHA = /^[0-9a-f]{64}$/;

export class FlushChainUnreadable extends Error {}

/**
 * Adds to `out` every sha the outstanding flush chains of the volume (keys
 * under `volPrefix`, `.../vol/<org>/<volumeId>/`) still need.
 */
export async function flushChainShas(io: FlushChainIO, volumeId: string, volPrefix: string, out: Set<string>): Promise<void> {
  const root = `${volPrefix}flushchain/`;
  const chains = new Map<string, { seqs: string[]; commits: string[] }>();
  for await (const { key } of io.list(root)) {
    const rest = key.slice(root.length).split('/');
    // <mount>/g<gen>/<seq> or <mount>/g<gen>/c/<commitId>
    if (rest.length < 3 || !rest[1]!.startsWith('g')) continue;
    const chain = `${root}${rest[0]}/${rest[1]}/`;
    const c = chains.get(chain) ?? { seqs: [], commits: [] };
    chains.set(chain, c);
    if (rest.length === 3 && SEQ.test(rest[2]!)) c.seqs.push(rest[2]!);
    else if (rest.length === 4 && rest[2] === 'c' && rest[3]) c.commits.push(rest[3]);
  }
  for (const [chain, c] of chains) {
    let committed = 0;
    const landed = c.commits.length ? await io.newestLanded(volumeId, c.commits) : null;
    if (landed) {
      const raw = await io.get(`${chain}c/${landed}`);
      if (raw) committed = Number(parse(raw, `${chain}c/${landed}`).epoch ?? 0);
    }
    c.seqs.sort();
    for (let i = c.seqs.length - 1; i >= 0; i--) {
      const key = `${chain}${c.seqs[i]}`;
      const raw = await io.get(key);
      if (!raw) continue; // dropped or pruned meanwhile
      const link = parse(raw, key);
      if (link.kind !== 'flush') continue;
      if (committed > 0 && Number(link.epoch ?? 0) > 0 && Number(link.epoch) <= committed) break;
      const head = String(link.head ?? '');
      if (!SHA.test(head)) throw new FlushChainUnreadable(`flush link ${key}: bad head ${head}`);
      const mf = await manifest(io, head);
      if (!mf) continue;
      out.add(head);
      const blocks: Record<string, string>[] = [mf.blocks ?? {}];
      for (const p of (mf.parts ?? []) as string[]) {
        if (!SHA.test(p)) throw new FlushChainUnreadable(`manifest ${head}: bad part ${p}`);
        out.add(p);
        const part = await manifest(io, p);
        if (part) blocks.push(part.blocks ?? {});
      }
      for (const m of blocks) {
        for (const s of Object.values(m)) {
          if (!s) continue; // a zero block
          if (!SHA.test(s)) throw new FlushChainUnreadable(`manifest ${head}: bad block sha ${s}`);
          out.add(s);
        }
      }
    }
  }
}

async function manifest(io: FlushChainIO, sha: string): Promise<any | null> {
  const raw = await io.readBlock(sha);
  return raw ? parse(decodeEnvelope(raw), `manifest ${sha}`) : null;
}

function parse(raw: Uint8Array, what: string): any {
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch (e) {
    throw new FlushChainUnreadable(`${what}: ${(e as Error).message}`);
  }
}
