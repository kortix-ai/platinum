// A volume file read that is never short. The server streams the body with
// its exact length in X-Pt-Content-Length (a streamed response carries no
// Content-Length) and the commit it read in X-Pt-Commit. When the connection
// breaks, or the body ends before that length, the read resumes with a Range
// request against the same commit, so every byte comes from one version of
// the file. What still cannot be completed errors: a truncated file never
// reads as a whole one.

import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from './errors.js';

/**
 * `attempts`: resumes in a row, with no bytes gained between them, before a
 * read fails. `backoffMs`: wait before the second and later ones, times the
 * attempt (a gateway whose host agent restarts is back within seconds).
 */
export const readResume = { attempts: 5, backoffMs: 1000 };

const retryable = (e: unknown) => e instanceof PlatinumConnectionError || e instanceof PlatinumTimeoutError
  || (e instanceof PlatinumError && (e.status >= 500 || e.status === 429));

/**
 * `first`'s body, length-checked and resumed. `reopen(commit, done, left)`
 * returns the 206 for the `left` bytes after the first `done`. A response
 * without the length header (an older server) passes through unchanged.
 */
export function resumableBody(
  first: Response,
  reopen: (commit: string, done: number, left: number) => Promise<Response>,
  what: string,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> | null {
  const declared = first.headers.get('x-pt-content-length');
  const expected = declared === null ? NaN : Number(declared);
  if (!first.body || !Number.isSafeInteger(expected) || expected < 0) return first.body;
  const commit = first.headers.get('x-pt-commit');
  let reader = first.body.getReader();
  let got = 0;
  let resumes = 0; // in a row, with no bytes gained
  const pull = async (c: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    let why: string;
    let cause: unknown;
    try {
      const r = await reader.read();
      if (!r.done) {
        got += r.value.byteLength;
        if (got > expected) {
          reader.cancel().catch(() => {});
          return c.error(new PlatinumConnectionError(null, `${what}: the server sent more than the ${expected} bytes it declared`));
        }
        if (r.value.byteLength) resumes = 0;
        return c.enqueue(r.value);
      }
      if (got === expected) return c.close();
      why = `the body ended after ${got} of ${expected} bytes`;
    } catch (e) {
      why = `the connection broke after ${got} of ${expected} bytes`;
      cause = e;
    }
    reader.cancel().catch(() => {});
    for (;;) {
      if (signal?.aborted) return c.error(signal.reason ?? cause);
      if (resumes >= readResume.attempts || !commit) {
        return c.error(new PlatinumConnectionError(null, `${what}: ${why}${resumes ? ` (resumed ${resumes} times)` : ''}`, cause));
      }
      if (resumes > 0) await new Promise((ok) => setTimeout(ok, readResume.backoffMs * resumes));
      resumes++;
      let res: Response;
      try {
        res = await reopen(commit, got, expected - got);
      } catch (e) {
        if (!retryable(e)) return c.error(e);
        why += `; resuming failed: ${e instanceof Error ? e.message : String(e)}`;
        cause = e;
        continue;
      }
      const left = Number(res.headers.get('x-pt-content-length'));
      if (res.status !== 206 || left !== expected - got || !res.body) {
        res.body?.cancel().catch(() => {});
        return c.error(new PlatinumConnectionError(null, `${what}: ${why}, and resuming it answered ${res.status} with ${left} bytes`));
      }
      reader = res.body.getReader();
      // Pull again from the resumed body: a pull must enqueue, close or error.
      return pull(c);
    }
  };
  return new ReadableStream<Uint8Array>({ pull, cancel: (reason) => reader.cancel(reason) });
}
