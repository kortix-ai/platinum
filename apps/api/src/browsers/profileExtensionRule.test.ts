// The extension rule a sealed profile keeps for every way a browser comes to hold its state after the
// create (profiles.ts refuseUnsafeExtensions): what it reads, counted, on each path. A profile that is
// not sealed costs no read at all; a sealed one costs the browser's one row, and the extension store
// only when that browser carries extensions.

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

import { expect, mock, test } from 'bun:test';

const reads: string[] = [];
let browserRow: { extensions: unknown } | undefined;
let storeRows: Array<Record<string, unknown>> = [];

/** A drizzle select chain that answers from the fixture and records which table it read. */
const fake = (answer: () => unknown[]) => ({
  select: () => {
    let table = '?';
    const c: any = {
      from: (t: any) => { table = t[Symbol.for('drizzle:Name')] ?? '?'; return c; },
      where: () => c,
      limit: async () => { reads.push(table); return answer(); },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve().then(() => { reads.push(table); return answer(); }).then(ok, bad),
    };
    return c;
  },
});
const realClient = await import('../db/client');
const realGlobal = await import('../db/global');
mock.module('../db/client', () => ({ ...realClient, db: fake(() => (browserRow ? [browserRow] : [])) }));
mock.module('../db/global', () => ({ ...realGlobal, dbGlobal: fake(() => storeRows) }));

const { refuseUnsafeExtensions } = await import('./profiles');

const row = (exportable: boolean) => ({ id: 'bpf_1', orgId: 'org_1', exportable }) as any;
const ext = (id: string, permissions: string[]) => ({
  id, orgId: 'org_1', name: `ext ${id}`, version: '1.0.0', description: null, chromeId: 'c'.repeat(32), permissions, hostPermissions: [],
  allowedPermissions: [], contentScriptWorlds: ['MAIN'],
});

test('a profile that is not sealed costs no read at all', async () => {
  reads.length = 0;
  browserRow = { extensions: [{ id: 'bex_1' }] };
  await refuseUnsafeExtensions(row(true), 'brw_1');
  expect(reads).toEqual([]);
});

test('a sealed profile and a browser with no extensions costs the browser\'s one row, and never the extension store', async () => {
  for (const extensions of [null, []]) {
    reads.length = 0;
    browserRow = { extensions };
    await refuseUnsafeExtensions(row(false), 'brw_1');
    expect(reads).toEqual(['browsers']);
  }
});

test('a sealed profile and a browser that carries extensions reads them once, and refuses one a sealed browser does not allow', async () => {
  reads.length = 0;
  browserRow = { extensions: [{ id: 'bex_ok' }] };
  storeRows = [ext('bex_ok', ['storage'])];
  await refuseUnsafeExtensions(row(false), 'brw_1');
  expect(reads).toEqual(['browsers', 'browser_extensions']);

  reads.length = 0;
  browserRow = { extensions: [{ id: 'bex_ok' }, { id: 'bex_bad' }] };
  storeRows = [ext('bex_ok', ['storage']), ext('bex_bad', ['storage', 'cookies'])];
  const err: any = await refuseUnsafeExtensions(row(false), 'brw_1').catch((e) => e);
  expect([err.status, err.code]).toEqual([409, 'extension_not_allowed']);
  expect(err.message).toContain('bex_bad');
  expect(err.message).not.toContain('bex_ok (');
  expect(reads).toEqual(['browsers', 'browser_extensions']);
});

test('an extension no longer in the store cannot be checked, so it counts as one that fails', async () => {
  browserRow = { extensions: [{ id: 'bex_gone' }] };
  storeRows = [];
  const err: any = await refuseUnsafeExtensions(row(false), 'brw_1').catch((e) => e);
  expect([err.status, err.code]).toEqual([409, 'extension_not_allowed']);
  expect(err.message).toContain('no longer in your store');
});
