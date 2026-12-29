// One server-sent-events connection, as the JSON of each frame. Reconnecting is
// the caller's: only it knows which event it has handled.

import { errorFromResponse } from './errors.js';
import type { Platinum } from './index.js';

/** The server ends a connection by itself (within 30 minutes); this only catches one that stalled. */
const CONNECTION_MS = 31 * 60_000;

export async function* sseFrames(
  client: Platinum, path: string, query: Record<string, string | number | undefined>, signal?: AbortSignal,
): AsyncGenerator<any, void, unknown> {
  const ctl = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Also ends a read under a fetch that does not follow the signal into the body.
  const abort = () => { ctl.abort(); reader?.cancel().catch(() => {}); };
  const timer = setTimeout(abort, CONNECTION_MS);
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort);
  try {
    const res = await client.requestOnce<Response>('GET', path, undefined, { query, rawResponse: true, signal: ctl.signal });
    if (!res.ok) throw errorFromResponse('GET', path, res.status, await res.json().catch(() => null));
    const body = (reader = res.body!.getReader());
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await body.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split('\n\n');
      buf = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split('\n').find((l) => l.startsWith('data:'));
        if (data) yield JSON.parse(data.slice(5));   // no data: a keepalive
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    ctl.abort();
    reader?.cancel().catch(() => {});
  }
}
