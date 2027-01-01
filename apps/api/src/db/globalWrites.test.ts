// routeGlobalWrites: the handle Better Auth's drizzle adapter is given
// (auth/index.ts). The end-to-end proof on a regional role is
// auth.betterauth.regional.int.test.ts; this pins the routing rule itself.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bauthJwks, bauthMember, bauthOAuthAccessToken, bauthSession, bauthUser } from '../auth/schema';
import { apiKeys, hosts } from './schema';
import { isGlobalTable, routeGlobalWrites } from './globalWrites';

function fakeHandle(name: string) {
  const op = (kind: string) => function (this: unknown, table: unknown) {
    return { via: name, kind, table, self: this };
  };
  return { name, insert: op('insert'), update: op('update'), delete: op('delete'), select: op('select') };
}

describe('routeGlobalWrites', () => {
  test('one database: the handle itself comes back, not a wrapper', () => {
    const db = fakeHandle('db');
    expect(routeGlobalWrites(db, db)).toBe(db);
  });

  test('writes to GLOBAL tables go to the global handle, bound to it', () => {
    const regional = fakeHandle('regional');
    const global = fakeHandle('global');
    const h = routeGlobalWrites(regional, global);
    for (const kind of ['insert', 'update', 'delete'] as const) {
      for (const table of [bauthSession, bauthUser, bauthMember, apiKeys]) {
        const r = (h as any)[kind](table);
        expect(r.via).toBe('global');
        expect(r.kind).toBe(kind);
        expect(r.table).toBe(table);
        expect(r.self).toBe(global);
      }
    }
  });

  test('writes to every other table stay regional — bauth_jwks and the OAuth token tables included', () => {
    // Not in GLOBAL_TABLES: on us-east they are local, writable, unreplicated
    // tables. Sending their writes home while their reads stay local would make
    // every write invisible to the region that made it.
    const regional = fakeHandle('regional');
    const h = routeGlobalWrites(regional, fakeHandle('global'));
    for (const table of [bauthJwks, bauthOAuthAccessToken, hosts]) {
      expect((h as any).insert(table).via).toBe('regional');
      expect((h as any).update(table).via).toBe('regional');
      expect((h as any).delete(table).via).toBe('regional');
    }
  });

  test('reads and everything else stay on the regional handle', () => {
    const regional = fakeHandle('regional');
    const h = routeGlobalWrites(regional, fakeHandle('global'));
    expect((h as any).select(bauthSession).via).toBe('regional');
    expect(h.name).toBe('regional');
  });

  test('isGlobalTable reads db/ownership.ts, and refuses anything that is not a table', () => {
    expect(isGlobalTable(bauthSession)).toBe(true);
    expect(isGlobalTable(hosts)).toBe(false);
    expect(isGlobalTable('bauth_session')).toBe(false);
    expect(isGlobalTable(undefined)).toBe(false);
  });

  test('Better Auth is given the routed handle, with adapter transactions off', () => {
    // Routing is per statement. An adapter transaction would open on the
    // regional handle and carry every write inside it there, so turning the
    // drizzle adapter's `transaction` option on would undo this silently.
    const src = readFileSync(join(import.meta.dir, '../auth/index.ts'), 'utf8');
    const call = src.slice(src.indexOf('drizzleAdapter('), src.indexOf('emailAndPassword:'));
    expect(call).toContain('drizzleAdapter(keepPlatformKeys(routeGlobalWrites(db, dbGlobal)),');
    expect(call).not.toMatch(/\btransaction\s*:/);
  });
});
