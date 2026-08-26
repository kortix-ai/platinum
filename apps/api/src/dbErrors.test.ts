// Pins the line between "infrastructure refused us" and "we have a bug".
//
// This matters in both directions. Miss a read-only error and one PlanetScale
// window pages dozens of times (2026-08-04: ~31/min across the reconciler,
// seed-baker, leader lease, billing and host-health). Match too eagerly and a
// real application bug gets filed as infrastructure and never looked at — which
// is why the message fallback is anchored rather than a substring search.

import { test, expect, describe } from 'bun:test';
import {
  isReadOnlyDbError,
  isStatementTimeoutDbError,
  isTransientDbConnectionError,
  infraFingerprint,
} from './dbErrors';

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

  test('a read-only error is not a connection drop', () => {
    // They get different HTTP answers and different runbooks; conflating them
    // would send someone hunting a network fault during a failover.
    expect(isTransientDbConnectionError(pgErr('25006', 'cannot execute INSERT in a read-only transaction'))).toBe(false);
  });
});

describe('statement timeout', () => {
  test('recognises the production postgres.js error', () => {
    expect(isStatementTimeoutDbError(
      pgErr('57014', 'canceling statement due to statement timeout'))).toBe(true);
  });

  test('recognises the canonical message when the driver omitted SQLSTATE', () => {
    expect(isStatementTimeoutDbError(
      new Error('canceling statement due to statement timeout'))).toBe(true);
  });

  test('does not conflate another kind of cancellation or quoted caller text', () => {
    expect(isStatementTimeoutDbError(
      pgErr('57014', 'canceling statement due to user request'))).toBe(false);
    expect(isStatementTimeoutDbError(
      pgErr('22P02', 'canceling statement due to statement timeout'))).toBe(false);
    expect(isStatementTimeoutDbError(
      new Error('worker failed: canceling statement due to statement timeout'))).toBe(false);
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

  test('statement timeouts have their own stable fingerprint', () => {
    expect(infraFingerprint(
      pgErr('57014', 'canceling statement due to statement timeout'))).toBe('db-statement-timeout');
  });

  test('a genuine bug gets NO fingerprint, so its natural grouping is kept', () => {
    expect(infraFingerprint(new Error('Cannot read properties of undefined'))).toBeNull();
    expect(infraFingerprint(pgErr('23505', 'duplicate key'))).toBeNull();
  });
});
