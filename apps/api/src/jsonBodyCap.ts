// A size cap on the JSON a /v1 handler parses.
//
// /api/auth/* has its own 1 MiB cap (auth/bodyLimit.ts) and sandbox create its
// own 1 MiB check, but every other /v1 route that calls `c.req.json()` (about
// 160 of them) read and parsed up to Bun.serve's maxRequestBodySize, 128 MiB,
// whatever the route expected: four short fields or one. Parsing is on the CP's
// single Bun thread, so an org at its write budget, or many free orgs, could
// keep it in GC and JSON.parse while every tenant waits.
//
// Only what `c.req.json()` reads is capped. Routes that stream or buffer a raw
// body (file and volume writes, worker bundles, the Stripe and git-push
// webhooks' text, inference passthrough) never call it, so their own limits
// are untouched. The cap applies to tenant credentials and to callers with none
// (the public /v1 routes); host agents, cache nodes and platform admins keep
// the old ceiling (a busy host's heartbeat is not a tenant's to shape).
// /v1/inference is not held to this cap (its JSON carries base64 audio and
// images) but to its own, inferenceJsonMaxBytes, which api/inference.ts reads
// its bodies through.
//
// An over-cap body never reaches JSON.parse: a declared Content-Length over the
// cap is refused before a byte is buffered, a chunked one once the count passes
// it. The rest of the body is then read and thrown away (drainBody.ts says why),
// and the parse rejects with JsonBodyTooLargeError, which apiOnError answers
// 413. A handler that turns a failed parse into `{}` sees `{}`: exactly what
// the caller could have sent, and nothing was buffered.
import type { Context, Next } from 'hono';
import { discardUnreadBody } from './drainBody';
import { MAX_REQUEST_BODY_BYTES } from './limits';

/** Largest JSON body a tenant /v1 handler parses (16x the sandbox create cap). */
export const V1_JSON_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;

export function v1JsonMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_V1_JSON_MAX_BYTES);
  return Number.isFinite(n) && n >= 64 * 1024 ? Math.floor(n) : V1_JSON_MAX_BYTES_DEFAULT;
}

/**
 * Largest body a /v1/inference handler reads (chat completions, the GPU-box
 * passthrough, speech). It parsed up to Bun's 128 MiB request cap before any
 * spend gate ran: ten parallel ~100 MB bodies from a zero-balance org cost the
 * CP thread ~3x their size each and then got a 402.
 */
export const V1_INFERENCE_JSON_MAX_BYTES_DEFAULT = 32 * 1024 * 1024;

/** PT_V1_INFERENCE_JSON_MAX_BYTES; anything non-numeric or under 1 MiB is the default. */
export function inferenceJsonMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_V1_INFERENCE_JSON_MAX_BYTES);
  return Number.isFinite(n) && n >= 1024 * 1024 ? Math.floor(n) : V1_INFERENCE_JSON_MAX_BYTES_DEFAULT;
}

export class JsonBodyTooLargeError extends Error {
  override readonly name = 'JsonBodyTooLargeError';
  readonly code = 'payload_too_large';
  constructor(readonly maxBytes: number) {
    super(`request body over ${maxBytes} bytes`);
  }
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Whether this request's JSON is held to the cap (see the header). */
export function jsonCapApplies(path: string, role: string | undefined): boolean {
  if (path === '/v1/inference' || path.startsWith('/v1/inference/')) return false;
  return role === undefined || role === 'org';
}

/** Reads the body as UTF-8 text, refusing past maxBytes (declared or counted). */
export async function readTextCapped(req: Request, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBytesCapped(req, maxBytes));
}

/**
 * Reads the body's bytes, refusing past maxBytes: a declared Content-Length
 * over it before a byte is buffered, a chunked body once the count passes it.
 * Either way the rest is read and thrown away (drainBody.ts says why) and it
 * rejects with JsonBodyTooLargeError, which apiOnError answers 413.
 */
export async function readBytesCapped(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardUnreadBody(req);
    throw new JsonBodyTooLargeError(maxBytes);
  }
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > maxBytes) {
      chunks.length = 0;
      await drainRest(reader, seen);
      throw new JsonBodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

// The rest of a body already being read, thrown away so the 413 reaches the
// client (discardUnreadBody's bounds: Bun's request cap and 30 s), then cancelled.
async function drainRest(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }, seen: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  try {
    while (seen <= MAX_REQUEST_BODY_BYTES) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), left); }),
      ]);
      clearTimeout(timer);
      if (!r || r.done) break;
      seen += r.value?.byteLength ?? 0;
    }
  } catch {
    // the client went away mid-body
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Middleware: from here on, `c.req.json()` on an unsafe method reads through
 * readTextCapped. Hono parses JSON from its cached text body (bodyCache.text),
 * so seeding that cache keeps text()/arrayBuffer() after json() working, and
 * a route that reads the raw body itself is never touched.
 */
export function jsonBodyCap(maxBytes: () => number = v1JsonMaxBytes) {
  return async (c: Context, next: Next) => {
    if (!SAFE.has(c.req.method)) {
      const req = c.req as any;
      const parse = req.json.bind(req) as () => Promise<any>;
      req.json = () => {
        const auth = c.get('auth' as never) as { role?: string } | undefined;
        if (Object.keys(req.bodyCache).length === 0 && jsonCapApplies(c.req.path, auth?.role)) {
          req.bodyCache.text = readTextCapped(c.req.raw, maxBytes());
        }
        return parse();
      };
    }
    await next();
  };
}
