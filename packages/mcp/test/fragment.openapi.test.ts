// Anti-drift fragment test.
//
// The MCP tool input schemas hand-encode bounds/enums that MUST stay in lock-step
// with the control-plane OpenAPI (apps/api/openapi.codegen.json). If someone
// widens a server-side bound or adds a language without updating server.ts (or
// vice-versa), agents get told the wrong limits and hit avoidable 400s. This test
// compares the PUBLISHED tool schemas (as an MCP client sees them over tools/list)
// against the codegen spec and fails naming the drifted field.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';

// ── load the published tool schemas via the real MCP protocol ────────────────
const noopFetch = (async () =>
  new Response(JSON.stringify({ rows: [], total: 0, has_more: false }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
) as unknown as typeof fetch;

let published: Record<string, any> = {};
let close: () => Promise<void>;

beforeAll(async () => {
  const { client, close: c } = await connectServer(
    new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: noopFetch }),
    { permissions: ALL_PERMISSIONS },   // publish every tool's schema (default now excludes manage)
  );
  close = c;
  const { tools } = await client.listTools();
  for (const t of tools) published[t.name] = t.inputSchema;
});

afterAll(async () => { await close?.(); });

// ── load + deref the codegen spec ────────────────────────────────────────────
const codegen = JSON.parse(
  readFileSync(join(import.meta.dir, '../../../apps/api/openapi.codegen.json'), 'utf8'),
);

function deref(o: any): any {
  let cur = o;
  while (cur && cur.$ref) {
    const parts = String(cur.$ref).replace(/^#\//, '').split('/');
    cur = parts.reduce((acc: any, p: string) => acc?.[p], codegen);
  }
  return cur;
}

function reqBodyProp(pathKey: string, prop: string): any {
  const op = codegen.paths[pathKey]?.post;
  const schema = deref(op?.requestBody?.content?.['application/json']?.schema);
  return deref(schema?.properties?.[prop]);
}

const pubProp = (tool: string, prop: string): any => published[tool]?.properties?.[prop];

// Collect drifts as human-readable lines so a failure names every offending field.
function driftCheck(checks: Array<{ field: string; got: unknown; want: unknown }>): string[] {
  return checks
    .filter((c) => JSON.stringify(c.got) !== JSON.stringify(c.want))
    .map((c) => `${c.field}: published=${JSON.stringify(c.got)} codegen=${JSON.stringify(c.want)}`);
}

describe('MCP schema ⇄ OpenAPI codegen (no drift)', () => {
  it('run_code.lang enum matches run-code language enum', () => {
    const got = pubProp('run_code', 'lang').enum;
    const want = reqBodyProp('/v1/sandboxes/{id}/run-code', 'lang').enum;
    expect(driftCheck([{ field: 'run_code.lang.enum', got, want }])).toEqual([]);
  });

  it('sandbox_create cpu/ram_mb/disk_gb bounds match CreateRequest bounds', () => {
    const create = (p: string) => reqBodyProp('/v1/sandboxes', p);
    const drifts = driftCheck([
      { field: 'sandbox_create.cpu.minimum', got: pubProp('sandbox_create', 'cpu').minimum, want: create('cpu').minimum },
      { field: 'sandbox_create.cpu.maximum', got: pubProp('sandbox_create', 'cpu').maximum, want: create('cpu').maximum },
      { field: 'sandbox_create.ram_mb.minimum', got: pubProp('sandbox_create', 'ram_mb').minimum, want: create('ram_mb').minimum },
      { field: 'sandbox_create.ram_mb.maximum', got: pubProp('sandbox_create', 'ram_mb').maximum, want: create('ram_mb').maximum },
      { field: 'sandbox_create.disk_gb.minimum', got: pubProp('sandbox_create', 'disk_gb').minimum, want: create('disk_gb').minimum },
      { field: 'sandbox_create.disk_gb.maximum', got: pubProp('sandbox_create', 'disk_gb').maximum, want: create('disk_gb').maximum },
    ]);
    expect(drifts).toEqual([]);
  });

  it('run_command / run_code timeout_ms bounds match exec / run-code timeout_ms bounds', () => {
    const execTo = reqBodyProp('/v1/sandboxes/{id}/exec', 'timeout_ms');
    const runCodeTo = reqBodyProp('/v1/sandboxes/{id}/run-code', 'timeout_ms');
    const drifts = driftCheck([
      { field: 'run_command.timeout_ms.minimum', got: pubProp('run_command', 'timeout_ms').minimum, want: execTo.minimum },
      { field: 'run_command.timeout_ms.maximum', got: pubProp('run_command', 'timeout_ms').maximum, want: execTo.maximum },
      { field: 'run_code.timeout_ms.minimum', got: pubProp('run_code', 'timeout_ms').minimum, want: runCodeTo.minimum },
      { field: 'run_code.timeout_ms.maximum', got: pubProp('run_code', 'timeout_ms').maximum, want: runCodeTo.maximum },
    ]);
    expect(drifts).toEqual([]);
  });

  it('sandbox_create.language enum matches CreateRequest language enum', () => {
    const got = pubProp('sandbox_create', 'language').enum;
    const want = reqBodyProp('/v1/sandboxes', 'language').enum;
    expect(driftCheck([{ field: 'sandbox_create.language.enum', got, want }])).toEqual([]);
  });

  it('browser_create name / idle_timeout_minutes bounds match the browser create body', () => {
    const create = (p: string) => reqBodyProp('/v1/browsers', p);
    const checks = [];
    for (const [prop, keys] of [['name', ['minLength', 'maxLength']], ['idle_timeout_minutes', ['minimum', 'maximum']]] as const) {
      for (const k of keys) checks.push({ field: `browser_create.${prop}.${k}`, got: pubProp('browser_create', prop)?.[k], want: create(prop)?.[k] });
    }
    expect(driftCheck(checks)).toEqual([]);
  });
});
