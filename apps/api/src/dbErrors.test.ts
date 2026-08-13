// Pins the line between "infrastructure refused us" and "we have a bug".
//
// This matters in both directions. Miss a read-only error and one PlanetScale
// window pages dozens of times (2026-08-04: ~31/min across the reconciler,
// seed-baker, leader lease, billing and host-health). Match too eagerly and a
// real application bug gets filed as infrastructure and never looked at — which
// is why the message fallback is anchored rather than a substring search.

import { test, expect, describe } from 'bun:test';
import {
  DatabaseOutageGate,
  infraFingerprint,
  isHardDbUnavailableError,
  isReadOnlyDbError,
  isTransientDbConnectionError,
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

  test('direct endpoint reachability errors are recognised', () => {
    for (const c of ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']) {
      expect(isTransientDbConnectionError(pgErr(c, 'x'))).toBe(true);
      expect(isHardDbUnavailableError(pgErr(c, 'x'))).toBe(true);
    }
    expect(isHardDbUnavailableError(new Error('connect ECONNREFUSED 127.0.0.1:5432'))).toBe(true);
  });

  test('managed PostgreSQL restart and promotion states are hard outages', () => {
    for (const c of ['57P01', '57P02', '57P03']) {
      const error = pgErr(c, 'terminating connection due to administrator command');
      expect(isTransientDbConnectionError(error)).toBe(true);
      expect(isHardDbUnavailableError(error)).toBe(true);
    }
    expect(isTransientDbConnectionError(pgErr('57014', 'canceling statement due to user request'))).toBe(false);
    expect(isHardDbUnavailableError(pgErr('57014', 'canceling statement due to user request'))).toBe(false);
  });

  test('a stale pooler connection does not claim the whole endpoint is down', () => {
    expect(isTransientDbConnectionError(pgErr('CONNECTION_ENDED', 'x'))).toBe(true);
    expect(isHardDbUnavailableError(pgErr('CONNECTION_ENDED', 'x'))).toBe(false);
    expect(isHardDbUnavailableError(pgErr('CONNECT_TIMEOUT', 'x'))).toBe(false);
  });

  test('a read-only error is not a connection drop', () => {
    // They get different HTTP answers and different runbooks; conflating them
    // would send someone hunting a network fault during a failover.
    expect(isTransientDbConnectionError(pgErr('25006', 'cannot execute INSERT in a read-only transaction'))).toBe(false);
  });
});

describe('hard-outage mutation gate', () => {
  test('blocks unsafe methods only for the rolling outage window', () => {
    const gate = new DatabaseOutageGate(3_000);
    gate.trip(10_000);
    expect(gate.blocks('POST', 10_001)).toBe(true);
    expect(gate.blocks('PATCH', 12_999)).toBe(true);
    expect(gate.blocks('GET', 10_001)).toBe(false);
    expect(gate.blocks('HEAD', 10_001)).toBe(false);
    expect(gate.blocks('POST', 13_000)).toBe(false);
  });

  test('a later refusal rolls the window forward', () => {
    const gate = new DatabaseOutageGate(3_000);
    gate.trip(10_000);
    gate.trip(12_000);
    expect(gate.blocks('DELETE', 14_999)).toBe(true);
    expect(gate.blocks('DELETE', 15_000)).toBe(false);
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
