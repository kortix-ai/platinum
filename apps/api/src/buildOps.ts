// One source of truth for "which host_command ops PRODUCE a template artifact".
//
// WHY THIS EXISTS (provider-migration hardening, 2026-07-23). Four reconciler /
// API sites decided "is this a build command?" with the SQL pattern
// `op LIKE 'template.build_%'`. That pattern is wrong three separate ways, each
// with a real failure mode:
//
//   1. `_` IS A WILDCARD in SQL LIKE. `template.build_%` reads as "template.build"
//      then any single char then anything — it does NOT anchor the literal
//      underscore after `build`. A future op like `template.buildx` (no
//      underscore) would match by accident, and the intent ("the build_* family")
//      was never actually expressed.
//   2. IT MATCHES CANCELLATION. `template.build_cancel` starts with
//      `template.build_`, so every LIKE site swept cancels in with real builds:
//        - the host-loss retry-budget counter counted a cancel row as a build
//          ATTEMPT, so a user who cancelled once then hit a genuine host-loss got
//          fewer real retries than the budget promises;
//        - the wedge-guard's NOT-EXISTS treated a lingering cancel command as
//          "a build is still live", suppressing the terminalize;
//        - the stall-detector could treat a cancel command as the stalled build.
//      Cancellation MUST be excluded — it destroys an artifact, never produces one.
//   3. IT MISSES `template.patch`. A from-patch build produces a NEW template
//      artifact (re-chunked rootfs to CAS) but is NOT named `template.build_*`, so
//      every reaper was blind to a patch whose host went lost / stalled: the
//      template polled 'building' forever with no backstop.
//
// The fix is an explicit, centralized allow-list matched with `= ANY(...)` /
// `IN (...)` (exact equality, no wildcard). Adding a new artifact-producing op is
// a one-line change HERE that every reaper picks up at once — no fourth drifting
// copy of the pattern.

import { sql } from 'drizzle-orm';

// Ops that PRODUCE a template rootfs artifact (and therefore drive a template
// through state='building' → ready/failed). Every reconciler build reaper and
// the API cancel/collision paths gate on THIS list.
//
// Deliberately EXCLUDES:
//   - template.build_cancel  — destroys, never produces (see BUILD_CANCEL_OP)
//   - template.snapshot      — warm-pool snapshot artifact, a separate lifecycle
//                              with its own reaper (reconcileSnapshotBuilderRows)
export const BUILD_PRODUCING_OPS = [
  'template.build_from_image',
  'template.build_from_spec',
  'template.build_from_context',
  'template.build_from_git',
  'template.patch',
] as const;

type BuildProducingOp = (typeof BUILD_PRODUCING_OPS)[number];

// The cancellation op. Named so callers can reference it explicitly and so the
// invariant below (cancel is NOT a producing op) is enforced in code, not prose.
export const BUILD_CANCEL_OP = 'template.build_cancel';

// Enforce the load-bearing invariant at module load: cancellation can never be
// counted as an artifact-producing attempt. If someone ever adds the cancel op to
// the producing list, this throws on import (caught by the unit test + on boot).
if ((BUILD_PRODUCING_OPS as readonly string[]).includes(BUILD_CANCEL_OP)) {
  throw new Error(`[buildOps] invariant violated: ${BUILD_CANCEL_OP} must never be a producing op`);
}

export function isBuildProducingOp(op: string): op is BuildProducingOp {
  return (BUILD_PRODUCING_OPS as readonly string[]).includes(op);
}

// Drizzle SQL fragment for `... IN ('op1','op2',...)`. Use as `hc.op IN ${...}`
// (a parenthesised value list) — the exact-equality replacement for the old
// `hc.op LIKE 'template.build_%'`. Bound as parameters, never string-interpolated.
export const BUILD_PRODUCING_OPS_SQL = sql`(${sql.join(
  BUILD_PRODUCING_OPS.map((o) => sql`${o}`),
  sql`, `,
)})`;

// Ops that take a slot of the host's build gate (`buildGate`, buildio.go).
// template.patch is producing but runs behind the separate heavy-ops gate.
export const BUILD_GATED_OPS = [
  'template.build_from_image',
  'template.build_from_spec',
  'template.build_from_context',
  'template.build_from_git',
] as const;

export const BUILD_GATED_OPS_SQL = sql`(${sql.join(
  BUILD_GATED_OPS.map((o) => sql`${o}`),
  sql`, `,
)})`;

// The same list as SQL literals, for a read that must reach
// host_commands_build_created_idx (migrations/2026-11-03-host-commands-build-created-index.sql).
// That index holds only these ops, and the planner can use a partial index only
// when it can prove the query's op filter implies the index's. A bound list
// ($1..$4) proves nothing to a generic plan, and prod runs prepared statements
// (db/prepare.ts): after five executions the read fell back to walking every
// command of the window (local A/B, generic plan: 15.2 s vs 1.7 ms).
// The ops are compile-time constants, checked here before they reach SQL text.
for (const o of BUILD_GATED_OPS) {
  if (!/^[a-z_.]+$/.test(o)) throw new Error(`[buildOps] invariant violated: build op ${o} is not a plain identifier`);
}
export const BUILD_GATED_OPS_LITERAL_SQL = sql.raw(`(${BUILD_GATED_OPS.map((o) => `'${o}'`).join(', ')})`);

// Build slots of a host that does not report `metadata.buildSlots` (an agent
// older than the report). Equals the size of the agent's hard-coded buildGate.
export const DEFAULT_HOST_BUILD_SLOTS = 2;

// `hosts.metadata.buildSlots` as SQL, for a query that has `hosts` in scope.
// A value that is not a positive integer falls back to the default: a bad cast
// here would fail every claim on the host.
export const HOST_BUILD_SLOTS_SQL = sql`(CASE WHEN hosts.metadata->>'buildSlots' ~ '^[1-9][0-9]{0,2}$'
  THEN (hosts.metadata->>'buildSlots')::int ELSE ${DEFAULT_HOST_BUILD_SLOTS} END)`;

// Payload fields that carry a SECRET and must never be (a) replayed to a
// replacement host on recovery, or (b) left sitting in a terminalized command's
// payload as durable "terminal command history". Scrubbed by the reconciler when
// it claims/terminalizes a build command, and stripped from any re-enqueued copy.
// `token` is the private-repo access token (templates.ts /from-git), `tokenSealed`
// the same for a host that asks for it (buildToken.ts); `buildEnv`
// is an app's build variables, which can be secrets.
export const BUILD_SECRET_PAYLOAD_FIELDS = ['token', 'tokenSealed', 'buildEnv'] as const;

/**
 * A command's payload once it has ended, for the UPDATE that ends it: a build's without those fields. An app's keeps
 * them a moment longer, until its log is masked by them (apps/platform.ts forgetBuildSecrets).
 */
export const ENDED_PAYLOAD_SQL = sql`CASE WHEN op IN ${BUILD_GATED_OPS_LITERAL_SQL} AND NOT payload ? 'appId'
  THEN payload${sql.join(BUILD_SECRET_PAYLOAD_FIELDS.map((f) => sql.raw(` - '${f}'`)), sql``)} ELSE payload END`;

/**
 * When a command's run began, for what a build is billed that its host did not report on: null when it did not.
 * A host that asks for the build's token (buildToken.ts) or the login of its image (apps/imageLogin.ts) does nothing for
 * the build before it has it. The fields read here stay in the payload when it ends, so the UPDATE that ends it can
 * return this. A run that an older control plane told has no givenAt.
 */
export const RUN_BEGAN_SQL = sql`CASE WHEN NOT payload ? 'tokenGiven' AND payload->'login' IS DISTINCT FROM 'true'::jsonb THEN picked_at
  WHEN COALESCE(payload->>'tokenGiven', payload->>'loginGiven') = extract(epoch FROM picked_at)::text
    THEN COALESCE(to_timestamp((payload->>'givenAt')::float8), picked_at) END`;

// Parse an integer env var SAFELY: reject NaN / non-finite / out-of-range and
// fall back to the default with a warning, instead of silently propagating a NaN
// into a SQL interval (`NaN seconds`) or a negative retry budget.
//
// The old `Math.max(min, parseInt(env ?? 'default'))` idiom is broken for garbage
// input: parseInt('abc') === NaN, and Math.max(60000, NaN) === NaN (every
// comparison with NaN is false), so a typo'd env var produced a NaN threshold
// that made the reaper's interval math and ratios undefined. This clamps to
// [min,max] and never returns NaN.
export function safeIntEnv(
  name: string,
  def: number,
  opts: { min?: number; max?: number } = {},
): number {
  const { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = opts;
  const raw = process.env[name];
  if (raw === undefined || raw === '') return clampSafe(def, min, max, name, def);
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    console.warn(`[config] ${name}="${raw}" is not a finite integer — using default ${def}`);
    return clampSafe(def, min, max, name, def);
  }
  return clampSafe(n, min, max, name, def);
}

function clampSafe(n: number, min: number, max: number, name: string, def: number): number {
  if (!Number.isFinite(n)) return def;
  if (n < min) {
    console.warn(`[config] ${name}=${n} below min ${min} — clamped`);
    return min;
  }
  if (n > max) {
    console.warn(`[config] ${name}=${n} above max ${max} — clamped`);
    return max;
  }
  return n;
}

// Recognized spellings for a boolean / kill-switch env var (case-insensitive).
// A human operator flips these mid-incident, so both the on and off directions
// must be spelled the way a human actually types them, not only 1/0.
const BOOL_TRUE_SPELLINGS = new Set(['1', 'true', 'on', 'yes', 'y', 'enable', 'enabled']);
const BOOL_FALSE_SPELLINGS = new Set(['0', 'false', 'off', 'no', 'n', 'disable', 'disabled']);

// Parse a BOOLEAN / kill-switch env var SAFELY, so a switch can never fail toward
// the DANGEROUS side because the parser didn't understand the spelling.
//
// The old idiom `safeIntEnv(name, 1, {min:0,max:1}) === 1` is broken for a
// human-typed switch: parseInt('off') === NaN → falls back to the numeric
// default (1), so an operator typing `PT_..._ENFORCE=off` to DISABLE a reaper
// silently KEPT it enforcing — the exact dangerous direction. This parses the
// common English on/off spellings explicitly and distinguishes three cases:
//   - UNSET / empty      → `def`       (deliberate config-absent default)
//   - a recognized value → true/false  (0/off/false/no/disabled vs 1/on/true/yes)
//   - SET but UNKNOWN    → `onUnknown` (a typo the operator meant SOMETHING by;
//                          fail toward the SAFE side — NEVER silently `def`, or a
//                          misspelled disable would re-enable the dangerous path)
export function safeBoolEnv(name: string, def: boolean, onUnknown: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return def;
  const v = raw.trim().toLowerCase();
  if (BOOL_TRUE_SPELLINGS.has(v)) return true;
  if (BOOL_FALSE_SPELLINGS.has(v)) return false;
  console.warn(
    `[config] ${name}="${raw}" is not a recognized boolean (1/0, on/off, true/false, yes/no, enabled/disabled) — using ${onUnknown}`,
  );
  return onUnknown;
}

// Parse a bounded RATIO/float env var safely (e.g. a heartbeat:stall ratio).
// Rejects NaN/Infinity and clamps to [min,max]. Same rationale as safeIntEnv.
export function safeFloatEnv(
  name: string,
  def: number,
  opts: { min?: number; max?: number } = {},
): number {
  const { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = opts;
  const raw = process.env[name];
  if (raw === undefined || raw === '') return clampSafe(def, min, max, name, def);
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) {
    console.warn(`[config] ${name}="${raw}" is not a finite number — using default ${def}`);
    return clampSafe(def, min, max, name, def);
  }
  return clampSafe(n, min, max, name, def);
}
