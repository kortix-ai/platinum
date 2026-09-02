// The control plane and the host must agree about what is worth waking someone.
//
// FOUR TIMES NOW, the same shape: the CP classifies a failure as benign and
// files it 'warn', while the host raises a production Error for the identical
// failure — because the judgement lives in `apps/api/src/buildRetry.ts` and the
// page is raised in `hosts/host-agent/cmd/host-agent/main.go`, and nothing made
// the two agree. The noisier side always wins.
//
//   2026-08-11  a tenant's unpublished base-image tag       11 pages / 70 min
//               → isTenantBuildFault        ↔ isTenantBuildInputFault
//   2026-08-12  sandbox.delete deferred behind a live cmd    3 pages / 12 h
//               → isDeferredDeleteFailure   ↔ isDeferredNotFailed
//   2026-08-22  a backup whose box the customer had stopped  paged on-call
//               → isBenignCommandFailure    ↔ isSubjectGoneFailure
//   2026-09-02  a resume refused on a taken guest address    2 warns + 1 Error
//               → isGuestIpConflict         ↔ isGuestIPConflictRefusal
//
// Each was found in production, by a human reading an alert that should never
// have fired. Each was fixed by hand-copying a predicate across the boundary.
// Nothing stops the fifth: a new benign classifier on the CP is a one-line
// addition to the `benign` expression in api/hosts.ts, it looks complete and
// correct where it is written, and the page it fails to suppress is raised in
// another language in another repository directory.
//
// So the fifth one fails HERE instead, before it reaches an on-call phone.
//
// WHAT THIS DOES NOT CLAIM. It does not prove the two predicates match on every
// input — they are different languages reading different inputs (the host holds
// the build output; the CP holds the command row), and that is deliberate: the
// mirrors are kept NARROW so drift can only make us page MORE, never less. What
// it proves is that a mirror EXISTS and is WIRED, which is the step that was
// missed all four times.
//
// Pure source analysis: no DB, no host, runs in CI on every push.

import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const HOST_AGENT = join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent');
const CP_RETRY = readFileSync(join(import.meta.dir, 'buildRetry.ts'), 'utf8');
const CP_HOSTS = readFileSync(join(import.meta.dir, 'api/hosts.ts'), 'utf8');
const GO_MAIN = readFileSync(join(HOST_AGENT, 'main.go'), 'utf8');

/**
 * The whole host-agent package, not just buildfault.go: a mirror belongs beside
 * the code whose failures it classifies, and they are spread accordingly —
 * isSelfHealingCaptureRefusal lives in template_patch.go next to the integrity
 * gate that produces the refusal. Searching one file would have reported that
 * one as missing and taught the next reader to distrust this test.
 */
const GO_PKG = readdirSync(HOST_AGENT)
  .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
  .map((f) => readFileSync(join(HOST_AGENT, f), 'utf8'))
  .join('\n');

/** main.go with comments stripped — the gate must be WIRED, not described. */
const GO_MAIN_CODE = GO_MAIN.split('\n')
  .filter((l) => !l.trim().startsWith('//'))
  .join('\n');

/**
 * The register of agreed judgements.
 *
 * Adding a benign classifier to the CP means adding a row here. That is the
 * whole mechanism: the row forces the question "and what does the host do with
 * this failure?" to be answered at the time, by the person who has the context,
 * rather than in production six weeks later by whoever is on call.
 *
 * `hostSideOnly` is the honest escape hatch, not a loophole — some CP
 * judgements genuinely cannot be mirrored, and saying so explicitly is the
 * point. It has to carry a reason.
 */
const MIRRORS: Array<{
  cp: string;
  host: string | null;
  hostSideOnly?: string;
  incident: string;
}> = [
  {
    cp: 'isTenantBuildFault',
    host: 'isTenantBuildInputFault',
    incident: '2026-08-11 — an unpublished base-image tag paged 11 times in 70 minutes',
  },
  {
    cp: 'isDeferredDeleteFailure',
    host: 'isDeferredNotFailed',
    incident: '2026-08-12 — #604\'s delete deferral paged 3 times while working correctly',
  },
  {
    cp: 'isBenignCommandFailure',
    host: 'isSubjectGoneFailure',
    incident: '2026-08-22 — a customer stopped their box and the queued backup paged for it',
  },
  {
    cp: 'isSelfHealingCaptureRefusal',
    host: 'isSelfHealingCaptureRefusal',
    incident: '2026-08-21/22 — unfrozen-capture refusals that self-healed within ~2 min',
  },
  {
    cp: 'isGuestIpConflict',
    host: 'isGuestIPConflictRefusal',
    incident: '2026-09-02 — a resume refusal filed twice at warn still raised a production Error',
  },
];

/** Every predicate the CP actually uses to downgrade a failure below 'error'. */
function cpBenignClassifiers(): string[] {
  // The `benign` / `deferredDelete` expressions in /commands/complete are the
  // single place severity is decided for a failed host command.
  const start = CP_HOSTS.indexOf('const benign = ');
  expect(start).toBeGreaterThan(-1);
  const block = CP_HOSTS.slice(start, CP_HOSTS.indexOf('recordHostEvent({', start));
  const found = new Set<string>();
  for (const m of block.matchAll(/\bis[A-Z][A-Za-z]*\(/g)) {
    const name = m[0].slice(0, -1);
    if (name === 'isBuildOp') continue;   // an op selector, not a severity judgement
    found.add(name);
  }
  return [...found].sort();
}

describe('the CP and the host agree about what pages', () => {
  test('every CP benign classifier is in the register', () => {
    const registered = new Set(MIRRORS.map((m) => m.cp));
    const unregistered = cpBenignClassifiers().filter((n) => !registered.has(n));
    expect(unregistered.join(', ') || 'none').toBe('none');
  });

  test('the register names only predicates the CP really has', () => {
    // A row for a deleted predicate is a mirror nobody maintains, and it makes
    // the register read as more coverage than there is.
    const stale = MIRRORS.filter((m) => !CP_RETRY.includes(`export function ${m.cp}(`));
    expect(stale.map((m) => m.cp).join(', ') || 'none').toBe('none');
  });

  test('every mirror EXISTS on the host', () => {
    const missing = MIRRORS.filter(
      (m) => m.host && !new RegExp(`func ${m.host}\\(`).test(GO_PKG),
    );
    expect(missing.map((m) => `${m.cp} → ${m.host}`).join(', ') || 'none').toBe('none');
  });

  test('every mirror is WIRED into the page gate, not merely defined', () => {
    // A predicate nobody calls is the exact failure the 2026-08-11 fix guarded
    // against with its own source check: the unit tests would all pass with the
    // call site untouched, and the pages would keep arriving.
    const unwired = MIRRORS.filter(
      (m) => m.host && !GO_MAIN_CODE.includes(`!${m.host}(`),
    );
    expect(unwired.map((m) => m.host).join(', ') || 'none').toBe('none');
  });

  test('any unmirrored judgement carries a written reason', () => {
    const silent = MIRRORS.filter((m) => !m.host && !m.hostSideOnly);
    expect(silent.map((m) => m.cp).join(', ') || 'none').toBe('none');
  });

  test('and the register is not empty — a vacuous guard proves nothing', () => {
    expect(MIRRORS.length).toBeGreaterThanOrEqual(5);
    expect(cpBenignClassifiers().length).toBeGreaterThanOrEqual(4);
  });
});

describe('the gate itself', () => {
  test('is a conjunction of negated predicates — one page unless ALL agree', () => {
    // The shape matters: `!a && !b && !c` pages unless every classifier says
    // benign. An accidental `||` would silence a page whenever ANY predicate
    // matched, turning a narrowing into a blanket mute.
    // Anchored on the SHAPE — an `if` whose first clause negates a registered
    // mirror — not on the exact argument spelling. A literal
    // `indexOf('if !isTenantBuildInputFault(c.Op, errMsg, result)')` reads as
    // precise and is merely brittle: rename a Go parameter and the search
    // silently returns -1, `slice(-1)` hands back the file's last character, and
    // every assertion below it passes against "\n". A guard that cannot find its
    // subject must SAY so, not quietly approve.
    const mirrorNames = MIRRORS.map((m) => m.host).filter(Boolean).join('|');
    const gateStart = new RegExp(`^\\s*if\\s+!(?:${mirrorNames})\\(`, 'm').exec(GO_MAIN_CODE);
    expect(gateStart).not.toBeNull();
    const gate = GO_MAIN_CODE.slice(gateStart!.index).split('{')[0];
    // Every registered mirror appears in the one gate, joined by &&.
    expect(gate).toContain('&&');
    expect(gate).not.toContain('||');
    for (const m of MIRRORS) {
      if (m.host) expect(gate).toContain(`!${m.host}(`);
    }
  });

  test('captureErr is reached only through that gate', () => {
    // One page site, one gate. A second captureErr for command failures would
    // route around every mirror in this file.
    const sites = [...GO_MAIN_CODE.matchAll(/captureErr\(fmt\.Errorf\("host-command/g)];
    expect(sites.length).toBe(1);
  });
});
