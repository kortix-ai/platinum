// The drain claims unmovable sandboxes for archiving only as fast as the host
// finishes them. These pin the count the gate reads and the arithmetic on it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';
import { archiveSlots, DRAIN_ARCHIVE_INFLIGHT_MAX, openArchiveCommands } from './drainArchiveBackpressure';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_dabp_a';
const OTHER = 'host_dabp_b';
const PREFIX = 'cmd_dabp_';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const h of [HOST, OTHER]) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
    await makeHost(pg, { id: h, state: 'draining' });
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
  for (const h of [HOST, OTHER]) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

beforeEach(async () => {
  if (pg) await pg`DELETE FROM host_commands WHERE id LIKE ${PREFIX + '%'}`;
});

let n = 0;
const cmd = (hostId: string, op: string, status: string) =>
  makeHostCommand(pg!, { hostId }, { id: `${PREFIX}${++n}`, op, status });

describe('openArchiveCommands', () => {
  dbTest('counts this host\'s pending and in-flight archives only', async () => {
    await cmd(HOST, 'sandbox.archive', 'pending');
    await cmd(HOST, 'sandbox.archive', 'in_progress');
    await cmd(HOST, 'sandbox.archive', 'done');       // finished — the host is free again
    await cmd(HOST, 'sandbox.archive', 'failed');     // finished — the reconciler retries it separately
    await cmd(HOST, 'sandbox.delete_dir', 'pending'); // a different op
    await cmd(OTHER, 'sandbox.archive', 'pending');   // a different host
    expect(await openArchiveCommands(HOST)).toBe(2);
    expect(await openArchiveCommands(OTHER)).toBe(1);
  });

  dbTest('a host with nothing queued reads zero', async () => {
    expect(await openArchiveCommands(HOST)).toBe(0);
  });
});

describe('archiveSlots', () => {
  test('a host that keeps up gets the full per-cycle claim', () => {
    expect(archiveSlots(0, 3)).toBe(3);
    expect(archiveSlots(DRAIN_ARCHIVE_INFLIGHT_MAX - 3, 3)).toBe(3);
  });

  test('a host near the ceiling gets only the remainder', () => {
    expect(archiveSlots(DRAIN_ARCHIVE_INFLIGHT_MAX - 1, 3)).toBe(1);
  });

  test('a host at or over the ceiling gets nothing — the node-5 queue of 153 must not be reachable', () => {
    expect(archiveSlots(DRAIN_ARCHIVE_INFLIGHT_MAX, 3)).toBe(0);
    expect(archiveSlots(153, 3)).toBe(0);
  });

  test('the ceiling is a small multiple of the per-cycle claim', () => {
    expect(DRAIN_ARCHIVE_INFLIGHT_MAX).toBe(12);
  });
});
