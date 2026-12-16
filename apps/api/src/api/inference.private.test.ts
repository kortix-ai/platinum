// Private inference: models granted per org (limits.org_overrides[org].inferenceModels)
// and the audio routes, over HTTP against fake Zen, Morph, Google and Inworld upstreams. No
// database: config is never loaded, so the meter records nothing and no org has
// a grant. A plain org stands for an ungranted one; an admin (who bypasses the
// grant, as every inference check) drives the served paths.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { audioFormatOf, geminiTranscribeBody, geminiVerbose, geminiVoiceFor, headerDeadlineMs, inferenceRoute, inworldPrompts,
  rememberVoiceGenders, SILENT_RMS, unsupportedField, wavRms, wavSeconds } from './inference';
import { __resetBreakersForTest } from '../inferenceBreaker';
import { grantedInferenceModelsFrom, orgMayUseInferenceModel, validateOrgOverrides } from '../config';
import { AUDIO_MODELS, INFERENCE_MODELS } from '../inferenceModels';

type Hit = { path: string; headers: Headers; json?: any; form?: any };
let hits: Hit[] = [];
let sttStatus = 200;
let sttDelayMs = 0;
let sttTranscript = 'Hello there.';
let sttAudioMs: number | undefined = 2400;
let ttsStatus = 200;
let ttsErrorFirst = false;
let zenStatus = 200;
let zenDelayMs = 0;
let zenRejects: string | undefined;
let morphStatus = 200;
let morphDelayMs = 0;
let morphRejects: string | undefined;
let googleStatus = 200;
let googleTranscript: unknown = { speech: true, transcript: 'Hello from the fallback.', language: 'en' };
const GEMINI_PCM = [new Uint8Array([7, 8, 9, 10]), new Uint8Array([11, 12])];
const servers: ReturnType<typeof Bun.serve>[] = [];
const PCM = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6])];

function serve(name: string, fetch: (req: Request) => Promise<Response>) {
  const s = Bun.serve({ port: 0, fetch });
  servers.push(s);
  process.env[`PT_INFERENCE_${name}_URL`] = `http://127.0.0.1:${s.port}`;
  process.env[`PT_INFERENCE_${name}_API_KEY`] = `${name.toLowerCase()}-key`;
}

// Listed models need a key on their upstream; nothing is ever sent to this one.
const LISTED_ONLY = ['OPENROUTER'];

/** A 16 kHz mono 16-bit WAV of `seconds` of silence, the shape the Kortix voice sends. */
function wav(seconds: number): Uint8Array {
  const pcm = Math.round(seconds * 32_000);
  const buf = new Uint8Array(44 + pcm);
  const v = new DataView(buf.buffer);
  const tag = (at: number, t: string) => { for (let i = 0; i < 4; i++) buf[at + i] = t.charCodeAt(i); };
  tag(0, 'RIFF'); v.setUint32(4, 36 + pcm, true); tag(8, 'WAVE'); tag(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16_000, true); v.setUint32(28, 32_000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); tag(36, 'data'); v.setUint32(40, pcm, true);
  return buf;
}

/** The same WAV with a 440 Hz tone at `amplitude` (RMS = amplitude / sqrt 2): a clip with sound in it. */
function tone(seconds: number, amplitude = 3_000): Uint8Array {
  const buf = wav(seconds);
  const v = new DataView(buf.buffer);
  for (let i = 0; 44 + i * 2 + 1 < buf.length; i++) v.setInt16(44 + i * 2, Math.round(amplitude * Math.sin(2 * Math.PI * 440 * i / 16_000)), true);
  return buf;
}

beforeAll(() => {
  for (const n of LISTED_ONLY) process.env[`PT_INFERENCE_${n}_API_KEY`] = `${n.toLowerCase()}-key`;
  // The Inworld catalog as GET /audio/voices teaches it; also keeps the 6-hourly refresh from firing mid-test.
  rememberVoiceGenders([{ voiceId: 'Ashley', description: 'warm female' }, { voiceId: 'Dennis', description: 'Deep, calm middle-aged male voice' }]);
  serve('ZEN', async (req) => {
    const json = await req.json() as any;
    hits.push({ path: new URL(req.url).pathname, headers: req.headers, json });
    if (zenDelayMs) await Bun.sleep(zenDelayMs);
    // Zen is strict OpenAI: an unknown field is a 400 (prod 2026-11-12: `reasoning_format`).
    const extra = zenRejects ?? Object.keys(json).find((k) => k === 'reasoning_format');
    if (extra) return Response.json({ error: { message: `[invalid_request_error] Extra inputs are not permitted, field: '${extra}'`, type: 'invalid_request_error' } }, { status: 400 });
    if (zenStatus !== 200) return Response.json({ error: { message: 'Insufficient balance' } }, { status: zenStatus });
    return Response.json({ id: 'chatcmpl-zen', model: json.model, choices: [{ message: { content: 'zen ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  });
  serve('MORPH', async (req) => {
    const json = await req.json() as any;
    hits.push({ path: new URL(req.url).pathname, headers: req.headers, json });
    if (morphDelayMs) await Bun.sleep(morphDelayMs);
    if (morphRejects) return Response.json({ error: { message: `[invalid_request_error] Extra inputs are not permitted, field: '${morphRejects}'`, type: 'invalid_request_error' } }, { status: 400 });
    if (morphStatus !== 200) return Response.json({ error: { message: 'Insufficient balance' } }, { status: morphStatus });
    return Response.json({ id: 'chatcmpl-morph', model: json.model, choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  });
  serve('GOOGLE', async (req) => {
    const json = await req.json() as any;
    const path = new URL(req.url).pathname;
    hits.push({ path, headers: req.headers, json });
    if (googleStatus !== 200) return Response.json([{ error: { code: googleStatus, message: 'Google is down' } }], { status: googleStatus });
    if (path.endsWith(':streamGenerateContent')) {
      const events = GEMINI_PCM.map((b) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/l16; rate=24000; channels=1', data: Buffer.from(b).toString('base64') } }] } }] })}\r\n\r\n`);
      return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
    }
    const audio = (json.messages?.[0]?.content ?? []).some?.((p: any) => p?.type === 'input_audio');
    const content = audio ? (typeof googleTranscript === 'string' ? googleTranscript : JSON.stringify(googleTranscript)) : '2.7%';
    return Response.json({ id: 'chatcmpl-google', model: json.model, choices: [{ message: { content } }],
      usage: { prompt_tokens: 1114, completion_tokens: 4, total_tokens: 1118 } });
  });
  serve('INWORLD', async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/stt/v1/transcribe') {
      const form = await req.formData();
      hits.push({ path, headers: req.headers, form });
      if (sttDelayMs) await Bun.sleep(sttDelayMs);
      if (sttStatus !== 200) return Response.json({ error: { message: 'Inworld rejected the file' } }, { status: sttStatus });
      const words = sttTranscript ? [{ word: 'Hello', confidence: 0, startTimeMs: 100, endTimeMs: 500 }, { word: 'there.', confidence: 0, startTimeMs: 500, endTimeMs: 900 }] : [];
      return Response.json({ transcription: { transcript: sttTranscript, isFinal: true, wordTimestamps: words },
        ...(sttAudioMs !== undefined ? { usage: { transcribedAudioMs: sttAudioMs, modelId: 'inworld/inworld-stt-1' } } : {}) });
    }
    if (path === '/tts/v1/voices') {
      hits.push({ path, headers: req.headers });
      return Response.json({ voices: [{ voiceId: 'Ashley', displayName: 'Ashley', description: 'warm female', languages: ['en'], tags: ['calm'] }] });
    }
    const json = await req.json() as any;
    hits.push({ path, headers: req.headers, json });
    if (ttsStatus !== 200) return Response.json({ error: { message: 'Inworld is down' } }, { status: ttsStatus });
    if (ttsErrorFirst) return new Response(`${JSON.stringify({ error: { message: 'Inworld voice engine failed' } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
    const lines = PCM.map((b) => JSON.stringify({ result: { audioContent: Buffer.from(b).toString('base64') } }));
    return new Response(`${lines.join('\n')}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
  });
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const n of ['ZEN', 'MORPH', 'INWORLD', 'GOOGLE']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
  for (const n of LISTED_ONLY) delete process.env[`PT_INFERENCE_${n}_API_KEY`];
});
beforeEach(() => {
  hits = []; sttStatus = 200; sttDelayMs = 0; sttTranscript = 'Hello there.'; sttAudioMs = 2400;
  ttsStatus = 200; ttsErrorFirst = false; zenStatus = 200; zenDelayMs = 0; zenRejects = undefined; morphStatus = 200; morphDelayMs = 0; morphRejects = undefined; googleStatus = 200;
  googleTranscript = { speech: true, transcript: 'Hello from the fallback.', language: 'en' };
  __resetBreakersForTest();
});

const appAs = (role: 'org' | 'admin') => new Hono<{ Variables: { auth: any } }>()
  .use('*', async (c, next) => { c.set('auth', { orgId: 'org_plain', userId: 'u1', role }); await next(); })
  .route('/v1/inference', inferenceRoute);
const plain = appAs('org');
const admin = appAs('admin');
const PRIVATE_CHAT = INFERENCE_MODELS.filter((m) => m.private).map((m) => m.id);
const PRIVATE_AUDIO = AUDIO_MODELS.map((m) => m.id);

const chat = (app: Hono<any>, model: string, effort = 'none') => app.request('/v1/inference/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say ok.' }], reasoning_effort: effort, reasoning_format: 'hidden', provider: { only: ['x'] } }),
});
// The Kortix voice's request (packages/voice/src/speech.ts transcribe): a WAV, the model, its vocabulary, temperature 0.
const transcribe = (app: Hono<any>, model: string, format?: string, extra: Record<string, string> = {}, file: Uint8Array = tone(1.5)) => {
  const form = new FormData();
  form.append('file', new Blob([file], { type: 'audio/wav' }), 'turn.wav');
  form.append('model', model);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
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

test('/models lists the private models, marked private; none is served by Groq any more', async () => {
  const data = ((await (await admin.request('/v1/inference/models')).json()) as any).data;
  const byId = new Map(data.map((m: any) => [m.id, m]));
  for (const id of [...PRIVATE_CHAT, ...PRIVATE_AUDIO]) expect((byId.get(id) as any)?.private).toBe(true);
  // Morph is zero-retention: the voice's fast models now claim it.
  expect((byId.get('qwen3.8-27b') as any).zdr).toBe(true);
  expect((byId.get('qwen3.8-27b') as any).data_collection).toBe('deny');
  expect((byId.get('qwen3.8-27b') as any).pricing).toMatchObject({ input: 0.3, output: 1.2 });
  expect((byId.get('deepseek-v4.1-flash') as any).private).toBeUndefined();
  expect((byId.get('whisper-large-v3') as any).pricing).toEqual({ audio_hour: 0.15, min_seconds: 1 });
  expect((byId.get('whisper-large-v3-turbo') as any).pricing).toEqual({ audio_hour: 0.15, min_seconds: 1 });
  for (const m of [...INFERENCE_MODELS.flatMap((x) => x.chain), ...AUDIO_MODELS]) expect(m.upstream).not.toBe('groq');
  expect((byId.get('inworld-tts-2') as any).pricing).toEqual({ characters_million: 25 });
  // A token-priced lineup reader (Kortix's managed models) finds no token price on audio.
  expect((byId.get('inworld-tts-2') as any).pricing.input).toBeUndefined();
});

// Abliterated (owner's call, 2026-11-27): private, Morph alone, about 20% above
// Morph's list, and no zero-retention claim since Morph states none for them.
test('the abliterated models are served by Morph under its ids, priced above Morph, claiming no zero retention', async () => {
  const data = ((await (await admin.request('/v1/inference/models')).json()) as any).data;
  const byId = new Map(data.map((m: any) => [m.id, m]));
  for (const [id, upstream, pricing] of [
    ['deepseek-v4.1-flash-abliterated', 'morph-dsv41flash-abliterated', { input: 0.36, cached_input: 0.036, output: 1.44 }],
  ] as const) {
    const m = byId.get(id) as any;
    expect(m).toMatchObject({ private: true, zdr: false, context_length: 1_048_576, pricing });
    expect(m.data_collection).toBeUndefined();
    const model = INFERENCE_MODELS.find((x) => x.id === id)!;
    expect(model.chain).toHaveLength(1);
    const step = model.chain[0]!;
    if (!('cost' in step)) throw new Error(`${id}: its one step must carry Morph's cost`);
    for (const k of ['input', 'cachedInput', 'output'] as const) expect(model.price[k]).toBeGreaterThan(step.cost[k]);
    hits = [];
    const res = await chat(admin, id, 'low');
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).model).toBe(id);
    expect(hits.map((h) => h.json?.model)).toEqual([upstream]);
  }
  // Kimi K3.1 Pro Abliterated left with Kimi K3.1 Pro (owner's call, 2026-12-03).
  expect(byId.has('kimi-k3.1-pro-abliterated')).toBe(false);
});

// Groq's key answered 401 on 2026-11-11 and Groq was dropped: the voice's two fast
// ids are DeepSeek V4.1 Flash, Morph first (1214; p50 386-406 ms on voice-sized
// requests, 2026-12-16) and Zen second, so one vendor's dead key or empty balance
// never silences a call. Reasoning is pinned off on both: the router asks
// gpt-oss-20b for `low`, which on DeepSeek spent a 4-token budget reasoning.
test('the voice fast models are served by Morph under their own ids, as DeepSeek V4.1 Flash 1214, reasoning pinned off', async () => {
  for (const [id, asked] of [['qwen3.8-27b', 'none'], ['gpt-oss-20b', 'low']] as const) {
    hits = [];
    const res = await chat(admin, id, asked);
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(hits).toHaveLength(1);
    expect(hits[0]!.path).toBe('/chat/completions');
    expect(hits[0]!.json.model).toBe('morph-dsv41flash-1214');
    expect(hits[0]!.json.reasoning_effort).toBe('none');
    expect(hits[0]!.headers.get('authorization')).toBe('Bearer morph-key');
    expect(j.model).toBe(id);
    // DeepSeek V4.1 Flash's price: $0.30 in / $1.20 out per 1M.
    expect(j.usage.cost).toBeCloseTo((10 * 0.3 + 2 * 1.2) / 1e6, 12);
  }
});

// Prod 2026-11-12: Zen answered 400 "Extra inputs are not permitted" to a field
// Morph ignores, and the router handed the 400 to the voice as its own error.
test('a 400 naming a field the vendor does not take fails over to the next vendor; the last vendor\'s 400 is the caller\'s', async () => {
  morphRejects = 'logit_bias';
  const res = await chat(admin, 'qwen3.8-27b');
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.headers.get('authorization'))).toEqual(['Bearer morph-key', 'Bearer zen-key']);
  // Zen is strict OpenAI: OpenRouter's `provider` and Groq's `reasoning_format` (sent by every Kortix voice step) never reach it.
  expect(hits[1]!.json.provider).toBeUndefined();
  expect(hits[1]!.json.reasoning_format).toBeUndefined();
  expect(hits[1]!.headers.get('x-opencode-session')).toBeTruthy();
  morphRejects = undefined;
  zenRejects = 'logit_bias';
  expect(((await res.json()) as any).model).toBe('qwen3.8-27b');
  // GLM: Zen, then Morph, then OpenRouter (no fake: unreachable). Zen's schema 400 still fails over.
  hits = [];
  const glm = await chat(admin, 'glm-5.3-flash', 'low');
  expect(glm.status).toBe(200);
  expect(hits.map((h) => h.headers.get('authorization'))).toEqual(['Bearer zen-key', 'Bearer morph-key']);
});

test('unsupportedField: only a 400/422 that names a refused field', () => {
  expect(unsupportedField(400, "Upstream request failed: [invalid_request_error] Extra inputs are not permitted, field: 'reasoning_format'")).toBe(true);
  expect(unsupportedField(400, 'Unrecognized request argument supplied: foo')).toBe(true);
  expect(unsupportedField(422, 'unknown field `bar`')).toBe(true);
  expect(unsupportedField(400, "This model's maximum context length is 131072 tokens")).toBe(false);
  expect(unsupportedField(503, 'Extra inputs are not permitted')).toBe(false);
});

test('Morph out of balance: the voice fast model is served by Zen, reasoning still pinned off', async () => {
  morphStatus = 402;
  const res = await chat(admin, 'gpt-oss-20b', 'low');
  expect(res.status).toBe(200);
  expect(hits.map((h) => h.headers.get('authorization'))).toEqual(['Bearer morph-key', 'Bearer zen-key']);
  expect(hits[1]!.json.model).toBe('deepseek-v4.1-flash');
  expect(hits[1]!.json.reasoning_effort).toBe('none');
  expect(((await res.json()) as any).model).toBe('gpt-oss-20b');
});

// Morph took over 10 s on 6 of 20 voice-sized requests (2026-11-11). A voice step
// is not streamed, so before failoverAfterMs a stalled vendor held the call
// until the caller gave up; now the next vendor answers after 2.5 s. Morph is
// first since 2026-12-16, so a stalled Morph is the case that matters.
test('a voice fast model abandons a vendor that has not answered in 2.5 s, streamed or not', async () => {
  morphDelayMs = 4_000;
  const t = Date.now();
  const res = await chat(admin, 'qwen3.8-27b');
  const took = Date.now() - t;
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).choices[0].message.content).toBe('zen ok');
  expect(hits.map((h) => h.headers.get('authorization'))).toEqual(['Bearer morph-key', 'Bearer zen-key']);
  expect(took).toBeGreaterThanOrEqual(2_400);
  expect(took).toBeLessThan(3_900);
}, 10_000);

test('the header deadline: the stream limit, the model\'s own when shorter, none for an unstreamed request without one', () => {
  expect(headerDeadlineMs(true)).toBe(30_000);
  expect(headerDeadlineMs(true, 2_500)).toBe(2_500);
  expect(headerDeadlineMs(true, 60_000)).toBe(30_000);
  expect(headerDeadlineMs(false, 2_500)).toBe(2_500);
  expect(headerDeadlineMs(false)).toBeUndefined();
  expect(headerDeadlineMs(false, 0)).toBeUndefined();
});

test('a public Morph model keeps the effort its caller asked for', async () => {
  const res = await chat(admin, 'deepseek-v4.1-flash', 'high');
  expect(res.status).toBe(200);
  expect(hits[0]!.json.reasoning_effort).toBe('high');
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

test('a transcription goes to Inworld STT with the voice vocabulary and bills whole seconds', async () => {
  const res = await transcribe(admin, 'whisper-large-v3-turbo', undefined, { language: 'en', prompt: 'Kortix, Bun, TypeScript, kortix, Ana & Marko' });
  expect(res.status).toBe(200);
  const j = await res.json() as any;
  expect(hits).toHaveLength(1);
  expect(hits[0]!.path).toBe('/stt/v1/transcribe');
  expect(hits[0]!.headers.get('authorization')).toBe('Basic inworld-key');
  expect(JSON.parse(hits[0]!.form!.get('transcribeConfig') as string)).toEqual({
    modelId: 'inworld/inworld-stt-1', audioEncoding: 'AUTO_DETECT', includeWordTimestamps: true,
    language: 'en', prompts: ['Kortix', 'Bun', 'TypeScript', 'Ana Marko'],
  });
  const file = hits[0]!.form!.get('file') as File;
  expect(file.name).toBe('turn.wav');
  expect(file.size).toBe(wav(1.5).length);
  // 2,400 ms transcribed: 3 whole seconds at $0.15 per hour.
  expect(j).toEqual({ text: 'Hello there.', usage: { type: 'duration', seconds: 3, cost: Math.round(3 * 150_000 / 3600) / 1e6 } });
  expect(await (await transcribe(admin, 'whisper-large-v3', 'text')).text()).toBe('Hello there.');
});

// What the Kortix voice reads (packages/voice/src/speech.ts transcribe): segments
// it keeps with heard() (no_speech_prob, avg_logprob, compression_ratio), their
// text, and the language. Inworld reports no confidence: the values are neutral.
test('verbose_json keeps Whisper\'s shape: one neutral segment, words, the language asked for', async () => {
  const v = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json', { language: 'sr' })).json() as any;
  expect(v.task).toBe('transcribe');
  expect(v.language).toBe('sr');
  expect(v.duration).toBe(2.4);
  expect(v.text).toBe('Hello there.');
  expect(v.segments).toEqual([{ id: 0, seek: 0, start: 0, end: 2.4, text: 'Hello there.', tokens: [], temperature: 0,
    avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }]);
  expect(v.words).toEqual([{ word: 'Hello', start: 0.1, end: 0.5 }, { word: 'there.', start: 0.5, end: 0.9 }]);
  expect(v.usage).toEqual({ type: 'duration', seconds: 3, cost: Math.round(3 * 150_000 / 3600) / 1e6 });

  // No speech: no segment, empty text, still billed the audio heard.
  sttTranscript = '';
  sttAudioMs = 1000;
  const quiet = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json')).json() as any;
  expect(quiet).toMatchObject({ text: '', segments: [], words: [], duration: 1, usage: { seconds: 1 } });
  expect(quiet.language).toBeUndefined();
});

test('without Inworld\'s usage the WAV header gives the duration', async () => {
  sttAudioMs = undefined;
  const v = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json', {}, wav(4.2))).json() as any;
  expect(v.duration).toBeCloseTo(4.2, 6);
  expect(v.usage.seconds).toBe(5);
});

test('the vocabulary keeps only what Inworld accepts; the WAV reader reads only WAV', () => {
  expect(inworldPrompts("Kortix, Bun & Deno, O'Brien, café_au, ćevapi, , Kortix")).toEqual(['Kortix', 'Bun Deno', "O'Brien", 'café au', 'ćevapi']);
  expect(inworldPrompts(undefined)).toEqual([]);
  expect(inworldPrompts(Array.from({ length: 150 }, (_, i) => `t${i}`).join(','))).toHaveLength(100);
  expect(wavSeconds(wav(2))).toBe(2);
  expect(wavSeconds(new Uint8Array(64))).toBeUndefined();
  expect(wavSeconds(new TextEncoder().encode('ID3' + ' '.repeat(80)))).toBeUndefined();
});

test("an upstream's refusal reaches the caller without the vendor's name", async () => {
  sttStatus = 400;
  const res = await transcribe(admin, 'whisper-large-v3');
  expect(res.status).toBe(400);
  const text = await res.text();
  expect(text).not.toMatch(/inworld/i);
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
    // The caller closes the request while Inworld is still working on it.
    sttDelayMs = 2_000;
    const ac = new AbortController();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(64)], { type: 'audio/wav' }), 'turn.wav');
    form.append('model', 'whisper-large-v3');
    const pending = admin.request(new Request('http://x/v1/inference/audio/transcriptions', { method: 'POST', body: form, signal: ac.signal }));
    setTimeout(() => ac.abort(), 100);
    expect((await pending).status).toBe(499);
    expect(lines.some((l) => /transcription org=org_plain model=whisper-large-v3: client closed request/.test(l))).toBe(true);
    sttDelayMs = 0;

    // Inworld cannot be reached (and the fallback is down too): Inworld's 502, and the line names the refused connection.
    googleStatus = 503;
    const url = process.env.PT_INFERENCE_INWORLD_URL;
    const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
    const port = closed.port;
    closed.stop(true);
    process.env.PT_INFERENCE_INWORLD_URL = `http://127.0.0.1:${port}`;
    try {
      lines.length = 0;
      const res = await transcribe(admin, 'whisper-large-v3');
      expect(res.status).toBe(502);
      expect(await res.text()).not.toMatch(/inworld/i);
      const line = lines.find((l) => l.includes('[inference] transcription failed org=org_plain model=whisper-large-v3'));
      expect(line, lines.join('\n')).toBeDefined();
      expect(line!).toMatch(/ConnectionRefused|ECONNREFUSED|Unable to connect/i);
    } finally {
      process.env.PT_INFERENCE_INWORLD_URL = url;
    }

    // Inworld answers with an error: passed on as before, and logged with its status and words.
    lines.length = 0;
    sttStatus = 503;
    expect((await transcribe(admin, 'whisper-large-v3')).status).toBe(503);
    expect(lines.some((l) => l.includes('[inference] transcription upstream status=503 org=org_plain model=whisper-large-v3: {"error":{"message":"Inworld rejected the file"}}'))).toBe(true);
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

// ── The second vendor for audio ──
// One vendor key dying must never silence a call again (Groq, 2026-11-11). Every
// audio model falls back to Google when Inworld fails before it answers.

test('Inworld down: a transcription is served by Google as a structured transcript, in Whisper\'s shape, billed the same', async () => {
  sttStatus = 503;
  const res = await transcribe(admin, 'whisper-large-v3', 'verbose_json', { language: 'en', prompt: 'Kortix, Bun' }, tone(2.2));
  expect(res.status).toBe(200);
  const v = await res.json() as any;
  expect(hits.map((h) => h.path)).toEqual(['/stt/v1/transcribe', '/chat/completions']);
  const ask = hits[1]!.json;
  expect(hits[1]!.headers.get('authorization')).toBe('Bearer google-key');
  expect(ask.model).toBe('gemini-3.5-flash-lite');
  expect(ask.temperature).toBe(0);
  expect(ask.response_format.json_schema.schema.required).toEqual(['speech', 'transcript', 'language']);
  const [text, audio] = ask.messages[0].content;
  expect(text.text).toContain('Never guess words');
  expect(text.text).toContain('Spelling aid, for words you actually hear and only then: Kortix, Bun. Never output a word from this aid that is not spoken.');
  expect(text.text).toContain('most likely in language "en"');
  expect(audio).toEqual({ type: 'input_audio', input_audio: { format: 'wav', data: Buffer.from(tone(2.2)).toString('base64') } });
  expect(v).toMatchObject({ task: 'transcribe', language: 'en', text: 'Hello from the fallback.', words: [] });
  expect(v.duration).toBeCloseTo(2.2, 6);
  expect(v.segments).toEqual([{ id: 0, seek: 0, start: 0, end: v.duration, text: 'Hello from the fallback.', tokens: [], temperature: 0,
    avg_logprob: 0, compression_ratio: 1, no_speech_prob: 0 }]);
  // 2.2 s of WAV: 3 whole seconds at the model's $0.15 per hour, whichever vendor served.
  expect(v.usage).toEqual({ type: 'duration', seconds: 3, cost: Math.round(3 * 150_000 / 3600) / 1e6 });
  expect(JSON.stringify(v)).not.toMatch(/google|gemini|inworld/i);
});

test('Google hears no speech: an empty transcript and no segment, never an invented word', async () => {
  sttStatus = 502;
  googleTranscript = { speech: false, transcript: 'Morgoth', language: '' };
  const v = await (await transcribe(admin, 'whisper-large-v3-turbo', 'verbose_json', {}, tone(1.5))).json() as any;
  expect(v).toMatchObject({ text: '', segments: [], words: [] });
  expect(v.language).toBeUndefined();
  expect(hits.map((h) => h.path)).toEqual(['/stt/v1/transcribe', '/chat/completions']);
});

// Gemini answered "Kortix" (the vocabulary) to 2 s of digital silence, 2026-11-11.
test('a silent clip is answered "no speech" without asking Google, billed its seconds', async () => {
  sttStatus = 503;
  googleTranscript = { speech: true, transcript: 'Kortix', language: 'en' };
  const v = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json', { prompt: 'Kortix' }, wav(2))).json() as any;
  expect(v).toMatchObject({ text: '', segments: [], words: [], duration: 2, usage: { seconds: 2 } });
  expect(hits.map((h) => h.path)).toEqual(['/stt/v1/transcribe']);
  // A quiet speaker (RMS well under speech's ~3,000, over the gate) is still sent.
  hits = [];
  const quiet = await (await transcribe(admin, 'whisper-large-v3', 'verbose_json', {}, tone(1, 300))).json() as any;
  expect(quiet.text).toBe('Kortix');
  expect(hits).toHaveLength(2);
});

test('wavRms reads 16-bit PCM WAV only', () => {
  expect(wavRms(wav(1))).toBe(0);
  expect(wavRms(tone(1, 3_000))).toBeCloseTo(3_000 / Math.SQRT2, -1);
  expect(wavRms(tone(1, 100))! < SILENT_RMS).toBe(true);
  expect(wavRms(tone(1, 300))! > SILENT_RMS).toBe(true);
  const float = wav(1);
  new DataView(float.buffer).setUint16(20, 3, true);
  expect(wavRms(float)).toBeUndefined();
  expect(wavRms(new Uint8Array(64))).toBeUndefined();
});

test('the transcription fallback: on each Inworld failure Platinum owns; never on the caller\'s request error', async () => {
  for (const status of [401, 402, 403, 429, 500]) {
    hits = []; sttStatus = status;
    const res = await transcribe(admin, 'whisper-large-v3');
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).text).toBe('Hello from the fallback.');
    expect(hits).toHaveLength(2);
  }
  hits = []; sttStatus = 400;
  expect((await transcribe(admin, 'whisper-large-v3')).status).toBe(400);
  expect(hits.map((h) => h.path)).toEqual(['/stt/v1/transcribe']);
});

test('both vendors down: the caller gets 503 for Inworld\'s dead key, never a 401 as if the key were theirs', async () => {
  sttStatus = 401;
  googleStatus = 503;
  const res = await transcribe(admin, 'whisper-large-v3');
  expect(res.status).toBe(503);
  expect(await res.text()).not.toMatch(/inworld|google|gemini/i);
  expect(hits).toHaveLength(2);
  // An answer that is not the structured transcript is not served either.
  hits = []; googleStatus = 200; googleTranscript = 'Morgoth';
  expect((await transcribe(admin, 'whisper-large-v3')).status).toBe(503);
});

test('no Inworld key: Google serves alone; audio Gemini cannot read (not WAV or MP3) keeps Inworld\'s answer', async () => {
  const key = process.env.PT_INFERENCE_INWORLD_API_KEY;
  delete process.env.PT_INFERENCE_INWORLD_API_KEY;
  try {
    const res = await transcribe(admin, 'whisper-large-v3');
    expect(res.status).toBe(200);
    expect(hits.map((h) => h.path)).toEqual(['/chat/completions']);
    // Still listed: the fallback serves it.
    const ids = ((await (await admin.request('/v1/inference/models')).json()) as any).data.map((m: any) => m.id);
    expect(ids).toContain('whisper-large-v3');
  } finally {
    process.env.PT_INFERENCE_INWORLD_API_KEY = key;
  }
  hits = []; sttStatus = 503;
  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
  const form = new FormData();
  form.append('file', new Blob([webm], { type: 'audio/webm' }), 'turn.webm');
  form.append('model', 'whisper-large-v3');
  const res = await admin.request('/v1/inference/audio/transcriptions', { method: 'POST', body: form });
  expect(res.status).toBe(503);
  expect(hits.map((h) => h.path)).toEqual(['/stt/v1/transcribe']);
});

test('the Gemini transcription helpers: container by magic bytes, hints, Whisper\'s shape', () => {
  expect(audioFormatOf(wav(1))).toBe('wav');
  expect(audioFormatOf(new TextEncoder().encode('ID3\u0004xxxx'))).toBe('mp3');
  expect(audioFormatOf(new Uint8Array([0xff, 0xfb, 0x90, 0x64]))).toBe('mp3');
  expect(audioFormatOf(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'audio/webm')).toBeNull();
  const body = geminiTranscribeBody('gemini-3.5-flash-lite', wav(0.1), 'wav', 'not a code', []) as any;
  expect(body.messages[0].content[0].text).not.toContain('likely in language');
  expect(body.messages[0].content[0].text).not.toContain('Words that may occur');
  expect(geminiVerbose('{"speech":true,"transcript":" Zdravo. ","language":"sr"}', 'en', wav(1), 'wav'))
    .toMatchObject({ text: 'Zdravo.', language: 'sr', duration: 1 });
  expect(geminiVerbose('{"speech":true,"transcript":"x","language":"??"}', 'de', wav(1), 'wav')).toMatchObject({ language: 'de' });
  // 16,000 bytes of MP3 at 128 kbit/s: 1 s.
  expect(geminiVerbose('{"speech":false,"transcript":"","language":""}', '', new Uint8Array(16_000), 'mp3')).toMatchObject({ duration: 1, segments: [] });
  expect(geminiVerbose('not json', 'en', wav(1), 'wav')).toBeNull();
  expect(geminiVerbose('{"transcript":"no speech flag"}', 'en', wav(1), 'wav')).toBeNull();
  expect(geminiVerbose(undefined, 'en', wav(1), 'wav')).toBeNull();
});

test('Inworld down: speech streams Gemini TTS (24 kHz PCM) in the nearest voice, priced the same', async () => {
  ttsStatus = 503;
  const res = await speak(admin, { model: 'inworld-tts-2', input: 'One hundred and thirty-two.', voice: 'Dennis' });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('audio/pcm');
  expect(res.headers.get('x-sample-rate')).toBe('24000');
  expect(Number(res.headers.get('x-platinum-cost'))).toBeCloseTo(27 * 25 / 1e6, 12);
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([7, 8, 9, 10, 11, 12]);
  expect(hits.map((h) => h.path)).toEqual(['/tts/v1/voice:stream', '/models/gemini-3.8-flash-lite-tts:streamGenerateContent']);
  expect(hits[1]!.headers.get('x-goog-api-key')).toBe('google-key');
  expect(hits[1]!.json).toEqual({
    contents: [{ role: 'user', parts: [{ text: 'One hundred and thirty-two.' }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } },
  });
});

test('an Inworld stream that errors before its first audio is replaced; nothing reaches the caller until audio comes', async () => {
  ttsErrorFirst = true;
  const res = await speak(admin, { model: 'inworld-tts-2-flash', input: 'Hi.', voice: 'Ashley' });
  expect(res.status).toBe(200);
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([7, 8, 9, 10, 11, 12]);
  expect(hits[1]!.json.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Kore');
});

test('speech falls back only where Gemini can answer the same bytes: pcm at 24000 Hz', async () => {
  ttsStatus = 503;
  const mp3 = await speak(admin, { model: 'inworld-tts-2', input: 'Hi.', voice: 'Ashley', response_format: 'mp3' });
  expect(mp3.status).toBe(503);
  expect(await mp3.text()).not.toMatch(/inworld/i);
  const slow = await speak(admin, { model: 'inworld-tts-2', input: 'Hi.', voice: 'Ashley', sample_rate: 16000 });
  expect(slow.status).toBe(503);
  expect(hits.every((h) => h.path === '/tts/v1/voice:stream')).toBe(true);
  // Both down: Inworld's 503.
  hits = []; googleStatus = 500;
  expect((await speak(admin, { model: 'inworld-tts-2', input: 'Hi.', voice: 'Ashley' })).status).toBe(503);
  expect(hits).toHaveLength(2);
});

test('the fallback voice follows the Inworld catalog\'s described gender; unknown is the default female voice', () => {
  expect(geminiVoiceFor('Dennis')).toBe('Puck');
  expect(geminiVoiceFor('ashley')).toBe('Kore');
  expect(geminiVoiceFor('Unknown')).toBe('Kore');
  rememberVoiceGenders([{ voiceId: 'Reed', description: 'Clear, professional American male voice' }, { voiceId: 'Saanvi', description: 'Crisp Indian female voice' }]);
  expect(geminiVoiceFor('Reed')).toBe('Puck');
  expect(geminiVoiceFor('Saanvi')).toBe('Kore');
});

test('every model and audio model has a second vendor, but a named singleVendor one', () => {
  for (const m of INFERENCE_MODELS) expect(new Set(m.chain.map((x) => x.upstream)).size, m.id).toBeGreaterThanOrEqual(m.singleVendor ? 1 : 2);
  for (const m of AUDIO_MODELS) expect(m.fallback.upstream, m.id).not.toBe(m.upstream);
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
