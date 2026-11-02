import { describe, expect, test } from 'bun:test';
import { guestDeleteErrorResponse, guestFileErrorResponse, isGuestRoot } from './guestFileErrors';

describe('guestDeleteErrorResponse', () => {
  test('a non-empty directory without recurse is a 409, not a 500', () => {
    const r = guestDeleteErrorResponse('/work', 'remove /work: directory not empty');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('directory_not_empty');
    expect(r.body.error).toContain('recurse=true');
  });
  test('a missing path is a 404 and anything unrecognised stays a 500', () => {
    expect(guestDeleteErrorResponse('/x', 'remove /x: no such file or directory').status).toBe(404);
    expect(guestDeleteErrorResponse('/x', 'vsock: connection reset').status).toBe(500);
  });
  test("the agent's root refusal is the caller's mistake: 400 root_delete_refused, not 500", () => {
    // giga files.deep.misuse_is_4xx_not_500: DELETE /files?path=/&recurse=true answered 500 "refusing".
    const r = guestDeleteErrorResponse('/', 'refusing');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('root_delete_refused');
  });
});

describe('guestFileErrorResponse', () => {
  test('a regular file where a directory should be is 409 not_a_directory', () => {
    // mkdir <file>/sub and PUT <file>/child — both answered 500 before.
    const r = guestFileErrorResponse('mkdir', '/root/f/sub', 'mkdir /root/f: not a directory');
    expect(r?.status).toBe(409);
    expect(r?.body.code).toBe('not_a_directory');
  });
  test('writing onto a directory is 409 not_a_file', () => {
    const r = guestFileErrorResponse('write', '/root/d', 'open /root/d: is a directory');
    expect(r?.status).toBe(409);
    expect(r?.body.code).toBe('not_a_file');
  });
  test('missing and forbidden paths keep their codes; a real fault maps to nothing', () => {
    expect(guestFileErrorResponse('mkdir', '/x', 'mkdir /x: no such file or directory')?.body.code).toBe('path_not_found');
    expect(guestFileErrorResponse('mkdir', '/proc/x', 'mkdir /proc/x: read-only file system')?.status).toBe(403);
    expect(guestFileErrorResponse('mkdir', '/x', 'agent rpc timed out')).toBeNull();
  });
});

describe('a full guest disk', () => {
  test('ENOSPC naming the written path is 507 disk_full with how to grow the disk', () => {
    // giga load.disk_pressure phase A: PUT /files onto a full disk answered 500 "internal".
    const r = guestFileErrorResponse('write', '/root/after-full.txt', 'write /root/after-full.txt: no space left on device');
    expect(r?.status).toBe(507);
    expect(r?.body.code).toBe('disk_full');
    expect(r?.body.error).toContain('/resize');
  });
  test('a parent directory named by the guest counts; quota exhaustion too', () => {
    expect(guestFileErrorResponse('mkdir', '/root/a/b', 'mkdir /root/a: no space left on device')?.body.code).toBe('disk_full');
    expect(guestFileErrorResponse('write', '/home/u/f', 'write /home/u/f: disk quota exceeded')?.status).toBe(507);
  });
  test('the same words from the host or the transport stay a platform fault', () => {
    expect(guestFileErrorResponse('write', '/root/x', 'spool: write /var/lib/platinum/file-upload-spool/u1: no space left on device')).toBeNull();
    expect(guestFileErrorResponse('write', '/root/x', 'no space left on device')).toBeNull();
  });
});

describe('isGuestRoot', () => {
  test('every spelling of / is the root', () => {
    for (const p of ['/', '//', '///', '/.', '/./', '.', './', '/tmp/..']) expect(isGuestRoot(p)).toBe(true);
  });
  test('anything below it is not', () => {
    for (const p of ['/tmp', '//tmp', '/root/', 'tmp', './x']) expect(isGuestRoot(p)).toBe(false);
  });
});
