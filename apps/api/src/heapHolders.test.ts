import { test, expect } from 'bun:test';
import { analyzeHolders, formatHolders } from './heapHolders';

class ChunkHoarder { chunks: Uint8Array[] = []; }
class Innocent { note = 'nothing here'; }

test('the analyzer names the class that holds the byte arrays, through its container', () => {
  const hoarder = new ChunkHoarder();
  for (let i = 0; i < 40; i++) hoarder.chunks.push(new Uint8Array(256 * 1024));
  const innocent = new Innocent();
  const snap = Bun.generateHeapSnapshot() as any;
  const r = analyzeHolders(snap, { minBytes: 100 * 1024 });
  const text = formatHolders(r);
  expect(r.totalBytes).toBeGreaterThanOrEqual(40 * 256 * 1024);
  const hit = r.byHolder.find((h) => h.holder.startsWith('ChunkHoarder'));
  expect(hit, text).toBeDefined();
  expect(hit!.bytes).toBeGreaterThanOrEqual(40 * 256 * 1024);
  expect(hit!.holder).toContain('.chunks');
  expect(text).not.toContain('Innocent');
  // keep both alive past the snapshot
  expect(hoarder.chunks.length + innocent.note.length).toBeGreaterThan(0);
});
