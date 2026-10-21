// Named-model inference against a DEPLOYED Platinum, end to end through the
// real upstreams. Skipped unless both are set:
//   PT_INFERENCE_LIVE_URL  e.g. https://api.platinum.dev/v1/inference
//   PT_INFERENCE_LIVE_KEY  a pt_live_ key with the inference scope, in an org
//                          with the inference override
// Run: bun test src/api/inference.live.test.ts  (≈ 3–6 min, spends a few cents)
// Upstream failover is covered by inference.router.test.ts (fake upstreams).
import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { INFERENCE_MODELS } from '../inferenceModels';

const URL_ = (process.env.PT_INFERENCE_LIVE_URL ?? '').replace(/\/+$/, '');
const KEY = process.env.PT_INFERENCE_LIVE_KEY ?? '';
const live = Boolean(URL_ && KEY);
const auth = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const T = 180_000;
// Nothing a caller receives may name or fingerprint an upstream.
const VENDOR_TRACE = /openrouter|morph|opencode|\bzen\b|deepinfra|fireworks|together|\bgen-|native_finish_reason|"provider"/i;

const post = (body: Record<string, unknown>, signal?: AbortSignal) =>
  fetch(`${URL_}/chat/completions`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal });

/** Platinum's price for `usage`, in USD (inferenceModels.ts). */
function expectedCost(modelId: string, usage: any): number {
  const p = INFERENCE_MODELS.find((m) => m.id === modelId)!.price;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return ((usage.prompt_tokens - cached) * p.input + cached * p.cachedInput + usage.completion_tokens * p.output) / 1e12;
}

async function sse(res: Response): Promise<any[]> {
  const text = await res.text();
  expect(text).not.toMatch(VENDOR_TRACE);
  const events = text.split(/\r?\n\r?\n/).filter((e) => e.startsWith('data:'));
  expect(events.at(-1)?.trim()).toBe('data: [DONE]');
  return events.slice(0, -1).map((e) => JSON.parse(e.slice(5)));
}

const content = (frames: any[]) => frames.map((f) => f.choices?.[0]?.delta?.content ?? '').join('');

/** A 16×16 solid-red PNG, built here so the test carries no binary fixture. */
function redPng(): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(16, 0); ihdr.writeUInt32BE(16, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(16).fill([255, 0, 0]).flat())]);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(Array(16).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

describe.skipIf(!live)('Platinum inference, live', () => {
  test('/models lists every named model with limits, prices, capabilities and ZDR', async () => {
    const res = await fetch(`${URL_}/models`, { headers: auth, signal: AbortSignal.timeout(15_000) });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as any).data.filter((m: any) => m.owned_by === 'platinum');
    expect(data.map((m: any) => m.id)).toEqual(INFERENCE_MODELS.map((m) => m.id));
    for (const m of data) {
      expect(m).toMatchObject({ zdr: true, data_collection: 'deny', capabilities: { tools: true } });
      expect(m.context_length).toBeGreaterThan(100_000);
      expect(m.pricing.input).toBeGreaterThan(0);
    }
  });

  for (const model of INFERENCE_MODELS) {
    describe(model.id, () => {
      test('non-streamed: public model id, an answer, and usage.cost at Platinum price', async () => {
        const res = await post({ model: model.id, messages: [{ role: 'user', content: 'What is 2+2? Answer with the number only.' }], max_tokens: 400 });
        expect(res.status).toBe(200);
        const j = await res.json() as any;
        expect(j.model).toBe(model.id);
        expect(j.id).toMatch(/^chatcmpl-/);
        expect(JSON.stringify(j)).not.toMatch(VENDOR_TRACE);
        expect(j.choices[0].message.content).toContain('4');
        expect(j.usage.cost).toBeCloseTo(expectedCost(model.id, j.usage), 10);
      }, T);

      test('streamed without include_usage: every frame has the public id, no usage chunk, ends with [DONE]', async () => {
        const res = await post({ model: model.id, stream: true, messages: [{ role: 'user', content: 'Count from 1 to 5, comma separated.' }], max_tokens: 400 });
        expect(res.status).toBe(200);
        const frames = await sse(res);
        expect(frames.every((f) => f.model === model.id)).toBe(true);
        expect(frames.some((f) => f.usage && f.choices?.length === 0)).toBe(false);
        expect(content(frames)).toContain('5');
      }, T);

      test('streamed with include_usage: the usage chunk carries usage.cost', async () => {
        const res = await post({ model: model.id, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Say hello.' }], max_tokens: 300 });
        const usage = (await sse(res)).find((f) => f.usage)?.usage;
        expect(usage?.cost).toBeCloseTo(expectedCost(model.id, usage), 10);
      }, T);

      test('tool call, then the tool result, then a final answer', async () => {
        const tools = [{ type: 'function', function: { name: 'get_weather', description: 'Weather for a city',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
        const messages: any[] = [{ role: 'user', content: 'What is the weather in Paris? Use the tool.' }];
        const first = await (await post({ model: model.id, messages, tools, tool_choice: 'auto', max_tokens: 800 })).json() as any;
        const call = first.choices[0].message.tool_calls?.[0];
        expect(call?.function?.name).toBe('get_weather');
        expect(JSON.parse(call.function.arguments).city).toMatch(/paris/i);
        messages.push(first.choices[0].message, { role: 'tool', tool_call_id: call.id, content: '{"temp_c": 21, "sky": "sunny"}' });
        const second = await (await post({ model: model.id, messages, tools, max_tokens: 800 })).json() as any;
        expect(second.choices[0].message.content).toMatch(/21|sunny/i);
      }, T);

      test('streamed tool call arrives as tool_calls deltas', async () => {
        const res = await post({ model: model.id, stream: true, max_tokens: 800,
          messages: [{ role: 'user', content: 'Call get_time for timezone UTC.' }],
          tools: [{ type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: { timezone: { type: 'string' } } } } }] });
        const frames = await sse(res);
        const args = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? []).map((t: any) => t.function?.arguments ?? '').join('');
        expect(frames.some((f) => f.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === 'get_time')).toBe(true);
        expect(JSON.parse(args).timezone).toMatch(/utc/i);
      }, T);

      if (model.vision) {
        test('vision: reads the color of an image', async () => {
          const res = await post({ model: model.id, max_tokens: 400, messages: [{ role: 'user', content: [
            { type: 'text', text: 'What single color fills this image? One word.' },
            { type: 'image_url', image_url: { url: redPng() } }] }] });
          expect(res.status).toBe(200);
          expect(((await res.json()) as any).choices[0].message.content).toMatch(/red/i);
        }, T);
      }

      for (const effort of model.reasoningEfforts) {
        test(`reasoning_effort=${effort} is accepted`, async () => {
          const res = await post({ model: model.id, reasoning_effort: effort, messages: [{ role: 'user', content: 'Is 7 prime? yes or no.' }], max_tokens: 2000 });
          expect(res.status).toBe(200);
          expect(((await res.json()) as any).choices[0].message.content).toMatch(/yes/i);
        }, T);
      }

      test('a ~120k-token prompt is served', async () => {
        const filler = 'The quick brown fox jumps over the lazy dog. '.repeat(12_000);
        const res = await post({ model: model.id, max_tokens: 300, messages: [
          { role: 'user', content: `${filler}\n\nIgnore the text above. What is the capital of Italy? One word.` }] });
        expect(res.status).toBe(200);
        const j = await res.json() as any;
        expect(j.usage.prompt_tokens).toBeGreaterThan(100_000);
        expect(j.choices[0].message.content).toMatch(/rome/i);
      }, T);
    });
  }

  test('20 concurrent streams all finish with [DONE]', async () => {
    const runs = Array.from({ length: 20 }, (_, i) => post({
      model: INFERENCE_MODELS[i % INFERENCE_MODELS.length]!.id, stream: true, max_tokens: 300,
      messages: [{ role: 'user', content: `Reply with the number ${i}.` }] }).then(sse));
    const results = await Promise.all(runs);
    results.forEach((frames, i) => expect(content(frames)).toContain(String(i)));
  }, T);

  test('a client that aborts mid-stream leaves the service healthy', async () => {
    const ctl = new AbortController();
    const res = await post({ model: INFERENCE_MODELS[0]!.id, stream: true, max_tokens: 2000,
      messages: [{ role: 'user', content: 'Write a 500-word story.' }] }, ctl.signal);
    const reader = res.body!.getReader();
    await reader.read();
    ctl.abort();
    const after = await post({ model: INFERENCE_MODELS[0]!.id, messages: [{ role: 'user', content: 'Say ok.' }], max_tokens: 200 });
    expect(after.status).toBe(200);
  }, T);

  test('errors: no key → 401; malformed request → 400 in the OpenAI shape, not retried for minutes', async () => {
    const noKey = await fetch(`${URL_}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: INFERENCE_MODELS[0]!.id, messages: [] }) });
    expect(noKey.status).toBe(401);
    const t0 = Date.now();
    const bad = await post({ model: INFERENCE_MODELS[0]!.id, messages: 'not-a-list' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.message).toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, T);

  test('an unknown model fails within the box timeout instead of hanging', async () => {
    const t0 = Date.now();
    const res = await post({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(Date.now() - t0).toBeLessThan(40_000);
  }, T);
});
