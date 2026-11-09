import { describe, expect, test } from 'bun:test';
import { createUserAgentCollector, type UserAgentObservation } from './userAgents';

// Offline buffer invariants. Production database upserts are exercised separately
// against a migrated database, not by replacing a database module with a mock.
describe('raw User-Agent collector', () => {
  test('preserves a long value exactly, coalesces duplicates, and distinguishes case and empty headers', async () => {
    const rows: UserAgentObservation[] = [];
    let now = 20;
    const collector = createUserAgentCollector({ intervalMs: 0, now: () => now, write: async (batch) => { rows.push(...batch); } });
    const long = `ExampleBot/1.0 (${'x'.repeat(100_000)}; contact: operator@example.com)`;
    collector.observe(long);
    now = 40;
    collector.observe(long);
    now = 30; // Clock correction cannot invert first/last_seen.
    collector.observe(long);
    collector.observe('EXAMPLEBOT/1.0');
    collector.observe('examplebot/1.0');
    collector.observe('');
    collector.observe(null);
    expect(rows).toHaveLength(0); // observe never calls the database writer.
    await collector.flush();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({ rawUserAgent: long, firstSeen: 20, lastSeen: 40, observationCount: 3 });
    expect(rows.slice(1).map((row) => row.rawUserAgent)).toEqual(['EXAMPLEBOT/1.0', 'examplebot/1.0', '']);
    expect(collector.stats()).toEqual({ observed: 6, dropped: 0, errors: 0, written: '6', retainedEntries: 0, retainedBytes: 0 });
  });

  test('joins one flight and retains arrivals during an awaited write', async () => {
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const batches: UserAgentObservation[][] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, batchSize: 1, async write(batch) {
      batches.push(batch);
      if (batches.length === 1) { started(); await gate; }
    } });
    collector.observe('same');
    const first = collector.flush();
    await ready;
    collector.observe('same');
    collector.observe('later');
    expect(collector.flush()).toBe(first);
    expect(collector.stats().retainedEntries).toBe(3);
    release();
    await first;
    expect(batches.flat().map((row) => [row.rawUserAgent, row.observationCount])).toEqual([['same', 1], ['same', 1], ['later', 1]]);
    expect(collector.stats().written).toBe('3');
    expect(collector.stats().retainedBytes).toBe(0);
  });

  test('bounds both pending and in-flight retention and merges a failed batch without dropping newer counts', async () => {
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let fail = true;
    const stored: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, maxUnique: 2, async write(batch) {
      if (fail) { started(); await gate; throw new Error('private database parameters must not be logged'); }
      stored.push(...batch);
    } });
    collector.observe('first');
    const flight = collector.flush();
    await ready;
    collector.observe('first');
    collector.observe('first');
    collector.observe('would exceed unique cap');
    expect(collector.stats().dropped).toBe(1);
    expect(collector.stats().retainedEntries).toBe(2);
    release();
    await flight;
    expect(collector.stats()).toMatchObject({ errors: 1, retainedEntries: 1 });
    fail = false;
    await collector.flush();
    expect(stored).toHaveLength(1);
    expect(stored[0].observationCount).toBe(3);
    expect(collector.stats().retainedBytes).toBe(0);
  });

  test('enforces the byte cap exactly without truncation, including failed in-flight batches', async () => {
    // Header "abc" uses 6 UTF-16 bytes plus 128 reserved digest bytes.
    let fail = true;
    const rows: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 0, maxUnique: 100, maxBytes: 134, async write(batch) {
      collector.observe('z'); // In-flight "abc" still consumes the whole budget.
      if (fail) throw new Error('database unavailable');
      rows.push(...batch);
    } });
    collector.observe('abcd'); // One character too large is dropped, never cut.
    collector.observe('abc');
    collector.observe('abc');
    await collector.flush();
    expect(collector.stats()).toMatchObject({ dropped: 2, errors: 1, retainedEntries: 1, retainedBytes: 134 });
    fail = false;
    await collector.flush();
    expect(rows[0].rawUserAgent).toBe('abc');
    expect(rows[0].observationCount).toBe(2);
    expect(collector.stats().dropped).toBe(3);
  });

  test('periodic flushing is asynchronous and final drain stops admission', async () => {
    let acknowledge!: () => void;
    const acknowledged = new Promise<void>((resolve) => { acknowledge = resolve; });
    const rows: UserAgentObservation[] = [];
    const collector = createUserAgentCollector({ intervalMs: 1, async write(batch) { rows.push(...batch); acknowledge(); } });
    collector.observe('timer');
    expect(rows).toHaveLength(0);
    await acknowledged;
    collector.observe('tail');
    const result = await collector.drain();
    expect(result.written).toBe('2');
    expect(result.retainedEntries).toBe(0);
    collector.observe('after shutdown');
    expect(collector.stats().dropped).toBe(1);
  });

  test('shutdown reports a bounded undrained tail when the database stalls', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const collector = createUserAgentCollector({ intervalMs: 0, async write() { await gate; } });
    collector.observe('tail');
    const result = await collector.drain(1);
    expect(result.retainedEntries).toBe(1);
    expect(result.written).toBe('0');
    release();
    await collector.flush();
    expect(collector.stats().retainedEntries).toBe(0);
  });
});
