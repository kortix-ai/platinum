// THE PLACEMENT STATEMENT'S TEXT DOES NOT CHANGE WITH THE LENGTH OF ITS LISTS.
//
// reserveHost sends one large statement (SELECT .. FOR UPDATE + UPDATE hosts)
// in every create. Its lists (datacenters, excluded, preferred and long-polling
// hosts) were expanded into one parameter per element, so the text changed with
// every list length; the polling-host list alone changes from second to second
// on prod (0-7 hosts). Each distinct text is its own prepared statement on each
// pooled connection: re-planned (6-12 ms on prod) and Parse+Describe'd (a round
// trip) far more often than one statement would be. Each list is now one
// text[] parameter.
import { describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { pgTextArray, reserveHost } from './scheduler';

const dialect = new PgDialect();

/** The statement reserveHost sends for `req`, captured instead of run. */
async function placementOf(req: Record<string, unknown>): Promise<{ sql: string; params: unknown[] }> {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const fake: any = { execute: async (q: any) => { seen.push(dialect.sqlToQuery(q)); return []; } };
  await reserveHost({ cpu: 2, ramMb: 4096, diskGb: 10, ...req } as any, fake).catch(() => {});
  expect(seen.length, 'reserveHost sent no statement').toBeGreaterThan(0);
  return seen[0]!;
}

describe('the placement statement', () => {
  test('is one text for any number of excluded and preferred hosts', async () => {
    const texts = new Set<string>();
    for (const n of [1, 2, 5, 9]) {
      const ids = Array.from({ length: n }, (_, i) => `host_${String(i).padStart(26, '0')}`);
      texts.add((await placementOf({ excludeHostIds: ids, preferHostIds: ids.slice(0, Math.max(1, n - 1)) })).sql);
    }
    expect(texts.size).toBe(1);
  });

  test('carries a list as one parameter, whatever its length', async () => {
    const ids = ['host_a', 'host_b', 'host_c'];
    const q = await placementOf({ excludeHostIds: ids });
    expect(q.params).toContain(pgTextArray(ids));
    for (const id of ids) expect(q.params).not.toContain(id);
  });
});

describe('pgTextArray', () => {
  test('quotes every element, escaping quotes and backslashes', () => {
    expect(pgTextArray([])).toBe('{}');
    expect(pgTextArray(['a', 'b'])).toBe('{"a","b"}');
    expect(pgTextArray(['a"b', 'c\\d', 'e,f', 'NULL'])).toBe('{"a\\"b","c\\\\d","e,f","NULL"}');
  });
});
