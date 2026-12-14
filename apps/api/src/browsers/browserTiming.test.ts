// A browser create logs where its time went (service.ts, the create's steps). A no-pool create on a
// busy us-east host (2026-12-11) took 1,085 ms at p50 against a 346 ms host restore, and no line said
// where the other ~740 ms went: sandbox create, row, Chromium/proxy readiness, extras or the rest.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('the create logs one [browser-timing] line with its steps in order', () => {
  const src = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  const line = src.match(/console\.log\(`\[browser-timing\] [^`]+`\)/)?.[0] ?? '';
  expect(line).toContain('total=${tEnd - t0} pre=${tPre - t0} sbx=${tSbx - tPre} row=${tRow - tSbx} ready=${tReady - tRow} extras=${tExtras - tReady} rest=${tEnd - tExtras}');
  // Each mark is taken once, in the order the steps run.
  const at = (m: string) => src.indexOf(m);
  const marks = ['const tPre = Date.now();', 'const tSbx = Date.now();', 'const tRow = Date.now();', 'const tReady = Date.now();', 'const tExtras = Date.now();', 'const tEnd = Date.now();'];
  for (const m of marks) expect(src.split(m).length - 1).toBe(1);
  for (let i = 1; i < marks.length; i++) expect(at(marks[i]!)).toBeGreaterThan(at(marks[i - 1]!));
});
