// Read and throw away the body of a request we are refusing, so the refusal
// actually reaches the client.
//
// Answering before the body is read makes the server close the connection while
// the client is still sending. Clients that send the whole body before reading
// (Python's urllib and requests, most SDK stacks) then fail on the write with
// ECONNRESET and never see the answer; behind Cloudflare the same request comes
// back as a 502 page. curl alone stops sending when the early answer arrives,
// which is why the volume API's 413 looked fine by hand. Measured 2026-10-16:
// a 64 MiB + 1 byte PUT to /v1/volumes/:v/files/content answered 413 to curl and
// 502 to urllib, every time (giga volume.deep.single_write_cap_413).
//
// Bounded twice: at most maxBytes are read (Bun.serve's maxRequestBodySize cuts
// anything larger before a handler runs), and at most timeoutMs are spent, so a
// client trickling bytes cannot hold the handler. Past either bound the body is
// cancelled and the connection closes, as it did before.
import type { Context } from 'hono';
import { MAX_REQUEST_BODY_BYTES } from './limits';

export async function discardUnreadBody(
  req: Request,
  opts: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<void> {
  const body = req.body;
  if (!body || req.bodyUsed || body.locked) return;
  const maxBytes = opts.maxBytes ?? MAX_REQUEST_BODY_BYTES;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const reader = body.getReader();
  let seen = 0;
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); }),
      ]);
      clearTimeout(timer);
      if (!r || r.done) break;
      seen += r.value.byteLength;
      if (seen > maxBytes) break;
    }
  } catch {
    // The client went away mid-body: nothing left to answer.
  } finally {
    reader.cancel().catch(() => {});
  }
}

// Wrap a handler that may refuse before reading its body: any 4xx/5xx it
// returns waits for the unread body to be discarded first. A handler that read
// (or is streaming) the body is untouched.
export function drainBeforeRefusal(handler: (c: Context<any, any, any>) => Promise<Response>) {
  return async (c: Context<any, any, any>): Promise<Response> => {
    const res = await handler(c);
    if (res.status >= 400) await discardUnreadBody(c.req.raw);
    return res;
  };
}
