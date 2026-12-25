// The stall overflow takes connections only when the database reports the room (db/stallOverflowRoom.ts): a reading at
// most 10 s old with STALL_OVERFLOW_DB_MAX + OVERFLOW_ROOM_MARGIN free. No reading, a stale one, a failed one or too
// little room: refused, which is 53300 exactly as with the switch off.
import { expect, test } from 'bun:test';
import { OVERFLOW_ROOM_MARGIN, ROOM_MAX_AGE_MS, ROOM_REFRESH_MS, createRoomGate, freeConnections, roomFromRow, roomSql, type DbRoom } from './stallOverflowRoom';

const NEED = 4;

function gate(rooms: (DbRoom | null | Error)[]) {
  let t = 1_000_000;
  let reads = 0;
  const g = createRoomGate(async () => {
    const r = rooms[Math.min(reads++, rooms.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  }, NEED, () => t);
  return { g, reads: () => reads, at: (ms: number) => { t = 1_000_000 + ms; } };
}
const settle = () => Bun.sleep(0);
const room = (free: number, ours = 0): DbRoom => ({ max: 100, reserved: 3, used: 100 - 3 - free, ours });

test('free connections are max_connections less the reserved slots and the backends in use', () => {
  expect(freeConnections({ max: 100, reserved: 3, used: 62, ours: 0 })).toBe(35);
});

test('no reading yet: refused, and a reading is started on the side; once it shows room, allowed', async () => {
  const { g, reads } = gate([room(40)]);
  expect(g.allow()).toBe(false);
  expect(reads()).toBe(1);
  await settle();
  expect(g.allow()).toBe(true);
  expect(g.refused()).toBe(1);
});

test('room is the overflow\'s cap plus the margin: one short is refused', async () => {
  const short = gate([room(NEED + OVERFLOW_ROOM_MARGIN - 1)]);
  short.g.allow(); await settle();
  expect(short.g.allow()).toBe(false);
  const enough = gate([room(NEED + OVERFLOW_ROOM_MARGIN)]);
  enough.g.allow(); await settle();
  expect(enough.g.allow()).toBe(true);
});

test('a reading older than 10 s is no reading; one older than 5 s is refreshed on the side', async () => {
  const { g, reads, at } = gate([room(40), null]);
  g.allow(); await settle();
  at(ROOM_REFRESH_MS - 1);
  expect(g.allow()).toBe(true);
  expect(reads()).toBe(1);
  at(ROOM_REFRESH_MS);
  expect(g.allow()).toBe(true); // still within 10 s; a refresh goes out
  expect(reads()).toBe(2);
  await settle(); // the refresh read nothing: the old reading stays and ages
  at(ROOM_MAX_AGE_MS + 1);
  expect(g.allow()).toBe(false);
});

test('a failed reading leaves the gate shut, and only one reading is in flight at a time', async () => {
  let release!: () => void;
  let reads = 0;
  const g = createRoomGate(() => { reads++; return new Promise<DbRoom | null>((_, reject) => { release = () => reject(new Error('timeout')); }); }, NEED);
  expect(g.allow()).toBe(false);
  expect(g.allow()).toBe(false);
  expect(reads).toBe(1);
  release();
  await settle(); await settle();
  expect(g.allow()).toBe(false);
  expect(reads).toBe(2);
});

test('a row that is not a reading is none', () => {
  expect(roomFromRow({ max: 100, reserved: 3, used: 40, ours: 2 })).toEqual({ max: 100, reserved: 3, used: 40, ours: 2 });
  expect(roomFromRow({ max: '100', reserved: '3', used: '40', ours: '0' })).toEqual({ max: 100, reserved: 3, used: 40, ours: 0 });
  expect(roomFromRow(undefined)).toBeNull();
  expect(roomFromRow({ max: 0, reserved: 3, used: 4, ours: 0 })).toBeNull();
  expect(roomFromRow({ max: 100, reserved: null, used: 4, ours: 0 })).toBeNull();
  expect(roomFromRow({ max: 100, reserved: 3, used: 4 })).toBeNull();
});

test('the overflow\'s own connections are credited: it asks only for the rest of its cap, so it never refuses itself', async () => {
  // It holds all 4 (in used): 10 free is the margin alone, enough.
  const holding = gate([room(OVERFLOW_ROOM_MARGIN, NEED)]);
  holding.g.allow(); await settle();
  expect(holding.g.allow()).toBe(true);
  // It holds 1: it needs 3 more plus the margin.
  const one = gate([room(OVERFLOW_ROOM_MARGIN + 2, 1)]);
  one.g.allow(); await settle();
  expect(one.g.allow()).toBe(false);
  const oneOk = gate([room(OVERFLOW_ROOM_MARGIN + 3, 1)]);
  oneOk.g.allow(); await settle();
  expect(oneOk.g.allow()).toBe(true);
});

test('a reading that hangs fails closed after its timeout, logs once, and the next refresh tries again', async () => {
  const logs: string[] = [];
  let reads = 0;
  let answer: DbRoom | null = null;
  const g = createRoomGate(() => {
    reads++;
    return answer ? Promise.resolve(answer) : new Promise<DbRoom | null>(() => { /* never answers */ });
  }, NEED, Date.now, { readTimeoutMs: 20, log: (l) => logs.push(l) });
  expect(g.allow()).toBe(false);
  expect(g.allow()).toBe(false); // the first read is still in flight: no second one
  expect(reads).toBe(1);
  await Bun.sleep(40);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('did not answer in 20 ms');
  expect(g.allow()).toBe(false); // not stuck in flight: a new read goes out
  expect(reads).toBe(2);
  await Bun.sleep(40);
  expect(logs).toHaveLength(1); // the same run of hangs logs once
  answer = room(40);
  g.allow(); await settle();
  expect(g.allow()).toBe(true);
  expect(reads).toBe(3);
});

test('the room query names the overflow by its application_name, quoted', () => {
  expect(roomSql('platinum-cp-overflow-42')).toContain("application_name = 'platinum-cp-overflow-42'");
  expect(roomSql("o'brien")).toContain("application_name = 'o''brien'");
});
