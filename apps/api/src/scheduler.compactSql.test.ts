// THE RESERVATION SENT WITHOUT ITS COMMENTS (placement.compact_reservation_sql).
//
// The pick statement was 18-19 KB, past the 16,384 characters under which the
// driver (patches/postgres) keeps a statement's described parameter types and
// warm-on-open prepares it, so a connection that had not run it described it
// first, a round trip of its own, and executed apply and COMMIT one round trip
// after the pick had locked the host row. scheduler.compactSql.int.test.ts counts
// those round trips on a real connection; this file holds the text: the same SQL
// with the comments left out, the same parameters, under the limit.
import { afterEach, describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { __setConfigValueForTest } from './config';
import { reserveHostStatements, stripSqlLineComments } from './scheduler';

const dialect = new PgDialect();
/** The driver's ceiling for described types and warm-on-open (patches/postgres@3.4.9.patch, described()/remember()). */
const DRIVER_STATEMENT_LIMIT = 16_384;
const FLAG = 'placement.compact_reservation_sql';

/** The original text with its line comments and blank lines removed, whitespace runs as one space. */
const uncommented = (t: string) => t.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();
const squeeze = (t: string) => t.replace(/\s+/g, ' ').trim();

const BASE = { cpu: 2, ramMb: 4096, diskGb: 2, pool: 'general', poolFallback: 'general' as const };
const VARIANTS: Array<Record<string, unknown>> = [
  {},
  { preferTemplateDir: 'tpl-dir', preferTemplateId: 'tpl_1' },
  { preferSnapshotName: 'snap' },
  { preferHostIds: ['host_a', 'host_b'], preferYieldsAtRamLine: true },
  { excludeHostIds: ['host_x'], family: 'fam', guestKernel: 'k1' },
  { requireS3Configured: true, requiredVsockCid: 7 },
  { ramOvercommit: 2, gpus: 1, gpuType: 'h100', region: 'eu-west', returnHostFacts: true },
  { preferTemplateDir: 'd', preferTemplateId: 't', preferSnapshotName: 's', preferHostIds: ['a'], excludeHostIds: ['x'], ramOvercommit: 2 },
];

const render = (req: Record<string, unknown>, on: boolean, remember = false, asyncCommit = false) => {
  __setConfigValueForTest(FLAG, on);
  return reserveHostStatements({ ...BASE, ...req } as any, undefined, remember, asyncCommit).map((t) => ({
    pick: dialect.sqlToQuery(t.reservation.pick), apply: dialect.sqlToQuery(t.reservation.apply),
  }));
};

afterEach(() => __setConfigValueForTest(FLAG, undefined));

describe('the reservation statements', () => {
  test('off by default: the text sent is today\'s, comments and all', () => {
    __setConfigValueForTest(FLAG, undefined);
    const [t] = reserveHostStatements({ ...BASE } as any).map((r) => dialect.sqlToQuery(r.reservation.pick));
    expect(t!.sql).toContain('-- Template-locality ORDER BY');
    expect(t!.sql.length).toBeGreaterThan(DRIVER_STATEMENT_LIMIT);
  });

  test('on: every variant is the same SQL without its comments, with the same parameters', () => {
    let n = 0;
    for (const v of VARIANTS) for (const remember of [false, true]) for (const asyncCommit of [false, true]) {
      const off = render(v, false, remember, asyncCommit);
      const on = render(v, true, remember, asyncCommit);
      expect(on.length).toBe(off.length);
      off.forEach((o, i) => {
        for (const k of ['pick', 'apply'] as const) {
          expect(on[i]![k].sql).not.toContain('--');
          expect(squeeze(on[i]![k].sql)).toBe(uncommented(o[k].sql));
          expect(on[i]![k].params).toEqual(o[k].params);
          n++;
        }
      });
    }
    expect(n).toBeGreaterThanOrEqual(VARIANTS.length * 4 * 2);
  });

  test('on: the pick fits under the driver\'s limit for described types and warm-on-open; off it does not', () => {
    for (const v of VARIANTS) {
      const off = render(v, false)[0]!.pick;
      const on = render(v, true)[0]!.pick;
      // The driver measures its signature: the inferred types, then the text.
      const signature = (q: { sql: string; params: unknown[] }) => q.params.map(() => '25').join(',').length + q.sql.length;
      expect(signature(off)).toBeGreaterThan(DRIVER_STATEMENT_LIMIT);
      expect(signature(on)).toBeLessThan(DRIVER_STATEMENT_LIMIT / 3);
    }
  });
});

describe('stripSqlLineComments', () => {
  test('drops line comments and the blank lines they leave, keeps the interpolation points', () => {
    const parts = ['SELECT 1 -- one\n  -- a whole line\n  , ', ' AS x -- two\nFROM t'];
    expect(stripSqlLineComments(parts)).toEqual(['SELECT 1\n  , ', ' AS x\nFROM t']);
  });

  test('leaves -- and blanks inside quoted text alone', () => {
    expect(stripSqlLineComments(["SELECT '--not a comment' AS \"a--b\", 'x  ' AS y -- gone\n"]))
      .toEqual(["SELECT '--not a comment' AS \"a--b\", 'x  ' AS y\n"]);
    expect(stripSqlLineComments(["SELECT 'it''s -- kept' -- gone"])).toEqual(["SELECT 'it''s -- kept' "]);
  });

  test('keeps the blanks at the end of the last line, where the next interpolation may follow', () => {
    expect(stripSqlLineComments(['x = 1 -- c\n  OR x = 2 ', 'AND y'])).toEqual(['x = 1\n  OR x = 2 ', 'AND y']);
  });

  test('refuses (null) when an interpolation falls inside a comment or quoted text, or a quote is left open', () => {
    expect(stripSqlLineComments(['SELECT 1 -- note ', ' more\n'])).toBeNull();
    expect(stripSqlLineComments(["SELECT '", "' -- x\n"])).toBeNull();
    expect(stripSqlLineComments(["SELECT 'open -- x\n"])).toBeNull();
  });

  test('refuses (null) text it does not read', () => {
    // A block comment, a backslash, an E'' string.
    expect(stripSqlLineComments(['SELECT 1 /* a -- b */ + 2 -- c\n'])).toBeNull();
    expect(stripSqlLineComments(["SELECT 'a\\' -- b\n"])).toBeNull();
    expect(stripSqlLineComments(["SELECT E'it\\'s' -- b\n"])).toBeNull();
    // A `$`: a dollar quote, or one in an identifier.
    expect(stripSqlLineComments(['SELECT $q$ -- kept $q$ -- gone\n'])).toBeNull();
    expect(stripSqlLineComments(["SELECT 1 AS x$a$, ' $a$ -- ' AS v -- c\n"])).toBeNull();
    // A carriage return (it ends a comment in Postgres).
    expect(stripSqlLineComments(['SELECT 1 -- c\r, 2 AS v\n'])).toBeNull();
    // A line break inside quoted text (blank-line removal must never reach a value).
    expect(stripSqlLineComments(["SELECT 'a  \n\nb' AS v -- c\n"])).toBeNull();
  });

  test('a template without comments comes back as it was', () => {
    expect(stripSqlLineComments(['SELECT ', ' - 1'])).toEqual(['SELECT ', ' - 1']);
  });
});
