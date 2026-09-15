import { expect, test } from 'bun:test';
import {
  JUICEFS_DETERMINISTIC_HOST_REFUSALS,
  JUICEFS_OPERATION_MAX_ATTEMPTS,
  JUICEFS_RETRY_BASE_SECONDS,
  JUICEFS_RETRY_JITTER_FROM_ATTEMPT,
  JUICEFS_RETRY_JITTER_SECONDS,
  JUICEFS_RETRY_MAX_SECONDS,
  JUICEFS_RETRYABLE_FAILURE_KINDS,
  JUICEFS_PRECONDITION_REFUSAL,
  juicefsFailureRetryDecision,
  juicefsRetryBackoffSeconds,
  juicefsRetryBudgetSeconds,
} from './juicefsOperationRetry';

const failure = (over: Partial<Parameters<typeof juicefsFailureRetryDecision>[0]> = {}) => juicefsFailureRetryDecision({
  kind: 'delete', commandOp: 'volume.juicefs_delete',
  errorMessage: 'JuiceFS command failed', attempt: 1, hostId: 'host_1', ...over,
});

test('the measured stranding shape is now re-driven', () => {
  // The exact row observed 13 times in one 200-volume teardown: kind delete,
  // command volume.juicefs_delete, attempt 1, and the opaque flattened message.
  expect(failure()).toEqual({ retry: true, precondition: false });
});

test('the bound is genuinely a bound', () => {
  for (let attempt = 1; attempt < JUICEFS_OPERATION_MAX_ATTEMPTS; attempt += 1) {
    expect(failure({ attempt })).toEqual({ retry: true, precondition: false });
  }
  expect(failure({ attempt: JUICEFS_OPERATION_MAX_ATTEMPTS })).toEqual({ retry: false, reason: 'attempts_exhausted' });
  expect(failure({ attempt: JUICEFS_OPERATION_MAX_ATTEMPTS + 40 })).toEqual({ retry: false, reason: 'attempts_exhausted' });
  // A non-finite attempt must fail closed, never read as "still under budget".
  expect(failure({ attempt: Number.NaN })).toEqual({ retry: false, reason: 'attempts_exhausted' });
});

test('a deterministic host refusal is never retried', () => {
  // "invalid JuiceFS command payload" is a fixed constant juicefsCompletionError()
  // emits for an unparseable payload or an identity that conflicts with a
  // durable receipt. It cannot change between attempts, so a retry is pure cost
  // and a loop would hide a real defect behind polling.
  expect(failure({ errorMessage: 'invalid JuiceFS command payload' }))
    .toEqual({ retry: false, reason: 'deterministic_refusal' });
  expect(failure({ errorMessage: '  invalid JuiceFS command payload  ' }))
    .toEqual({ retry: false, reason: 'deterministic_refusal' });
  // ...and it stays deterministic no matter how much budget is left.
  expect(failure({ errorMessage: 'invalid JuiceFS command payload', attempt: 1 }).retry).toBe(false);
});

test('the unclassified flattened failure is what actually gets retried', () => {
  // Every failure that is not one of the host's three named classes is
  // redacted to this single string, so a transient blip and a permanent
  // semantic refusal are indistinguishable in the durable record. That is
  // exactly why the leash is short rather than why retry is refused.
  expect(failure({ errorMessage: 'JuiceFS command failed' }).retry).toBe(true);
  expect(failure({ errorMessage: null }).retry).toBe(true);
  expect(failure({ errorMessage: undefined }).retry).toBe(true);
  expect(JUICEFS_DETERMINISTIC_HOST_REFUSALS.has('JuiceFS command failed')).toBe(false);
});

test('only unattended destructive cleanup is re-driven', () => {
  expect(failure({ kind: 'delete' }).retry).toBe(true);
  expect(failure({ kind: 'snapshot_delete', commandOp: 'volume.juicefs_snapshot_delete' }).retry).toBe(true);
  // A caller is synchronously blocked on each of these; holding its fence for
  // the whole retry budget turns a fast honest failure into a hung start/stop.
  for (const kind of ['attach', 'detach', 'quiesce', 'create', 'resize', 'restore', 'checkpoint', 'bootstrap']) {
    expect(failure({ kind })).toEqual({ retry: false, reason: 'kind_not_retryable' });
  }
  // usage re-mints a fresh operation every sampling interval: it self-heals
  // and must not hold a fence waiting for a retry that is already scheduled.
  expect(failure({ kind: 'usage' })).toEqual({ retry: false, reason: 'kind_not_retryable' });
  expect([...JUICEFS_RETRYABLE_FAILURE_KINDS].sort()).toEqual(['delete', 'snapshot_delete']);
});

test('an operation with no host is never parked as retryable', () => {
  // The re-drive is dispatched at a host; without one the operation would sit
  // uncertain where the replayer skips it for ever -- silence again.
  expect(failure({ hostId: null })).toEqual({ retry: false, reason: 'no_host' });
  expect(failure({ hostId: undefined })).toEqual({ retry: false, reason: 'no_host' });
});

test('backoff grows and is capped', () => {
  expect(juicefsRetryBackoffSeconds(1)).toBe(15);
  expect(juicefsRetryBackoffSeconds(2)).toBe(30);
  expect(juicefsRetryBackoffSeconds(3)).toBe(60);
  expect(juicefsRetryBackoffSeconds(4)).toBe(120);
  expect(juicefsRetryBackoffSeconds(5)).toBe(240);
  expect(juicefsRetryBackoffSeconds(50)).toBe(JUICEFS_RETRY_MAX_SECONDS);
  // The first re-drive must not regress the operations that already converged
  // through the uncertain replayer on its old fixed 15s interval.
  expect(juicefsRetryBackoffSeconds(1)).toBe(JUICEFS_RETRY_BASE_SECONDS);
  expect(juicefsRetryBackoffSeconds(0)).toBe(JUICEFS_RETRY_BASE_SECONDS);
});

test('the whole budget stays inside ten minutes even with worst-case jitter', () => {
  const backoff = juicefsRetryBudgetSeconds();
  expect(backoff).toBe(15 + 30 + 60 + 120 + 240);
  const jittered = JUICEFS_OPERATION_MAX_ATTEMPTS - JUICEFS_RETRY_JITTER_FROM_ATTEMPT;
  const worstJitter = jittered * (JUICEFS_RETRY_JITTER_SECONDS - 1);
  // Shorter than the 15-minute usage sampling interval, so a retry cannot
  // meaningfully outlive the teardown that spawned it.
  expect(backoff + worstJitter).toBeLessThan(15 * 60);
  // ...and long enough to cover a host-agent restart plus a JuiceFS remount.
  expect(backoff).toBeGreaterThan(5 * 60);
});

test('the first re-drive is not delayed by jitter', () => {
  // Asserted as a constant because the replayer expresses it in SQL: the
  // CASE there must stay in step with this, and the reason is convergence
  // latency on the attempt that historically did most of the converging.
  expect(JUICEFS_RETRY_JITTER_FROM_ATTEMPT).toBe(2);
});

test('the jitter span is a power of two so the SQL mask is exact', () => {
  // The replayer spreads the herd with `hashtext(o.id)::bigint & (N - 1)`,
  // which only yields a uniform 0..N-1 when N is a power of two.
  expect(JUICEFS_RETRY_JITTER_SECONDS & (JUICEFS_RETRY_JITTER_SECONDS - 1)).toBe(0);
  expect(JUICEFS_RETRY_JITTER_SECONDS).toBeGreaterThan(1);
});

// A precondition refusal is the inverse of a deterministic one: the host
// asserts the operation never began, so it must be re-driven for EVERY kind,
// not just the two whose fences are safe to re-drive blindly. Before this the
// class went down the status path, which finds no receipt, holds `started` for
// the manual-resolution grace and then fences the operation `manual_required`
// -- an operator ticket for a create that never touched the filesystem.
test('a precondition refusal is retried for kinds the ordinary allowlist excludes', () => {
  for (const kind of ['create', 'resize', 'attach', 'detach', 'snapshot']) {
    expect(failure({ kind, commandOp: `volume.juicefs_${kind}`, errorMessage: 'JuiceFS command failed' }))
      .toEqual({ retry: false, reason: 'kind_not_retryable' });
    expect(failure({ kind, commandOp: `volume.juicefs_${kind}`, errorMessage: JUICEFS_PRECONDITION_REFUSAL }))
      .toEqual({ retry: true, precondition: true });
  }
});

test('a precondition refusal is still bounded and still needs a host', () => {
  const precondition = { errorMessage: JUICEFS_PRECONDITION_REFUSAL, kind: 'create', commandOp: 'volume.juicefs_create' };
  expect(failure({ ...precondition, attempt: JUICEFS_OPERATION_MAX_ATTEMPTS }))
    .toEqual({ retry: false, reason: 'attempts_exhausted' });
  expect(failure({ ...precondition, hostId: null })).toEqual({ retry: false, reason: 'no_host' });
});

// Whitespace aside, only the exact constant counts. Host prose must never be
// able to buy itself an unbounded re-drive across every kind.
test('only the exact precondition constant unlocks the wider class', () => {
  expect(failure({ kind: 'create', commandOp: 'volume.juicefs_create', errorMessage: `${JUICEFS_PRECONDITION_REFUSAL} ` }))
    .toEqual({ retry: true, precondition: true });
  expect(failure({ kind: 'create', commandOp: 'volume.juicefs_create', errorMessage: 'JuiceFS host storage was momentarily unavailable' }))
    .toEqual({ retry: false, reason: 'kind_not_retryable' });
});
