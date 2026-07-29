import { describe, expect, test } from 'bun:test';

describe('edge request URL parsing', () => {
  test('accepts the origin-form URL sent by direct host health probes', () => {
    const url = new URL('/?probe=1', 'http://localhost');
    expect(url.pathname).toBe('/');
    expect(url.searchParams.get('probe')).toBe('1');
  });

  test('preserves an absolute inbound URL', () => {
    const url = new URL('https://3000-abc.sbx.example.test/path?q=ok', 'http://localhost');
    expect(url.hostname).toBe('3000-abc.sbx.example.test');
    expect(url.pathname).toBe('/path');
    expect(url.searchParams.get('q')).toBe('ok');
  });
});
