// THE FIREWALL. A source guard over every path that can destroy a customer
// sandbox.
//
// 2026-08-01: "Clear failed" tombstoned four sandboxes that held complete,
// minutes-old S3 backups. The fix added a RESTORABLE predicate to ONE function.
//
// 2026-08-12, eleven days later: the reconciler destroyed customer sandbox
// sbx_01KZP370WDB8DGYNAQM1B875VR and its completed 4.87 GB backup by enqueueing
// sandbox.delete unconditionally. Nothing had forced the new path to adopt the
// old fix, and nothing FAILED when it didn't.
//
// So the fix cannot be another local predicate. This test enumerates every site
// in apps/api/src that stamps deleted_at, sets state='deleted', or enqueues
// op:'sandbox.delete', and fails when one appears that is not accounted for in
// DESTROY_SITES (apps/api/src/destruction.ts). Writing a destructive path is
// still allowed; writing one SILENTLY is not.
//
// Two mechanisms, one key space:
//   • enqueueHostCommand's `destroys:` field  — enforced by the COMPILER, because
//     an error while you are writing the line beats an error in CI.
//   • a `DESTROY(<key>)` comment              — for raw-SQL writes, which have no
//     call signature to hang a type off.
//
// Comment lines (JS `//` and SQL `--`) are stripped before scanning for
// destructive CODE, per house rules, so prose about deletion cannot masquerade
// as deletion. Markers are read from the raw lines instead — a marker can only
// ever ATTRIBUTE a site, never hide one: an unregistered key still fails.

import { test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DESTROY_SITES } from './destruction';

const SRC_ROOT = import.meta.dir;

// Every way the codebase can put a sandbox beyond reach. Anchored to the two
// incidents: 08-01 was the deleted_at stamp, 08-12 was the sandbox.delete
// enqueue, and state='deleted' alone is equally terminal (hosts.ts's jaildir
// reaper drops any row whose state is 'deleted' from its keep-set).
const DESTRUCTIVE: [string, RegExp][] = [
  ['deleted_at (sql)',   /deleted_at\s*=\s*(?:NOW\(\)|now\(\)|CASE)/],
  ['deletedAt (orm)',    /deletedAt\s*[:=]\s*new Date\(\)/],
  ['state=deleted (sql)', /state\s*=\s*'deleted'/],
  ['state=deleted (orm)', /state:\s*'deleted'/],
  ['sandbox.delete',     /op:\s*'sandbox\.delete'/],
];

// A JSON response body naming a state is a report, not a write. Excluding it is
// what keeps `return c.json({ ...sbx, state: 'deleted' })` in the Daytona compat
// router out of the allowlist as noise that trains people to ignore this guard.
const NOT_A_WRITE = /c\.json\(/;

const MARKERS = [
  /\bDESTROY\(([a-z0-9-]+)\)/,        // comment form: // DESTROY(key)  |  -- DESTROY(key)
  /destroys:\s*'([a-z0-9-]+)'/,       // code form, also checked by the compiler
];

// How far a marker may sit from the line it justifies. Wide enough to head a
// multi-line SQL statement, narrow enough that a NEW destructive line dropped
// below an existing one lands inside the marked site and trips its count.
const MARKER_WINDOW_ABOVE = 30;
const MARKER_WINDOW_BELOW = 8;

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (p.endsWith('.ts') && !p.includes('.test.')) out.push(p);
  }
  return out;
}

type Found = { file: string; line: number; kind: string; text: string; key: string | null };

// `//` and `--` are the house rule; `/*` and its `*` continuations are here
// because this guard's own doc comment quotes op:'sandbox.delete' and would
// otherwise report itself — prose about deletion must never read as deletion.
//
// ONE stripper, used by every check in this file. Two strippers that drift apart
// is the exact shape of the bug this whole PR exists to prevent, and it already
// happened here once: scan() stripped comments and the predicate-uniqueness test
// did not, so a doc comment quoting RESTORABLE read as a second definition.
function stripLine(l: string): string {
  const t = l.trim();
  return t.startsWith('//') || t.startsWith('--') || t.startsWith('*') || t.startsWith('/*') ? '' : l;
}
function stripComments(src: string): string {
  return src.split('\n').map(stripLine).join('\n');
}

function scan(): Found[] {
  const found: Found[] = [];
  for (const path of tsFiles(SRC_ROOT)) {
    const file = relative(SRC_ROOT, path);
    if (file === 'destruction.ts') continue;   // the registry itself writes nothing
    const raw = readFileSync(path, 'utf8').split('\n');
    const code = raw.map(stripLine);
    const markers: { line: number; key: string }[] = [];
    raw.forEach((l, i) => {
      for (const re of MARKERS) { const m = re.exec(l); if (m) { markers.push({ line: i, key: m[1] }); break; } }
    });
    code.forEach((l, i) => {
      if (NOT_A_WRITE.test(l)) return;
      const kind = DESTRUCTIVE.find(([, re]) => re.test(l))?.[0];
      if (!kind) return;
      const near = markers
        .filter((m) => m.line >= i - MARKER_WINDOW_ABOVE && m.line <= i + MARKER_WINDOW_BELOW)
        .sort((a, b) => Math.abs(a.line - i) - Math.abs(b.line - i));
      found.push({ file, line: i + 1, kind, text: l.trim().slice(0, 90), key: near[0]?.key ?? null });
    });
  }
  return found;
}

const HISTORY =
  '\n\n  ── WHY THIS TEST IS STOPPING YOU ─────────────────────────────────────────\n' +
  '  2026-08-01: "Clear failed" tombstoned four sandboxes that held complete,\n' +
  '  minutes-old S3 backups. The fix was a RESTORABLE predicate — added to ONE\n' +
  '  function. 2026-08-12, eleven days later, the reconciler destroyed customer\n' +
  '  sandbox sbx_01KZP370WDB8DGYNAQM1B875VR and its completed 4.87 GB backup by\n' +
  '  enqueueing sandbox.delete unconditionally. The customer lost a live\n' +
  '  workspace and told us 30 hours later. Four paths still do this today.\n' +
  '\n' +
  '  You have written the seventh. Before you add yourself to DESTROY_SITES:\n' +
  '    1. Can this row hold a completed backup? Then filter on RESTORABLE from\n' +
  '       apps/api/src/destruction.ts — do NOT re-derive the predicate.\n' +
  '    2. If you cannot check it, say so: safety: \'UNSAFE\' is a valid entry and\n' +
  '       an honest one. A listed unsafe path gets fixed; an unlisted one does not.\n' +
  '    3. Mark the site: `destroys: \'<key>\'` on an enqueueHostCommand call (the\n' +
  '       compiler already demands it), or a `DESTROY(<key>)` comment for raw SQL.\n' +
  '  ──────────────────────────────────────────────────────────────────────────';

test('every destructive site is registered in DESTROY_SITES', () => {
  const found = scan();
  expect(found.length, 'scanner found nothing — the regexes or the walk are broken').toBeGreaterThan(10);

  const unmarked = found.filter((f) => f.key === null);
  expect(
    unmarked.length,
    `UNREGISTERED DESTRUCTIVE SITE(S):\n` +
      unmarked.map((f) => `    ${f.file}:${f.line}  [${f.kind}]  ${f.text}`).join('\n') +
      HISTORY,
  ).toBe(0);

  const unknown = found.filter((f) => !(f.key! in DESTROY_SITES));
  expect(
    unknown.length,
    `DESTROY key not present in DESTROY_SITES:\n` +
      unknown.map((f) => `    ${f.file}:${f.line}  DESTROY(${f.key})  ${f.text}`).join('\n') +
      HISTORY,
  ).toBe(0);
});

test('DESTROY_SITES matches the source exactly — file and line count', () => {
  const found = scan().filter((f) => f.key && f.key in DESTROY_SITES);
  const actual = new Map<string, Found[]>();
  for (const f of found) actual.set(f.key!, [...(actual.get(f.key!) ?? []), f]);

  for (const [key, entry] of Object.entries(DESTROY_SITES)) {
    const hits = actual.get(key) ?? [];
    // A stale entry is as bad as a missing one: it is a justification for code
    // that no longer exists, and the next reader trusts it.
    expect(hits.length, `DESTROY_SITES['${key}'] declares ${entry.sites} site(s) but the source has ` +
      `${hits.length}:\n` + hits.map((f) => `    ${f.file}:${f.line}  ${f.text}`).join('\n') + HISTORY,
    ).toBe(entry.sites);
    for (const h of hits) {
      expect(h.file, `DESTROY_SITES['${key}'] says ${entry.file}, found at ${h.file}:${h.line}`).toBe(entry.file);
    }
  }
});

test("every 'restorable-checked' site actually consults the shared predicate", () => {
  // The mutant this kills: relabel an UNSAFE path 'restorable-checked' to quiet
  // the guard without touching the query. sweepFailed.ts is the 08-01 fix; if it
  // stops importing RESTORABLE, the claim in its registry entry is a lie.
  for (const [key, entry] of Object.entries(DESTROY_SITES)) {
    if (entry.safety !== 'restorable-checked') continue;
    const src = readFileSync(join(SRC_ROOT, entry.file), 'utf8');
    expect(/from '\.{1,2}\/?.*destruction'/.test(src) || src.includes("from './destruction'"),
      `${entry.file} is registered 'restorable-checked' but does not import from destruction.ts — ` +
      `either it re-derived the predicate (the 08-01 → 08-12 drift) or the label is wrong.` + HISTORY).toBe(true);
    expect(src.includes('RESTORABLE') || src.includes('restorable('),
      `DESTROY_SITES['${key}']: ${entry.file} is registered 'restorable-checked' but never ` +
      `references RESTORABLE.` + HISTORY).toBe(true);
  }
});

test('the RESTORABLE predicate is defined exactly once', () => {
  // The 08-01 fix was a local const. A second copy anywhere is how "the sweep
  // kept it" and "restore would work" drift apart again.
  //
  // COMMENTS ARE STRIPPED, exactly as scan() strips them, and for the same
  // reason: prose about the predicate is not a definition of it. #632's
  // restore-from-backup doc comment quotes the predicate character-for-character
  // ON PURPOSE — that quote is what documents the two halves and pins them to
  // the SQL — and reading it as a second copy would make this guard demand the
  // deletion of an accurate comment. What must stay unique is executable SQL.
  const copies = tsFiles(SRC_ROOT)
    .filter((p) => /backup_s3_key IS NOT NULL AND .*backup_state = 'completed'/
      .test(stripComments(readFileSync(p, 'utf8'))))
    .map((p) => relative(SRC_ROOT, p));
  expect(copies, `the RESTORABLE predicate must live only in destruction.ts, found: ${copies.join(', ')}`)
    .toEqual(['destruction.ts']);
});

test("every 'never-held-data' site actually consults neverHeldData", () => {
  // The same mutant as the 'restorable-checked' check above, for the label #634
  // made true: relabel an UNSAFE path 'never-held-data' without gating the
  // query. The proof lives in reconciler.ts's neverHeldData(), so a file
  // claiming this label must call it.
  for (const [key, entry] of Object.entries(DESTROY_SITES)) {
    if (entry.safety !== 'never-held-data') continue;
    const src = stripComments(readFileSync(join(SRC_ROOT, entry.file), 'utf8'));
    expect(src.includes('neverHeldData('),
      `DESTROY_SITES['${key}']: ${entry.file} is registered 'never-held-data' but never calls ` +
      `neverHeldData() — the label claims a proof the code does not perform.` + HISTORY).toBe(true);
  }
});

test('the unsafe paths are named, and the count only goes down', () => {
  // Honesty check, and a ratchet. This started at TEN when the registry was
  // written. #634 (no destruction without proof) then landed and took it to
  // FOUR: it deleted the stale-backup-failover and restore-exhausted tombstones
  // outright, and gated provisioning-terminal, stuck-start and coldboot on
  // neverHeldData. The bound is lowered to match, because a ratchet left at its
  // old value is not a ratchet — it silently re-permits six paths that no longer
  // exist. Measured by this scan, not estimated; it must never RISE.
  const unsafe = Object.entries(DESTROY_SITES).filter(([, e]) => e.safety === 'UNSAFE');
  expect(unsafe.length,
    `unsafe destructive paths: ${unsafe.map(([k]) => k).join(', ')}\n` +
    `  This ratchet went UP. A new path that cannot prove the row is unrecoverable\n` +
    `  is the 2026-08-12 incident happening again — fix an existing one first.` + HISTORY,
  ).toBeLessThanOrEqual(4);
  for (const [key, e] of unsafe) {
    expect(e.why.includes('Tracked on'), `DESTROY_SITES['${key}'] is UNSAFE but names no owning branch`).toBe(true);
  }
});
