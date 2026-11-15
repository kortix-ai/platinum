// How the sign-in / mail gate reads a body (verifyEmailGate.ts verifySendTarget).
//
// Three ways around the per-address bucket, each measured against the old peek:
//   - no Content-Length: the clone was read WHOLE (up to Bun's 128 MiB) before
//     its size was checked, ahead of authBodyLimit and MAX_INFLIGHT;
//   - a form body: better-auth signs in from application/x-www-form-urlencoded
//     (and from multipart, behind a content-type that names both), while the
//     peek read only JSON, so a form sign-in was held per IP only;
//   - the bucket key held the raw address, inserted before the IP check.

import { test, expect, beforeEach } from 'bun:test';
import { createHash } from 'node:crypto';
process.env.PT_SHED_DELAY_MS = '0';
const { verifyEmailSendGate, verifySendTarget, MAX_PEEK_BYTES, SIGN_IN_PATH, SIGN_UP_PATH, ATTEMPT_RATES } = await import('./verifyEmailGate');
const { __hasBucketForTest } = await import('./rateLimit');
beforeEach(() => { process.env.PT_SHED_DELAY_MS = '0'; });

const T0 = 1_960_000_000_000;
let ipN = 0;
const nextIp = () => `198.18.${Math.floor(++ipN / 250) % 250}.${(ipN % 250) + 1}`;
const gate = (req: Request) => verifyEmailSendGate(req, 'POST', new URL(req.url), false, T0);
const enc = new TextEncoder();

/** A request whose body is a stream with no Content-Length; counts what was pulled from it. */
function streamed(path: string, chunk: string, chunks: number, ct = 'application/json') {
  const pulled = { bytes: 0 };
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i++ >= chunks) { c.close(); return; }
      const b = enc.encode(chunk);
      pulled.bytes += b.byteLength;
      c.enqueue(b);
    },
  });
  const req = new Request(`https://api.platinum.dev${path}`, {
    method: 'POST', headers: { 'content-type': ct, 'x-pt-peer-ip': nextIp() }, body, duplex: 'half',
  } as RequestInit);
  return { req, pulled };
}

test('a chunked body past the cap is a 413 after reading about the cap, not the body', async () => {
  const { req, pulled } = streamed(SIGN_IN_PATH, 'x'.repeat(1024), 4096); // 4 MiB offered
  expect(req.headers.get('content-length')).toBeNull();
  const res = await gate(req);
  expect(res?.status).toBe(413);
  // The stream runs a few chunks ahead of the reader; the old peek pulled all 4 MiB.
  expect(pulled.bytes).toBeLessThan(2 * MAX_PEEK_BYTES);
});

test('a chunked body under the cap is read for its address and left intact for better-auth', async () => {
  const json = JSON.stringify({ email: 'Chunked@Example.com', password: 'hunter2hunter2' });
  const { req } = streamed(SIGN_IN_PATH, json, 1);
  expect(await verifySendTarget(req)).toEqual({ tooLarge: false, email: 'chunked@example.com' });
  expect(req.bodyUsed).toBe(false);
  expect(await req.json()).toEqual(JSON.parse(json));
});

const form = (email: string, ct = 'application/x-www-form-urlencoded') => new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
  method: 'POST',
  headers: { 'content-type': ct, 'x-pt-peer-ip': nextIp() },
  body: new URLSearchParams({ email, password: 'wrong-password' }).toString(),
});

test('a form-encoded sign-in spends the address bucket, from any number of IPs', async () => {
  const email = 'form.target@example.com';
  for (let i = 0; i < ATTEMPT_RATES.signIn.email.burst; i++) expect(await gate(form(email))).toBeNull();
  expect((await gate(form(email)))?.status).toBe(429);
  // The JSON door shares that bucket.
  const json = new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pt-peer-ip': nextIp() },
    body: JSON.stringify({ email, password: 'x' }),
  });
  expect((await gate(json))?.status).toBe(429);
});

test('a form behind a content-type better-call still reads as one is parsed too', async () => {
  // better-call allows the base type because it CONTAINS application/json, then
  // parses it as a form because it contains x-www-form-urlencoded.
  const r = form('Smuggled@Example.com', 'application/x-www-form-urlencoded+application/json');
  expect(await verifySendTarget(r)).toEqual({ tooLarge: false, email: 'smuggled@example.com' });
  const fd = new FormData();
  fd.set('email', 'multi@example.com'); fd.set('password', 'x');
  const m0 = new Request('https://api.platinum.dev/', { method: 'POST', body: fd });
  const boundary = m0.headers.get('content-type')!.split('boundary=')[1];
  const m = new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
    method: 'POST', headers: { 'content-type': `multipart/form-data+application/json; boundary=${boundary}` }, body: await m0.arrayBuffer(),
  });
  expect(await verifySendTarget(m)).toEqual({ tooLarge: false, email: 'multi@example.com' });
});

test('a repeated form field counts as the last one, which is the one better-auth uses', async () => {
  const r = new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'email=decoy%40example.com&email=real%40example.com&password=x',
  });
  expect(await verifySendTarget(r)).toEqual({ tooLarge: false, email: 'real@example.com' });
});

test('the address bucket is keyed on a sha256 of the address, never the address', async () => {
  const email = `long.${'a'.repeat(3000)}@example.com`;
  const req = new Request(`https://api.platinum.dev${SIGN_IN_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pt-peer-ip': nextIp() },
    body: JSON.stringify({ email, password: 'x' }),
  });
  expect(await gate(req)).toBeNull();
  expect(__hasBucketForTest(`signin:addr:${email}`)).toBe(false);
  expect(__hasBucketForTest(`signin:addr:${createHash('sha256').update(email).digest('hex')}`)).toBe(true);
});

test('a sign-up at every field cap (name 80, image and callbackURL 2048, password 256) is under the cap', async () => {
  const body = JSON.stringify({
    email: `${'e'.repeat(64)}@example.com`, password: 'é'.repeat(256), name: 'ñ'.repeat(80),
    image: 'https://img.example.com/' + 'i'.repeat(2024), callbackURL: 'https://platinum.dev/' + 'c'.repeat(2027),
  });
  expect(enc.encode(body).byteLength).toBeLessThan(MAX_PEEK_BYTES);
  const req = new Request(`https://api.platinum.dev${SIGN_UP_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pt-peer-ip': nextIp() }, body,
  });
  expect(await gate(req)).toBeNull();
});

test('sign-ups from rotating addresses in one IPv6 /64 share one IP bucket', async () => {
  const { ATTEMPT_RATES: R } = await import('./verifyEmailGate');
  const v6 = (i: number) => new Request(`https://api.platinum.dev${SIGN_UP_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pt-peer-ip': `2001:db8:55:9:${i.toString(16)}::1` },
    body: JSON.stringify({ email: `v6-${i}@example.com`, password: 'x'.repeat(12), name: 'n' }),
  });
  for (let i = 1; i <= R.signUp.ip.burst; i++) expect(await gate(v6(i))).toBeNull();
  expect((await gate(v6(R.signUp.ip.burst + 1)))?.status).toBe(429);
});
