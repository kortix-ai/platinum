// Pins the line between "infrastructure refused us" and "we have a bug".
//
// This matters in both directions. Miss a read-only error and one PlanetScale
// window pages dozens of times (2026-08-04: ~31/min across the reconciler,
// seed-baker, leader lease, billing and host-health). Match too eagerly and a
// real application bug gets filed as infrastructure and never looked at — which
// is why the message fallback is anchored rather than a substring search.

import { test, expect, describe } from 'bun:test';
import { isReadOnlyDbError, isTransientDbConnectionError, infraFingerprint, isDroppedConnectionError, isDbOutcomeUnknownError, isPostgresClientFailure } from './dbErrors';

const pgErr = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('read-only database', () => {
  test('SQLSTATE 25006 is authoritative regardless of wording', () => {
    expect(isReadOnlyDbError(pgErr('25006', 'anything at all'))).toBe(true);
  });

  test('the real production messages are recognised without a SQLSTATE', () => {
    // Verbatim from prod on 2026-08-04.
    for (const m of [
      'cannot execute INSERT in a read-only transaction',
      'cannot execute UPDATE in a read-only transaction',
      'cannot execute DELETE in a read-only transaction',
      'cannot execute CREATE TABLE in a read-only transaction',
      'cannot execute SELECT FOR NO KEY UPDATE in a read-only transaction',
    ]) {
      expect(isReadOnlyDbError(new Error(m))).toBe(true);
    }
  });

  test('surrounding whitespace does not defeat it', () => {
    expect(isReadOnlyDbError(new Error('  cannot execute INSERT in a read-only transaction  '))).toBe(true);
  });

  test('a bug that merely QUOTES the phrase is NOT infrastructure', () => {
    // The trap the anchor exists for. A 22P02 echoing caller input, a build log,
    // or a validation message could all carry this text. Treating those as
    // infrastructure would bury a real defect.
    expect(isReadOnlyDbError(pgErr('22P02',
      'invalid input syntax for type json: "cannot execute INSERT in a read-only transaction"'))).toBe(false);
    expect(isReadOnlyDbError(new Error(
      'template build failed: cannot execute INSERT in a read-only transaction (from user script)'))).toBe(false);
  });

  test('ordinary errors are not read-only', () => {
    expect(isReadOnlyDbError(new Error('duplicate key value violates unique constraint'))).toBe(false);
    expect(isReadOnlyDbError(null)).toBe(false);
    expect(isReadOnlyDbError(undefined)).toBe(false);
  });
});

describe('transient connection loss', () => {
  test('every pooler-drop code is recognised', () => {
    for (const c of ['CONNECTION_ENDED', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT']) {
      expect(isTransientDbConnectionError(pgErr(c, 'x'))).toBe(true);
    }
  });

  test('recognised in a message when the code is absent', () => {
    expect(isTransientDbConnectionError(
      new Error('write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432'))).toBe(true);
  });

  test("Bun's bare 'Socket is closed' on a reaped connection is transient", () => {
    expect(isTransientDbConnectionError(new Error('Socket is closed'))).toBe(true);
    expect(infraFingerprint(new Error('Socket is closed'))).toBe('db-connection-transient');
    expect(isTransientDbConnectionError(new Error('the socket is closed for good, not really'))).toBe(false);
  });

  test('a socket reset under a statement (read ECONNRESET, write EPIPE) is transient and a dropped connection', () => {
    // The runtime's own errno errors, as prod logged them 2026-11-02 15:59:24.
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -104, syscall: 'read' });
    const pipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
    for (const e of [reset, pipe]) {
      expect(isTransientDbConnectionError(e)).toBe(true);
      expect(isDroppedConnectionError(e)).toBe(true);
      expect(infraFingerprint(e)).toBe('db-connection-transient');
    }
    expect(isTransientDbConnectionError(new Error('read ECONNRESET'))).toBe(true);           // message only
    expect(isTransientDbConnectionError(new Error('upstream body: read ECONNRESET'))).toBe(false); // quoted, not anchored
    expect(isDroppedConnectionError(new Error('read ECONNRESET'))).toBe(false);              // the retry needs the code
  });

  test('a read-only error is not a connection drop', () => {
    // They get different HTTP answers and different runbooks; conflating them
    // would send someone hunting a network fault during a failover.
    expect(isTransientDbConnectionError(pgErr('25006', 'cannot execute INSERT in a read-only transaction'))).toBe(false);
  });
});

describe('grouping one incident into one alert', () => {
  test('every read-only error shares a fingerprint', () => {
    // The whole point: a fifteen-minute window across six subsystems produces
    // different SQL and different stacks. Without a stable key each is its own
    // alert and nothing says they share a cause.
    const a = infraFingerprint(new Error('cannot execute INSERT in a read-only transaction'));
    const b = infraFingerprint(new Error('cannot execute DELETE in a read-only transaction'));
    const c = infraFingerprint(pgErr('25006', 'whatever'));
    expect(a).toBe('db-read-only');
    expect(a).toBe(b);
    expect(a).toBe(c);
  });

  test('connection drops group separately from read-only', () => {
    expect(infraFingerprint(pgErr('CONNECTION_ENDED', 'x'))).toBe('db-connection-transient');
    expect(infraFingerprint(pgErr('25006', 'x'))).toBe('db-read-only');
  });

  test('a genuine bug gets NO fingerprint, so its natural grouping is kept', () => {
    expect(infraFingerprint(new Error('Cannot read properties of undefined'))).toBeNull();
    expect(infraFingerprint(pgErr('23505', 'duplicate key'))).toBeNull();
  });
});

test('a write the breaker gave up on after it was sent is outcome-unknown, not transient', () => {
  const unknown = Object.assign(new Error('global database did not answer within 10000ms after the statement was sent; it was cancelled, but it may have been applied'),
    { code: 'DB_OUTCOME_UNKNOWN', ptCallTimeout: true, ptOutcomeUnknown: true });
  expect(isDbOutcomeUnknownError(unknown)).toBe(true);
  expect(isDbOutcomeUnknownError(new Error('wrapped', { cause: unknown }))).toBe(true);
  expect(isTransientDbConnectionError(unknown)).toBe(false);
  expect(isPostgresClientFailure(unknown)).toBe(false);
  expect(infraFingerprint(unknown)).toBe('db-outcome-unknown');
  expect(isDbOutcomeUnknownError(Object.assign(new Error('x'), { code: 'CONNECT_TIMEOUT', ptCallTimeout: true }))).toBe(false);
});
