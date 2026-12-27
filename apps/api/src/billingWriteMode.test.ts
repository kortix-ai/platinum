// Source guards for the billing write mode.
//
// The behavioural suite cannot catch one hazard: a settlement that resolves the
// mode more than once can observe two different generations of the config — an
// old accumulator answer and a new rows answer — and that interval advances the
// watermark while landing in neither sink. Reproducing it needs a config change
// to land *between* two reads inside one settlement, which no test can arrange.
//
// Verified that gap is real: re-introducing a `billingSinks()` call inside
// insertRows left the whole suite green.
//
// So the invariant is pinned structurally instead: each writer resolves the mode
// exactly once and threads it.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Comments are blanked (newlines preserved, so offsets still map to lines)
// before any structural assertion runs. These tests match on the SHAPE of the
// code, and a prose explanation added between two clauses is not a change in
// shape -- but a windowed regex cannot tell the difference, and one of them went
// red for a comment that documented the very fix it was guarding.
// db/lint-migrations.ts and usageReaderConsistency.int.test.ts strip for the
// same reason.
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
const read = (f: string) => stripComments(readFileSync(join(import.meta.dir, f), 'utf8'));
const SAMPLER = read('billing.ts');
const FINALIZE = read('billingFinalize.ts');

// Scoped to the SETTLEMENT functions, not the whole file. The scheduler loop is
// allowed — indeed required — to re-read the mode every cycle, which is how a
// change takes effect without restarting the control plane. What must not happen
// is one settlement resolving it twice and straddling a transition.
function bodyOf(src: string, decl: string): string {
  const i = src.indexOf(decl);
  if (i < 0) return '';
  // to the next top-level declaration
  const rest = src.slice(i + decl.length);
  const end = rest.search(/\n(export )?(async )?function |\nexport const /);
  return rest.slice(0, end < 0 ? rest.length : end);
}

test('a settlement resolves the mode exactly once', () => {
  const cases: Array<[string, string, string]> = [
    ['billing.ts', SAMPLER, 'export async function sampleUptime'],
    ['billingFinalize.ts', FINALIZE, 'async function settleInterval'],
    ['billingFinalize.ts', FINALIZE, 'export function prepareDeleteInterval'],
  ];
  for (const [name, src, decl] of cases) {
    const body = bodyOf(src, decl);
    expect(body.length, `${name}: ${decl} not found`).toBeGreaterThan(0);
    const calls = (body.match(/billingSinks\(\)/g) ?? []).length;
    expect(calls, `${name}: ${decl} calls billingSinks() ${calls} times — more than once means ` +
      `one settlement can straddle a config change and land in neither sink`).toBe(1);
  }
  // Both entries join the same writer. An owned DELETE carries its one snapshot
  // through readiness; the ordinary path resolves its own, never a second one.
  const entry = bodyOf(FINALIZE, 'export async function finalizeInterval');
  const owned = bodyOf(FINALIZE, 'async function settleInterval');
  const prepare = bodyOf(FINALIZE, 'export function prepareDeleteInterval');
  expect(entry).toContain('return finalizeOwnedInterval(args)');
  expect(bodyOf(FINALIZE, 'async function finalizeOwnedInterval')).toContain('await settleInterval(args, owned)');
  expect(entry).not.toMatch(/billingSinks\(\)/);
  expect(owned).toContain('owned?.cachedSinks ?? billingSinks()');
  expect(prepare).toContain('const cachedSinks = billingSinks()');
  expect(prepare).toContain('{ tx, initial, enforced, cachedSinks, alive: d.alive }');
});

// THE SAME HAZARD ONE VALUE OVER, and it needs the same structural pin. The
// compact-read boundary is read from the database rather than the cache, which
// removes staleness — but a read taken BEFORE the watermark's `FOR UPDATE` is
// simply a read from before the lock: a cutover that commits in between hands
// this settlement a boundary of `null`, and it then wins its compare-and-swap
// and extends a segment straight across C, whose lower half is counted as raw
// rows AND inside the segment. The integration suite reproduces it by holding
// the watermark row on a second connection; this pins the ordering so it cannot
// drift back.
test('the flush reads the boundary INSIDE the watermark row lock', () => {
  // The shared read batch is used by BOTH ordinary and prepared DELETE
  // settlement, on the same transaction owner. Pin its SQL order rather than
  // the public wrapper: the lock and boundary moved here together.
  const body = bodyOf(FINALIZE, 'async function intervalReads');
  expect(body.length).toBeGreaterThan(0);
  const lock = body.indexOf('FOR UPDATE');
  const read = body.indexOf('K.COMPACT_READ_FROM');
  expect(lock, 'intervalReads must lock the watermark row').toBeGreaterThan(-1);
  expect(read, 'intervalReads must read the boundary from app_config').toBeGreaterThan(-1);
  const prepare = bodyOf(FINALIZE, 'export function prepareDeleteInterval');
  const owned = bodyOf(FINALIZE, 'async function settleInterval');
  expect(prepare).toContain('await intervalReads(tx, sandboxId, orgId, true)');
  expect(owned).toContain('owned?.initial ?? await intervalReads(tx, spec.sandboxId)');
  expect(read > lock,
    'the boundary must be read AFTER the FOR UPDATE — a cutover committing between the two '
    + 'gives a settlement that wins its claim but was planned with no boundary at all').toBe(true);
});

test('metering is checked before anything is claimed or written', () => {
  expect(/if \(!sinks\.metering\) return;/.test(SAMPLER),
    'sampleUptime must bail before metering when the mode is disabled').toBe(true);
  expect(/if \(!sinks\.metering\) return NONE;/.test(FINALIZE),
    'finalizeInterval must settle nothing when the mode is disabled').toBe(true);
});

test('re-enabling from disabled records a lazy resume epoch', () => {
  const CONFIG = read('config.ts');
  expect(/oldValue !== 'disabled' \|\| newValue === 'disabled'/.test(CONFIG),
    'the transition handler must detect disabled -> enabled').toBe(true);
  expect(CONFIG.includes('K.BILLING_RESUME_AT'),
    'the transition must persist a resume epoch instead of locking every watermark row').toBe(true);
  expect(CONFIG.includes("date_trunc('milliseconds', clock_timestamp())"),
    'the epoch must name the actual transition instant, not transaction-start now()').toBe(true);
});

// THE RESET PATH IS A TRANSITION TOO. The enum's "safe default" argument below
// has a hole: billing.write_mode defaults to 'events', not to 'disabled', so
// DELETE /internal/admin/config/billing.write_mode RESUMES metering. It did so
// without re-anchoring — every live watermark still frozen at the moment
// metering stopped — which is exactly the retro-bill setConfig was written to
// prevent. Both writers go through one handler now.
test('resetConfig goes through the same transition handler as setConfig', () => {
  const CONFIG = read('config.ts');
  // Per writer, not a global count: the paired billing keys are written inside a
  // locked transaction and every other key outside one, so each writer has two
  // arms — what must hold is that NEITHER writer can reach its write without the
  // handler, which a total would stop checking the moment an arm was added.
  for (const decl of ['export async function setConfig', 'export async function resetConfig']) {
    const fn = CONFIG.slice(CONFIG.indexOf(decl));
    const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
    expect(/await reanchorIfMeteringResumes\(/.test(body),
      `${decl} must call the transition handler`).toBe(true);
  }
  const reset = CONFIG.slice(CONFIG.indexOf('export async function resetConfig'));
  const body = reset.slice(0, reset.indexOf('\n}\n') + 3);
  expect(/const now = \(await lockBillingConfig\(tx\)\)!/.test(body),
    'resetConfig must read the current mode from the locked row, not its process cache').toBe(true);
  expect(/reanchorIfMeteringResumes\(tx, key, now\.mode, def\.default, _updatedBy\)/.test(body),
    'resetConfig must re-anchor from the locked old mode and in its config transaction').toBe(true);
  expect(body.indexOf('reanchorIfMeteringResumes') < body.indexOf('tx.delete'),
    'the re-anchor must be committed with the row delete, or a failed reset forfeits usage').toBe(true);
});

test('mode changes use the locked database transition and commit anchors atomically', () => {
  const CONFIG = read('config.ts');
  const set = CONFIG.slice(CONFIG.indexOf('export async function setConfig'));
  const body = set.slice(0, set.indexOf('\n}\n') + 3);
  expect(/reanchorIfMeteringResumes\(tx, key, now\.mode, value, updatedBy\)/.test(body),
    'setConfig must decide disabled -> enabled from the mode read under its advisory lock').toBe(true);
  const handler = CONFIG.slice(CONFIG.indexOf('async function reanchorIfMeteringResumes'));
  const handlerBody = handler.slice(0, handler.indexOf('\n}\n') + 3);
  expect(/tx: \{ execute:/.test(handlerBody),
    'the re-anchor handler must receive its caller transaction').toBe(true);
  expect(/db\.transaction/.test(handlerBody),
    'a nested re-anchor transaction can commit even when the requested config write rolls back').toBe(false);
  expect(handlerBody.includes('K.BILLING_RESUME_AT'),
    'the atomic transition must commit the persisted resume epoch with the mode').toBe(true);
  expect(SAMPLER.includes("lockBillingConfig(tx, 'try-shared')"),
    'sampler claims must non-blockingly fence the config generation').toBe(true);
  expect(FINALIZE.includes("lockBillingConfig(tx, 'try-shared')"),
    'flush claims must non-blockingly fence the config generation').toBe(true);
});

test('insertRows takes the decision as a parameter, never reads config', () => {
  const fn = FINALIZE.slice(FINALIZE.indexOf('async function insertRows'));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  expect(/rowWrite: boolean/.test(body), 'insertRows must accept rowWrite').toBe(true);
  expect(/cfg[A-Za-z]*\(|billingSinks\(/.test(body),
    'insertRows must not consult config itself — the caller already resolved it').toBe(false);
});

// The two-boolean design this replaced was bypassable through resetConfig, which
// deletes an override and falls back to the default. A single enum whose default
// is the safe value removes that path entirely.
test('the mode is one key with a safe default, not two booleans', () => {
  const CONFIG = read('config.ts');
  expect(CONFIG.includes("'billing.write_mode'")).toBe(true);
  expect(CONFIG.includes("'flags.billing_events_write'"),
    'the second boolean must be gone — two independently resettable flags can both end up off').toBe(false);
  expect(CONFIG.includes("'flags.billing_accumulator_write'"),
    'the first boolean must be gone too').toBe(false);
  expect(/'billing\.write_mode':\s*\{[^}]*default:\s*'events'/.test(CONFIG),
    'the default must be events — resetting must land on today behaviour, never on a dead state').toBe(true);
});

test('the sampler refuses to settle when the mode records nowhere', () => {
  expect(/if \(!sinks\.rows && !sinks\.accumulators\)/.test(SAMPLER),
    'the sampler must refuse rather than advance the watermark into nothing').toBe(true);
});

test('the cycle log distinguishes metered from persisted', () => {
  expect(/metered=\$\{metered\}/.test(SAMPLER) && /persisted=\$\{persisted\}/.test(SAMPLER),
    'during cutover an operator watches this line; reporting metered rows as written would lie').toBe(true);
});
