// Private inference: models granted per org (limits.org_overrides[org].inferenceModels)
// and the audio routes, over HTTP against fake Groq and Inworld upstreams. No
// database: config is never loaded, so the meter records nothing and no org has
// a grant. A plain org stands for an ungranted one; an admin (who bypasses the
// grant, as every inference check) drives the served paths.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './inference';
import { __resetBreakersForTest } from '../inferenceBreaker';
import { grantedInferenceModelsFrom, orgMayUseInferenceModel, validateOrgOverrides } from '../config';
import { AUDIO_MODELS, INFERENCE_MODELS } from '../inferenceModels';

type Hit = { path: string; headers: Headers; json?: any; form?: any };
let hits: Hit[] = [];
let groqStatus = 200;
let groqDelayMs = 0;
let duration = 2.4;
const servers: ReturnType<typeof Bun.serve>[] = [];
const PCM = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6])];

function serve(name: string, fetch: (req: Request) => Promise<Response>) {
  const s = Bun.serve({ port: 0, fetch });
  servers.push(s);
  process.env[`PT_INFERENCE_${name}_URL`] = `http://127.0.0.1:${s.port}`;
  process.env[`PT_INFERENCE_${name}_API_KEY`] = `${name.toLowerCase()}-key`;
}

// Listed models need a key on their upstream; nothing is ever sent to these two.
const LISTED_ONLY = ['MORPH', 'OPENROUTER'];

beforeAll(() => {
  for (const n of LISTED_ONLY) process.env[`PT_INFERENCE_${n}_API_KEY`] = `${n.toLowerCase()}-key`;
  serve('GROQ', async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/audio/transcriptions') {
      const form = await req.formData();
      hits.push({ path, headers: req.headers, form });
      if (groqDelayMs) await Bun.sleep(groqDelayMs);
      if (groqStatus !== 200) return Response.json({ error: { message: 'Groq rejected the file' } }, { status: groqStatus });
      return Response.json({ task: 'transcribe', language: 'english', duration, text: ' Hello there.', segments: [{ text: ' Hello there.', avg_logprob: -0.2 }], x_groq: { id: 'req_groq_1' } });
    }
    const json = await req.json() as any;
    hits.push({ path, headers: req.headers, json });
    return Response.json({ id: 'chatcmpl-groq', model: json.model, choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, x_groq: { id: 'req_groq_2' } });
  });
  serve('GOOGLE', async (req) => {
    const json = await req.json() as any;
    hits.push({ path: new URL(req.url).pathname, headers: req.headers, json });
    return Response.json({ id: 'chatcmpl-google', model: json.model, choices: [{ message: { content: '2.7%' } }],
      usage: { prompt_tokens: 1114, completion_tokens: 4, total_tokens: 1118 } });
  });
  serve('INWORLD', async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/tts/v1/voices') {
      hits.push({ path, headers: req.headers });
      return Response.json({ voices: [{ voiceId: 'Ashley', displayName: 'Ashley', description: 'warm female', languages: ['en'], tags: ['calm'] }] });
    }
    const json = await req.json() as any;
    hits.push({ path, headers: req.headers, json });
    const lines = PCM.map((b) => JSON.stringify({ result: { audioContent: Buffer.from(b).toString('base64') } }));
    return new Response(`${lines.join('\n')}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
  });
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const n of ['GROQ', 'INWORLD', 'GOOGLE']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
  for (const n of LISTED_ONLY) delete process.env[`PT_INFERENCE_${n}_API_KEY`];
});
beforeEach(() => { hits = []; groqStatus = 200; groqDelayMs = 0; duration = 2.4; __resetBreakersForTest(); });

const appAs = (role: 'org' | 'admin') => new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_plain', userId: 'u1', role }); await next(); })
  .route('/v1/inference', inferenceRoute);
const plain = appAs('org');
const admin = appAs('admin');
const PRIVATE_CHAT = INFERENCE_MODELS.filter((m) => m.private).map((m) => m.id);
const PRIVATE_AUDIO = AUDIO_MODELS.map((m) => m.id);

const chat = (app: Hono<any>, model: string) => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say ok.' }], reasoning_effort: 'none', reasoning_format: 'hidden', provider: { only: ['x'] } }),
});
const transcribe = (app: Hono<any>, model: string, format?: string) => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(64)], { type: 'audio/wav' }), 'turn.wav');
  form.append('model', model);
  form.append('temperature', '0');
  if (format) form.append('response_format', format);
  return app.request('/v1/inference/audio/transcriptions', { method: 'POST', body: form });
};
const speak = (app: Hono<any>, body: Record<string, unknown>) => app.request('/v1/inference/audio/speech', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('an org without the grant does not see the private models and gets 404 for each, with no upstream call', async () => {
  const ids = ((await (await plain.request('/v1/inference/models')).json()) as any).data.map((m: any) => m.id);
  for (const id of [...PRIVATE_CHAT, ...PRIVATE_AUDIO]) expect(ids).not.toContain(id);
  expect(ids).toContain('deepseek-v4.1-flash');
  for (const id of PRIVATE_CHAT) {
    const res = await chat(plain, id);
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe('model_not_found');
  }
  expect((await transcribe(plain, 'whisper-large-v3')).status).toBe(404);
  expect((await speak(plain, { model: 'inworld-tts-2', input: 'Hi.', voice: 'Ashley' })).status).toBe(404);
  expect((await plain.request('/v1/inference/audio/voices')).status).toBe(404);
  expect(hits).toEqual([]);
});

test('/models lists the private models, marked private; Groq ones claim no zero retention', async () => {
  const data = ((await (await admin.request('/v1/inference/models')).json()) as any).data;
  const byId = new Map(data.map((m: any) => [m.id, m]));
  for (const id of [...PRIVATE_CHAT, ...PRIVATE_AUDIO]) expect((byId.get(id) as any)?.private).toBe(true);
  expect((byId.get('qwen3.8-27b') as any).zdr).toBe(false);
  expect((byId.get('qwen3.8-27b') as any).data_collection).toBeUndefined();
  expect((byId.get('deepseek-v4.1-flash') as any).private).toBeUndefined();
  expect((byId.get('whisper-large-v3') as any).pricing).toEqual({ audio_hour: 0.111, min_seconds: 10 });
  expect((byId.get('inworld-tts-2') as any).pricing).toEqual({ characters_million: 25 });
  // A token-priced lineup reader (Kortix's managed models) finds no token price on audio.
  expect((byId.get('inworld-tts-2') as any).pricing.input).toBeUndefined();
});

test('a private chat model is served by Groq under its own id, with OpenRouter fields dropped', async () => {
  const res = await chat(admin, 'qwen3.8-27b');
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits).toHaveLength(1);
  expect(hits[0]!.json.model).toBe('qwen/qwen3.8-27b');
  expect(hits[0]!.json.provider).toBeUndefined();
  expect(hits[0]!.json.reasoning_effort).toBe('none');
  expect(hits[0]!.json.reasoning_format).toBe('hidden');
  expect(hits[0]!.headers.get('authorization')).toBe('Bearer groq-key');
  expect(j.model).toBe('qwen3.8-27b');
  // qwen3.8-27b at $0.80 in / $4.00 out per 1M.
  expect(j.usage.cost).toBeCloseTo((10 * 0.8 + 2 * 4) / 1e6, 12);
});

test("the screen reader is served by Google's own API first, its body OpenAI fields only", async () => {
  const res = await chat(admin, 'gemini-3.5-flash-lite');
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits).toHaveLength(1);
  expect(hits[0]!.path).toBe('/chat/completions');
  expect(hits[0]!.json.model).toBe('gemini-3.5-flash-lite');
  expect(hits[0]!.json.provider).toBeUndefined();
  expect(hits[0]!.headers.get('authorization')).toBe('Bearer google-key');
  expect(j.model).toBe('gemini-3.5-flash-lite');
  // $0.30 in / $2.50 out per 1M.
  expect(j.usage.cost).toBeCloseTo((1114 * 0.3 + 4 * 2.5) / 1e6, 12);
});

test('a transcription goes to Groq as verbose_json and bills whole seconds, at least ten', async () => {
  const res = await transcribe(admin, 'whisper-large-v3-turbo');
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits).toHaveLength(1);
  expect(hits[0]!.form!.get('model')).toBe('whisper-large-v3-turbo');
  expect(hits[0]!.form!.get('response_format')).toBe('verbose_json');
  expect(hits[0]!.form!.get('temperature')).toBe('0');
  expect((hits[0]!.form!.get('file') as File).name).toBe('turn.wav');
  expect(hits[0]!.headers.get('authorization')).toBe('Bearer groq-key');
  expect(j).toEqual({ text: ' Hello there.', usage: { type: 'duration', seconds: 10, cost: Math.round(10 * 40_000 / 3600) / 1e6 } });

  duration = 12.3;
  const verbose = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json')).json() as any;
  expect(verbose.usage.seconds).toBe(13);
  expect(verbose.segments[0].avg_logprob).toBe(-0.2);
  expect(verbose.x_groq).toBeUndefined();
  expect(await (await transcribe(admin, 'whisper-large-v3', 'text')).text()).toBe(' Hello there.');
});

test("an upstream's refusal reaches the caller without the vendor's name", async () => {
  groqStatus = 400;
  const res = await transcribe(admin, 'whisper-large-v3');
  expect(res.status).toBe(400);
  const text = await res.text();
  expect(text).not.toMatch(/groq/i);
  expect(text).toContain('the provider rejected the file');
});

// Prod 2026-11-04: 25 transcription 502s in 40 minutes (14-85 ms), and not one
// line in the log saying why. Each way an audio call can fail now says so, and
// a caller that went away is 499 (as on the chat path), not a 502 of ours.
test('an audio call that gets no answer says why in the log, and a caller that left is 499', async () => {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try {
    // The caller closes the request while Groq is still working on it.
    groqDelayMs = 2_000;
    const ac = new AbortController();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(64)], { type: 'audio/wav' }), 'turn.wav');
    form.append('model', 'whisper-large-v3');
    const pending = admin.request(new Request('http://x/v1/inference/audio/transcriptions', { method: 'POST', body: form, signal: ac.signal }));
    setTimeout(() => ac.abort(), 100);
    expect((await pending).status).toBe(499);
    expect(lines.some((l) => /transcription org=org_plain model=whisper-large-v3: client closed request/.test(l))).toBe(true);
    groqDelayMs = 0;

    // Groq cannot be reached: 502, and the line names the refused connection.
    const url = process.env.PT_INFERENCE_GROQ_URL;
    const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
    const port = closed.port;
    closed.stop(true);
    process.env.PT_INFERENCE_GROQ_URL = `http://127.0.0.1:${port}`;
    try {
      lines.length = 0;
      const res = await transcribe(admin, 'whisper-large-v3');
      expect(res.status).toBe(502);
      expect(await res.text()).not.toMatch(/groq/i);
      const line = lines.find((l) => l.includes('[inference] transcription failed org=org_plain model=whisper-large-v3'));
      expect(line, lines.join('\n')).toBeDefined();
      expect(line!).toMatch(/ConnectionRefused|ECONNREFUSED|Unable to connect/i);
    } finally {
      process.env.PT_INFERENCE_GROQ_URL = url;
    }

    // Groq answers with an error: passed on as before, and logged with its status and words.
    lines.length = 0;
    groqStatus = 503;
    expect((await transcribe(admin, 'whisper-large-v3')).status).toBe(503);
    expect(lines.some((l) => l.includes('[inference] transcription upstream status=503 org=org_plain model=whisper-large-v3: {"error":{"message":"Groq rejected the file"}}'))).toBe(true);
  } finally {
    console.warn = warn;
  }
});

test('speech streams the audio itself (PCM), sent to Inworld with its Basic credential, priced per character', async () => {
  const res = await speak(admin, { model: 'inworld-tts-2', input: 'Hello there.', voice: 'Ashley', speed: 1.2 });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('audio/pcm');
  expect(res.headers.get('x-sample-rate')).toBe('24000');
  // 12 characters at $25 per 1M.
  expect(Number(res.headers.get('x-platinum-cost'))).toBeCloseTo(12 * 25 / 1e6, 12);
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3, 4, 5, 6]);
  expect(hits[0]!.path).toBe('/tts/v1/voice:stream');
  expect(hits[0]!.headers.get('authorization')).toBe('Basic inworld-key');
  expect(hits[0]!.json).toEqual({ text: 'Hello there.', voiceId: 'Ashley', modelId: 'inworld-tts-2',
    audioConfig: { audioEncoding: 'PCM', sampleRateHertz: 24000, speakingRate: 1.2 } });
});

test('speech refuses a request it cannot serve before calling Inworld', async () => {
  expect((await speak(admin, { model: 'inworld-tts-2', input: '', voice: 'Ashley' })).status).toBe(400);
  expect((await speak(admin, { model: 'inworld-tts-2', input: 'Hi.' })).status).toBe(400);
  expect((await speak(admin, { model: 'inworld-tts-2', input: 'Hi.', voice: 'Ashley', response_format: 'flac' })).status).toBe(400);
  expect((await speak(admin, { model: 'whisper-large-v3', input: 'Hi.', voice: 'Ashley' })).status).toBe(404);
  expect(hits).toEqual([]);
});

test('voices lists the speech voices without the vendor shape', async () => {
  const j = await (await admin.request('/v1/inference/audio/voices')).json() as any;
  expect(j.data).toEqual([{ id: 'Ashley', name: 'Ashley', description: 'warm female', languages: ['en'], tags: ['calm'] }]);
  expect(hits[0]!.headers.get('authorization')).toBe('Basic inworld-key');
});

test('the grant: a list of model ids per org; a public model needs none', () => {
  const map = { org_k: { inferenceModels: ['qwen3.8-27b', 'whisper-large-v3'] }, org_bad: { inferenceModels: 'qwen3.8-27b' } };
  expect(grantedInferenceModelsFrom(map, 'org_k')).toEqual(['qwen3.8-27b', 'whisper-large-v3']);
  expect(grantedInferenceModelsFrom(map, 'org_bad')).toEqual([]);
  expect(grantedInferenceModelsFrom(map, 'org_none')).toEqual([]);
  expect(orgMayUseInferenceModel('org_plain', { id: 'deepseek-v4.1-flash' })).toBe(true);
  expect(orgMayUseInferenceModel('org_plain', { id: 'qwen3.8-27b', private: true })).toBe(false);
  expect(validateOrgOverrides({ org_k: { inferenceModels: ['qwen3.8-27b'] } })).toBeNull();
  expect(validateOrgOverrides({ org_k: { inferenceModels: 'qwen3.8-27b' } })).toContain('inferenceModels must be an array');
  expect(validateOrgOverrides({ org_k: { inferenceModels: ['Bad Id'] } })).toContain('inferenceModels must be an array');
});
