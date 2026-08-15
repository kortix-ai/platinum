import { describe, expect, test } from 'bun:test';
import { envdScopeAllowed, requiredEnvdAction } from './envdScope';

describe('envd semantic scope mapping', () => {
  test('read-only operations stay read even though Connect RPC uses POST', () => {
    expect(requiredEnvdAction('POST', '/process.Process/List')).toBe('read');
    expect(requiredEnvdAction('POST', '/process.Process/Connect')).toBe('read');
    expect(requiredEnvdAction('POST', '/filesystem.Filesystem/Stat')).toBe('read');
    expect(requiredEnvdAction('GET', '/files')).toBe('read');
  });

  test('execution, stdin, signals, and file mutation require write', () => {
    for (const path of [
      '/process.Process/Start', '/process.Process/SendInput', '/process.Process/SendSignal',
      '/process.Process/CloseStdin', '/process.Process/Update',
      '/filesystem.Filesystem/MakeDir', '/filesystem.Filesystem/Move', '/filesystem.Filesystem/Remove',
    ]) expect(requiredEnvdAction('POST', path)).toBe('write');
    expect(requiredEnvdAction('POST', '/files')).toBe('write');
  });

  test('sandboxes:read cannot execute but can inspect', () => {
    const auth = { role: 'org', scopes: ['sandboxes:read'] };
    expect(envdScopeAllowed(auth, 'read')).toBe(true);
    expect(envdScopeAllowed(auth, 'write')).toBe(false);
  });
});
