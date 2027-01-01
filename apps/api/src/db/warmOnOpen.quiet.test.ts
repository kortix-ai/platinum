import { expect, test } from 'bun:test';
import { flushWarmSummary, noteWarm, warmLine } from './warmOnOpen';

// One line per warm-up was one line per new pool connection (1,410 an hour on prod, all ok).
test('a healthy warm-up folds into the pool summary; a failed one prints at once', () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  for (let i = 0; i < 5; i++) noteWarm('cp_quiet_t', { eligible: 64, sent: 64, ok: 64, failed: 0, ms: 50 + i }, log);
  expect(lines).toEqual([]);
  const bad = { eligible: 64, sent: 64, ok: 60, failed: 4, ms: 90 };
  noteWarm('cp_quiet_t', bad, log);
  expect(lines).toEqual([warmLine('cp_quiet_t', bad)]);
  lines.length = 0;
  flushWarmSummary(log, 10);
  expect(lines.filter((l) => l.includes('pool=cp_quiet_t'))).toEqual(['[db.warm] 10m pool=cp_quiet_t opens=6 sent=384 ok=380 failed=4 ms_p50=53 ms_max=90']);
  lines.length = 0;
  flushWarmSummary(log, 10);
  expect(lines.filter((l) => l.includes('pool=cp_quiet_t'))).toEqual([]);
});
