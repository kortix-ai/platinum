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
  {
    cp: 'isDataDiskHeadroomDeferral',
    host: 'isDataDiskHeadroomDeferral',
    incident: '2026-09-16/17 — node-6 filled to 100% under running guests; a backup deferred for headroom must not page from either side',
  },
  {
    cp: 'isTransientCasGcAbort',
    host: 'isTransientCasGcAbort',
    incident: '2026-09-27..30 — every host\'s cas.gc aborted fail-closed on a nightly S3 stall and paged; the next run succeeded',
  },
  {
    cp: 'isVolOpOfEndedSandbox',
    host: 'isVolumeSubjectGone',
    incident: '2026-10-02 — a drive sync for a sandbox deleted a minute after create paged "mount is not live"',
  },
  {
    cp: 'isRequeuedMergeConflict',
    host: 'isDeferredNotFailed',
    incident: '2026-10-02 11:39 — a merge that lost the race for head paged from the CP; the host had stopped paging it in #1382',
  },
  {
    cp: 'isBenignCommandFailure',
    host: 'isVolumeBusyRefusal',
    incident: '2026-09-25 — a pull refused by the tenant\'s own open files paged (the volume_busy arm)',
  },
  {
    cp: 'isBenignCommandFailure',
    host: 'isTemplateVolumeRefusal',
    incident: '2026-09-25 — a volume on a pre-volume template paged twice (the template_lacks_volume_support arm)',
  },
  {
    cp: 'isBenignCommandFailure',
    host: 'isVolumeCallerRefusal',
    incident: '2026-10-09 21:36 — a mount at a path the guest already used paged from both sides (the mount_path_in_use arm)',
  },
  {
    cp: 'isOptionalMountAttach',
    host: 'isOptionalVolumeAttach',
    incident: '2026-11-01 — a required: false mount the platform holds and retries; its attach failure is the caller\'s state, not a page',
  },
  {
    cp: 'isDetachGoingOn',
    host: null,
    hostSideOnly: 'no host says yet that a detach is half done; the change that makes it say so brings its side of this',
    incident: 'none: a guest that stands still would page every two minutes',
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

  test('every host page-gate predicate is in the register', () => {
    // The other direction. #1382 taught the host to stop paging a merge that
    // lost the race for head; the CP kept paging it from captureHostEvent,
    // because nothing asked the CP side to follow.
    const at = GO_MAIN_CODE.indexOf(`!${MIRRORS[0].host}(`);
    expect(at).toBeGreaterThan(-1);
    const gate = GO_MAIN_CODE.slice(at).split('{')[0];
    const registered = new Set(MIRRORS.map((m) => m.host));
    const unregistered = [...gate.matchAll(/!(is[A-Za-z]+)\(/g)]
      .map((m) => m[1]).filter((n) => !registered.has(n));
    expect(unregistered.join(', ') || 'none').toBe('none');
  });

  test('every deferral the host recognises, the CP recognises by the same text', () => {
    // isDeferredNotFailed matches on literal text; each literal must be what the
    // CP's mirror matches too, or one side pages for the other's deferral.
    const fn = /func isDeferredNotFailed\([^)]*\) bool \{([\s\S]*?)\n\}/.exec(GO_PKG);
    expect(fn).not.toBeNull();
    const literals = [...fn![1].matchAll(/strings\.Contains\(errMsg, "([^"]+)"\)/g)].map((m) => m[1]);
    expect(literals.length).toBeGreaterThanOrEqual(2);
    const missing = literals.filter((l) => !CP_RETRY.includes(l));
    expect(missing.join(', ') || 'none').toBe('none');
  });

  test('the merge conflict text is the text completeMerge throws', () => {
    const commits = readFileSync(join(import.meta.dir, 'vol/commits.ts'), 'utf8');
    const text = /MERGE_REQUEUED_CONFLICT = '([^']+)'/.exec(CP_RETRY)![1];
    expect(commits).toContain(`'${text}'`);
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
    // ANCHOR ON THE NEGATED CALL ALONE — no `if`, no argument list, no regex.
    //
    // Two earlier attempts anchored on more and both failed in CI while passing
    // locally against byte-identical source: first the literal
    // `'if !isTenantBuildInputFault(c.Op, errMsg, result)'`, then
    // `/^\s*if\s+!(?:…)\(/m`. The environment-specific difference was never
    // reproduced — what IS established is that `!isTenantBuildInputFault(`
    // is found in both places, because the WIRED test above asserts exactly
    // that substring and passes everywhere.
    //
    // So this uses the anchor that is proven to work, and nothing more. A guard
    // whose own matching is subtler than the property it checks is a guard that
    // reports on itself instead of on the code — and the failure it was written
    // to catch is worth more than the elegance of how it finds the line.
    //
    // The first mirror is the anchor because it is the gate's first clause;
    // landing anywhere else would fail the per-mirror assertions below.
    const anchor = `!${MIRRORS[0].host}(`;
    const at = GO_MAIN_CODE.indexOf(anchor);
    // Say so rather than quietly approve: a bare slice(-1) here would hand the
    // assertions the file's last character and pass against "\n" for ever.
    expect(at).toBeGreaterThan(-1);
    const gate = GO_MAIN_CODE.slice(at).split('{')[0];
    // One conjunction, containing every registered mirror. `||` would silence a
    // page whenever ANY predicate matched, turning a narrowing into a blanket
    // mute; a missing mirror would mean a second gate somewhere else.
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

// ── AND THE CONTROL PLANE MUST AGREE WITH ITSELF ───────────────────────────
//
// The four incidents above are all CP-vs-host. The fifth, prod 2026-09-22, was
// CP-vs-CP — two gates in ONE handler, api/hosts.ts, disagreeing about ONE
// request. A `sandbox.start` that lost the race to its own delete filed:
//
//   cmd_failed_benign / warn    ← the command arm, which asks isBenignCommandFailure
//   failed_start     / error    ← the state arm, which never asked
//
// So the benign classifier was working and the page fired anyway, from fifteen
// lines further down the same function. Worse than noise: reconciler.ts counts
// `kind='failed_start' AND severity='error'` per host to decide a drain, so a
// sandbox somebody deliberately deleted votes to cordon a healthy host.
//
// Both arms report the SAME command outcome, so both must consult the same
// benign judgement. This proves they do.
describe('the two paging arms inside api/hosts.ts agree', () => {
  // The state arm: from the `failed-start` branch to the end of its recordHostEvent.
  // Anchored on isGuestIpConflict, not on the `failed-start` string: that string
  // also opens the synthetic ch_died arm earlier in the same handler, and
  // anchoring there silently measured the wrong block (it passed while the real
  // arm was unguarded).
  const stateArm = (() => {
    const start = CP_HOSTS.indexOf('const ipConflict = isGuestIpConflict(');
    expect(start).toBeGreaterThan(-1);
    const evt = CP_HOSTS.indexOf('recordHostEvent({', start);
    expect(evt).toBeGreaterThan(-1);
    const arm = CP_HOSTS.slice(start, CP_HOSTS.indexOf('});', evt));
    // Prove we framed the arm we mean: it is the one that files failed_start.
    expect(arm).toContain(`: 'failed_start'`);
    return arm;
  })();

  test('the failed_start arm consults the benign classifier', () => {
    // The omission that caused this. Without it the arm is blind to every
    // benign race the command arm already knows about.
    expect(stateArm).toContain('isBenignCommandFailure(');
  });

  test('and that judgement actually reaches its severity, not just a local', () => {
    // A computed-but-unused predicate would pass the check above and page anyway.
    const sev = /severity:\s*\(([^)]*)\)\s*\?\s*'warn'\s*:\s*'error'/.exec(stateArm);
    expect(sev).not.toBeNull();
    const operands = sev![1];
    expect(operands).toMatch(/benign/i);
    // The judgements that were already wired must stay wired.
    expect(operands).toContain('ipConflict');
    expect(operands).toContain('tenantFault');
  });

  test('the command arm still consults it too — neither side may drift', () => {
    const cmdArm = CP_HOSTS.slice(
      CP_HOSTS.indexOf('const benign = isBenignCommandFailure('),
      CP_HOSTS.indexOf(`kind: benign || deferredDelete ? 'cmd_failed_benign' : 'cmd_failed'`),
    );
    expect(cmdArm).toContain('isBenignCommandFailure(');
    expect(cmdArm.length).toBeGreaterThan(0);
  });
});
