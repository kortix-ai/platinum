// A fractional overcommit.cpu_alloc_ratio must not take down sandbox creation.
//
// The registry accepts any number in [1, 16] (config.ts), and its description
// invites tuning ("1.0 = strict 1:1"). But every SQL use multiplies the INTEGER
// column cpu_total by the bound value, so Postgres infers the parameter as an
// integer unless it is cast. Measured on the bench lane against prod code
// (2026-10-14): `PUT /internal/admin/config/overcommit.cpu_alloc_ratio {"value":1.5}`
// answered 200, and the very next POST /v1/sandboxes answered
//
//   500 {"error":"invalid input syntax for type integer: \"1.5\"","code":"internal"}
//
// — for every create, placement explain, template prewarm and the /v1/regions
// picker, fleet-wide, until someone set the ratio back. The RAM twin
// (ram_alloc_ratio) has carried ::float8 at every site from the start, which is
// why the documented live RAM lever works and the CPU one is a trap.
//
// This guard reads the source rather than standing up Postgres: the failure is a
// property of how the query TEXT binds the value, and a new query that forgets
// the cast is exactly the regression to catch.

import { describe, test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { cpuAllocRatioSql } from './scheduler';

const SRC = import.meta.dir;

// `cpu_total * ${…}` in raw SQL, or `${hosts.cpuTotal} * ${…}` in drizzle sql``.
const SITE = /cpu_?[Tt]otal\}?\s*\*\s*(\$\{[^}]+\})(::float8)?/g;

// cpuAllocRatioSql() (scheduler.ts, overcommit.cpu_alloc_ratio_by_pool) binds
// every ratio it renders as ::float8 itself; the last test below checks the
// default render, scheduler.poolCpuRatio.int.test.ts runs a fractional per-pool
// CASE (0.4) against real Postgres.
// The set-wise batch (statementFor) carries that same fragment as `s0.cpuRatio`.
const SELF_CAST = /^\$\{(?:cpuAllocRatioSql\(|s0\.cpuRatio\})/;

function sites() {
  const out: { file: string; line: number; expr: string; cast: boolean }[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.ts') || e.name.includes('.test.')) continue;
      const lines = readFileSync(p, 'utf8').split('\n');
      lines.forEach((l, i) => {
        for (const m of l.matchAll(SITE)) {
          out.push({ file: p.slice(SRC.length + 1), line: i + 1, expr: m[1], cast: !!m[2] || SELF_CAST.test(m[1]) });
        }
      });
    }
  };
  walk(SRC);
  return out;
}

describe('cpu_alloc_ratio is bound as float8 everywhere it multiplies cpu_total', () => {
  const found = sites();

  test('the guard is not vacuous: the known call sites are all seen', () => {
    // scheduler.ts (5), templatePrewarm.ts (1), server.ts /v1/regions (1) as of 2026-10-14.
    expect(found.length).toBeGreaterThanOrEqual(7);
    const files = new Set(found.map((s) => s.file));
    expect(files.has('scheduler.ts')).toBe(true);
    expect(files.has('templatePrewarm.ts')).toBe(true);
    expect(files.has('server.ts')).toBe(true);
  });

  test('every interpolated multiplier of cpu_total carries ::float8', () => {
    const uncast = found.filter((s) => !s.cast).map((s) => `${s.file}:${s.line} ${s.expr}`);
    expect(uncast).toEqual([]);
  });

  test('cpuAllocRatioSql() binds its ratio as float8', () => {
    expect(new PgDialect().sqlToQuery(cpuAllocRatioSql()).sql).toBe('$1::float8');
  });
});
