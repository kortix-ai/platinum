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
//
// The last kind is the route's tombstone reached in-process: sbxCall, internalRequest,
// a Hono loopback into sandboxesRoute, any helper that sends DELETE /:id to the sandbox
// route. 'user-delete-sandbox' justifies that route for a request the OWNER sent; an
// automated caller reaching it in-process must say for itself why it may (the browsers
// stale-start sweep did not, 2026-12-03). DELETE of a template's /:id is not a sandbox.
const DESTRUCTIVE: [string, RegExp, RegExp?][] = [
  ['deleted_at (sql)',   /deleted_at\s*=\s*(?:NOW\(\)|now\(\)|CASE)/],
  ['deletedAt (orm)',    /deletedAt\s*[:=]\s*new Date\(\)/],
  ['state=deleted (sql)', /state\s*=\s*'deleted'/],
  ['state=deleted (orm)', /state:\s*'deleted'/],
  ['sandbox.delete',     /op:\s*'sandbox\.delete'/],
  ['sandbox route DELETE (in-process)', /'DELETE',\s*(?:`\/\$\{[^}`]+\}`|'\/'\s*\+\s*[\w.]+)\s*[,)]/, /templates(?:Route|Call)\b/],
];

// A whole browser deleted in-process (browsers/service.ts deleteBrowser: its sandbox through
// DELETE /v1/sandboxes/:id, then the row). Its route, DELETE /v1/browsers/:id, passes the request's
// own auth (c.get('auth')): the owner asking. Any other caller (a sweep, a reaper) acts with nobody
// asking at that moment, so it is a site like any other.
DESTRUCTIVE.push(['browser delete (in-process)', /(?<!function )\bdeleteBrowser\((?!c\.get\('auth'\))/]);
// A browser's sandbox deleted by its service acting for nobody (a reaper, a sweep): the same in-process
// DELETE /v1/sandboxes/:id, reached through the service's own helpers with a system caller (ownerOf).
// The warm pool's keeper (browsers/warmPool.ts) deletes a pooled browser's sandbox as its org (poolAuth): nobody asked either.
DESTRUCTIVE.push(['browser sandbox delete as the system', /\b(?:failAndClean|deleteSandboxes)\((?:ownerOf|poolAuth)\(/]);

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

type Found = { file: string; line: number; kind: string; text: string; key: string | null; proof: string };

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
      const kind = DESTRUCTIVE.find(([, re, not]) => re.test(l) && !not?.test(l))?.[0];
      if (!kind) return;
      const near = markers
        .filter((m) => m.line >= i - MARKER_WINDOW_ABOVE && m.line <= i + MARKER_WINDOW_BELOW)
        .sort((a, b) => Math.abs(a.line - i) - Math.abs(b.line - i));
      // The CODE around this destructive line — the same window a marker may sit
      // in, comment-stripped. A safety label is a claim about the STATEMENT, so
      // it is checked against the statement's own neighbourhood, never the file.
      const proof = code.slice(Math.max(0, i - MARKER_WINDOW_ABOVE), i + MARKER_WINDOW_BELOW + 1).join('\n');
      found.push({ file, line: i + 1, kind, text: l.trim().slice(0, 90), key: near[0]?.key ?? null, proof });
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

test('an in-process DELETE of a sandbox by id is a destructive site; a template or a sub-resource is not', () => {
  // Mutant: drop the rule, and the browsers stale-start sweep's sandbox delete (2026-12-03)
  // hides behind the route's 'user-requested' entry again.
  const kind = (l: string) => DESTRUCTIVE.find(([, re, not]) => re.test(l) && !not?.test(l))?.[0] ?? null;
  for (const l of [
    "const res = await sbxCall(auth, 'DELETE', `/${sid}`);",
    "await loopback(sandboxesRoute, auth, 'DELETE', `/${sbxId}`);",
    "unwrap<any>(await internalRequest(auth, 'DELETE', '/' + full));",
    "const r = await sbx(orgId, 'DELETE', `/${id}`);",
    "await call('DELETE', `/${id}`).catch(() => {});",
  ]) expect(kind(l), l).toBe('sandbox route DELETE (in-process)');
  for (const l of [
    "await loopback(templatesRoute, auth, 'DELETE', `/${tplId}`);",
    "const r = await templatesCall(await authFor(orgId), 'DELETE', `/${t.id}`);",
    "const del = await sbxCall(auth, 'DELETE', `/${sid}/expose/${BROWSER_PORT}`);",
    "const res = await internalRequest(auth, 'DELETE', `/${full}/files`, undefined, { path });",
    "if (!finished || rec?.timed_out) await call('DELETE', p).catch(() => {});",
  ]) expect(kind(l), l).toBeNull();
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

// A safe label is a claim that THIS statement performs a proof. Checking it
// file-wide is not a check: reconciler.ts holds 8 registered sites, three of
// which legitimately call neverHeldData(), so a file-scoped test passes for the
// other five no matter what they do. Measured 2026-08-13 on the merged #628:
// flipping 'reconciler-drifted-tombstone' from UNSAFE to 'never-held-data' —
// editing one string, touching no SQL — left all six tests GREEN, and the
// ratchet accepted it because the UNSAFE count only fell. That is a false
// justification the next reader would trust, which is the whole failure mode
// this file exists to prevent. So the proof must appear in the destructive
// statement's own window, and PROOFS is the one place a label maps to it.
const PROOFS: Partial<Record<string, { token: string | string[]; what: string }>> = {
  'restorable-checked': { token: 'RESTORABLE', what: 'filter on RESTORABLE' },
  'never-held-data': { token: 'neverHeldData(', what: 'call neverHeldData()' },
  // The stale-start sweep's delete reads ready_at IS NULL itself; the stranded-start reaper's go through
  // failNeverReady()/failedNeverReady(), which require it.
  // A pooled browser (browsers/warmPool.ts) is handed out only by the claim that clears its pool_key: the
  // retire's UPDATE requires the key still set. A pooled sandbox (sandboxPool.ts) likewise only by the claim that
  // clears metadata.pool: retirePooled() marks it retiring only while the mark is still set, and the claim skips it.
  'never-handed-out': { token: ['ready_at IS NULL', 'NeverReady(', 'isNotNull(browsers.poolKey)', 'retirePooled('], what: 'read the browser\'s ready_at IS NULL, or fail the browser through failNeverReady() or pick it through failedNeverReady() (both require ready_at IS NULL), or require a pooled browser\'s pool_key still set (isNotNull(browsers.poolKey)), or a pooled sandbox still pooled (retirePooled())' },
};

test('a safe label is backed by the proof at that site, not merely in that file', () => {
  // Kills the relabel-without-a-code-change mutant, per site.
  const byKey = new Map<string, Found[]>();
  for (const f of scan()) if (f.key && f.key in DESTROY_SITES) byKey.set(f.key, [...(byKey.get(f.key) ?? []), f]);

  for (const [key, entry] of Object.entries(DESTROY_SITES)) {
    const proof = PROOFS[entry.safety];
    if (!proof) continue;
    for (const site of byKey.get(key) ?? []) {
      expect([proof.token].flat().some((t) => site.proof.includes(t)),
        `DESTROY_SITES['${key}'] is labelled '${entry.safety}', but ${site.file}:${site.line} does not ` +
        `${proof.what} anywhere in its statement:\n    ${site.text}\n` +
        `  Either gate the statement or label it 'UNSAFE' — an honest UNSAFE gets fixed, ` +
        `a false safe label does not.` + HISTORY).toBe(true);
    }
  }
});

test("'restorable-checked' reaches the shared predicate instead of re-deriving it", () => {
  // Provenance, which is file-scoped by nature: the 08-01 → 08-12 drift was a
  // LOCAL copy of the predicate, so importing it is what the label promises.
  for (const [key, entry] of Object.entries(DESTROY_SITES)) {
    if (entry.safety !== 'restorable-checked') continue;
    const src = readFileSync(join(SRC_ROOT, entry.file), 'utf8');
    expect(/from '\.{1,2}\/?.*destruction'/.test(src) || src.includes("from './destruction'"),
      `DESTROY_SITES['${key}']: ${entry.file} is registered 'restorable-checked' but does not import from ` +
      `destruction.ts — either it re-derived the predicate (the 08-01 → 08-12 drift) or the label is wrong.` +
      HISTORY).toBe(true);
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
  //
  // Its backup half is backup_s3_key alone. backup_state is the LATEST attempt's
  // status, so a copy that gates restorability on backup_state = 'completed'
  // calls a box with a good older backup unrestorable while a newer attempt is
  // pending or has failed. No executable code may read it that way.
  const copies = tsFiles(SRC_ROOT)
    .filter((p) => /backup_s3_key IS NOT NULL AND .*backup_state = 'completed'|backup_state\s*=\s*'completed'\s*(AND|\n)|backupState\s*===\s*'completed'/
      .test(stripComments(readFileSync(p, 'utf8'))))
    .map((p) => relative(SRC_ROOT, p));
  expect(copies, `restorability must not be gated on the latest backup attempt, found: ${copies.join(', ')}`)
    .toEqual([]);
  const def = stripComments(readFileSync(join(SRC_ROOT, 'destruction.ts'), 'utf8'));
  expect(def).toContain('backup_s3_key IS NOT NULL');
});

test('neverHeldData reads columns the destroying query actually selected', () => {
  // The silent way a real 'never-held-data' gate becomes a lie. neverHeldData
  // tests `row.backup_s3_key == null`, and an absent column is undefined, which
  // == null — so a query that forgets to SELECT backup_s3_key reports "this row
  // never held anything" for every row, including the one holding the 4.87 GB
  // backup. The gate would read as applied and delete exactly what it guards.
  const cols = ['started_at', 'backup_s3_key', 'archive_s3_key', 'snap_refs_rootfs_key'];
  for (const site of scan().filter((f) => f.key && DESTROY_SITES[f.key as keyof typeof DESTROY_SITES]?.safety === 'never-held-data')) {
    // Read the SITE's own file, not a fixed one: the label is not reserved to
    // reconciler.ts, and a check that looks in the wrong file is not a check.
    const src = stripComments(readFileSync(join(SRC_ROOT, site.file), 'utf8'));
    // The row is built by the SELECT/RETURNING above the statement; widen to the
    // enclosing function rather than the marker window, which a long query outruns.
    const upto = src.split('\n').slice(0, site.line).join('\n');
    const fnStart = Math.max(upto.lastIndexOf('\nasync function '), upto.lastIndexOf('\nexport async function '));
    let body = upto.slice(fnStart < 0 ? 0 : fnStart);
    // Stuck-transition selection is factored into a production helper so the
    // DB replay can invoke the exact query without sweeping unrelated rows.
    // Follow that helper here: the delete still consumes its selected row.
    if (body.includes('selectStuckTransitionRows()')) {
      const sel = src.indexOf('export async function selectStuckTransitionRows');
      body += src.slice(sel, src.indexOf('\n}', sel));
    }
    for (const col of cols) {
      expect(body.includes(col),
        `${site.file}:${site.line} is gated on neverHeldData(), but its query never selects ${col}. ` +
        `An unselected column is undefined, undefined == null, so the gate would call EVERY row ` +
        `"never held data" and destroy the rows it exists to protect.` + HISTORY).toBe(true);
    }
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
