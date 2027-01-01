// DRIZZLE BUILDS STATEMENTS AS 0.45.2 DID, FOR LESS CPU (patches/drizzle-orm@0.45.2.patch, revision 3).
//
// A local 100-create burst (2026-12-16, scripts/cp-cpu-burst.ts) spent 32% of the
// control plane's main-thread CPU in drizzle building SQL text and 3% making each
// transaction's relational query builders. The patch changes how, never what:
//   - is() remembers its answer per value prototype and type;
//   - SQL.buildQueryFromSourceParams writes one result as it walks the chunks,
//     with one config per statement, instead of a part per chunk merged level by
//     level with a config copied at every nested fragment;
//   - a PgDatabase (every transaction is one) makes its relational query builders
//     on the first read of .query.
// Revision 3 (the same burst after revision 2: drizzle still 27% of a create's
// main-thread CPU, is() alone 6%):
//   - a chunk made by StringChunk, Param, SQL or Name itself takes its branch on one
//     read of its prototype, not an is() per earlier kind (7 before a Param's);
//   - PgDialect.prepareTyping answers per encoder prototype (up to 10 is() per param);
//   - a nested SQL that leaves inlineParams as it is gets its parent's config, not a copy;
//   - is() answers a yes from instanceof first; sql`` and sql.join walk arrays by
//     index; a one-part StringChunk is its string; escapeName skips its regular
//     expression for a name without a double quote.
// Each part has a test here that fails with the patch reverted, and the builder is
// held to 0.45.2's own algorithm (copied below as the reference) on every table of
// the schema and every kind of chunk.
import { describe, expect, test } from 'bun:test';
import {
  and, Column, entityKind, eq, getTableColumns, inArray, is, isNull, isSQLWrapper, Name, Param, Placeholder, SQL,
  sql, StringChunk, Subquery, Table, View,
} from 'drizzle-orm';
import {
  alias, isPgEnum, pgEnum, pgTable, pgView, text,
  PgDate, PgDateString, PgJson, PgJsonb, PgNumeric, PgTime, PgTimestamp, PgTimestampString, PgUUID,
} from 'drizzle-orm/pg-core';
import { drizzle, PostgresJsTransaction } from 'drizzle-orm/postgres-js';
import * as schema from './schema';

const IsAlias = Symbol.for('drizzle:IsAlias');
// is() without its type guard, for a class that is not a drizzle entity.
const isAny = is as (value: any, type: any) => boolean;
const ViewBaseConfig = Symbol.for('drizzle:ViewBaseConfig');

// drizzle-orm 0.45.2, sql/sql.js: mergeQueries and SQL.prototype.buildQueryFromSourceParams, unpatched,
// recursing into itself (the original recursed through `this.buildQueryFromSourceParams`) and asking the
// unpatched is() below, so the reference shares nothing the patch changed.
function mergeQueries(queries: any[]) {
  const result: any = { sql: '', params: [] };
  for (const query of queries) {
    result.sql += query.sql;
    result.params.push(...query.params);
    if (query.typings?.length) {
      if (!result.typings) result.typings = [];
      result.typings.push(...query.typings);
    }
  }
  return result;
}
function reference(this: any, chunks: any[], _config: any): any {
  const config = Object.assign({}, _config, {
    inlineParams: _config.inlineParams || this.shouldInlineParams,
    paramStartIndex: _config.paramStartIndex || { value: 0 },
  });
  const { casing, escapeName, escapeParam, prepareTyping, inlineParams, paramStartIndex } = config;
  return mergeQueries(chunks.map((chunk: any) => {
    if (referenceIs(chunk, StringChunk)) return { sql: chunk.value.join(''), params: [] };
    if (referenceIs(chunk, Name)) return { sql: escapeName(chunk.value), params: [] };
    if (chunk === undefined) return { sql: '', params: [] };
    if (Array.isArray(chunk)) {
      const result: any[] = [new StringChunk('(')];
      for (const [i, p] of chunk.entries()) {
        result.push(p);
        if (i < chunk.length - 1) result.push(new StringChunk(', '));
      }
      result.push(new StringChunk(')'));
      return reference.call(this, result, config);
    }
    if (referenceIs(chunk, SQL)) return reference.call(this, chunk.queryChunks, { ...config, inlineParams: inlineParams || chunk.shouldInlineParams });
    if (referenceIs(chunk, Table)) {
      const schemaName = chunk[(Table as any).Symbol.Schema];
      const tableName = chunk[(Table as any).Symbol.Name];
      return { sql: schemaName === undefined || chunk[IsAlias] ? escapeName(tableName) : escapeName(schemaName) + '.' + escapeName(tableName), params: [] };
    }
    if (referenceIs(chunk, Column)) {
      const columnName = casing.getColumnCasing(chunk);
      if (_config.invokeSource === 'indexes') return { sql: escapeName(columnName), params: [] };
      const schemaName = chunk.table[(Table as any).Symbol.Schema];
      return {
        sql: chunk.table[IsAlias] || schemaName === undefined
          ? escapeName(chunk.table[(Table as any).Symbol.Name]) + '.' + escapeName(columnName)
          : escapeName(schemaName) + '.' + escapeName(chunk.table[(Table as any).Symbol.Name]) + '.' + escapeName(columnName),
        params: [],
      };
    }
    if (referenceIs(chunk, View)) {
      const schemaName = chunk[ViewBaseConfig].schema;
      const viewName = chunk[ViewBaseConfig].name;
      return { sql: schemaName === undefined || chunk[ViewBaseConfig].isAlias ? escapeName(viewName) : escapeName(schemaName) + '.' + escapeName(viewName), params: [] };
    }
    if (referenceIs(chunk, Param)) {
      if (referenceIs(chunk.value, Placeholder)) return { sql: escapeParam(paramStartIndex.value++, chunk), params: [chunk], typings: ['none'] };
      const mappedValue = chunk.value === null ? null : chunk.encoder.mapToDriverValue(chunk.value);
      if (referenceIs(mappedValue, SQL)) return reference.call(this, [mappedValue], config);
      if (inlineParams) return { sql: this.mapInlineParam(mappedValue, config), params: [] };
      let typings = ['none'];
      if (prepareTyping) typings = [prepareTyping(chunk.encoder)];
      return { sql: escapeParam(paramStartIndex.value++, mappedValue), params: [mappedValue], typings };
    }
    if (referenceIs(chunk, Placeholder)) return { sql: escapeParam(paramStartIndex.value++, chunk), params: [chunk], typings: ['none'] };
    if (referenceIs(chunk, SQL.Aliased) && chunk.fieldAlias !== undefined) return { sql: escapeName(chunk.fieldAlias), params: [] };
    if (referenceIs(chunk, Subquery)) {
      if (chunk._.isWith) return { sql: escapeName(chunk._.alias), params: [] };
      return reference.call(this, [new StringChunk('('), chunk._.sql, new StringChunk(') '), new Name(chunk._.alias)], config);
    }
    if (isPgEnum(chunk)) {
      if (chunk.schema) return { sql: escapeName(chunk.schema) + '.' + escapeName(chunk.enumName), params: [] };
      return { sql: escapeName(chunk.enumName), params: [] };
    }
    if (isSQLWrapper(chunk)) {
      if ((chunk as any).shouldOmitSQLParens?.()) return reference.call(this, [chunk.getSQL()], config);
      return reference.call(this, [new StringChunk('('), chunk.getSQL(), new StringChunk(')')], config);
    }
    if (inlineParams) return { sql: this.mapInlineParam(chunk, config), params: [] };
    return { sql: escapeParam(paramStartIndex.value++, chunk), params: [chunk], typings: ['none'] };
  }));
}

// drizzle-orm 0.45.2, entity.js: is(), unpatched.
function referenceIs(value: any, type: any): boolean {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof type) return true;
  if (!Object.prototype.hasOwnProperty.call(type, entityKind)) throw new Error('not a drizzle entity');
  let cls = Object.getPrototypeOf(value).constructor;
  while (cls) {
    if (entityKind in cls && cls[entityKind] === type[entityKind]) return true;
    cls = Object.getPrototypeOf(cls);
  }
  return false;
}

const db = drizzle.mock({ schema });
const dialect = (db as any).dialect;
const configFor = (invokeSource?: string) => ({
  casing: dialect.casing, escapeName: dialect.escapeName, escapeParam: dialect.escapeParam,
  escapeString: dialect.escapeString, prepareTyping: dialect.prepareTyping, invokeSource,
});
const sqlOf = (q: any): SQL => (is(q, SQL) ? q : q.getSQL());
function same(q: any, invokeSource?: string) {
  const s = sqlOf(q);
  const got = dialect.sqlToQuery(s, invokeSource);
  const want = reference.call(s, s.queryChunks, configFor(invokeSource));
  expect(got).toStrictEqual(want);
  return got;
}

/** A value of the column's own type, so its encoder runs as it would on a write (undefined: none its encoder takes). */
function valueFor(col: any): unknown {
  const v = guessValue(col);
  try { col.mapToDriverValue(v); } catch { return undefined; }
  return v;
}
function guessValue(col: any): unknown {
  switch (col.dataType) {
    case 'date': return new Date(Date.UTC(2026, 11, 16, 12, 0, 0));
    case 'json': return { k: 'v', n: [1, 2] };
    case 'number': return 7;
    case 'boolean': return true;
    case 'bigint': return 9007199254740993n;
    case 'array': return col.columnType === 'PgArray' ? ['a', 'b'] : undefined;
    case 'string': return col.columnType === 'PgTimestampString' || col.columnType === 'PgDateString' ? '2026-12-16' : 's';
    default: return undefined;
  }
}

const tables = Object.values(schema).filter((t) => is(t, Table)) as any[];

describe('the patched builder writes what drizzle 0.45.2 wrote', () => {
  test('the schema has the tables the corpus walks', () => {
    expect(tables.length).toBeGreaterThan(100);
  });

  test('a select, insert, update and delete of every table of the schema', () => {
    let statements = 0;
    for (const t of tables) {
      const cols = Object.entries(getTableColumns(t)) as Array<[string, any]>;
      // The key column most tables lead with; a table that leads with another type is keyed by a value of it.
      const [firstKey, first] = cols[0]!;
      const key = valueFor(first) ?? sql`'k'`;
      same(db.select().from(t).where(and(eq(first, key), isNull(first))).limit(3).for('update'));
      const row: Record<string, unknown> = {};
      // Every other column left out, so defaults and $defaultFn columns are built too.
      cols.forEach(([k, c], i) => { const v = valueFor(c); if (v !== undefined && (i % 2 === 0 || k === firstKey)) row[k] = v; });
      same(db.insert(t).values(row as any).returning());
      same(db.insert(t).values([row, row] as any).onConflictDoNothing());
      const set: Record<string, unknown> = {};
      for (const [k, c] of cols.slice(1, 6)) { const v = valueFor(c); if (v !== undefined) set[k] = v; }
      set[cols[cols.length - 1]![0]] = sql`${cols[cols.length - 1]![1]}`;
      same(db.update(t).set(set as any).where(and(eq(first, key), inArray(first, [key, key]))).returning({ k: first }));
      same(db.delete(t).where(eq(first, key)).returning());
      statements += 5;
    }
    expect(statements).toBe(tables.length * 5);
  });

  test('nested, inline, raw, joined, placeholder, array, aliased, subquery, CTE, enum, view and index chunks', () => {
    const s = schema.sandboxes;
    const h = schema.hosts;
    const mood = pgEnum('pt_test_mood', ['ok', 'sad']);
    const people = pgTable('pt_test_people', { id: text('id').primaryKey(), name: text('name') });
    const named = pgView('pt_test_named').as((qb) => qb.select({ id: people.id }).from(people));
    const s2 = alias(s, 's2');
    const sq = db.select({ id: s.id, n: sql<number>`count(*)`.as('n') }).from(s).groupBy(s.id).as('sq');
    const cte = db.$with('recent').as(db.select({ id: s.id }).from(s).where(eq(s.state, 'running')));
    same(sql`select ${s.id}, ${sql`coalesce(${s.name}, ${'nameless'})`} from ${s} where ${s.orgId} = ${'org'} and ${s.cpu} > ${sql`${2}::int`}`);
    same(sql`select ${'inline me'}, ${sql`${3} + ${4}`.inlineParams()}, ${{ a: 1 }}`.inlineParams());
    same(sql`select ${sql.raw('1')} ${sql.join([sql`${1}`, sql`${'two'}`, sql.identifier('three')], sql`, `)} ${sql.empty()}`);
    same(sql`select ${sql.placeholder('id')} from ${s} where ${s.id} = ${sql.placeholder('id')}`);
    same(sql`select ${['a', 'b', sql`${'c'}`]} in ${[1, 2, 3]}`);
    same(sql`select ${mood}, ${named}, ${s2}, ${s2.id}, ${sql`${s.id}`.as('alias')}`);
    same(db.select({ id: s2.id, hostRegion: h.region, n: sq.n }).from(s2).leftJoin(h, eq(h.id, s2.hostId)).innerJoin(sq, eq(sq.id, s2.id)));
    same(db.with(cte).select().from(cte));
    same(db.select().from(named));
    same(sql`create index on ${s} (${s.orgId}, ${s.state})`, 'indexes');
    same(db.update(s).set({ state: 'running', metadata: sql`${s.metadata} - ${'k'}::text`, startedAt: new Date(0) })
      .where(and(eq(s.id, 'sbx'), sql`${s.deletedAt} IS NULL`, inArray(s.state, ['creating', 'starting']))).returning({ id: s.id, route: sql`(select 1)` }));
  });

  test('one config per statement: building a nested statement copies the config once, not once per fragment', () => {
    const nested = sql`a ${sql`b ${1} ${sql`c ${2} ${['x', 'y']}`}`} ${sql`d ${3}`}`;
    const real = Object.assign;
    let copies = 0;
    Object.assign = ((...args: Parameters<typeof Object.assign>) => { copies++; return real(...args); }) as typeof Object.assign;
    let built: any;
    try { built = dialect.sqlToQuery(nested); } finally { Object.assign = real; }
    expect(built).toEqual({ sql: 'a b $1 c $2 ($3, $4) d $5', params: [1, 2, 'x', 'y', 3], typings: ['none', 'none', 'none', 'none', 'none'] });
    expect(copies).toBe(1);
  });
});

describe('is() answers once per prototype and type', () => {
  test('agrees with 0.45.2 for every kind of chunk, asked twice', () => {
    const s = schema.sandboxes;
    const values: unknown[] = [
      sql`x`, new StringChunk('x'), new Name('n'), new Param(1), sql.placeholder('p'), s, s.id, alias(s, 'a'), sql`y`.as('z'),
      db.select().from(s).as('sq'), [1], { a: 1 }, new Date(0), 'str', 7, null, undefined, db.select().from(s),
    ];
    const types: any[] = [SQL, StringChunk, Name, Param, Placeholder, Table, Column, View, SQL.Aliased, Subquery];
    for (let round = 0; round < 2; round++) {
      for (const v of values) for (const t of types) expect({ v: String(v), t: t.name, is: is(v, t) }).toEqual({ v: String(v), t: t.name, is: referenceIs(v, t) });
    }
  });

  test("a no walks the value's class chain the first time only", () => {
    let reads = 0;
    class Kind { static readonly [entityKind] = 'PtTestKind'; }
    class Counted { static get [entityKind]() { reads++; return 'PtTestCounted'; } }
    expect(is(new Counted(), Kind)).toBe(false);
    expect(is(new Counted(), Kind)).toBe(false);
    expect(is(new Counted(), Kind)).toBe(false);
    expect(reads).toBe(1);
  });

  test('a class that is not a drizzle entity is still refused, every time', () => {
    class Plain {}
    expect(() => isAny(new Map(), Plain)).toThrow(/doesn't look like a Drizzle entity/);
    expect(() => isAny(new Map(), Plain)).toThrow(/doesn't look like a Drizzle entity/);
  });
});

// drizzle-orm 0.45.2, pg-core/dialect.js: PgDialect.prototype.prepareTyping, unpatched, asking the unpatched is().
function referencePrepareTyping(encoder: any): string {
  if (referenceIs(encoder, PgJsonb) || referenceIs(encoder, PgJson)) return 'json';
  if (referenceIs(encoder, PgNumeric)) return 'decimal';
  if (referenceIs(encoder, PgTime)) return 'time';
  if (referenceIs(encoder, PgTimestamp) || referenceIs(encoder, PgTimestampString)) return 'timestamp';
  if (referenceIs(encoder, PgDate) || referenceIs(encoder, PgDateString)) return 'date';
  if (referenceIs(encoder, PgUUID)) return 'uuid';
  return 'none';
}

/** `target` behind a Proxy that counts the reads of its prototype: is() reads it on every call. */
function prototypeReads<T extends object>(target: T): { value: T; reads: () => number } {
  let reads = 0;
  const value = new Proxy(target, { getPrototypeOf: (t) => { reads++; return Reflect.getPrototypeOf(t); } });
  return { value, reads: () => reads };
}

describe('revision 3: a chunk is asked fewer questions, with the same answers', () => {
  test("a Param chunk takes its branch on one read of its prototype, not one is() per earlier kind", () => {
    const { value: chunk, reads } = prototypeReads(new Param('v', schema.sandboxes.name));
    const statement = new SQL([new StringChunk('select '), chunk as any, new StringChunk(' as v')]);
    const before = reads();
    expect(dialect.sqlToQuery(statement)).toEqual({ sql: 'select $1 as v', params: ['v'], typings: ['none'] });
    // Revision 2 asked is() of StringChunk, Name, SQL, Table, Column, View, then Param: 7 reads.
    expect(reads() - before).toBe(1);
  });

  test("prepareTyping answers an encoder from its prototype's answer: one read, not up to 10 is()", () => {
    const { value: encoder, reads } = prototypeReads(schema.sandboxes.name as object);
    expect(dialect.prepareTyping(encoder)).toBe('none');
    const before = reads();
    expect(dialect.prepareTyping(encoder)).toBe('none');
    expect(reads() - before).toBe(1);
  });

  test('prepareTyping answers what 0.45.2 answered for every column of the schema and the plain encoders', () => {
    let columns = 0;
    for (const t of tables) {
      for (const col of Object.values(getTableColumns(t)) as any[]) {
        for (let round = 0; round < 2; round++) expect({ col: col.name, typing: dialect.prepareTyping(col) }).toEqual({ col: col.name, typing: referencePrepareTyping(col) });
        columns++;
      }
    }
    expect(columns).toBeGreaterThan(1000);
    for (const e of [{ mapToDriverValue: (v: unknown) => v }, undefined, null]) {
      expect(dialect.prepareTyping(e)).toBe(referencePrepareTyping(e));
    }
    // An object without a prototype: 0.45.2's is() throws on it, and so does this.
    expect(() => referencePrepareTyping(Object.create(null))).toThrow(TypeError);
    expect(() => dialect.prepareTyping(Object.create(null))).toThrow(TypeError);
  });

  test("a nested SQL that leaves inlineParams as it is gets its parent's config object, not a copy", () => {
    const configs = new Set<unknown>();
    const statement: any = sql`a ${1} ${sql`b ${2} ${sql`c ${3}`}`}`.inlineParams();
    statement.mapInlineParam = function (chunk: unknown, config: unknown) {
      configs.add(config);
      return (SQL.prototype as any).mapInlineParam.call(this, chunk, config);
    };
    expect(dialect.sqlToQuery(statement)).toEqual({ sql: 'a 1 b 2 c 3', params: [] });
    // Revision 2 copied the config for each nested SQL: 3 configs.
    expect(configs.size).toBe(1);
    // A nested SQL that turns inlineParams on still gets its own config.
    const turnsOn: any = sql`a ${1} ${sql`b ${2}`.inlineParams()}`;
    expect(same(turnsOn)).toEqual({ sql: 'a $1 b 2', params: [1], typings: ['none'] });
  });

  test("escapeName quotes every name as 0.45.2's regular expression did", () => {
    for (const name of ['plain', 'sandboxes', 'we"ird', '"', '""', '', 'a b', 'snake_case', 'Ünïcode', 'x"y"z']) {
      expect(dialect.escapeName(name)).toBe(`"${name.replace(/"/g, '""')}"`);
    }
    // A name that is not a string fails as it did (0.45.2 called .replace on it).
    expect(() => dialect.escapeName(7 as any)).toThrow(TypeError);
  });

  test('names with and without a double quote, multi-part and non-string chunks, sql.join with and without a separator', () => {
    same(sql`select ${sql.identifier('plain')}, ${sql.identifier('we"ird')}, ${sql.identifier('"')}, ${sql.identifier('')}`);
    same(new SQL([new StringChunk(['multi', '-', 'part']), new StringChunk([]), new StringChunk(7 as any), new StringChunk(['', 'x'])]));
    same(sql.join([sql`a`, sql`${1}`, sql.identifier('n')]));
    same(sql.join([sql`a`, , sql`${1}`] as any, sql`, `));
    same(sql`${sql.join([], sql`, `)}x`);
  });
});

describe('a transaction makes its relational query builders when .query is first read', () => {
  const d: any = db;
  const tx: any = new (PostgresJsTransaction as any)(d.dialect, d.session, { schema: d._.schema, fullSchema: d._.fullSchema, tableNamesMap: d._.tableNamesMap });

  test('none are made with the transaction', () => {
    expect(typeof Object.getOwnPropertyDescriptor(tx, 'query')?.get).toBe('function');
  });

  test('reading .query gives one builder per schema table, made once', () => {
    expect(Object.keys(tx.query).sort()).toEqual(Object.keys(d._.schema).sort());
    expect(typeof tx.query.sandboxes.findFirst).toBe('function');
    expect(tx.query).toBe(tx.query);
    expect(Object.keys(d.query)).toEqual(Object.keys(tx.query));
  });
});
