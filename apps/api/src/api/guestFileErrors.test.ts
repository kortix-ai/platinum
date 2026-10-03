import { describe, expect, test } from 'bun:test';
import { guestDeleteErrorResponse } from './guestFileErrors';

describe('guestDeleteErrorResponse', () => {
  test('a non-empty directory without recurse is a 409, not a 500', () => {
    const r = guestDeleteErrorResponse('/work', 'remove /work: directory not empty');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('directory_not_empty');
    expect(r.body.error).toContain('recurse=true');
  });
  test('a missing path is a 404 and anything unrecognised stays a 500', () => {
    expect(guestDeleteErrorResponse('/x', 'remove /x: no such file or directory').status).toBe(404);
    expect(guestDeleteErrorResponse('/x', 'refusing').status).toBe(500);
  });
});
