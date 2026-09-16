import { expect, test } from 'bun:test';
import net from 'node:net';
import { createDirectResponseBridge } from './directResponse';

function readRaw(port: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write('GET /range HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    });
    socket.setTimeout(3_000, () => socket.destroy(new Error('raw response timed out')));
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => resolve(Buffer.concat(chunks)));
    socket.on('error', reject);
  });
}

function decodeChunked(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = raw.indexOf('\r\n', offset, 'latin1');
    expect(lineEnd).toBeGreaterThanOrEqual(offset);
    const sizeText = raw.subarray(offset, lineEnd).toString('ascii');
    expect(sizeText).toMatch(/^[0-9a-f]+(?:;.*)?$/i);
    const size = Number.parseInt(sizeText, 16);
    offset = lineEnd + 2;
    if (size === 0) {
      // The zero-size chunk is followed by an empty trailer section here.
      expect(raw.subarray(offset, offset + 2).toString('latin1')).toBe('\r\n');
      expect(offset + 2).toBe(raw.length);
      return Buffer.concat(out);
    }
    expect(offset + size + 2).toBeLessThanOrEqual(raw.length);
    out.push(raw.subarray(offset, offset + size));
    offset += size;
    expect(raw.subarray(offset, offset + 2).toString('latin1')).toBe('\r\n');
    offset += 2;
  }
}

test('a bounded direct range response has valid chunked framing and authoritative range metadata', async () => {
  const first = Buffer.from('range-');
  const second = Buffer.from('bytes');
  const expected = Buffer.concat([first, second]);
  let settled = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      const bridge = createDirectResponseBridge({ onSettled: () => settled++ });
      bridge.write(first);
      bridge.write(second);
      bridge.close();
      return new Response(bridge.stream, {
        status: 206,
        headers: {
          // Bun's direct HTTP sink owns framing. With more than one bounded
          // write it sends standard chunked HTTP/1.1, so the range metadata is
          // the stable size contract and no contradictory Content-Length leaks.
          'content-length': String(expected.byteLength),
          'content-type': 'application/octet-stream',
          'x-total-bytes': '64',
          'x-pt-eof': 'false',
          'x-pt-mode': '644',
        },
      });
    },
  });
  try {
    const port = server.port;
    if (port == null) throw new Error('fixture server did not bind a port');
    const raw = await readRaw(port);
    const split = raw.indexOf('\r\n\r\n', 0, 'latin1');
    expect(split).toBeGreaterThan(0);
    const head = raw.subarray(0, split).toString('latin1').toLowerCase();
    expect(head).toContain('http/1.1 206');
    expect(head).toContain('transfer-encoding: chunked');
    expect(head).not.toContain('content-length:');
    expect(head).toContain('x-total-bytes: 64');
    expect(head).toContain('x-pt-eof: false');
    expect(head).toContain('x-pt-mode: 644');
    expect(decodeChunked(raw.subarray(split + 4))).toEqual(expected);
    expect(settled).toBe(1);
  } finally {
    server.stop(true);
  }
});
