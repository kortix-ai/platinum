// ── WHO HOLDS THE BYTES: retainer attribution over a JSC heap snapshot ────────
//
// Bun.generateHeapSnapshot() (JSC "Inspector" format, version 3): nodes are
// flat 4-int tuples [id, size, classNameIndex, flags] where a typed array's
// size includes its buffer; edges are 4-int tuples [fromId, toId, typeIndex,
// nameIndex]. This walks every byte-array node up its retainer edges and
// aggregates bytes by the first retainer that is not itself a container, so a
// 5 GB pile of Uint8Arrays comes back as "held by X via property y", which is
// the one thing the [mem] line cannot say.

export type Snapshot = {
  version: number;
  nodes: number[];
  nodeClassNames: string[];
  edges: number[];
  edgeTypes: string[];
  edgeNames: string[];
};

const BYTE_CLASSES = new Set(['Uint8Array', 'ArrayBuffer', 'Buffer', 'Int8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'DataView', 'SharedArrayBuffer']);
// Containers are walked THROUGH: what we want is the object that owns the
// container, not "Array" or "Object".
const CONTAINER_CLASSES = new Set(['Array', 'Object', 'Map', 'Set', 'WeakMap', 'MapBucket', 'JSMap', 'JSSet', 'Promise', 'JSPromise', 'ArrayBuffer', 'Uint8Array', 'Buffer']);

export type HolderRow = { holder: string; bytes: number; count: number };

export function analyzeHolders(s: Snapshot, opts: { minBytes?: number; maxDepth?: number; top?: number } = {}): {
  totalBytes: number; byteNodes: number; byClass: HolderRow[]; byHolder: HolderRow[];
} {
  const minBytes = opts.minBytes ?? 4096;
  const maxDepth = opts.maxDepth ?? 8;
  const top = opts.top ?? 25;
  const stride = 4;
  const n = s.nodes.length / stride;
  const idToIndex = new Map<number, number>();
  for (let i = 0; i < n; i++) idToIndex.set(s.nodes[i * stride], i);
  // reverse edges: to -> [from, nameIndex]
  const retainers = new Map<number, number[]>();
  for (let e = 0; e < s.edges.length; e += 4) {
    const from = s.edges[e], to = s.edges[e + 1], name = s.edges[e + 3];
    let arr = retainers.get(to);
    if (!arr) { arr = []; retainers.set(to, arr); }
    arr.push(from, name);
  }
  const className = (idx: number) => s.nodeClassNames[s.nodes[idx * stride + 2]] ?? '?';
  const size = (idx: number) => s.nodes[idx * stride + 1];
  const byClass = new Map<string, HolderRow>();
  const byHolder = new Map<string, HolderRow>();
  let totalBytes = 0, byteNodes = 0;
  for (let i = 0; i < n; i++) {
    const cls = className(i);
    if (!BYTE_CLASSES.has(cls)) continue;
    const bytes = size(i);
    if (bytes < minBytes) continue;
    totalBytes += bytes; byteNodes++;
    const c = byClass.get(cls) ?? { holder: cls, bytes: 0, count: 0 };
    c.bytes += bytes; c.count++; byClass.set(cls, c);
    // Walk up to the first non-container retainer (BFS, bounded).
    let holder = '(unretained or root)';
    const seen = new Set<number>([s.nodes[i * stride]]);
    let frontier: { id: number; via: string }[] = [{ id: s.nodes[i * stride], via: '' }];
    outer: for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
      const next: { id: number; via: string }[] = [];
      for (const f of frontier) {
        const rs = retainers.get(f.id);
        if (!rs) continue;
        for (let k = 0; k < rs.length; k += 2) {
          const fromId = rs[k], nameIdx = rs[k + 1];
          if (seen.has(fromId)) continue;
          seen.add(fromId);
          const fi = idToIndex.get(fromId);
          if (fi === undefined) continue;
          const fcls = className(fi);
          const edge = s.edgeNames[nameIdx] ?? '';
          const via = edge ? `${edge}` : f.via;
          if (!CONTAINER_CLASSES.has(fcls)) { holder = `${fcls}${via ? ' .' + via : ''}`; break outer; }
          next.push({ id: fromId, via });
          if (next.length > 2000) break;
        }
      }
      frontier = next;
    }
    const h = byHolder.get(holder) ?? { holder, bytes: 0, count: 0 };
    h.bytes += bytes; h.count++; byHolder.set(holder, h);
  }
  const sortTop = (m: Map<string, HolderRow>) => [...m.values()].sort((a, b) => b.bytes - a.bytes).slice(0, top);
  return { totalBytes, byteNodes, byClass: sortTop(byClass), byHolder: sortTop(byHolder) };
}

export function formatHolders(r: ReturnType<typeof analyzeHolders>): string {
  const gb = (b: number) => (b / 1024 ** 3).toFixed(2) + ' GB';
  const lines = [`byte arrays: ${r.byteNodes} nodes, ${gb(r.totalBytes)}`, 'by class:'];
  for (const c of r.byClass) lines.push(`  ${gb(c.bytes).padStart(9)}  ${String(c.count).padStart(7)}  ${c.holder}`);
  lines.push('by holder (first non-container retainer .edge):');
  for (const h of r.byHolder) lines.push(`  ${gb(h.bytes).padStart(9)}  ${String(h.count).padStart(7)}  ${h.holder}`);
  return lines.join('\n');
}
