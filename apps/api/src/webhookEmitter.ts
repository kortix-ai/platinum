// HMAC-signed webhook deliveries for cluster events.
//
// Two pieces:
//   1. fireWebhook() — called from lifecycle paths. Writes a 'pending' row to
//      webhook_deliveries, attempts POST, updates the row with the result.
//      Out-of-band so it never blocks the caller.
//   2. startWebhookRetryLoop() — every RETRY_TICK_MS, scans webhook_deliveries
//      for failed-but-eligible rows and retries them with exponential backoff.
//      After MAX_ATTEMPTS, marks dead_letter so the panel shows it.
//
// History persists in the table forever (caller deletes when needed); the
// dashboard renders deliveries.

import { db } from './db/client';
import { dbGlobal } from './db/global';
import { webhooks, webhookDeliveries } from './db/schema';
import { eq, sql, inArray } from 'drizzle-orm';
import { createHmac } from 'node:crypto';
import { ulid } from 'ulid';
import { openWebhookSecret } from './webhookSecret';
import { recordDeliveryOutcome } from './webhookDeliveryState';

// Resolve a webhook row's HMAC signing secret: prefer the encrypted column
// (AES-256-GCM at rest), fall back to the legacy plaintext `secret` for rows
// not yet backfilled. Handles both the raw-SQL (snake_case secret_enc, org_id)
// and drizzle (camelCase secretEnc, orgId) row shapes. The row's own id and org
// are what a v2 ciphertext is bound to (webhookSecret.ts): one copied in from
// another webhook does not open, and the delivery fails below instead of
// signing with the other webhook's secret.
function whSecret(sub: any): string {
  const enc = sub.secret_enc ?? sub.secretEnc;
  if (enc) {
    try { return openWebhookSecret(enc, { webhookId: sub.id, orgId: sub.org_id ?? sub.orgId }); }
    catch { /* fall through to legacy */ }
  }
  return sub.secret ?? '';
}

// Canonical event names. `WEBHOOK_EVENTS` is the source of truth for the API's
// subscription-validation enum (webhooks.ts) so a typo'd subscription is
// rejected instead of silently never firing. 'ping' is the synthetic event the
// "send test" endpoint emits; it isn't produced by any lifecycle path.
export const WEBHOOK_EVENTS = [
  'sandbox.created', 'sandbox.state_updated', 'sandbox.deleted',
  // A volume mount marked required: false changed state: held pending or
  // failed (with its code), attached again, or mounted (vol/optionalMounts.ts).
  'sandbox.volume_mount_updated',
  'snapshot.created', 'snapshot.removed',
  'template.state_updated',
  'org.usage_alert', 'org.usage_limit_reached',
  // Balance events, edge-triggered on crossing DOWN and re-armed only once the
  // balance recovers (dedup state lives in billing_notifications, deliberately not
  // the monthly alerted_mask). These exist because the dashboard banner used to be
  // the ONLY signal that an org was out of credits, so an unattended workload got
  // no warning at all before the reaper stopped its sandboxes.
  'billing.credits_low', 'billing.credits_exhausted',
  // Auto top-up stopped charging the saved card (decline, authentication, or the
  // daily limit). Sent once per pause, deduped in billing_notifications.
  'billing.auto_topup_paused',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'ping';

const REQUEST_TIMEOUT_MS = 5_000;
// Total delivery attempts before dead-letter. The initial fire is attempt 0,
// then the loop retries through BACKOFF_S, dead-lettering once an attempt's
// index reaches MAX_ATTEMPTS. With BACKOFF_S below that's 1 initial + 5 retries
// = 6 POSTs across 30s/2m/10m/1h/6h, matching the schema.ts delivery comment.
const MAX_ATTEMPTS = 5;
const RETRY_TICK_MS = 30_000; // every 30s scan for due retries
// Backoff schedule (seconds) — index = attempt number (0-based, so the row
// going into status=failed for the FIRST time gets BACKOFF[0]=30s).
const BACKOFF_S = [30, 120, 600, 3600, 21600]; // 30s, 2m, 10m, 1h, 6h

function sample(s: string, max = 500): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

// SSRF guard for webhook targets. Without it, any org user can point a webhook
// at 169.254.169.254 (cloud IMDS → IAM creds) or an internal IP and read the
// response back via GET /:id/deliveries. Block loopback / link-local / private /
// CGNAT / ULA. Resolved fresh on EVERY delivery attempt (incl. retries hours
// later) so a hostname that flips to a private IP (DNS rebind) is still caught.

// Expand an IPv6 literal to its eight 16-bit hextets, or null if it isn't a
// parseable v6 address. Handles `::` compression and an embedded dotted-quad
// tail (::ffff:1.2.3.4). Used so the guard can see THROUGH v6 wrappers that
// smuggle an internal v4 (mapped / NAT64 / 6to4).
function v6Hextets(input: string): number[] | null {
  if (!input.includes(':')) return null;
  let s = input;
  const dq = s.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dq) {
    const p = [+dq[1], +dq[2], +dq[3], +dq[4]];
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, dq.index) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  let groups: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;   // '::' must stand in for at least one hextet
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  const out = groups.map((g) => (g === '' ? NaN : parseInt(g, 16)));
  if (out.length !== 8 || out.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return out;
}

// If a v6 address embeds an IPv4 (mapped ::ffff:/96, v4-compat ::/96, NAT64
// 64:ff9b::/96, 6to4 2002::/16) return the dotted-quad so the v4 ranges get
// re-checked — otherwise `64:ff9b::a9fe:a9fe` (= 169.254.169.254) slips past.
function embeddedV4(hx: number[]): string | null {
  const dot = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeroHead = hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0 && hx[4] === 0;
  if (zeroHead && (hx[5] === 0xffff || hx[5] === 0)) return dot(hx[6], hx[7]); // mapped / compat
  if (hx[0] === 0x64 && hx[1] === 0xff9b && hx[2] === 0 && hx[3] === 0 && hx[4] === 0 && hx[5] === 0)
    return dot(hx[6], hx[7]);                                                   // NAT64
  if (hx[0] === 0x2002) return dot(hx[1], hx[2]);                               // 6to4
  return null;
}

export function isBlockedIp(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;  // malformed octet → fail closed
    return a === 0 || a === 127 || a === 10
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  let l = ip.toLowerCase();
  const pct = l.indexOf('%'); if (pct >= 0) l = l.slice(0, pct);   // drop zone id (fe80::1%eth0)
  const hx = v6Hextets(l);
  if (!hx) return true;                                            // not a v4 or v6 literal → fail closed
  const v4 = embeddedV4(hx);
  if (v4) return isBlockedIp(v4);
  if (hx.every((h) => h === 0)) return true;                       // ::            (unspecified)
  if (hx[0] === 0 && hx[1] === 0 && hx[2] === 0 && hx[3] === 0
    && hx[4] === 0 && hx[5] === 0 && hx[6] === 0 && hx[7] === 1) return true; // ::1 (loopback)
  if ((hx[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10     link-local
  if ((hx[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7      unique-local
  return false;
}

// Set PT_WEBHOOK_ALLOW_PRIVATE=1 (dev / self-hosting only) to skip the internal-
// address block so a webhook can point at a receiver on localhost / the LAN.
// NEVER set this in multi-tenant prod — it re-opens the SSRF hole.
const ALLOW_PRIVATE = process.env.PT_WEBHOOK_ALLOW_PRIVATE === '1';

// Validate a webhook URL and return the vetted IP addresses it resolves to.
// Callers pin the connection to one of these (see deliver) so the address that
// was checked is the address that's dialed — closing the DNS-rebind TOCTOU
// where lookup() sees a public IP but fetch() re-resolves to an internal one.
export async function assertDeliverableUrl(url: string): Promise<string[]> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('invalid webhook url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('webhook url must be http(s)');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    addrs = [host];
  } else {
    const { lookup } = await import('node:dns/promises');
    const res = await lookup(host, { all: true }).catch(() => [] as { address: string }[]);
    addrs = res.map((r) => r.address);
    if (!addrs.length) throw new Error(`webhook host does not resolve: ${host}`);
  }
  if (!ALLOW_PRIVATE) {
    for (const a of addrs) {
      if (isBlockedIp(a)) throw new Error(`webhook target resolves to a blocked internal address (${a})`);
    }
  }
  return addrs;
}

async function deliver(
  webhookId: string, deliveryId: string, url: string, secret: string,
  event: string, body: string,
): Promise<{ ok: true; code: number; body: string } | { ok: false; code: number | null; body: string; err: string }> {
  // Never sign with an empty key — that's a silent integrity downgrade (any
  // attacker knows the key ''). Happens if a row's secret_enc fails to decrypt
  // (rotated/wrong PT_SECRETS_KEY, or a v2 ciphertext copied in from another
  // webhook) and there's no legacy plaintext to fall back on. Fail the delivery
  // loudly instead so the misconfig surfaces.
  if (!secret) return { ok: false, code: null, body: '', err: 'no usable signing secret (decrypt failed?)' };
  const sig = createHmac('sha256', secret).update(body).digest('hex');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const addrs = await assertDeliverableUrl(url);   // SSRF guard — re-checked every attempt
    // Pin the connection to the vetted IP so fetch() can't re-resolve the
    // hostname to an internal address between the check and the connect (DNS
    // rebind). Keep the original Host header + TLS SNI so vhosts / cert
    // validation still work. Skip pinning when PT_WEBHOOK_ALLOW_PRIVATE lets a
    // local receiver through (addrs may be a hostname there anyway).
    const u = new URL(url);
    const pinned = addrs[0];
    let dialUrl = url;
    const extraHeaders: Record<string, string> = {};
    const tls: { serverName?: string } = {};
    if (!ALLOW_PRIVATE && pinned && /^[0-9a-f:.]+$/i.test(pinned)) {
      const ipHost = pinned.includes(':') ? `[${pinned}]` : pinned;
      u.hostname = ipHost;
      dialUrl = u.toString();
      extraHeaders['host'] = (new URL(url)).host;   // original host[:port]
      tls.serverName = (new URL(url)).hostname;
    }
    const res = await fetch(dialUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pt-event': event,
        'x-pt-delivery-webhook-id': webhookId,
        // Also inside the signed body as delivery_id; the header is for routing
        // and logging, the body copy is the one a receiver may trust.
        'x-pt-delivery-id': deliveryId,
        'x-pt-signature': `sha256=${sig}`,
        ...extraHeaders,
      },
      // manual: do NOT auto-follow redirects — a target that 302s to
      // 169.254.169.254 would otherwise bypass assertDeliverableUrl (which
      // only vetted the original url). A 3xx is just a non-2xx delivery.
      body, signal: ctrl.signal, redirect: 'manual',
      ...(tls.serverName ? { tls } as any : {}),
    });
    const text = await res.text().catch(() => '');
    if (res.ok) return { ok: true, code: res.status, body: text };
    return { ok: false, code: res.status, body: text, err: `HTTP ${res.status}` };
  } catch (e: any) {
    return { ok: false, code: null, body: '', err: e?.name === 'AbortError' ? `timeout after ${REQUEST_TIMEOUT_MS}ms` : String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

// Insert delivery rows for every matching subscription, then attempt each.
// The row exists from t=0 so even a process crash before fetch() leaves a
// trace the retry loop will pick up.
// SUBSCRIPTION CACHE. fireWebhook runs on every sandbox state transition, and
// the first thing it did was SELECT the org's subscriptions — one statement per
// event whether or not the org has a single webhook, and almost no org does.
// Traced on the us-east CP: four of these per create/stop/start/delete cycle,
// each holding a pool connection for one round trip to the database. The row
// set changes only through api/webhooks.ts, which evicts here on every write,
// so the TTL is a backstop for a second CP process during a swap, not the
// coherence mechanism. Empty results are cached too — that is the common case.
const SUBS_TTL_MS = 10_000;
const subsCache = new Map<string, { rows: any[]; expires: number }>();
export function invalidateWebhookSubs(orgId: string): void { subsCache.delete(orgId); }
export function __resetWebhookSubsCacheForTests(): void { subsCache.clear(); }
export async function enabledSubscriptions(orgId: string): Promise<any[]> {
  const now = Date.now();
  const hit = subsCache.get(orgId);
  if (hit && hit.expires > now) return hit.rows;
  const rows = await db.execute(sql`
    SELECT id, org_id, url, secret, secret_enc, events FROM ${webhooks}
     WHERE org_id = ${orgId} AND enabled = true
  `) as any;
  subsCache.set(orgId, { rows, expires: now + SUBS_TTL_MS });
  if (subsCache.size > 10_000) {
    for (const [k, v] of subsCache) { if (v.expires < now) subsCache.delete(k); if (subsCache.size < 5_000) break; }
  }
  return rows;
}

export function fireWebhook(orgId: string, event: WebhookEvent, payload: Record<string, unknown>): void {
  (async () => {
    let subs: any[];
    try { subs = await enabledSubscriptions(orgId); } catch { return; }
    const matching = subs.filter(s => {
      const ev = s.events ?? [];
      return ev.length === 0 || ev.includes('*') || ev.includes(event);
    });
    if (!matching.length) return;
    // Deliver to all matching hooks concurrently — a slow/hung target no longer
    // delays the others' deliveries (bounded by the 20-hooks/org cap).
    await Promise.all(matching.map((sub) => deliverToHook(sub, orgId, event, payload)));
  })().catch(() => {});
}

// The signed envelope. `ts` is this attempt's time, re-stamped on every retry,
// so a receiver can refuse a stale request without refusing a legitimate late
// retry. `delivery_id` is the webhook_deliveries row id, the same on every
// attempt of one delivery (and the id GET /:id/deliveries and the manual retry
// use), so a receiver dedupes on it: a replay inside the freshness window, or
// a retry of an attempt it already acted on, carries an id it has seen.
//
// It is inside the body, not only in a header, so x-pt-signature covers it: an
// unsigned id could be renamed by whoever replays the request. Adding a field
// is additive for receivers: the signature is still HMAC-SHA-256 over the raw
// body bytes (docs/webhooks.md), so a verifier written against the old
// envelope keeps verifying (webhookEmitter.deliveryid.int.test.ts runs the
// documented snippet verbatim). The old fields keep their names and order.
function deliveryBody(deliveryId: string, event: string, orgId: string, payload: unknown): string {
  return JSON.stringify({ event, org_id: orgId, ts: new Date().toISOString(), delivery_id: deliveryId, data: payload });
}

// Insert one 'pending' delivery row, POST it, and record the outcome. Shared by
// fireWebhook's fan-out and the "send test" endpoint. Returns the delivery id
// (or null if the row couldn't be inserted, e.g. the hook was just deleted).
export async function deliverToHook(
  sub: any, orgId: string, event: string, payload: Record<string, unknown>,
): Promise<string | null> {
  const dlvId = `whd_${ulid()}`;
  const body = deliveryBody(dlvId, event, orgId, payload);
  try {
    await dbGlobal.insert(webhookDeliveries).values({
      id: dlvId, webhookId: sub.id, orgId, event, payload,
      status: 'pending', attempt: 0,
    });
  } catch { return null; }   // FK violation = webhook deleted between SELECT and INSERT
  const r = await deliver(sub.id, dlvId, sub.url, whSecret(sub), event, body);
  // Fenced on the row still being 'pending': a first fire slower than the
  // orphan re-arm below has been handed to the retry loop, whose outcome wins.
  const fence = { kind: 'first' as const, id: dlvId };
  if (r.ok) {
    await recordDeliveryOutcome(fence, 'success', {
      responseCode: r.code, responseBodySample: sample(r.body), finishedAt: new Date(),
    }).catch(() => {});
  } else {
    // First failure → schedule the FIRST retry. attempt remains 0; the
    // retry loop bumps it before the next try.
    const retryAt = new Date(Date.now() + BACKOFF_S[0] * 1000);
    await recordDeliveryOutcome(fence, 'failed', {
      responseCode: r.code, responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
      nextRetryAt: retryAt,
    }).catch(() => {});
  }
  return dlvId;
}

let retryStarted = false;
export function startWebhookRetryLoop(): void {
  if (retryStarted) return;
  retryStarted = true;
  console.log(`[webhooks] retry loop starting (cycle=${RETRY_TICK_MS}ms, max_attempts=${MAX_ATTEMPTS})`);
  (async () => {
    while (true) {
      try { await retryDueOnce(); } catch (e: any) { console.warn(`[webhooks] retry cycle: ${e.message}`); }
      await Bun.sleep(RETRY_TICK_MS);
    }
  })().catch((e) => console.error(`[webhooks] retry loop dead: ${e?.message}`));
}

export const __retryDueOnceForTests = (): Promise<void> => retryDueOnce();

// Lease window for a claimed row: long enough to cover the per-attempt request
// timeout with margin, short enough that a crashed delivery re-arms quickly.
const CLAIM_LEASE_S = 60;

async function retryDueOnce(): Promise<void> {
  // (0) Re-arm orphans: a row stuck in 'pending' (process died between the
  // INSERT and the result UPDATE in fireWebhook) is otherwise NEVER retried —
  // the picker only looks at 'failed'. Flip stale pendings to 'failed' so they
  // enter the retry ladder. 2-minute floor so we don't race an in-flight fire.
  await db.execute(sql`
    UPDATE ${webhookDeliveries}
       SET status = 'failed', next_retry_at = now(),
           error_message = COALESCE(error_message, '') || ' [orphaned-pending re-armed]'
     WHERE status = 'pending' AND created_at < now() - interval '2 minutes'
  `).catch(() => {});

  // (1) Atomically CLAIM due rows by pushing next_retry_at out by a short lease
  // BEFORE delivering. Two CP processes (leader split-brain) can't both grab the
  // same row: FOR UPDATE SKIP LOCKED hands disjoint sets to concurrent loops,
  // and the lease bump means a row isn't due again until we've written its real
  // outcome. If we crash mid-delivery the lease expires and it retries. Hard cap
  // per cycle so a backlog doesn't pin the DB.
  const due = await db.execute(sql`
    UPDATE ${webhookDeliveries}
       SET next_retry_at = now() + ${`${CLAIM_LEASE_S} seconds`}::interval
     WHERE id IN (
       SELECT id FROM ${webhookDeliveries}
        WHERE status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= now()
        ORDER BY next_retry_at ASC
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id, webhook_id, org_id, event, payload, attempt, next_retry_at::text AS lease
  `) as any[];
  if (!due.length) return;
  // Hydrate the matching webhook rows in one go.
  const ids = Array.from(new Set(due.map(d => d.webhook_id)));
  const subs = await db.select().from(webhooks).where(inArray(webhooks.id, ids));
  const subById = new Map(subs.map(s => [s.id, s]));
  for (const d of due) {
    const sub = subById.get(d.webhook_id);
    // Every outcome below is fenced on THIS claim (state, attempt, lease): if
    // the lease ran out mid-request and another claimer took the row, its
    // outcome stands and this one is dropped (webhookDeliveryState.ts).
    const fence = { kind: 'retry' as const, id: d.id as string, attempt: Number(d.attempt ?? 0), lease: String(d.lease) };
    if (!sub || !sub.enabled) {
      // Subscription gone or disabled — mark dead_letter so we don't loop.
      await recordDeliveryOutcome(fence, 'dead_letter', {
        errorMessage: sub ? 'webhook disabled' : 'webhook deleted',
        nextRetryAt: null, finishedAt: new Date(),
      }).catch(() => {});
      continue;
    }
    const nextAttempt = (d.attempt ?? 0) + 1;
    const body = deliveryBody(d.id, d.event, d.org_id, d.payload);
    const r = await deliver(sub.id, d.id, sub.url, whSecret(sub), d.event, body);
    if (r.ok) {
      await recordDeliveryOutcome(fence, 'success', {
        attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: null,
        nextRetryAt: null, finishedAt: new Date(),
      }).catch(() => {});
      continue;
    }
    if (nextAttempt >= MAX_ATTEMPTS) {
      await recordDeliveryOutcome(fence, 'dead_letter', {
        attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
        nextRetryAt: null, finishedAt: new Date(),
      }).catch(() => {});
    } else {
      const retryAt = new Date(Date.now() + (BACKOFF_S[nextAttempt] ?? BACKOFF_S[BACKOFF_S.length - 1]) * 1000);
      await recordDeliveryOutcome(fence, 'failed', {
        attempt: nextAttempt, responseCode: r.code,
        responseBodySample: sample(r.body), errorMessage: sample(r.err, 256),
        nextRetryAt: retryAt,
      }).catch(() => {});
    }
  }
}
