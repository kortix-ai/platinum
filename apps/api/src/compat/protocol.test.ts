import { describe, expect, it } from 'bun:test';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { decodeCursor, encodeCursor, paginationFingerprint, pageSize } from './core/pagination';
import { mintEnvdAccessToken, verifyEnvdAccessToken } from './e2b/accessToken';
import { StartRequestSchema, StartResponseSchema } from './e2b/process_pb';
import type { AuthCtx } from '../auth';

const auth: AuthCtx = {
  orgId: 'org_test', apiKeyId: 'key_test', userId: 'user_test', role: 'org',
  orgRole: 'member', scopes: ['sandboxes:write'],
};

describe('compat pagination', () => {
  it('round-trips an opaque cursor and pins it to its filters', () => {
    const fingerprint = paginationFingerprint({ state: 'running' });
    const cursor = encodeCursor({ offset: 40, fingerprint });
    expect(decodeCursor(cursor, fingerprint)).toBe(40);
    expect(() => decodeCursor(cursor, paginationFingerprint({ state: 'paused' }))).toThrow('invalid or stale');
  });

  it('applies defaults, maximums, and validation', () => {
    expect(pageSize(undefined, 20)).toBe(20);
    expect(pageSize('999', 20, 100)).toBe(100);
    expect(() => pageSize('0', 20)).toThrow('positive integer');
  });
});

describe('sandbox access token', () => {
  it('preserves authorization context and is sandbox-bound', () => {
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
    const token = mintEnvdAccessToken(auth, 'abc123');
    expect(verifyEnvdAccessToken(token, 'abc123')).toEqual(auth);
    expect(verifyEnvdAccessToken(token, 'other')).toBeNull();
    expect(verifyEnvdAccessToken(token + 'x', 'abc123')).toBeNull();
  });

  it('fails closed when no real signing secret is configured', () => {
    delete process.env.PT_COMPAT_TOKEN_SECRET;
    delete process.env.EDGE_HMAC_SECRET;
    delete process.env.ADMIN_TOKEN;
    // Mint refuses, and verify rejects everything — the channel is unusable
    // rather than universally forgeable with the public default secret.
    expect(() => mintEnvdAccessToken(auth, 'abc123')).toThrow();
    expect(verifyEnvdAccessToken('forged.signature', 'abc123')).toBeNull();
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
  });

  // Decode the base64url payload half of `<payload>.<sig>` back to JSON.
  const decodePayload = (token: string) =>
    JSON.parse(Buffer.from(token.slice(0, token.lastIndexOf('.')), 'base64url').toString('utf8'));

  it('defaults the TTL to ~15 minutes', () => {
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
    delete process.env.PT_COMPAT_TOKEN_TTL_MS;
    const before = Date.now();
    const token = mintEnvdAccessToken(auth, 'abc123');
    const after = Date.now();
    const { expiresAt } = decodePayload(token);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(after + 15 * 60 * 1000);
  });

  it('honours the PT_COMPAT_TOKEN_TTL_MS override', () => {
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
    process.env.PT_COMPAT_TOKEN_TTL_MS = '60000';
    const before = Date.now();
    const token = mintEnvdAccessToken(auth, 'abc123');
    const after = Date.now();
    const { expiresAt } = decodePayload(token);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 60_000);
    delete process.env.PT_COMPAT_TOKEN_TTL_MS;
  });

  it('is signed by PT_COMPAT_TOKEN_SECRET ONLY — EDGE_HMAC_SECRET/ADMIN_TOKEN do not unlock it', () => {
    delete process.env.PT_COMPAT_TOKEN_SECRET;
    process.env.EDGE_HMAC_SECRET = 'some-edge-hmac-secret';
    process.env.ADMIN_TOKEN = 'some-admin-token';
    // With PT_COMPAT_TOKEN_SECRET unset the compat secret is the default, so the
    // channel fails closed even though EDGE_HMAC_SECRET / ADMIN_TOKEN are set —
    // those fallbacks were removed.
    expect(() => mintEnvdAccessToken(auth, 'abc123')).toThrow();
    expect(verifyEnvdAccessToken('forged.signature', 'abc123')).toBeNull();
    delete process.env.EDGE_HMAC_SECRET;
    delete process.env.ADMIN_TOKEN;
    process.env.PT_COMPAT_TOKEN_SECRET = 'test-compat-secret';
  });
});

describe('envd auth revalidation', async () => {
  const { envdAuthRowValid } = await import('./e2b/revalidate');
  const now = Date.now();

  it('accepts a live, unrevoked, unexpired key row', () => {
    expect(envdAuthRowValid({ revokedAt: null, expiresAt: null }, now)).toBe(true);
    expect(envdAuthRowValid({ revokedAt: null, expiresAt: new Date(now + 60_000) }, now)).toBe(true);
  });

  it('rejects a missing row', () => {
    expect(envdAuthRowValid(null, now)).toBe(false);
  });

  it('rejects a revoked key row', () => {
    expect(envdAuthRowValid({ revokedAt: new Date(now - 1), expiresAt: null }, now)).toBe(false);
  });

  it('rejects an expired key row', () => {
    expect(envdAuthRowValid({ revokedAt: null, expiresAt: new Date(now - 1) }, now)).toBe(false);
  });
});

describe('envd protobuf descriptors', () => {
  it('decodes the process start request emitted by the SDK', () => {
    const request = create(StartRequestSchema, {
      process: { cmd: 'sh', args: ['-c', 'echo hi'], envs: { TEST: '1' }, cwd: '/tmp' },
    });
    const decoded = fromBinary(StartRequestSchema, toBinary(StartRequestSchema, request));
    expect(decoded.process?.cmd).toBe('sh');
    expect(decoded.process?.args).toEqual(['-c', 'echo hi']);
    expect(decoded.process?.envs.TEST).toBe('1');
  });

  it('encodes stdout and exit events in the expected oneof shape', () => {
    const response = create(StartResponseSchema, {
      event: { event: { case: 'end', value: { exitCode: 7, exited: true, status: 'failed' } } },
    });
    const decoded = fromBinary(StartResponseSchema, toBinary(StartResponseSchema, response));
    expect(decoded.event?.event.case).toBe('end');
    if (decoded.event?.event.case === 'end') expect(decoded.event.event.value.exitCode).toBe(7);
  });
});
