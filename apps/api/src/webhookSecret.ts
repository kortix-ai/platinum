// Webhook signing secrets at rest: which row a ciphertext belongs to.
//
// THE HOLE. webhooks.secret_enc was the context-free `{n,c}` of secrets.ts. An
// attacker with write access to Postgres and no key copies webhook A's
// secret_enc into a webhook B he controls (his own org, his own URL), and every
// delivery to B is then signed with A's secret: a signing oracle for A's
// receiver. Measured on main before this file existed
// (api/webhooks.secretaad.int.test.ts).
//
// THE FIX. Format v2, `{ v: 2, n, c }`, is sealed with an AAD naming the row:
//
//   uint32be(len) || utf8(field), for each of, in this order:
//     'pt.webhook_secret.v2'  domain: not openable as any other column's secret
//     'AES-256-GCM'           the algorithm, which the stored header does not bind
//     org id                  closes cross-tenant paste
//     webhook id              closes paste between two hooks of one org
//
// Length-prefixed, never delimiter-joined, for the reason orgSecrets/crypto.ts
// gives. Neither field changes over a webhook's life (PATCH edits url, events
// and enabled only), so binding them costs no legitimate flow. url and events
// are deliberately NOT bound: they are editable, and the hole is the secret
// moving, not the destination changing (a DB writer can repoint a URL with or
// without this file, and still learns nothing about the secret from an HMAC).
//
// Stripping `v` to force the legacy branch does not help an attacker: the tag
// was computed over the AAD, so the no-AAD open fails too.
//
// ROLLOUT, because a control plane built before this file opens only `{n,c}`:
//
//   1. THIS BUILD. The reader opens both formats (openWebhookSecret). The writer
//      still emits `{n,c}` unless flags.webhook_secret_aad is on (default off),
//      so with the flag off every new row is exactly what the previous build
//      reads. A blue-green overlap or a rollback past this build is safe.
//   2. FLIP flags.webhook_secret_aad once every control plane that reads the
//      global database (every region: EU and us-east share it) runs this build
//      or later, and rolling back past it is no longer on the table. New
//      webhooks are then written as v2.
//   3. BACKFILL: scripts/backfill-webhook-enc.ts, with the flag on, re-encrypts
//      every legacy row to v2 through dbGlobal. Idempotent.
//   4. LATER, a separate change: refuse `{n,c}` in the reader. Until then a
//      legacy ciphertext someone copied out of the database (or a backup)
//      before the backfill can still be pasted into another row. Step 4 is
//      what closes that; steps 1-3 make it possible without an outage.
//
// Rolling back past this build after step 2: turn the flag off, then run the
// backfill with --downgrade, which rewrites v2 rows to `{n,c}`. Without that the
// older build fails every delivery to a v2 webhook with "no usable signing
// secret" (it never signs with an empty key).

import { decrypt, decryptWithAad, encrypt, encryptWithAad, sealedUnder, type EncryptedSecret, type EncryptedSecretV2 } from './secrets';

export type StoredWebhookSecret = EncryptedSecret | EncryptedSecretV2;
export type WebhookSecretCtx = { orgId: string; webhookId: string };

export const WEBHOOK_SECRET_AAD_DOMAIN = 'pt.webhook_secret.v2';

/** `uint32be(byteLen) || utf8(s)` */
function lpField(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}

function assertCtx(ctx: Partial<WebhookSecretCtx>): asserts ctx is WebhookSecretCtx {
  // An empty field would make every row of that shape share one AAD.
  if (typeof ctx.orgId !== 'string' || !ctx.orgId) throw new Error('webhook secret: org id required');
  if (typeof ctx.webhookId !== 'string' || !ctx.webhookId) throw new Error('webhook secret: webhook id required');
}

export function webhookSecretAad(ctx: WebhookSecretCtx): Buffer {
  assertCtx(ctx);
  return Buffer.concat([
    lpField(WEBHOOK_SECRET_AAD_DOMAIN), lpField('AES-256-GCM'), lpField(ctx.orgId), lpField(ctx.webhookId),
  ]);
}

/** 1 = legacy `{n,c}`, 2 = row-bound `{v:2,n,c}`, null = not a stored secret this build understands. */
export function webhookSecretVersion(enc: unknown): 1 | 2 | null {
  if (!enc || typeof enc !== 'object') return null;
  const e = enc as Record<string, unknown>;
  if (typeof e.n !== 'string' || typeof e.c !== 'string') return null;
  if (!('v' in e)) return 1;
  return e.v === 2 ? 2 : null;
}

/**
 * Encrypt a webhook's signing secret for its row. `bound` is
 * flags.webhook_secret_aad, read by the caller: this module stays free of the
 * config cache so the delivery path can import it without the config graph.
 */
export function sealWebhookSecret(secret: string, ctx: WebhookSecretCtx, opts: { bound: boolean }): StoredWebhookSecret {
  if (!opts.bound) return encrypt(secret);
  return encryptWithAad(secret, webhookSecretAad(ctx));
}

/**
 * Decrypt a stored signing secret read from the row named by `ctx`. Opens both
 * formats; throws on a v2 ciphertext from another row, on an unknown version,
 * and on anything that does not authenticate. The format is chosen by `v` alone:
 * there is no "try the other one" fallback.
 */
export function openWebhookSecret(enc: unknown, ctx: Partial<WebhookSecretCtx>): string {
  switch (webhookSecretVersion(enc)) {
    case 1: return decrypt(enc as EncryptedSecret);
    case 2: assertCtx(ctx); return decryptWithAad(enc as EncryptedSecretV2, webhookSecretAad(ctx));
    default: throw new Error('webhook secret: unrecognised stored format');
  }
}

/**
 * Which key opens the stored secret of the row named by `ctx`: PT_SECRETS_KEY
 * ('current'), PT_SECRETS_PREVIOUS_KEY during a rotation ('previous'), or
 * neither (null, which includes an unknown format and another row's v2).
 */
export function webhookSecretKey(enc: unknown, ctx: Partial<WebhookSecretCtx>): 'current' | 'previous' | null {
  switch (webhookSecretVersion(enc)) {
    case 1: return sealedUnder(enc as EncryptedSecret, null);
    case 2: assertCtx(ctx); return sealedUnder(enc as EncryptedSecretV2, webhookSecretAad(ctx));
    default: return null;
  }
}
