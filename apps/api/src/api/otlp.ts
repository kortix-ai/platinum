// POST /v1/otlp/v1/traces: where the OpenTelemetry SDK in an app's VM sends its
// spans. Public, as a VM has no account here: the key it was started with is
// what says whose it is (apps/traceToken.ts).
//
// This process serves every visitor of every app. So it reads who sends and
// how much, in the order of what each check costs, and never what is in a
// batch: the telemetry process does that (telemetry/traces.ts). Nothing here
// waits for the store.
//
// The answers are the protocol's own, in the format of the request. An SDK
// sends a batch again after a 429 or a 503, and drops it after any other
// refusal. One that was taken in part is a 200 that says how much was not.
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { releaseSecrets } from '../apps/env';
import { MAX_SENT } from '../apps/otlp';
import { appDeployments, appVms, apps } from '../apps/schema';
import { TRACE_TOKEN_HEADER, traceTokenVm } from '../apps/traceToken';
import { appsEnabled } from '../config';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { discardUnreadBody } from '../drainBody';
import { rateCheck } from '../rateLimit';
import type { Sender } from '../telemetry/spans';
import { telemetryOn } from '../telemetry/store';
import { maskable, sendTraces } from '../telemetry/traces';

export const OTLP_TRACES_PATH = '/v1/otlp/v1/traces';

/** Batches a second, and at once: of a VM, and of an org over all of its. */
const VM_RATE = 5, VM_BURST = 20, ORG_RATE = 20, ORG_BURST = 60;
/** Bodies read at a time, each MAX_SENT at most, and how long one may take to come. */
const READING = 64, READING_ORG = 16, READ_MS = 10_000;
/** Batches at the telemetry process at a time. Each holds one of the 256 requests this process can have open to anyone. */
const HANDING = 32, HANDING_ORG = 8;
/** How long a VM that was deleted can go on sending. */
const KNOWN_MS = 30_000, KNOWN = 10_000;

/** So many at a time, and of one org. Null, or what to call when one is over. */
function slots(all: number, ofOrg: number): (org: string) => (() => void) | null {
  const held = new Map<string, number>();
  let n = 0;
  return (org) => {
    const mine = held.get(org) ?? 0;
    if (n >= all || mine >= ofOrg) return null;
    n++; held.set(org, mine + 1);
    return () => { n--; const left = held.get(org)! - 1; if (left) held.set(org, left); else held.delete(org); };
  };
}
const reading = slots(READING, READING_ORG), handing = slots(HANDING, HANDING_ORG);

/** `null` secrets: one of them cannot be read, or there are too many to look for. */
type Known = Omit<Sender, 'secrets'> & { secrets: string[] | null };
const known = new Map<string, { at: number; sender: Promise<Known | null> }>();

/** Whose VM a row of app_vms is, by our database alone. Only ids we signed come here, so what is asked for is bounded by what exists. */
function senderOf(vmId: string): Promise<Known | null> {
  const was = known.get(vmId), now = Date.now();
  if (was && now - was.at < KNOWN_MS) return was.sender;
  known.delete(vmId);
  if (known.size >= KNOWN) known.delete(known.keys().next().value!);
  const sender = lookUp(vmId);
  known.set(vmId, { at: now, sender });
  sender.catch(() => { if (known.get(vmId)?.sender === sender) known.delete(vmId); });
  return sender;
}

async function lookUp(vmId: string): Promise<Known | null> {
  const [r] = await db.select({
    orgId: apps.orgId, appId: apps.id, sandboxId: sandboxes.id, release: appDeployments.seq,
    d: { buildEnv: appDeployments.buildEnv, envSnapshot: appDeployments.envSnapshot, source: appDeployments.source },
  }).from(appVms)
    .innerJoin(apps, and(eq(apps.id, appVms.appId), isNull(apps.deletedAt)))
    .innerJoin(appDeployments, eq(appDeployments.id, appVms.deploymentId))
    .innerJoin(sandboxes, and(eq(sandboxes.id, appVms.sandboxId), isNull(sandboxes.deletedAt)))
    .where(eq(appVms.id, vmId)).limit(1);
  if (!r) return null;
  const { d, ...sender } = r, secrets = releaseSecrets(d);
  return { ...sender, secrets: secrets && maskable(secrets) ? [...new Set(secrets)] : null };
}

/** The body, or why there is none. It is never held past MAX_SENT, nor waited for past READ_MS. */
async function bodyOf(req: Request): Promise<Uint8Array | 413 | 408> {
  if (Number(req.headers.get('content-length')) > MAX_SENT) return 413;
  const reader = req.body?.getReader(), parts: Uint8Array[] = [];
  if (!reader) return new Uint8Array();
  let size = 0, late = false;
  const timer = setTimeout(() => { late = true; reader.cancel().catch(() => {}); }, READ_MS);
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.length;
      if (size > MAX_SENT) { void reader.cancel().catch(() => {}); return 413; }
      parts.push(r.value);
    }
  } catch { return 408; } finally { clearTimeout(timer); }
  return late ? 408 : Buffer.concat(parts);
}

type Format = 'protobuf' | 'json';
const FORMATS: Record<string, Format> = { 'application/x-protobuf': 'protobuf', 'application/json': 'json' };

const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
const text = (field: number, s: string | Uint8Array): Buffer => { const b = Buffer.from(s as string); return Buffer.concat([Buffer.from([field * 8 + 2, ...varint(b.length)]), b]); };

function answer(format: Format, status: number, protobuf: () => Uint8Array, json: object, headers: Record<string, string> = {}): Response {
  return new Response(format === 'json' ? JSON.stringify(json) : protobuf() as Uint8Array<ArrayBuffer>, {
    status, headers: { 'content-type': format === 'json' ? 'application/json' : 'application/x-protobuf', 'cache-control': 'no-store', ...headers },
  });
}
/** ExportTraceServiceResponse. */
function taken(format: Format, rejected: number, why: string): Response {
  if (!rejected) return answer(format, 200, () => new Uint8Array(), {});
  return answer(format, 200, () => text(1, Buffer.concat([Buffer.from([8, ...varint(rejected)]), text(2, why)])), { partialSuccess: { rejectedSpans: String(rejected), errorMessage: why } });
}
/** google.rpc.Status. */
const CODES: Record<number, number> = { 401: 16, 403: 7, 429: 8, 503: 14 };
function refused(format: Format, status: number, why: string, againS?: number): Response {
  const code = CODES[status] ?? 3;
  return answer(format, status, () => Buffer.concat([Buffer.from([8, code]), text(2, why)]), { code, message: why }, againS ? { 'retry-after': String(againS) } : {});
}

async function take(req: Request): Promise<Response> {
  const format = FORMATS[(req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()];
  const no = (status: number, why: string, againS?: number) => refused(format ?? 'json', status, why, againS);
  const vmId = traceTokenVm(req.headers.get(TRACE_TOKEN_HEADER) ?? '');
  if (!vmId) return no(401, 'the trace token is missing or not one of ours');
  const mine = rateCheck(`otlp-vm:${vmId}`, VM_RATE, VM_BURST);
  if (!mine.ok) return no(429, 'too many batches from this VM', mine.retryAfterS);
  if (!format) return no(415, 'a batch is application/x-protobuf or application/json');
  const encoding = (req.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  if (encoding !== 'gzip' && encoding !== 'identity') return no(415, 'a batch can be packed with gzip only');

  let from: Known | null;
  try { from = await senderOf(vmId); } catch { return no(503, 'traces cannot be taken at the moment', 10); }
  if (!from || !appsEnabled(from.orgId)) return no(401, 'the VM this trace token is of is gone');
  if (!from.secrets) return no(403, 'the secrets of this app cannot be looked for in its traces: one cannot be read, or there are more than 500');
  const org = rateCheck(`otlp-org:${from.orgId}`, ORG_RATE, ORG_BURST);
  if (!org.ok) return no(429, 'too many batches from this organization', org.retryAfterS);

  const read = reading(from.orgId);
  if (!read) return no(429, 'too many batches at a time', 1);
  let body: Awaited<ReturnType<typeof bodyOf>>;
  try { body = await bodyOf(req); } finally { read(); }
  if (body === 413) return no(413, `a batch can be ${MAX_SENT / 1024} KiB at most, as it is sent`);
  if (body === 408) return no(408, 'the batch did not come in time');

  const hand = handing(from.orgId);
  if (!hand) return no(429, 'too many batches at a time', 1);
  try {
    const r = await sendTraces({ ...from, secrets: from.secrets, format, gzip: encoding === 'gzip' }, body);
    if ('refused' in r) return no(r.refused, r.why, r.refused === 429 ? 2 : r.refused === 503 ? 10 : undefined);
    return taken(format, r.rejected, r.why);
  } finally { hand(); }
}

export const otlpRoute = new Hono().post(OTLP_TRACES_PATH, async (c) => {
  if (!telemetryOn()) return c.json({ error: 'no such route', code: 'not_found' }, 404);
  const res = await take(c.req.raw);
  // An SDK reads the answer once all of its batch is sent. No more of one is read than could have been taken.
  if (res.status >= 400) await discardUnreadBody(c.req.raw, { maxBytes: 2 * MAX_SENT, timeoutMs: 2_000 });
  return res;
});
