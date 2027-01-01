// /v1/inference reads a body ONCE, capped, and only after the half of the spend
// gate that needs no body. It used to clone and parse up to Bun's 128 MiB cap
// before any gate (and transcription parsed its whole multipart form), so a
// zero-balance free org could send parallel ~100 MB bodies, each costing ~3x
// its size on the CP thread, and only then get its 402.
//
// Driven over HTTP against a fake GPU box and a fake named-model upstream. The
// billing gate and the paid lookup are mocked (mock.module is process-global,
// so this lives in its own file; CI runs one file per process).
import { afterAll, beforeAll, beforeEach, expect, mock, test, describe } from 'bun:test';
import { Hono } from 'hono';
import * as realBillingGate from '../billingGate';
import * as realInferencePaid from '../inferencePaid';
import { apiOnError } from '../apiOnError';
import { inferenceJsonMaxBytes, V1_INFERENCE_JSON_MAX_BYTES_DEFAULT } from '../jsonBodyCap';

const MiB = 1024 * 1024;
const CAP = MiB;
const state = { enforced: false, paid: new Set<string>(['org_paid']), events: [] as string[] };

mock.module('../billingGate', () => ({
  ...realBillingGate,
  liveFlags: () => ({ enforced: state.enforced, allowlist: null }),
  creditGateBlockReason: async () => null,
}));
mock.module('../inferencePaid', () => ({
  ...realInferencePaid,
  inferencePaidFor: async (orgId: string) => { state.events.push('paid?'); return state.paid.has(orgId); },
}));

type Hit = { path: string; body: string };
let hits: Hit[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
let route: typeof import('./inference');

function serve(env: string, fetch: (req: Request) => Promise<Response>) {
  const s = Bun.serve({ port: 0, fetch });
  servers.push(s);
  process.env[env] = `http://127.0.0.1:${s.port}`;
}

beforeAll(async () => {
  process.env.PT_V1_INFERENCE_JSON_MAX_BYTES = String(CAP);
  process.env.PT_V1_INFERENCE_AUDIO_MAX_BYTES = String(CAP);
  // The GPU box (passthrough) and Morph (the named model's first upstream).
  serve('PT_INFERENCE_UPSTREAM_URL', async (req) => {
    const body = await req.text();
    hits.push({ path: new URL(req.url).pathname, body });
    return Response.json({ id: 'box', choices: [{ text: 'ok' }] });
  });
  serve('PT_INFERENCE_MORPH_URL', async (req) => {
    const body = await req.text();
    hits.push({ path: new URL(req.url).pathname, body });
    const j = JSON.parse(body);
    return Response.json({ id: 'm', model: j.model, choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  process.env.PT_INFERENCE_MORPH_API_KEY = 'morph-key';
  route = await import('./inference');
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const k of ['PT_INFERENCE_UPSTREAM_URL', 'PT_INFERENCE_MORPH_URL', 'PT_INFERENCE_MORPH_API_KEY',
    'PT_V1_INFERENCE_JSON_MAX_BYTES', 'PT_V1_INFERENCE_AUDIO_MAX_BYTES']) delete process.env[k];
});
beforeEach(() => { hits = []; state.enforced = false; state.events = []; });

function app(orgId = 'org_paid', role = 'org') {
  const a = new Hono<{ Variables: { auth: any } }>();
  a.onError(apiOnError);
  a.use('*', async (c, next) => { c.set('auth', { orgId, userId: 'u1', role }); await next(); });
  a.route('/v1/inference', route.inferenceRoute);
  return a;
}

/** Counts JSON.parse calls on a string longer than `over` while `fn` runs. */
async function bigParses<T>(over: number, fn: () => T | Promise<T>): Promise<{ out: T; parses: number }> {
  const orig = JSON.parse;
  let parses = 0;
  JSON.parse = ((text: string, reviver?: any) => {
    if (typeof text === 'string' && text.length > over) parses++;
    return orig(text, reviver);
  }) as typeof JSON.parse;
  try { return { out: await fn(), parses }; } finally { JSON.parse = orig; }
}

const bigChat = (bytes: number) =>
  JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'x'.repeat(bytes) }] });

/** A body with no Content-Length; each pull is noted in state.events. */
function chunked(text: string | Uint8Array, step = 64 * 1024): ReadableStream<Uint8Array> {
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  let i = 0;
  return new ReadableStream({
    pull(ctl) {
      if (i >= bytes.length) return ctl.close();
      state.events.push('pull');
      ctl.enqueue(bytes.slice(i, i + step)); i += step;
    },
  });
}

const post = (a: Hono<any>, path: string, body: NonNullable<RequestInit['body']>, headers: Record<string, string> = {}) =>
  a.request(path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

const TOO_LARGE = { error: 'request body too large', code: 'payload_too_large', max_bytes: CAP };

describe('the cap', () => {
  test('PT_V1_INFERENCE_JSON_MAX_BYTES: 32 MiB by default; non-numeric or under 1 MiB falls back', () => {
    expect(V1_INFERENCE_JSON_MAX_BYTES_DEFAULT).toBe(32 * MiB);
    expect(inferenceJsonMaxBytes({})).toBe(32 * MiB);
    expect(inferenceJsonMaxBytes({ PT_V1_INFERENCE_JSON_MAX_BYTES: 'lots' })).toBe(32 * MiB);
    expect(inferenceJsonMaxBytes({ PT_V1_INFERENCE_JSON_MAX_BYTES: String(MiB - 1) })).toBe(32 * MiB);
    expect(inferenceJsonMaxBytes({ PT_V1_INFERENCE_JSON_MAX_BYTES: String(2 * MiB) })).toBe(2 * MiB);
  });
  test('PT_V1_INFERENCE_AUDIO_MAX_BYTES: 64 MiB by default, same fallback', () => {
    expect(route.INFERENCE_AUDIO_MAX_BYTES_DEFAULT).toBe(64 * MiB);
    expect(route.inferenceAudioMaxBytes({})).toBe(64 * MiB);
    expect(route.inferenceAudioMaxBytes({ PT_V1_INFERENCE_AUDIO_MAX_BYTES: '-5' })).toBe(64 * MiB);
    expect(route.inferenceAudioMaxBytes({ PT_V1_INFERENCE_AUDIO_MAX_BYTES: String(8 * MiB) })).toBe(8 * MiB);
  });
});

describe('chat completions over the cap', () => {
  test('declared Content-Length: 413 before a byte is buffered; never parsed, never sent upstream', async () => {
    const body = bigChat(CAP + 1000);
    const { out: r, parses } = await bigParses(CAP, () =>
      post(app(), '/v1/inference/chat/completions', body, { 'content-length': String(Buffer.byteLength(body)) }));
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual(TOO_LARGE);
    expect(parses).toBe(0);
    expect(hits).toEqual([]);
  });
  test('chunked, no Content-Length: 413 once the count passes the cap; never parsed', async () => {
    const { out: r, parses } = await bigParses(CAP, () =>
      post(app(), '/v1/inference/chat/completions', chunked(bigChat(CAP + 1000)) as any));
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual(TOO_LARGE);
    expect(parses).toBe(0);
    expect(hits).toEqual([]);
  });
  test('the passthrough (any other path) is held to the same cap', async () => {
    const r = await post(app(), '/v1/inference/completions', chunked(JSON.stringify({ prompt: 'y'.repeat(CAP + 10) })) as any);
    expect(r.status).toBe(413);
    expect(hits).toEqual([]);
  });
});

describe('what is untouched', () => {
  test('a small named-model body is parsed once and served', async () => {
    const { out: r } = await bigParses(0, () =>
      post(app(), '/v1/inference/chat/completions', bigChat(10)));
    expect(r.status).toBe(200);
    const j = await r.json() as any;
    expect(j.choices[0].message.content).toBe('hi');
    expect(hits.length).toBe(1);
    expect(JSON.parse(hits[0].body).messages[0].content).toBe('x'.repeat(10));
  });
  test('a body just under the cap still goes through (chunked)', async () => {
    const r = await post(app(), '/v1/inference/chat/completions', chunked(bigChat(CAP - 4096)) as any);
    expect(r.status).toBe(200);
    expect(hits.length).toBe(1);
  });
  test('the passthrough forwards the caller\'s bytes unchanged', async () => {
    const sent = '{"model":"box-local","prompt":"héllo ✓"}';
    const r = await post(app(), '/v1/inference/completions', sent);
    expect(r.status).toBe(200);
    expect(hits).toEqual([{ path: '/v1/completions', body: sent }]);
  });
  test('an unnamed chat model still passes through, with usage asked for on a stream', async () => {
    const r = await post(app(), '/v1/inference/chat/completions', JSON.stringify({ model: 'box-local', stream: true, messages: [] }));
    expect(r.status).toBe(200);
    expect(hits.length).toBe(1);
    expect(JSON.parse(hits[0].body).stream_options).toEqual({ include_usage: true });
  });
  test('GET is not gated and reads no body', async () => {
    state.enforced = true;
    const r = await app('org_free').request('/v1/inference/models-raw');
    expect(r.status).toBe(200);
    expect(state.events).toEqual([]);
  });
});

describe('a free org on enforced billing', () => {
  test('402 payment_required is answered before the body is read: no pull precedes the paid check, nothing parsed', async () => {
    state.enforced = true;
    const { out: r, parses } = await bigParses(1000, () =>
      post(app('org_free'), '/v1/inference/chat/completions', chunked(bigChat(CAP / 2)) as any));
    expect(r.status).toBe(402);
    expect(((await r.json()) as any).code).toBe('payment_required');
    expect(state.events[0]).toBe('paid?');
    expect(parses).toBe(0);
    expect(hits).toEqual([]);
  });
  test('an over-cap body from it is a 402 too (the gate comes first), not a 413', async () => {
    state.enforced = true;
    const body = bigChat(CAP + 1000);
    const r = await post(app('org_free'), '/v1/inference/chat/completions', body, { 'content-length': String(Buffer.byteLength(body)) });
    expect(r.status).toBe(402);
  });
  test('transcription and speech: 402 before the form or the JSON is read', async () => {
    state.enforced = true;
    const form = new FormData();
    form.set('model', 'whatever');
    form.set('file', new Blob([new Uint8Array(1000)], { type: 'audio/wav' }), 'a.wav');
    const t = await app('org_free').request('/v1/inference/audio/transcriptions', { method: 'POST', body: form });
    expect(t.status).toBe(402);
    state.events = [];
    const s = await post(app('org_free'), '/v1/inference/audio/speech', chunked(JSON.stringify({ model: 'x', input: 'hi' })) as any);
    expect(s.status).toBe(402);
    expect(state.events[0]).toBe('paid?');
  });
  test('a paid org on enforced billing is served', async () => {
    state.enforced = true;
    const r = await post(app('org_paid'), '/v1/inference/chat/completions', bigChat(10));
    expect(r.status).toBe(200);
    expect(state.events.filter((e) => e === 'paid?').length).toBeGreaterThanOrEqual(1);
  });
});

describe('audio over the cap', () => {
  const wavForm = (bytes: number) => {
    const form = new FormData();
    form.set('model', 'whatever');
    form.set('file', new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }), 'a.wav');
    return form;
  };
  test('transcription, declared Content-Length: 413 before formData()', async () => {
    const req = new Request('http://x/v1/inference/audio/transcriptions', { method: 'POST', body: wavForm(CAP + 1000) });
    const bytes = new Uint8Array(await req.arrayBuffer());
    const r = await app().request('/v1/inference/audio/transcriptions', {
      method: 'POST', body: bytes,
      headers: { 'content-type': req.headers.get('content-type')!, 'content-length': String(bytes.length) },
    });
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual(TOO_LARGE);
  });
  test('transcription, chunked: 413 once the count passes the cap', async () => {
    const req = new Request('http://x/v1/inference/audio/transcriptions', { method: 'POST', body: wavForm(CAP + 1000) });
    const ct = req.headers.get('content-type')!;
    const bytes = new Uint8Array(await req.arrayBuffer());
    const r = await app().request('/v1/inference/audio/transcriptions', {
      method: 'POST', body: chunked(bytes) as any, headers: { 'content-type': ct },
    });
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual(TOO_LARGE);
  });
  test('transcription under the cap still parses its form (an unknown model is the 404 it always was)', async () => {
    const r = await app().request('/v1/inference/audio/transcriptions', { method: 'POST', body: wavForm(1000) });
    expect(r.status).toBe(404);
  });
  test('transcription with a body that is not a form: the 400 it always was', async () => {
    const r = await post(app(), '/v1/inference/audio/transcriptions', '{"model":"x"}');
    expect(r.status).toBe(400);
  });
  test('speech over the cap: 413, never parsed', async () => {
    const { out: r, parses } = await bigParses(CAP, () =>
      post(app(), '/v1/inference/audio/speech', chunked(JSON.stringify({ model: 'x', input: 'z'.repeat(CAP + 10) })) as any));
    expect(r.status).toBe(413);
    expect(parses).toBe(0);
  });
  test('speech that is not JSON: the 400 it always was', async () => {
    const r = await post(app(), '/v1/inference/audio/speech', 'not json');
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.message).toContain('expected a JSON body');
  });
});
