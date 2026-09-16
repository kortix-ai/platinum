// Explicit subprocess-only fixture for the prove-only JuiceFS absence completion branch.
// The collector and database are mocked deliberately: this file proves the
// HTTP boundary, host scoping, ordering, and generic-route isolation without
// touching a shared or disposable Postgres rig.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { hostCommands } from '../db/schema';

// Keep the fixture cap small enough to test streaming without a 128 MiB
// allocation, but above the absence protocol's independent 2 MiB envelope
// ceiling so that branch can be exercised too.
type Command = {
  id: string;
  hostId: string;
  op: string;
  finishedAt: Date | null;
  status?: string;
  result?: unknown;
};

const commands: Command[] = [];
const collectorCalls: any[] = [];
const genericUpdates: any[] = [];
let currentAuth: any;
let currentCommandId = '';

const dbFake = {
  select: () => {
    let table: any;
    const builder: any = {
      from(value: any) { table = value; return builder; },
      where() { return builder; },
      limit() { return builder; },
      then(resolve: any, reject: any) {
        const rows = table === hostCommands
          ? commands.filter((row) => row.id === currentCommandId && row.hostId === currentAuth?.hostId)
          : [];
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return builder;
  },
  update: (table: any) => ({
    set: (values: any) => ({
      where: () => ({
        returning: async () => {
          genericUpdates.push({ table, values });
          return [];
        },
      }),
    }),
  }),
  transaction: async (fn: any) => fn(dbFake),
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => [] }) }),
  execute: async () => [],
};

mock.module('../db/client', () => ({ db: dbFake, url: '' }));
mock.module('../audit', () => ({ audit: async () => undefined }));
mock.module('../juicefsRecoveryAbsenceCollector', () => ({
  collectJuicefsRecoveryAbsenceCompletion: async (input: any) => {
    collectorCalls.push(input);
    return { handled: true, acknowledgement: 'recorded', outcome: 'accepted' };
  },
}));

const { hostsRoute, readBoundedJsonBody } = await import('./hosts');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((error: any, c) => c.json({ error: error?.message ?? 'error' }, 500));
app.route('/', hostsRoute);

function addCommand(overrides: Partial<Command> = {}): Command {
  const row: Command = {
    id: overrides.id ?? `cmd_${commands.length + 1}`,
    hostId: overrides.hostId ?? 'host_A',
    op: overrides.op ?? 'volume.juicefs_recovery_absence',
    finishedAt: overrides.finishedAt ?? null,
    status: overrides.status ?? 'in_progress',
    ...overrides,
  };
  commands.push(row);
  return row;
}

function complete(hostId: string, body: Record<string, unknown>, rawBody?: string): Response | Promise<Response> {
  currentAuth = { role: 'host', hostId, apiKeyId: `key_${hostId}`, scopes: ['host:*'] };
  currentCommandId = String(body.commandId);
  return app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody ?? JSON.stringify(body),
  });
}

beforeEach(() => {
  commands.length = 0;
  collectorCalls.length = 0;
  genericUpdates.length = 0;
  currentAuth = undefined;
  currentCommandId = '';
});

describe('bounded completion request reader', () => {
  test('counts streamed bytes and parses the exact bounded body', async () => {
    const text = JSON.stringify({ commandId: 'c1', status: 'done' });
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0) controller.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        else if (reads === 2) controller.enqueue(new TextEncoder().encode(text.slice(10)));
        else controller.close();
      },
    });
    const result = await readBoundedJsonBody({
      req: { header: () => undefined, raw: { body: stream } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ commandId: 'c1', status: 'done' });
      expect(result.rawBodyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.byteLength).toBe(new TextEncoder().encode(text).byteLength);
    }
  });

  test('returns promptly and cancels a chunked stream over the global cap', async () => {
    let cancelled = 0;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(pulls === 1 ? 4 * 1024 * 1024 : 1));
      },
      cancel() {
        cancelled++;
        return new Promise<void>(() => {});
      },
    });
    const result = await Promise.race([
      readBoundedJsonBody({ req: { header: () => undefined, raw: { body: stream } } }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('reader did not return')), 250)),
    ]);
    expect(result).toEqual({ ok: false, tooLarge: true });
    expect(cancelled).toBe(1);
    expect(pulls).toBe(2);
  });
});

describe('JuiceFS absence completion route boundary', () => {
  test('dispatches before finishedAt and passes a raw body hash fallback', async () => {
    const command = addCommand({ finishedAt: new Date() });
    const body = { commandId: command.id, status: 'done', result: { privateMarker: 'must-not-enter-generic-result' } };
    const response = await complete('host_A', body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ handled: true, acknowledgement: 'recorded' });
    expect(collectorCalls).toHaveLength(1);
    expect(collectorCalls[0]).toMatchObject({ authenticatedHostId: 'host_A', commandId: command.id, status: 'done', result: body.result });
    expect(collectorCalls[0].rawResponseHash).toMatch(/^[0-9a-f]{64}$/);
    expect(genericUpdates).toHaveLength(0);
  });

  test('unknown absence command IDs cannot create a collector ledger row', async () => {
    const response = await complete('host_A', { commandId: 'cmd_missing', status: 'done', result: {} });
    expect(response.status).toBe(200);
    expect(collectorCalls).toHaveLength(0);
    expect(genericUpdates).toHaveLength(1);
  });

  test('known absence commands without a registered attempt receive the collector acknowledgement', async () => {
    const command = addCommand({ id: 'cmd_unregistered' });
    const response = await complete('host_A', { commandId: command.id, status: 'done', result: {} });
    expect(response.status).toBe(200);
    expect(collectorCalls).toHaveLength(1);
  });

  test('an absence envelope over 2 MiB is hash-only at the collector boundary', async () => {
    const command = addCommand({ id: 'cmd_over_absence_envelope' });
    const response = await complete('host_A', {
      commandId: command.id,
      status: 'done',
      result: 'x'.repeat(2 * 1024 * 1024),
    });
    expect(response.status).toBe(200);
    expect(collectorCalls).toHaveLength(1);
    expect(collectorCalls[0].result).toBeUndefined();
    expect(collectorCalls[0].rawResponseHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('wrong-host command IDs do not enter the absence collector', async () => {
    const command = addCommand({ hostId: 'host_B' });
    const response = await complete('host_A', { commandId: command.id, status: 'done', result: {} });
    expect(response.status).toBe(200);
    expect(collectorCalls).toHaveLength(0);
    expect(command.finishedAt).toBeNull(); // unchanged from the fixture
  });

  test('failed, retryable, and missing-result completions all use the dedicated branch', async () => {
    for (const status of ['failed', 'retryable'] as const) {
      const command = addCommand({ id: `cmd_${status}` });
      const response = await complete('host_A', { commandId: command.id, status });
      expect(response.status).toBe(200);
    }
    const done = addCommand({ id: 'cmd_missing_result' });
    const response = await complete('host_A', { commandId: done.id, status: 'done' });
    expect(response.status).toBe(200);
    expect(collectorCalls.map((input) => input.status)).toEqual(['failed', 'retryable', 'done']);
    expect(collectorCalls.every((input) => input.result === undefined || typeof input.result === 'object')).toBe(true);
  });

  test('generic command completion remains outside the collector branch', async () => {
    const command = addCommand({ id: 'cmd_generic', op: 'sandbox.backup' });
    const response = await complete('host_A', { commandId: command.id, status: 'done', result: { private: 'generic' } });
    expect(response.status).toBe(200);
    expect(collectorCalls).toHaveLength(0);
    expect(genericUpdates).toHaveLength(1);
  });

  test('invalid JSON and globally oversized streams return before command lookup', async () => {
    currentAuth = { role: 'host', hostId: 'host_A', apiKeyId: 'key_A', scopes: ['host:*'] };
    const invalid = await app.request('/host_A/commands/complete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not-json',
    });
    expect(invalid.status).toBe(400);
    expect(collectorCalls).toHaveLength(0);

    const oversized = await app.request('/host_A/commands/complete', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: 'cmd_missing', status: 'done', result: 'x'.repeat(5 * 1024 * 1024) }),
    });
    expect(oversized.status).toBe(413);
    expect(collectorCalls).toHaveLength(0);
  });
});
