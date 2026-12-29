// HMAC-signed webhook deliveries for cluster events.
//
// Three pieces:
//   1. fireWebhook() — called from lifecycle paths. Writes a 'pending' row to
//      webhook_deliveries, attempts POST, updates the row with the result.
//      Out-of-band so it never blocks the caller.
//   2. startWebhookRetryLoop() — every RETRY_TICK_MS, scans webhook_deliveries
//      for failed-but-eligible rows and retries them with exponential backoff.
//      After MAX_ATTEMPTS, marks dead_letter so the panel shows it.
//   3. startWebhookRetention() — deletes deliveries older than
//      DELIVERY_RETENTION_DAYS that no attempt can still touch.
//
// The dashboard renders deliveries, so it shows that many days of history.

import { db } from './db/client';
import { dbGlobal } from './db/global';
import { webhooks, webhookDeliveries } from './db/schema';
import { sql, inArray } from 'drizzle-orm';
import { createHash, createHmac } from 'node:crypto';
import { encodeTime, ulid } from 'ulid';
import { openWebhookSecret } from './webhookSecret';
import { recordDeliveryOutcome } from './webhookDeliveryState';
import { embeddedV4, isBlockedIp, v4Int, v6Hextets } from './net/publicEgress';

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
  // A browser's CAPTCHA agent (browsers/captcha.ts): one found on a page, passed (by waiting, free;
  // or by a solve, billed), not passed (free), a solve/spend cap reached, or the browser moved to
  // another exit (or kept its own) because a site kept challenging it.
  'browser.captcha_detected', 'browser.captcha_solved', 'browser.captcha_failed', 'browser.captcha_limit_reached',
  'browser.captcha_exit_moved',
  // An auto browser (browsers/auto.ts) changed egress because a site blocked it: moved to the
  // residential exit, or put one host back on the datacenter address.
  'browser.egress_changed',
  // Platinum Browsers lifecycle (browsers/events.ts): one per state change the browsers service
  // decides. data is the browser_events row: browser_id, status, sandbox_id, region, seq.
  'browser.created', 'browser.ready', 'browser.failed', 'browser.paused', 'browser.resumed', 'browser.deleted',
  // A deploy of an app went live, or failed (apps/deployWebhooks.ts).
  'app.deploy_succeeded', 'app.deploy_failed',
  // An app is in trouble, or out of it again (apps/alertNotify.ts).
  'app.alert_fired', 'app.alert_resolved',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | 'ping';

const REQUEST_TIMEOUT_MS = 5_000;
// One delivery's whole deadline: DNS, connect, request and the reply sample.
let requestTimeoutMs = REQUEST_TIMEOUT_MS;
export function __setRequestTimeoutForTests(ms: number | null): void { requestTimeoutMs = ms ?? REQUEST_TIMEOUT_MS; }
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

// The address ranges live in net/publicEgress.ts, shared with every other
// customer-named endpoint (a connected bucket's).
export { isBlockedIp };

// One spelling per address, so a resolved `::ffff:51.158.1.2` and a stored
// `51.158.1.2` compare equal. null for anything that is not an IP literal.
export function canonicalIp(ip: string): string | null {
  const s = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const n = v4Int(s);
  if (n !== null) return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  const pct = s.indexOf('%');
  const hx = v6Hextets(pct >= 0 ? s.slice(0, pct) : s);
  if (!hx) return null;
  const v4 = embeddedV4(hx);
  if (v4 && !(hx[0] === 0x2002)) return v4;   // mapped / translated / compat / NAT64 name the v4 itself
  return hx.map((h) => h.toString(16)).join(':');
}

// THE PLATFORM'S OWN HOSTS. A host's edge on :80 trusts the control plane as
// its one peer (EDGE_PEER_GATE), and its vsock-rpc proxy on :18048 answers the
// control plane's address — so a webhook, which the control plane dials, must
// not be pointed at a host. Only https on 443 is let through: where a host
// serves 443 at all it is the public preview front (Caddy), which any client
// on the internet reaches the same way, and a webhook receiver running in a
// sandbox is addressed exactly like that on single-box and staging layouts.
// Prod hosts serve only 22 and 80, so nothing legitimate is refused there.
//
// Cached, refreshed at most every HOST_IPS_TTL_MS, and fail-OPEN for this part
// only: a failed read keeps the last set it had (or none). The private ranges
// above never depend on it.
const HOST_IPS_TTL_MS = 60_000;
const HOST_IPS_WAIT_MS = 1_000;
let hostIps: { set: Set<string>; at: number } = { set: new Set(), at: 0 };
let hostIpsInflight: Promise<void> | null = null;
let hostIpsLoader: () => Promise<string[]> = async () => {
  const rows = await db.execute(sql`SELECT public_ip, internal_ip FROM hosts WHERE state <> 'gone'`) as any[];
  return rows.flatMap((r) => [r.public_ip, r.internal_ip]).filter((v): v is string => typeof v === 'string' && v !== '');
};
export function __setPlatformHostIpsLoaderForTests(fn: () => Promise<string[]>): void {
  hostIpsLoader = fn; hostIps = { set: new Set(), at: 0 }; hostIpsInflight = null;
}
export async function platformHostIps(now: number = Date.now()): Promise<Set<string>> {
  if (now - hostIps.at >= HOST_IPS_TTL_MS && !hostIpsInflight) {
    hostIps = { set: hostIps.set, at: now };   // a failure waits out the same TTL, never hammers the DB
    hostIpsInflight = hostIpsLoader()
      .then((ips) => { hostIps = { set: new Set(ips.map(canonicalIp).filter((v): v is string => !!v)), at: now }; })
      .catch((e) => { console.warn(`[webhooks] host address list unavailable, using the last one: ${e?.message ?? e}`); })
      .finally(() => { hostIpsInflight = null; });
  }
  if (hostIpsInflight) {
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([hostIpsInflight, new Promise<void>((r) => { t = setTimeout(r, HOST_IPS_WAIT_MS); })]);
    clearTimeout(t);
  }
  return hostIps.set;
}

// Set PT_WEBHOOK_ALLOW_PRIVATE=1 (dev / self-hosting only) to skip the internal-
// address block so a webhook can point at a receiver on localhost / the LAN.
// NEVER set this in multi-tenant prod — it re-opens the SSRF hole.
const ALLOW_PRIVATE = process.env.PT_WEBHOOK_ALLOW_PRIVATE === '1';

type DnsLookup = (host: string) => Promise<{ address: string }[]>;
const systemLookup: DnsLookup = async (host) => (await import('node:dns/promises')).lookup(host, { all: true });
let dnsLookup: DnsLookup = systemLookup;
export function __setDnsLookupForTests(fn: DnsLookup | null): void { dnsLookup = fn ?? systemLookup; }

// Validate a webhook URL and return the vetted IP addresses it resolves to.
// Callers pin the connection to one of these (see deliver) so the address that
// was checked is the address that's dialed — closing the DNS-rebind TOCTOU
// where lookup() sees a public IP but fetch() re-resolves to an internal one.
// One message for a name that does not resolve and one that resolves to a
// blocked address, with neither the address nor the name in it: the create and
// PATCH routes return it to the caller, and naming the address (or telling the
// two apart) turned them into a lookup service for the control plane's own
// resolver — /etc/hosts, tailnet and private-DNS names and their internal IPs.
export const UNDELIVERABLE = 'webhook url must resolve to a public address (it does not resolve, or resolves to a blocked internal one)';

export async function assertDeliverableUrl(url: string): Promise<string[]> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('invalid webhook url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('webhook url must be http(s)');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addrs: string[];
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    addrs = [host];
  } else {
    const res = await dnsLookup(host).catch(() => [] as { address: string }[]);
    addrs = res.map((r) => r.address);
    if (!addrs.length) throw new Error(UNDELIVERABLE);
  }
  if (!ALLOW_PRIVATE) {
    for (const a of addrs) {
      if (isBlockedIp(a)) throw new Error(UNDELIVERABLE);
    }
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    if (!(u.protocol === 'https:' && port === '443')) {
      const own = await platformHostIps();
      for (const a of addrs) {
        // Same message as the private ranges: no oracle for which addresses are ours.
        if (own.has(canonicalIp(a) ?? a)) throw new Error(UNDELIVERABLE);
      }
    }
  }
  return addrs;
}

// A receiver's reply is kept only as a 500-character sample, so read at most
// this much of it. `res.text()` read the whole body, on the control plane's
// one thread, inflating whatever Content-Encoding the receiver chose: a 1 MB
// gzip of zeros became a 1 GB string per attempt, five retries each.
const RESPONSE_READ_MAX_BYTES = 4096;
export const COMPRESSED_BODY_NOTE = '[compressed response body]';

async function readResponseSample(res: Response): Promise<string> {
  const body = res.body;
  if (!body) return '';
  const reader = body.getReader();
  // Fetched with decompress: false and accept-encoding: identity, so an encoded
  // body is a receiver that ignored that: its bytes are not text, say so instead.
  const enc = (res.headers.get('content-encoding') ?? '').trim().toLowerCase();
  if (enc && enc !== 'identity') { reader.cancel().catch(() => {}); return COMPRESSED_BODY_NOTE; }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < RESPONSE_READ_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const take = Math.min(value.byteLength, RESPONSE_READ_MAX_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
    }
  } catch { /* reset or timed out mid-body: keep what arrived */ }
  // Stop pulling: the rest is never read, and cancelling closes the connection.
  reader.cancel().catch(() => {});
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return new TextDecoder().decode(out);
}

// `p`, or an AbortError the moment `signal` aborts, whichever is first. The DNS
// lookup takes no signal, so without this a receiver's tarpit nameserver held a
// delivery (and, before the retry loop ran deliveries concurrently, every
// delivery queued behind it) for as long as the resolver kept trying. The
// lookup itself runs on; only the wait for it ends.
function beforeAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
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
  const timeoutMs = requestTimeoutMs;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // SSRF guard — re-checked every attempt, inside the same deadline as the request.
    const addrs = await beforeAbort(assertDeliverableUrl(url), ctrl.signal);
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
        'accept-encoding': 'identity',
        ...extraHeaders,
      },
      // manual: do NOT auto-follow redirects — a target that 302s to
      // 169.254.169.254 would otherwise bypass assertDeliverableUrl (which
      // only vetted the original url). A 3xx is just a non-2xx delivery.
      body, signal: ctrl.signal, redirect: 'manual',
      // Never inflate the reply (readResponseSample): a gzip bomb stays its
      // compressed size.
      decompress: false,
      ...(tls.serverName ? { tls } as any : {}),
    });
    const text = await readResponseSample(res).catch(() => '');
    if (res.ok) return { ok: true, code: res.status, body: text };
    return { ok: false, code: res.status, body: text, err: `HTTP ${res.status}` };
  } catch (e: any) {
    return { ok: false, code: null, body: '', err: e?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e?.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

export const __deliverForTests = deliver;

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

function subscribesTo(sub: any, event: WebhookEvent): boolean {
  const ev = sub.events ?? [];
  return ev.length === 0 || ev.includes('*') || ev.includes(event);
}

/**
 * Whether any enabled webhook of the org would receive `event`, from the same
 * cached read fireWebhook makes. For a fire site that has to read the database
 * to build its payloads (snapshot.removed on a sandbox delete reads the
 * sandbox's snapshots): it skips that read when nobody listens, which is
 * almost every org. A failed lookup answers false, as fireWebhook then
 * delivers nothing either.
 */
export async function webhookSubscribed(orgId: string, event: WebhookEvent): Promise<boolean> {
  try { return (await enabledSubscriptions(orgId)).some((s) => subscribesTo(s, event)); } catch { return false; }
}

export function fireWebhook(orgId: string, event: WebhookEvent, payload: Record<string, unknown>): void {
  (async () => {
    let subs: any[];
    try { subs = await enabledSubscriptions(orgId); } catch { return; }
    const matching = subs.filter((s) => subscribesTo(s, event));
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

/** Write down one delivery as pending. False when one with this id is there already. */
const openDelivery = async (id: string, sub: any, orgId: string, event: string, payload: Record<string, unknown>): Promise<boolean> =>
  (await dbGlobal.insert(webhookDeliveries).values({ id, webhookId: sub.id, orgId, event, payload, status: 'pending', attempt: 0 })
    .onConflictDoNothing({ target: webhookDeliveries.id }).returning({ id: webhookDeliveries.id })).length > 0;

// Insert one 'pending' delivery row, POST it, and record the outcome. Shared by
// fireWebhook's fan-out and the "send test" endpoint. Returns the delivery id
// (or null if the row couldn't be inserted, e.g. the hook was just deleted).
export async function deliverToHook(
  sub: any, orgId: string, event: string, payload: Record<string, unknown>,
): Promise<string | null> {
  const dlvId = `whd_${ulid()}`;
  try { await openDelivery(dlvId, sub, orgId, event, payload); } catch { return null; }   // FK violation = webhook deleted between SELECT and INSERT
  await firstAttempt(dlvId, sub, orgId, event, payload);
  return dlvId;
}

/** The webhooks of the org that take `event` now. Throws when that cannot be read. */
export const subscribersOf = async (orgId: string, event: WebhookEvent): Promise<string[]> =>
  (await enabledSubscriptions(orgId)).filter((s) => subscribesTo(s, event)).map((s) => s.id);

/**
 * Hand an event to the webhooks `to`, for a caller that writes down whom it owes
 * what before it asks. However often it asks with the same `key` and `at`, each
 * gets one delivery: its id is made of them, and begins with the time as every
 * delivery's does. When this returns they are written, and the retry loop sees to
 * them; the first attempts are not waited for. Throws when one could not be
 * written: ask again. Returns those that have it: not one switched off since.
 */
export async function deliverOnce(to: string[], orgId: string, event: WebhookEvent, payload: Record<string, unknown>, key: string, at: Date): Promise<string[]> {
  const subs = (await enabledSubscriptions(orgId)).filter((s) => to.includes(s.id) && subscribesTo(s, event));
  await Promise.all(subs.map(async (sub) => {
    const id = `whd_${encodeTime(at.getTime(), 10)}${createHash('sha256').update(`${key}/${sub.id}`).digest('hex').slice(0, 16).toUpperCase()}`;
    if (await openDelivery(id, sub, orgId, event, payload)) void firstAttempt(id, sub, orgId, event, payload).catch(() => {});
  }));
  return subs.map((s) => s.id);
}

async function firstAttempt(dlvId: string, sub: any, orgId: string, event: string, payload: Record<string, unknown>): Promise<void> {
  const body = deliveryBody(dlvId, event, orgId, payload);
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
}

// ── retention ───────────────────────────────────────────────────────────────

export const DELIVERY_RETENTION_DAYS = 30;
export const DELIVERY_PRUNE_BATCH = 1000;
const DELIVERY_PRUNE_EVERY_MS = 10 * 60_000;
/** How long one prune keeps taking batches; the next one takes the rest. */
const DELIVERY_PRUNE_BUDGET_MS = 10_000;

/** Its own timer, so neither a delivery nor the retry loop waits for it. `isLeader` is checked per tick. */
export function startWebhookRetention(isLeader: () => boolean): void {
  setInterval(() => {
    if (!isLeader()) return;
    pruneWebhookDeliveries().catch((e) => console.warn(`[webhooks] delivery prune: ${(e as Error).message}`));
  }, DELIVERY_PRUNE_EVERY_MS).unref();
}

/**
 * Delete finished deliveries past the retention, in batches of DELIVERY_PRUNE_BATCH, until a
 * batch comes back short or the budget is spent. Returns how many rows went.
 *
 * No index leads with created_at, but every id is 'whd_' + ULID (deliverToHook, the only insert),
 * so ids sort by time and the primary key reads the old ones. created_at still decides: an id that
 * sorts early never deletes a recent row.
 *
 * Only the terminal states go (webhookDeliveryState.ts). 'pending' and 'failed' rows still have an
 * attempt coming, and so does a dead letter a user retried, which is 'failed' again. The row lock
 * re-checks that on the row's latest version, and SKIP LOCKED passes over a row that a manual
 * retry or another control plane's prune holds.
 */
export async function pruneWebhookDeliveries(budgetMs = DELIVERY_PRUNE_BUDGET_MS): Promise<number> {
  const end = Date.now() + budgetMs;
  const before = `whd_${encodeTime(Date.now() - DELIVERY_RETENTION_DAYS * 86_400_000, 10)}`;
  let total = 0;
  for (;;) {
    const rows = await dbGlobal.execute(sql`
      DELETE FROM ${webhookDeliveries} WHERE id = ANY(ARRAY(
        SELECT id FROM ${webhookDeliveries}
         WHERE id < ${before}
           AND created_at < now() - make_interval(days => ${DELIVERY_RETENTION_DAYS})
           AND status IN ('success', 'dead_letter')
         ORDER BY id
         LIMIT ${DELIVERY_PRUNE_BATCH}
         FOR UPDATE SKIP LOCKED))
      RETURNING id
    `) as unknown as unknown[];
    total += rows.length;
    if (rows.length < DELIVERY_PRUNE_BATCH || Date.now() >= end) return total;
  }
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
// One cycle claims at most RETRY_CYCLE_MAX due rows, at most
// RETRY_PER_ORG_PER_CYCLE of them from any one org, and delivers them
// RETRY_CONCURRENCY at a time. Before, it delivered up to 100 rows one after
// another, each up to 5 s, oldest first: one org whose receivers tarpit every
// request (or whose manual retries kept its rows at the front) held every other
// org's retries for minutes per cycle, and past the 60 s lease. Now an org gets
// at most 5 of the 16 lanes for at most one request deadline each, and the
// claimed 100 finish within ceil(100 / 16) deadlines, inside the lease.
export const RETRY_CYCLE_MAX = 100;
export const RETRY_PER_ORG_PER_CYCLE = 5;
export const RETRY_CONCURRENCY = 16;

// A manual retry (POST /v1/webhooks/:id/deliveries/:did/retry) is a row whose
// error_message ends with this tag. Only that route appends it, and every
// outcome of the attempt that claims the row rewrites error_message (null on
// success), so the tag lasts from the press to that outcome. `attempt = 0` is
// no marker: a first failure and an orphan re-arm are attempt 0 too.
export const MANUAL_RETRY_TAG = ' [manual retry]';
// The claim serves those first, within the org's share and in the cycle's cap.
// The route sets next_retry_at = now(), the NEWEST due time of its org, so
// oldest-first alone put a person's retry behind the org's whole automatic
// backlog, 5 rows per 30 s (951 rows on the release lane, 2026-12-07).
const MANUAL_FIRST = sql.raw(`(error_message LIKE '%${MANUAL_RETRY_TAG}') IS TRUE DESC`);

type ClaimedDelivery = { id: string; webhook_id: string; org_id: string; event: string; payload: unknown; attempt: number | null; lease: string };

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
  //
  // Fair share: the innermost read ranks each org's due rows manual retries
  // first, then round robin across the org's hooks (every hook's oldest due
  // row, then every hook's second, ...), and keeps the first
  // RETRY_PER_ORG_PER_CYCLE. Ranked oldest first across the whole org, one hook
  // whose endpoint fails every event builds a backlog that takes all of the
  // org's automatic slots each cycle, and a sibling hook's retries wait until
  // that backlog drains: about an hour behind 500 due rows at 5 per 30 s cycle.
  // The locking SELECT around it re-checks that each row is still due and takes
  // RETRY_CYCLE_MAX of those, manual retries first. The ranking sits in its own subquery because Postgres refuses
  // FOR UPDATE on a query level with a window function; the lock and the due
  // re-check stay on the same level as before, so a row another claimer locked
  // is skipped and one it already leased is no longer due.
  const due = await db.execute(sql`
    UPDATE ${webhookDeliveries}
       SET next_retry_at = now() + ${`${CLAIM_LEASE_S} seconds`}::interval
     WHERE id IN (
       SELECT id FROM ${webhookDeliveries}
        WHERE id IN (
                SELECT ranked.id FROM (
                  SELECT id, row_number() OVER (PARTITION BY org_id ORDER BY ${MANUAL_FIRST}, hook_rank ASC, next_retry_at ASC, id ASC) AS org_rank
                    FROM (
                      SELECT id, org_id, next_retry_at, error_message,
                             row_number() OVER (PARTITION BY webhook_id ORDER BY next_retry_at ASC, id ASC) AS hook_rank
                        FROM ${webhookDeliveries}
                       WHERE status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= now()
                    ) per_hook
                ) ranked
                 WHERE ranked.org_rank <= ${sql.raw(String(RETRY_PER_ORG_PER_CYCLE))}
              )
          AND status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= now()
        ORDER BY ${MANUAL_FIRST}, next_retry_at ASC
        LIMIT ${sql.raw(String(RETRY_CYCLE_MAX))}
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id, webhook_id, org_id, event, payload, attempt, next_retry_at::text AS lease
  `) as ClaimedDelivery[];
  if (!due.length) return;
  // Hydrate the matching webhook rows in one go.
  const ids = Array.from(new Set(due.map(d => d.webhook_id)));
  const subs = await db.select().from(webhooks).where(inArray(webhooks.id, ids));
  const subById = new Map(subs.map(s => [s.id, s]));
  // (2) Deliver RETRY_CONCURRENCY at a time, in claim order. Each row's outcome
  // is written as soon as its own attempt ends, exactly as before.
  let next = 0;
  const lane = async () => {
    while (next < due.length) {
      const d = due[next++]!;
      await retryClaimed(d, subById.get(d.webhook_id)).catch((e: any) => {
        console.warn(`[webhooks] retry ${d.id}: ${e?.message ?? e}`);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(RETRY_CONCURRENCY, due.length) }, lane));
}

async function retryClaimed(d: ClaimedDelivery, sub: typeof webhooks.$inferSelect | undefined): Promise<void> {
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
    return;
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
    return;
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
