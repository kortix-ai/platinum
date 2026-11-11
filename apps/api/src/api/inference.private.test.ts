// Private inference: models granted per org (limits.org_overrides[org].inferenceModels)
// and the audio routes, over HTTP against fake Morph, Google and Inworld upstreams. No
// database: config is never loaded, so the meter records nothing and no org has
// a grant. A plain org stands for an ungranted one; an admin (who bypasses the
// grant, as every inference check) drives the served paths.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute, inworldPrompts, wavSeconds } from './inference';
import { __resetBreakersForTest } from '../inferenceBreaker';
import { grantedInferenceModelsFrom, orgMayUseInferenceModel, validateOrgOverrides } from '../config';
import { AUDIO_MODELS, INFERENCE_MODELS } from '../inferenceModels';

type Hit = { path: string; headers: Headers; json?: any; form?: any };
let hits: Hit[] = [];
let sttStatus = 200;
let sttDelayMs = 0;
let sttTranscript = 'Hello there.';
let sttAudioMs: number | undefined = 2400;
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

beforeAll(() => {
  for (const n of LISTED_ONLY) process.env[`PT_INFERENCE_${n}_API_KEY`] = `${n.toLowerCase()}-key`;
  serve('MORPH', async (req) => {
    const json = await req.json() as any;
    hits.push({ path: new URL(req.url).pathname, headers: req.headers, json });
    return Response.json({ id: 'chatcmpl-morph', model: json.model, choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
  });
  serve('GOOGLE', async (req) => {
    const json = await req.json() as any;
    hits.push({ path: new URL(req.url).pathname, headers: req.headers, json });
    return Response.json({ id: 'chatcmpl-google', model: json.model, choices: [{ message: { content: '2.7%' } }],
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
    const lines = PCM.map((b) => JSON.stringify({ result: { audioContent: Buffer.from(b).toString('base64') } }));
    return new Response(`${lines.join('\n')}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
  });
});
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const n of ['MORPH', 'INWORLD', 'GOOGLE']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
  for (const n of LISTED_ONLY) delete process.env[`PT_INFERENCE_${n}_API_KEY`];
});
beforeEach(() => { hits = []; sttStatus = 200; sttDelayMs = 0; sttTranscript = 'Hello there.'; sttAudioMs = 2400; __resetBreakersForTest(); });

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
const transcribe = (app: Hono<any>, model: string, format?: string, extra: Record<string, string> = {}, file: Uint8Array = wav(1.5)) => {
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

// Groq's key answered 401 on 2026-11-11 and Groq was dropped: the voice's two fast
// ids are DeepSeek V4.1 Flash on Morph. Reasoning is pinned off: the router asks
// gpt-oss-20b for `low`, which on DeepSeek spent a 4-token budget reasoning.
test('the voice fast models are served by Morph under their own ids, reasoning pinned off', async () => {
  for (const [id, asked] of [['qwen3.8-27b', 'none'], ['gpt-oss-20b', 'low']] as const) {
    hits = [];
    const res = await chat(admin, id, asked);
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(hits).toHaveLength(1);
    expect(hits[0]!.path).toBe('/chat/completions');
    expect(hits[0]!.json.model).toBe('morph-dsv41flash-1017');
    expect(hits[0]!.json.reasoning_effort).toBe('none');
    expect(hits[0]!.headers.get('authorization')).toBe('Bearer morph-key');
    expect(j.model).toBe(id);
    // DeepSeek V4.1 Flash's price: $0.30 in / $1.20 out per 1M.
    expect(j.usage.cost).toBeCloseTo((10 * 0.3 + 2 * 1.2) / 1e6, 12);
  }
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

    // Inworld cannot be reached: 502, and the line names the refused connection.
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
