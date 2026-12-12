// POST /v1/runners/webhook/github: the runner GitHub App's webhook. PUBLIC,
// mounted in server.ts before the /v1/* authMiddleware, like the Stripe
// webhook: GitHub authenticates with X-Hub-Signature-256, the HMAC-SHA256 of
// the raw body under runners.github_app_webhook_secret. What a delivery
// changes is runners/webhooks.ts.
//
// Answers:
//   200  applied, a duplicate, or nothing to do (with why). With
//        runners.enabled off, also every delivery that arrives with no
//        webhook secret set: GitHub sees no error, and nothing runs.
//        (Off with a secret: verified as usual; webhooks.ts admits no new job.)
//   400  a signed body that is not JSON
//   401  no or a wrong signature
//   413  a body past MAX_BYTES (refused before the signature is checked)
//   503  runners_unconfigured: switched on, but no webhook secret on this deployment
//   500  the database failed. Nothing was applied and no receipt kept, so
//        redelivering it from the App's settings runs it again. GitHub does
//        not redeliver on its own, so a 5xx is never a retry storm.

import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { runnersOn } from '../config';
import { webhookSignatureValid } from '../github/client';
import { runnerWebhookSecret } from '../runners/github';
import { handleDelivery } from '../runners/webhooks';
import { readBoundedBody } from './stripeWebhook';

// GitHub's own deliveries are capped at 25 MB; the largest this App gets is an
// installation listing its repositories, about 150 bytes each.
export const MAX_BYTES = 4 * 1024 * 1024;

export async function runnersWebhookHandler(c: Context): Promise<Response> {
  const receivedAt = Date.now();
  const secret = runnerWebhookSecret();
  if (!secret) {
    if (!runnersOn()) return c.json({ ok: true, ignored: 'runners are switched off' }, 200);
    return c.json({ error: 'runners are not configured on this deployment: set runners.github_app_webhook_secret', code: 'runners_unconfigured' }, 503);
  }
  const read = await readBoundedBody(c, MAX_BYTES);
  if (!read.ok) {
    return read.tooLarge
      ? c.json({ error: 'request body too large', code: 'payload_too_large' }, 413)
      : c.json({ error: 'could not read the request body', code: 'bad_request' }, 400);
  }
  if (!webhookSignatureValid(read.payload, c.req.header('x-hub-signature-256'), secret)) {
    return c.json({ error: 'bad signature', code: 'bad_signature' }, 401);
  }
  let payload: unknown;
  try { payload = JSON.parse(read.payload.toString('utf8')); }
  catch { return c.json({ error: 'body is not JSON', code: 'bad_request' }, 400); }

  // Neither header is signed: the body's hash is what identifies the delivery (webhooks.ts).
  const event = c.req.header('x-github-event') ?? '';
  const id = c.req.header('x-github-delivery') || null;
  const bodySha256 = createHash('sha256').update(read.payload).digest('hex');
  try {
    return c.json(await handleDelivery({ id, event, payload, bodySha256, receivedAt }), 200);
  } catch (e: any) {
    console.error(`[runners] webhook ${event} ${id ?? '-'} failed: ${e?.message ?? e}`);
    return c.json({ error: 'the delivery could not be applied: redeliver it', code: 'webhook_failed' }, 500);
  }
}
