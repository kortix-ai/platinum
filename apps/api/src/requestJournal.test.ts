import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestJournal } from './requestJournal';

test('SIGKILL before settlement preserves every acknowledged capture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'request-journal-test-'));
  const path = join(dir, 'journal.sqlite');
  const child = Bun.spawn([process.execPath, '-e', `
    import {RequestJournal} from ${JSON.stringify(import.meta.dir + '/requestJournal.ts')};
    const j = new RequestJournal(process.argv[1]);
    for (let i = 0; i < 5; i++) j.capture('sandbox', 'org', null, 7, true, true, new Date());
    console.log('durable');
    setInterval(() => {}, 1000);
  `, path], { stdout: 'pipe', stderr: 'pipe' });
  try {
    const reader = child.stdout.getReader();
    const result = await reader.read();
    expect(new TextDecoder().decode(result.value)).toContain('durable');
    child.kill('SIGKILL');
    await child.exited;
    const restarted = new RequestJournal(path);
    expect(restarted.pending().map(b => b.quantity)).toEqual([5]);
    restarted.close();
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two CP colours share one counter; ack cannot erase concurrent capture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'request-journal-test-'));
  const a = new RequestJournal(join(dir, 'j.sqlite'));
  const b = new RequestJournal(join(dir, 'j.sqlite'));
  const now = new Date('2026-09-01T01:05:00Z');
  try {
    a.capture('sbx', 'org', 'user', 7, true, true, now);
    const [snapshot] = a.pending();
    b.capture('sbx', 'org', 'user', 7, true, true, now);
    a.acknowledge(snapshot.id, snapshot.quantity, now);
    expect(b.pending()[0]).toMatchObject({ id: snapshot.id, quantity: 2, acknowledged: 1 });
    b.acknowledge(snapshot.id, 2, now);
    b.capture('sbx', 'org', 'user', 7, true, true, now);
    expect(b.pending()[0]).toMatchObject({ id: snapshot.id, quantity: 3, acknowledged: 2 });
    b.acknowledge(snapshot.id, 3, new Date('2026-09-01T02:00:00Z'));
    expect(a.db.query('SELECT count(*) AS n FROM requests').get()).toEqual({ n: 0 });
  } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('price, mode and UTC hour changes create independent captured buckets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'request-journal-test-'));
  const j = new RequestJournal(join(dir, 'j.sqlite'));
  try {
    j.capture('s', 'o', null, 7, true, false, new Date('2026-08-31T23:59:59Z'));
    j.capture('s', 'o', null, 9, false, true, new Date('2026-09-01T00:00:00Z'));
    expect(j.pending().sort((a, b) => a.ts.localeCompare(b.ts)).map(b => [b.ts, b.unit, b.rows_enabled, b.accumulators]))
      .toEqual([['2026-08-31T23:00:00.000Z', 7, 1, 0], ['2026-09-01T00:00:00.000Z', 9, 0, 1]]);
  } finally { j.close(); rmSync(dir, { recursive: true, force: true }); }
});
