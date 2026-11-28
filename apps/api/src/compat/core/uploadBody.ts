// Request bodies the E2B and Daytona planes buffer, bounded like the native ones.
//
// The compat planes are mounted outside the /v1 middleware (server.ts), so the
// native file routes' admission (bodyBudget.ts: a lease for the bytes a request
// holds in memory) never reached them: a compat file upload was buffered whole,
// up to Bun's 128 MiB request cap, with no admission at all, as many at once as
// an org cared to send, and only then handed to the native write (which admits
// its own spool). An upload now holds a body-budget lease while it is buffered
// and written: its declared length up front, or, with none declared, the
// pre-charge grown chunk by chunk as the bytes arrive (the native spool's rule,
// so ten undeclared bodies cannot reserve the whole budget). Past the budget it
// is 503 with Retry-After semantics, exactly what a native upload answers.
//
// An envd RPC message (process start, stdin, signals, filesystem calls) is read
// through the /v1 JSON cap: the native equivalents are JSON routes held to it.
import {
  acquireBodyBudget, BodyBudgetExhausted, BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, type BodyBudgetLease,
} from '../../bodyBudget';
import { JsonBodyTooLargeError, readBytesCapped, v1JsonMaxBytes } from '../../jsonBodyCap';
import { MAX_REQUEST_BODY_BYTES } from '../../limits';
import { CompatError } from './sandboxService';

const atCapacity = () => new CompatError(503, 'the control plane is at capacity; retry shortly', 'unavailable');

async function admit(bytes: number): Promise<BodyBudgetLease> {
  try { return await acquireBodyBudget(bytes); }
  catch (e) { if (e instanceof BodyBudgetExhausted) throw atCapacity(); throw e; }
}

/**
 * Reads an upload's body under a body-budget lease of `factor` times its bytes
 * (a multipart body is held as its bytes and again as the parsed parts) and
 * runs `use` with the bytes while the lease is held. The lease ends when `use`
 * settles, or at once if the read fails.
 */
export async function withAdmittedBody<T>(req: Request, factor: number, use: (bytes: Uint8Array) => Promise<T>): Promise<T> {
  const raw = req.headers.get('content-length');
  const declared = raw === null || raw.trim() === '' ? NaN : Number(raw);
  const known = Number.isSafeInteger(declared) && declared >= 0;
  if (known && declared > MAX_REQUEST_BODY_BYTES) {
    throw new CompatError(413, `request body over ${MAX_REQUEST_BODY_BYTES} bytes`, 'payload_too_large');
  }
  const lease = await admit(known ? Math.max(1, declared * factor) : BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  try {
    const bytes = await readGrowing(req, lease, factor);
    return await use(bytes);
  } catch (e) {
    if (e instanceof BodyBudgetExhausted) throw atCapacity();
    throw e;
  } finally {
    lease();
  }
}

// The body's bytes, the lease grown ahead of them (doubling, so a big body
// settles a few dozen times, not once per chunk). Never past Bun's request cap.
async function readGrowing(req: Request, lease: BodyBudgetLease, factor: number): Promise<Uint8Array> {
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let seen = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.byteLength;
      if (seen > MAX_REQUEST_BODY_BYTES) {
        throw new CompatError(413, `request body over ${MAX_REQUEST_BODY_BYTES} bytes`, 'payload_too_large');
      }
      const need = seen * factor;
      if (need > lease.heldBytes) lease.settle(Math.min(Math.max(need, lease.heldBytes * 2), MAX_REQUEST_BODY_BYTES * factor));
      chunks.push(value);
    }
  } catch (e) {
    chunks.length = 0;
    reader.cancel().catch(() => {});
    throw e;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

/** An envd RPC message, read no further than the /v1 JSON cap. */
export async function readRpcBody(req: Request): Promise<Uint8Array> {
  try { return await readBytesCapped(req, v1JsonMaxBytes()); }
  catch (e) {
    if (e instanceof JsonBodyTooLargeError) throw new CompatError(413, `request body over ${e.maxBytes} bytes`, 'payload_too_large');
    throw e;
  }
}
