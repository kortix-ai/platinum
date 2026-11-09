// THE EGRESS RATCHET. Every byte a query returns crosses PlanetScale's public
// egress meter ($0.06/GB): the control plane is in Paris, the database in AWS
// Frankfurt. October 2026 billed 7.03 TB of it ($425.64), most of it reads
// that fetched whole rows to use a column or two:
//   - templates: a full row carries build_logs (~10 KB, up to 18 KB). The vol
//     GC's root-seed reaper read one full template per seed, ~850 a minute,
//     ~340 KB/s on its own (2026-11-05).
//   - hosts.metadata: ~110 KB of JSON per prod host (templatePresence), read
//     whole twice per heartbeat, ~165 KB/s.
//   - sandboxes: a full row carries env_vars (avg ~24 KB TOASTed, max 151 KB).
//
// Writing one of these reads is still allowed. Writing one SILENTLY is not:
// each file's count of them is frozen below, and the count may only go down.
//   - A new one fails here: select the columns the code uses instead, or, if
//     the whole row is genuinely needed and the path is cold (an admin route,
//     a one-off migration), raise that file's budget in the same PR and say why.
//   - Removing one also fails until the budget is lowered, so a win stays won.
import { test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_ROOT = import.meta.dir;

const PATTERNS = {
  templatesFullRow: /\.select\(\)\s*\.from\(\s*(?:templates|tpl|schema\.templates)\s*\)/g,
  sandboxesFullRow: /\.select\(\)\s*\.from\(\s*(?:sandboxes|schema\.sandboxes)\s*\)/g,
  hostsMetadataWhole: /\b\w+:\s*hosts\.metadata\s*[,}]|\$\{hosts\.metadata\}\s+AS\s+\w+/g,
} as const;
type Kind = keyof typeof PATTERNS;

// Frozen 2026-11-05. Lower a number when you remove a read; never raise one
// without a reason in the PR.
const BUDGET: Record<Kind, Record<string, number>> = {
  templatesFullRow: {
    'api/admin.ts': 2,
    'api/hosts.ts': 1,
    'api/sandboxes.ts': 6,
    'api/templates.ts': 14,
    'reconciler.ts': 6,
    'seedBaker.ts': 4,
  },
  sandboxesFullRow: {
    'api/cluster.ts': 1,
    'api/hosts.ts': 1,
    'api/sandboxAgent.ts': 1,
    'api/sandboxes.ts': 13,
    'api/volumes.ts': 3,
    'migration.ts': 3,
    'server.ts': 1,
    'vol/nodeReplicas.ts': 1,
    'vol/nodeShareMove.ts': 1,
    'vol/optionalMounts.ts': 1,
  },
  hostsMetadataWhole: {
    'api/cluster.ts': 1,
    'api/sandboxes.ts': 2,
    'liveResize.ts': 1,
    'templatePrewarm.ts': 2,
    'vol/nodeShareMove.ts': 1,
  },
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') sources(p, out); continue; }
    if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * Code only: a line that starts as a comment (`//`, `/*`, or a doc block's `*`)
 * goes, so prose about a read is not a read. Line-based on purpose: a regex
 * for block comments would also eat from a string like '/hosts/*' onward.
 */
function code(text: string): string {
  return text
    .split('\n')
    .map((l) => (/^\s*(?:\/\/|\/\*|\*)/.test(l) ? '' : l))
    .join('\n');
}

function counts(): Record<Kind, Record<string, number>> {
  const out = { templatesFullRow: {}, sandboxesFullRow: {}, hostsMetadataWhole: {} } as Record<Kind, Record<string, number>>;
  for (const file of sources(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file);
    const text = code(readFileSync(file, 'utf8'));
    for (const kind of Object.keys(PATTERNS) as Kind[]) {
      const n = text.match(PATTERNS[kind])?.length ?? 0;
      if (n) out[kind][rel] = n;
    }
  }
  return out;
}

test('no file reads more heavy whole rows than its frozen budget, and every budget is tight', () => {
  const now = counts();
  const problems: string[] = [];
  for (const kind of Object.keys(PATTERNS) as Kind[]) {
    const files = new Set([...Object.keys(now[kind]), ...Object.keys(BUDGET[kind])]);
    for (const f of files) {
      const have = now[kind][f] ?? 0;
      const budget = BUDGET[kind][f] ?? 0;
      if (have > budget) problems.push(`${kind}: ${f} has ${have}, budget ${budget}. Select only the columns used, or raise the budget with a reason.`);
      if (have < budget) problems.push(`${kind}: ${f} has ${have}, budget ${budget}. Lower the budget to ${have} so the saving stays.`);
    }
  }
  expect(problems).toEqual([]);
});

test('the root-seed reaper, the dense-recipe gate and the host heartbeat never read a whole template or host metadata', () => {
  const rootVolume = code(readFileSync(join(SRC_ROOT, 'vol/rootVolume.ts'), 'utf8'));
  const reaper = rootVolume.slice(rootVolume.indexOf('export async function reapRootSeeds'));
  const reaperBody = reaper.slice(0, reaper.indexOf('\n}\n'));
  expect(reaperBody).not.toMatch(PATTERNS.templatesFullRow);
  expect(reaperBody).toContain('SEED_TEMPLATE_COLUMNS');

  const dense = code(readFileSync(join(SRC_ROOT, 'vol/denseRecipes.ts'), 'utf8'));
  expect(dense).not.toMatch(/h\.metadata\s+FROM\s+hosts/);
  expect(dense).toContain("h.metadata->'volRecipeSpansV'");

  const hosts = code(readFileSync(join(SRC_ROOT, 'api/hosts.ts'), 'utf8'));
  const beat = hosts.slice(hosts.indexOf("/:id/heartbeat'"));
  const beatBody = beat.slice(0, beat.indexOf("\n  .post('"));
  expect(beatBody.length).toBeGreaterThan(1000);
  expect(beatBody).not.toMatch(/\b\w+:\s*hosts\.metadata\s*[,}]/);
});

// loadSbx(c) reads the FULL sandbox row, env_vars included: ~175 KB for a
// Kortix sandbox (prod 2026-11-05), billed PlanetScale egress on every call.
// A handler that only needs state or host fields uses loadSbxLite(c) or the
// narrow by-id reads. Frozen like the budgets above: lower it when you remove
// one, never raise it without a reason in the PR.
// DELETE's handler admission now projects only its response/billing fields;
// it no longer fetches the full sandbox (and its env_vars) through loadSbx.
const LOADSBX_FULL_BUDGET = 18;
test('api/sandboxes.ts loads the full row (env_vars included) no more often than its frozen budget', () => {
  const n = (code(readFileSync(join(SRC_ROOT, 'api/sandboxes.ts'), 'utf8')).match(/await loadSbx\(c\)/g) ?? []).length;
  expect(n).toBe(LOADSBX_FULL_BUDGET);
});
