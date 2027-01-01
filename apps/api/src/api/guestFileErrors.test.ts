import { describe, expect, test } from 'bun:test';
import { guestDeleteErrorResponse, guestFileErrorResponse, guestUnreachableResponse, isGuestRoot, isRpcReplyTooLarge, listTooLargeResponse, unreachableLogLine } from './guestFileErrors';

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

describe('unreachableLogLine', () => {
  // prod 2026-11-14 03:08: 13 PUT /files answered 503 in ~35 ms and nothing logged why.
  test('a refused connect names its code and the address it dialed, without the query', () => {
    const e = Object.assign(new Error('Unable to connect. Is the computer able to access the url?'),
      { code: 'ConnectionRefused', path: 'https://10.1.2.3:18048/v1/write?sandbox=sbx_X&token=t' });
    const line = unreachableLogLine('write', 'sbx_01ABC', e);
    expect(line).toStartWith('[file-op] write sbx=sbx_01ABC -> 503 unavailable: ConnectionRefused addr=https://10.1.2.3:18048/v1/write ');
    expect(line).not.toContain('token=');
    expect(line).toContain('Unable to connect');
  });
  test('an error with no code falls back to its name, and its message stays one short line', () => {
    const line = unreachableLogLine('read', 'sbx_9', Object.assign(new Error('vsock proxy 502\n' + 'x'.repeat(400)), { name: 'CrossRegionDialError' }));
    expect(line).toContain('unavailable: CrossRegionDialError vsock proxy 502 x');
    expect(line).not.toContain('\n');
    expect(line.length).toBeLessThan(260);
  });
  test('a bare string still yields a line', () => {
    expect(unreachableLogLine('stat', 'sbx_1', 'socket closed')).toBe('[file-op] stat sbx=sbx_1 -> 503 unavailable: unknown socket closed');
  });
});

describe('a reply over the RPC frame cap', () => {
  // Every text a throw site in invmAgent.ts uses for it.
  const texts = [
    'vsock-rpc proxy 502: oversized framed reply 17000123\n',
    'oversized proxy reply 17000127 > 4+16777216',
    'oversized proxy reply frame 17000123 > 16777216',
    'oversized JSON 17000123 > 16777216',
  ];

  test('is recognised by name or by text', () => {
    for (const t of texts) expect([t, isRpcReplyTooLarge(new Error(t))]).toEqual([t, true]);
    expect(isRpcReplyTooLarge(Object.assign(new Error('x'), { name: 'RpcReplyTooLarge' }))).toBe(true);
    expect(isRpcReplyTooLarge(new Error('vsock-rpc proxy 502: vsock dial: connection refused'))).toBe(false);
    expect(isRpcReplyTooLarge(new Error('vsock-rpc proxy 502: vsock read body: EOF'))).toBe(false);
  });

  test('is not "the host did not answer": no 503', () => {
    for (const t of texts) expect([t, guestUnreachableResponse(new Error(t))]).toEqual([t, null]);
    // The proxy's real outages keep their 503.
    expect(guestUnreachableResponse(new Error('vsock-rpc proxy 502: vsock dial: connection refused'))?.status).toBe(503);
  });

  test('a list over it is 413 list_too_large, not retryable, and names what works instead', () => {
    const m = listTooLargeResponse('/data/many', 16 * 1024 * 1024);
    expect(m.status).toBe(413);
    expect(m.body).toMatchObject({ code: 'list_too_large', retryable: false, max_bytes: 16 * 1024 * 1024 });
    expect(m.body.error).toContain('/data/many');
    expect(m.body.error).toContain('16 MiB');
    expect(m.body.error).toContain('files/find');
    expect(m.body.error).toContain('max=');
    expect(m.body.error).not.toMatch(/retry/i);
  });
});
