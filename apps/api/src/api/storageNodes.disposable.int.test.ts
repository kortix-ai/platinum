// A STORAGE NODE IS DISPOSABLE, AND THIS FILE IS WHAT KEEPS IT THAT WAY.
//
// ADR-002: a storage node is a read accelerator. Object storage is
// authoritative for every byte it serves, so losing a node — or every node at
// once — is a latency event and never a data-loss one. Zero data loss on node
// loss is a property of the DESIGN, not of the operations around it, and a
// design property that nothing checks is a design property that erodes.
//
// It erodes one reasonable-looking commit at a time: a `pending_bytes` counter
// so the panel can show a progress bar, a `last_flushed_at` so a drain can
// report completion, a delete route that refuses while used_bytes > 0 "just to
// be safe". Each is defensible alone. Together they make node loss a data
// question, and by then the answer is somebody's afternoon with a backup.
//
// So the invariant is asserted three ways, each of which fails on a different
// mistake:
//
//   1. the CODE carries no write-path vocabulary — no un-shipped bytes, no ship
//      ledger, no watermark, no acknowledgement, no durability claim;
//   2. the SCHEMA records node identity and node capacity and nothing about
//      content, and nothing in the database depends on a storage node existing;
//   3. the ROUTES never refuse to retire a node because of what it holds.
//
// Two blue-team corrections are pinned here as well, because they are also
// "never do this again" facts rather than behaviours: port 18048 belongs to
// vsock-RPC, and the word `cell` belongs to the Workers runtime.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { afterAll, beforeAll } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';

const API_SRC = join(import.meta.dir, '..');
const REPO_API = join(API_SRC, '..');

/** Every file the storage-node subsystem owns. */
const SUBSYSTEM_FILES = [
  'api/storageNodes.ts',
  'storageConfinement.ts',
  'storageNodeState.ts',
  'storageNodeTopology.ts',
  'storageNodePlacement.ts',
  'storageNodeStaleWatch.ts',
].map((f) => ({ name: f, text: readFileSync(join(API_SRC, f), 'utf8') }));

const MIGRATION = {
  name: 'drizzle/migrations/0103_storage_nodes.sql',
  text: readFileSync(join(REPO_API, 'drizzle/migrations/0103_storage_nodes.sql'), 'utf8'),
};

/** The storage-node half of schema.ts, so the scan is not about other tables. */
const SCHEMA_SLICE = (() => {
  const text = readFileSync(join(API_SRC, 'db/schema.ts'), 'utf8');
  const start = text.indexOf('export const storageNodes = pgTable');
  const end = text.indexOf("export const hosts = pgTable", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return { name: 'db/schema.ts (storage tables)', text: text.slice(start, end) };
})();

/**
 * Strip comments so the scans below are about CODE, not prose.
 *
 * This file's own subject matter is the vocabulary it forbids — the modules it
 * scans have to be able to say "no watermark here, and here is why" in a
 * comment without tripping their own ratchet. Scanning prose would make the
 * only way to pass be to stop explaining, which is the opposite of the point.
 */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')       // /* … */ and /** … */
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n')
    .replace(/^\s*--.*$/gm, ' ');            // SQL line comments
}

describe('zero data loss by construction: the code says nothing about writes', () => {
  // Each entry is an identifier shape that would only exist if the control
  // plane had started tracking un-shipped state. The message says what the
  // presence of one would MEAN, so a future reader who hits this knows the fix
  // is an architecture conversation and not a rename.
  const FORBIDDEN: Array<[RegExp, string]> = [
    [/un_?shipped/i, 'un-shipped bytes — implies the node holds writes the authority has not seen'],
    [/ship_?ledger/i, 'a ship ledger — implies the CP tracks work a node owes'],
    [/water_?mark/i, 'a write watermark — implies an ordering the CP must preserve across node loss'],
    [/durabilit|\bdurable\b/i, 'a durability claim — a read accelerator makes none'],
    [/acknowledg|\back_bytes|ackedbytes/i, 'write acknowledgement — nothing writes through a storage node'],
    [/dirty_?bytes|pending_?bytes|unflushed/i, 'un-flushed state — a drain would then have to wait for it'],
    [/\bwal\b|write_?ahead/i, 'a write-ahead log — authoritative state by another name'],
  ];

  for (const file of [...SUBSYSTEM_FILES, SCHEMA_SLICE, MIGRATION]) {
    test(`${file.name} carries no write-path vocabulary`, () => {
      const code = codeOnly(file.text);
      for (const [pattern, why] of FORBIDDEN) {
        const hit = code.match(pattern);
        expect(hit === null ? 'clean' : `${file.name}: ${hit[0]} — ${why}`).toBe('clean');
      }
    });
  }
});

describe('the control plane never dials a node', () => {
  // Every fact about a node arrives on its heartbeat, and every instruction
  // leaves in that heartbeat's response. A CP that polls its fleet has to be
  // routable to it, has to time out, and turns one unreachable box into a slow
  // control plane for everybody.
  const OUTBOUND = /\bfetch\s*\(|\baxios\b|\bundici\b|https?\.request\s*\(|Bun\.connect\s*\(/;
  for (const file of SUBSYSTEM_FILES) {
    test(`${file.name} makes no outbound call`, () => {
      const hit = codeOnly(file.text).match(OUTBOUND);
      expect(hit === null ? 'clean' : `${file.name}: ${hit[0]}`).toBe('clean');
    });
  }
});

describe('reserved names', () => {
  // 18048 is the vsock-RPC surface (hostHealth.ts / the in-VM agent), firewalled
  // on every compute host to the control plane's own address. A storage node
  // answering on it would collide with rules the fleet already has.
  test('nothing in the subsystem hardcodes port 18048', () => {
    // codeOnly, for the same reason as the vocabulary scans: a module has to be
    // able to write down WHY 18048 is off limits without failing the check that
    // it is.
    for (const file of [...SUBSYSTEM_FILES, SCHEMA_SLICE, MIGRATION]) {
      expect(`${file.name}:${/18048/.test(codeOnly(file.text))}`).toBe(`${file.name}:false`);
    }
  });

  // `cell` already names the Workers runtime (cell_s3_gateway.go, infra/celld).
  // A second meaning in the same repository is a search that returns the wrong
  // half of the codebase forever.
  test('nothing in the subsystem uses the word cell', () => {
    for (const file of [...SUBSYSTEM_FILES, SCHEMA_SLICE, MIGRATION]) {
      const hit = codeOnly(file.text).match(/\bcell(s|d|_[a-z]+)?\b/i);
      expect(hit === null ? 'clean' : `${file.name}: ${hit[0]}`).toBe('clean');
    }
  });

  test('the configured listen port is unprivileged and is not the vsock-RPC port', () => {
    // Read the registry entry rather than the running config so this holds for
    // the shipped default, which is what a new fleet gets.
    const config = readFileSync(join(API_SRC, 'config.ts'), 'utf8');
    const entry = config.match(/'storage\.node_listen_port':\s*\{[^}]*\}/);
    expect(entry).not.toBeNull();
    const dflt = Number(entry![0].match(/default:\s*([0-9_]+)/)![1]!.replace(/_/g, ''));
    expect(dflt).not.toBe(18048);
    expect(dflt).toBeGreaterThanOrEqual(1024);
    expect(dflt).toBeLessThanOrEqual(65535);
    // And the floor is declared, so no operator can configure their way under it.
    expect(entry![0]).toContain('min: 1024');
  });
});

describe('the routes never hold a node hostage to what it holds', () => {
  const routes = SUBSYSTEM_FILES.find((f) => f.name === 'api/storageNodes.ts')!.text;

  test('no route refuses an action because used_bytes is non-zero', () => {
    // A guard like `if (row.usedBytes > 0) return c.json(...)` is the exact
    // shape this forbids: it would make retiring a burned-down box impossible
    // and would be the first place the CP treated a node as an authority.
    const code = codeOnly(routes);
    expect(code).not.toMatch(/usedBytes\s*[>!=]=?\s*0\s*\)/);
    expect(code).not.toMatch(/used_bytes\s*[>!=]=?\s*0\s*\)/);
  });

  test('drain records what is dropped, not what is pending', () => {
    expect(routes).toContain('dropped_bytes');
    expect(codeOnly(routes)).not.toContain('pending_bytes');
  });
});

// ── Against the live catalogue ───────────────────────────────────────────

let pg: ReturnType<typeof postgres> | null = null;
beforeAll(() => { if (DB_READY) pg = intPg(2); });
afterAll(async () => { if (pg) await pg.end(); });

describe('zero data loss by construction: the schema records no content', () => {
  dbTest('nothing in the database depends on a storage node existing', async () => {
    // The strongest statement the control plane can make about node loss: no
    // row anywhere points at a storage_nodes row, so deleting one cannot orphan
    // or destroy anything. If a future table ever needs such a reference, this
    // test failing is the conversation that has to happen first.
    const refs = await pg!`
      SELECT c.conname, c.conrelid::regclass::text AS from_table
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND c.confrelid = 'storage_nodes'::regclass`;
    expect(refs.map((r: any) => `${r.from_table}.${r.conname}`)).toEqual([]);
  });

  dbTest('storage_nodes holds identity and capacity, and nothing about content', async () => {
    // An exact column list, deliberately. A ratchet that only forbade a list of
    // bad names would pass for the name nobody thought of; this one fails for
    // EVERY new column until somebody states what it is.
    const rows = await pg!`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'storage_nodes' ORDER BY column_name`;
    //
    // `cache_generation` is the one addition this ratchet has been asked to
    // accept, and it is the opposite of a content claim: it is a VALIDITY
    // EPOCH, issued to the node on every heartbeat, whose only effect is to
    // make the node throw its whole cache away when it changes. Losing it, or
    // resetting it to 1, costs a refill from the provider and nothing else —
    // which is the same thing ADR-002 says about losing the node. It records
    // nothing about what the node holds, and cannot be read to find out.
    expect(rows.map((r: any) => r.column_name)).toEqual([
      'agent_version', 'cache_generation', 'capacity_bytes', 'created_at', 'endpoint',
      'failure_domain', 'id', 'label', 'last_heartbeat', 'metadata', 'region', 'reserved_bytes',
      'service_kind', 'service_version', 'state', 'updated_at', 'used_bytes', 'weight', 'zone',
    ]);
  });

  dbTest('a storage node carries no foreign key of its own either', async () => {
    // Symmetric to the check above: the node row does not reference anything, so
    // there is no object graph in which it is a participant rather than a leaf.
    const out = await pg!`
      SELECT conname FROM pg_constraint
       WHERE contype = 'f' AND conrelid = 'storage_nodes'::regclass`;
    expect(out.map((r: any) => r.conname)).toEqual([]);
  });
});
