// /v1/browsers/extensions: an organization's Chrome extensions (browsers/extensions.ts).
// Mounted inside browsersRoute ahead of its /:id routes, so it sits behind the same
// flags.browsers_enabled gate and `extensions` is never read as a browser id.
//
// POST takes the extension as the body: a CRX or a zip, raw (application/zip,
// application/x-chrome-extension or application/octet-stream, with ?name= and
// ?allow_permissions=a,b) or as multipart/form-data (a `file` part, and `name` and
// `allow_permissions` fields). At most EXTENSION_MAX_BYTES, refused 413 past it before it is
// buffered, and all of it within uploadBodyMs, refused 408 past it. Scopes come from the /v1
// gate: reads need browsers:read, upload and delete browsers:write. Every upload and delete is
// audited.

import { Hono } from 'hono';
import { audit } from '../audit';
import type { AuthCtx } from '../auth';
import { BrowserError } from '../browsers/service';
import { EXTENSION_MAX_BYTES, createExtension, deleteExtension, getExtension, listExtensions } from '../browsers/extensions';
import { readBytesCapped, JsonBodyTooLargeError } from '../jsonBodyCap';
import { discardUnreadBody } from '../drainBody';

// Uploads read and pack on zlib's thread pool (extensions.ts), and are few: one at a time per
// organization, from its first byte to its answer, and four parsed at a time per control plane,
// so one org cannot keep the pool busy for the others. A parse slot is taken only once the body
// is in, and the body must be in within uploadBodyMs: a client that trickles its body holds its
// own organization's slot for that long at most, and never the control plane's (review of #4055:
// four slow bodies held every upload slot of a node for as long as they kept sending).
export const UPLOADS_PER_ORG = 1;
export const UPLOADS_PER_NODE = 4;
const inflight = new Map<string, number>();
let parsing = 0;
const BUSY_RETRY_S = 5;
/** How long the whole body may take: 10 MiB in 120 s is 0.7 Mbit/s. PT_EXTENSION_UPLOAD_BODY_MS (tests). */
export const UPLOAD_BODY_MS_DEFAULT = 120_000;
export function uploadBodyMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PT_EXTENSION_UPLOAD_BODY_MS);
  return Number.isFinite(n) && n > 0 ? n : UPLOAD_BODY_MS_DEFAULT;
}
class UploadTimeout extends Error {}

/** `req` with a body that fails with UploadTimeout once `ms` have passed since now (the original
 *  is cancelled then, so the connection does not stay held). */
function withDeadline(req: Request, ms: number): Request {
  const body = req.body;
  if (!body) return req;
  const src = body.getReader();
  const end = Date.now() + ms;
  const timed = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([src.read(), new Promise<null>((res) => { timer = setTimeout(() => res(null), Math.max(0, end - Date.now())); })]);
      clearTimeout(timer);
      if (!r) { src.cancel().catch(() => {}); ctl.error(new UploadTimeout()); return; }
      if (r.done) ctl.close(); else ctl.enqueue(r.value);
    },
    cancel: (why) => src.cancel(why),
  });
  return new Request(req.url, { method: req.method, headers: req.headers, body: timed, duplex: 'half' } as RequestInit);
}

const busy = async (c: any) => {
  await discardUnreadBody(c.req.raw);
  c.header('Retry-After', String(BUSY_RETRY_S));
  return c.json({ error: 'another extension upload is in progress; try again in a few seconds', code: 'extension_upload_busy' }, 429);
};

async function answer(c: any, fn: () => Promise<unknown>, okStatus = 200) {
  try { return c.json(await fn(), okStatus); }
  catch (e) {
    if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
    throw e;
  }
}

const on = (id: string | null, ok: boolean, metadata?: Record<string, unknown>) =>
  ({ resourceType: 'browser_extension', resourceId: id, status: ok ? 'ok' as const : 'error' as const, ...(metadata ? { metadata } : {}) });

const list = (v: unknown) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

/** The upload and its options, from a raw body or a multipart form. Multipart's own overhead is
 *  allowed for (64 KiB); the file part is held to EXTENSION_MAX_BYTES by parseExtension. */
async function readUpload(c: any): Promise<{ bytes: Buffer; name?: string; allow: string[] }> {
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  const req = withDeadline(c.req.raw, uploadBodyMs());
  if (type.startsWith('multipart/form-data')) {
    const raw = await readBytesCapped(req, EXTENSION_MAX_BYTES + 64 * 1024);
    const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': c.req.header('content-type') }, body: raw }).formData()
      .catch(() => { throw new BrowserError(400, 'bad_request', 'the multipart body could not be read'); });
    const file = form.get('file');
    if (!file || typeof file === 'string') throw new BrowserError(400, 'bad_request', 'multipart: a `file` part with the CRX or zip is required');
    const name = form.get('name');
    return { bytes: Buffer.from(await file.arrayBuffer()), name: typeof name === 'string' ? name : undefined, allow: list(form.get('allow_permissions')) };
  }
  const bytes = Buffer.from(await readBytesCapped(req, EXTENSION_MAX_BYTES));
  return { bytes, name: c.req.query('name'), allow: list(c.req.query('allow_permissions')) };
}

export const browserExtensionsRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/', async (c) => {
    const org = c.get('auth').orgId;
    let res: Response;
    if ((inflight.get(org) ?? 0) >= UPLOADS_PER_ORG) res = await busy(c);
    else {
      inflight.set(org, (inflight.get(org) ?? 0) + 1);
      try { res = await uploadExtension(c); }
      finally {
        const n = (inflight.get(org) ?? 1) - 1;
        if (n > 0) inflight.set(org, n); else inflight.delete(org);
      }
    }
    // One audit row per upload, here in the route (api/audit-coverage.test.ts reads it): the stored
    // extension's id and digest, or the refusal's code.
    const ok = res.status < 400;
    const body = await res.clone().json().catch(() => null) as Record<string, any> | null;
    await audit(c, 'browser.extension_create', on(ok ? body?.id ?? null : null, ok, ok && body ? {
      chrome_id: body.chrome_id, version: body.version, sha256: body.sha256,
      ...(body.allowed_permissions?.length ? { allowed_permissions: body.allowed_permissions } : {}),
    } : typeof body?.code === 'string' ? { code: body.code } : undefined));
    return res;
  })

  .get('/', async (c) => {
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50') || 50, 1), 200);
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0') || 0, 0);
    return c.json(await listExtensions(c.get('auth'), limit, offset));
  })

  .get('/:id', (c) => answer(c, () => getExtension(c.get('auth'), c.req.param('id'))))

  .delete('/:id', async (c) => {
    const id = c.req.param('id');
    const res = await answer(c, () => deleteExtension(c.get('auth'), id));
    await audit(c, 'browser.extension_delete', on(id, res.status < 400));
    return res;
  });

/** POST /: read, check and store one upload, answered (the route above holds its org's slot and
 *  audits the answer; this takes a parse slot once the body is in). */
async function uploadExtension(c: any): Promise<Response> {
  let upload: Awaited<ReturnType<typeof readUpload>>;
  try { upload = await readUpload(c); }
  catch (e) {
    if (e instanceof JsonBodyTooLargeError) {
      return c.json({ error: `extension: over ${EXTENSION_MAX_BYTES / 1024 / 1024} MiB`, code: 'payload_too_large', max_bytes: EXTENSION_MAX_BYTES }, 413);
    }
    if (e instanceof UploadTimeout) {
      return c.json({ error: `the upload's body did not arrive within ${uploadBodyMs() / 1000} s`, code: 'request_timeout' }, 408);
    }
    if (e instanceof BrowserError) return c.json({ error: e.message, code: e.code }, e.status as any);
    throw e;
  }
  if (upload.name !== undefined && (upload.name.length < 1 || upload.name.length > 64)) {
    return c.json({ error: 'name: 1 to 64 characters', code: 'bad_request' }, 400);
  }
  if (!upload.bytes.length) return c.json({ error: 'the body is empty: send the CRX or zip', code: 'bad_request' }, 400);
  if (parsing >= UPLOADS_PER_NODE) return busy(c);
  parsing++;
  try { return await answer(c, () => createExtension(c.get('auth'), upload.bytes, { name: upload.name, allowPermissions: upload.allow }), 201); }
  finally { parsing--; }
}
