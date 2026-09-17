// egressPayload({ noLiveBindings: true }) reads nothing from the database.
//
// withEgressReplay learns, in the same statement as the sandbox metadata,
// whether the row has any live secret binding. When it has none, the derived
// rules are empty by construction, so the bindings read that egressPayload
// used to do on every create/start/fork/restore is skipped. This pins that the
// skip is real (a database that throws on any access is never touched) and
// that the STORED policy still replays exactly as before.
import { test, expect } from 'bun:test';
import { egressPayload } from './network';

const untouchable: any = new Proxy({}, { get(_t, k) { throw new Error(`database touched: ${String(k)}`); } });

test('no live bindings + no stored policy → no egress key, no database access', async () => {
  const out = await egressPayload('sbx_a', { metadata: {} }, untouchable, { noLiveBindings: true });
  expect(out).toEqual({});
});

test('no live bindings + a stored policy → the stored policy replays, no database access', async () => {
  const out = await egressPayload('sbx_b', { metadata: { egress: { mode: 'deny', cidrs: [] } } }, untouchable, { noLiveBindings: true });
  expect(out.egress).toBeDefined();
  expect(out.egress!.sandboxId).toBe('sbx_b');
});

test('without the flag the bindings ARE read (the flag is what skips it)', async () => {
  await expect(egressPayload('sbx_c', { metadata: {} }, untouchable)).rejects.toThrow('database touched');
});
