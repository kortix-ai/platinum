// A write that cannot fit through the host proxy is refused whole and at once,
// never truncated. Prod 2026-09-16 17:27Z: a 24 MiB PUT hung 97 s, answered 500
// (504 at Caddy), and left 16,777,141 bytes on the guest.
import { test, expect } from 'bun:test';
import { assertWriteFitsTransport, maxWriteFilePayloadBytes, WriteTooLargeForTransport, VSOCK_RPC_PROXY_MAX_REQUEST_BYTES, WRITE_FILE_HEADER_ROOM_BYTES } from './invmAgent';

test('the payload limit is the proxy cap minus header room', () => {
  expect(maxWriteFilePayloadBytes()).toBe(VSOCK_RPC_PROXY_MAX_REQUEST_BYTES - WRITE_FILE_HEADER_ROOM_BYTES);
  expect(VSOCK_RPC_PROXY_MAX_REQUEST_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
});

test('a payload at the limit passes; one byte over is refused with the limit in the error', () => {
  const max = maxWriteFilePayloadBytes();
  expect(() => assertWriteFitsTransport(max)).not.toThrow();
  expect(() => assertWriteFitsTransport(0)).not.toThrow();
  try { assertWriteFitsTransport(max + 1); throw new Error('did not throw'); }
  catch (e: any) {
    expect(e).toBeInstanceOf(WriteTooLargeForTransport);
    expect(e.code).toBe('payload_too_large');
    expect(e.maxBytes).toBe(max);
    expect(e.bytes).toBe(max + 1);
    expect(e.message).toContain(String(max));
  }
});
