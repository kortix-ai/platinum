// Real loopback HTTP/SSE transport, not an injected fetch. This proves SDK
// framing and teardown only; it does not run a guest or certify a live fleet.
import { describe, expect, test } from 'bun:test';
import { createServer, type Socket } from 'node:net';
import { Platinum, ProcessHandle, PlatinumError, type ProcessStreamEvent } from '../src/index.js';

/** A single finite HTTP response. Optional gating makes the SDK consume a CR
 * before its matching LF can reach the socket, independent of TCP coalescing. */
async function withSSE(
  body: string,
  consume: (p: ProcessHandle, release: () => void) => Promise<void>,
  splitAt?: number,
) {
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  let connections = 0;
  let release = () => {};
  const server = createServer(socket => {
    connections++;
    sockets.add(socket);
    // A failure guard for real sockets, not a sleep used to schedule assertions.
    socket.setTimeout(3000, () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    let headers = '';
    const onData = (bytes: Buffer) => {
      headers += bytes.toString('utf8');
      if (!headers.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      requests.push(headers.split('\r\n')[0]);
      socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n`);
      if (splitAt === undefined) {
        socket.end(body);
      } else {
        socket.write(body.slice(0, splitAt));
        release = () => socket.end(body.slice(splitAt));
      }
    };
    socket.on('data', onData);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture listener');
    const client = new Platinum({ token: 'fixture-only', apiUrl: `http://127.0.0.1:${address.port}` });
    await consume(new ProcessHandle(client, 'sbx_fixture', 'p_fixture'), () => release());
    expect(requests).toHaveLength(1);
    const [method, target] = requests[0].split(' ');
    const url = new URL(target, client.apiUrl);
    expect(method).toBe('GET');
    expect(url.pathname).toBe('/v1/sandboxes/sbx_fixture/processes/p_fixture/stream');
    expect(url.searchParams.get('encoding')).toBe('base64');
    expect(connections).toBe(1);
  } finally {
    await Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
      socket.once('close', () => resolve());
      socket.destroy();
    })));
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  expect(sockets.size).toBe(0);
}

const stdoutFrame = 'event: stdout\ndata: {"data":"AMOpCv8=","encoding":"base64","offset":5}\n\n';
const stderrFrame = 'event: stderr\ndata: {"data":"d2Fybg0K","encoding":"base64","offset":6}\n\n';
const exitFrame = 'event: exit\ndata: {"exit_code":7,"stdout_offset":5,"stderr_offset":6}\n\n';

function expectComplete(events: ProcessStreamEvent[]) {
  expect(events.map(event => event.type)).toEqual(['stdout', 'stderr', 'exit']);
  const [out, err, exit] = events;
  if (out.type !== 'stdout' || err.type !== 'stderr' || exit.type !== 'exit') throw new Error('unexpected process events');
  // Independent byte oracle: do not derive expected bytes from the SSE encoder.
  expect(Buffer.from(out.data).toString('hex')).toBe('00c3a90aff');
  expect(Buffer.from(err.data).toString('hex')).toBe('7761726e0d0a');
  expect(out.offset).toBe(5);
  expect(err.offset).toBe(6);
  expect(exit).toEqual({ type: 'exit', exit_code: 7, stdout_offset: 5, stderr_offset: 6 });
}

describe('process.stream HTTP framing', () => {
  for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
    test(`${name} preserves stdout, stderr and the terminal exit without reconnecting`, async () => {
      const body = (': keepalive\n\n' + stdoutFrame + stderrFrame + exitFrame).replaceAll('\n', newline);
      await withSSE(body, async p => {
        const events: ProcessStreamEvent[] = [];
        for await (const event of p.stream({ reconnect: false, signal: AbortSignal.timeout(2000) })) events.push(event);
        expectComplete(events);
      });
    });
  }

  test('a CRLF split across reads is one newline, including mixed line endings', async () => {
    const first = stdoutFrame.replaceAll('\n', '\r\n');
    const body = first + ': keepalive\r\r' + stderrFrame + exitFrame.replaceAll('\n', '\r');
    await withSSE(body, async (p, release) => {
      const events: ProcessStreamEvent[] = [];
      for await (const event of p.stream({ reconnect: false, signal: AbortSignal.timeout(2000) })) {
        events.push(event);
        if (event.type === 'stdout') release();
      }
      expectComplete(events);
    }, first.length - 1);
  });

  test('a CRLF error remains a typed failure, never a successful end or retry', async () => {
    await withSSE('event: error\r\ndata: {"error":"fixture guest lost"}\r\n\r\n', async p => {
      let failure: unknown;
      const events: ProcessStreamEvent[] = [];
      try {
        for await (const event of p.stream({ reconnect: false, signal: AbortSignal.timeout(2000) })) events.push(event);
      } catch (error) {
        failure = error;
      }
      expect(events).toEqual([]);
      expect(failure).toBeInstanceOf(PlatinumError);
      if (!(failure instanceof PlatinumError)) throw new Error('expected typed stream failure');
      expect(failure.code).toBe('process_stream_error');
      expect(failure.message).toContain('fixture guest lost');
    });
  });
});
