// The audit outbox held 96 rows on us-east for an hour at 1,889 attempts each.
// Three were unshippable; the other 93 were fine and waited behind them. Audit
// is the one record that must not silently stop.
import { test, expect, describe } from 'bun:test';
import { toRow } from './auditOutboxShip';

describe('what the global side will accept', () => {
  test('an empty org becomes NULL, not an empty string', () => {
    // auth.sign_in_failed has no organisation — the caller never authenticated.
    // audit_events.org_id is nullable with a foreign key, and production holds
    // 266k rows with a null org, so absence is expected. "" is not null and is
    // not an organisation either, so the insert is refused forever.
    const r = toRow('aud_1', { action: 'auth.sign_in_failed', orgId: '', actorType: 'user' });
    expect(r.orgId).toBeNull();
  });

  test('a real org is left exactly as it is', () => {
    const r = toRow('aud_2', { orgId: 'org_01KVDMYEB346WAG99JHYHHEP1T' });
    expect(r.orgId).toBe('org_01KVDMYEB346WAG99JHYHHEP1T');
  });

  test('the other id columns get the same treatment', () => {
    const r = toRow('aud_3', { orgId: 'org_x', apiKeyId: '', actorUserId: '', resourceId: '' });
    expect([r.apiKeyId, r.actorUserId, r.resourceId]).toEqual([null, null, null]);
  });

  test('null stays null and absent stays absent', () => {
    const r = toRow('aud_4', { orgId: null });
    expect(r.orgId).toBeNull();
    expect('apiKeyId' in r).toBe(false);
  });

  test('the timestamp is a Date, because the column is not text', () => {
    const r = toRow('aud_5', { createdAt: '2026-09-21T13:54:41.589Z' });
    expect(r.createdAt).toBeInstanceOf(Date);
  });

  test('the row id wins over any id inside the payload', () => {
    const r = toRow('aud_real', { id: 'aud_stale' });
    expect(r.id).toBe('aud_real');
  });
});
