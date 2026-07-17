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
