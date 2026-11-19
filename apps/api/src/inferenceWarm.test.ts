// The warmer touches only idle upstreams, with their own key, and never throws.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { noteUpstreamUse, warmUpstreams } from './inferenceWarm';

const seen: Array<{ path: string; auth: string | null }> = [];
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) { seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization') }); return Response.json({ ok: true }); } });
  for (const n of ['MORPH', 'ZEN', 'OPENROUTER']) {
    process.env[`PT_INFERENCE_${n}_URL`] = `http://127.0.0.1:${server.port}/${n.toLowerCase()}`;
    process.env[`PT_INFERENCE_${n}_API_KEY`] = `${n.toLowerCase()}-key`;
  }
});
afterAll(() => {
  server.stop(true);
  for (const n of ['MORPH', 'ZEN', 'OPENROUTER']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
});

test('warms each idle upstream once, with its key, on its cheapest GET; skips one in use', async () => {
  noteUpstreamUse('zen');
  const warmed = await warmUpstreams(20_000);
  expect(warmed.sort()).toEqual(['morph', 'openrouter']);
  expect(seen.map((s) => s.path).sort()).toEqual(['/morph/models', '/openrouter/key']);
  expect(seen.find((s) => s.path === '/morph/models')?.auth).toBe('Bearer morph-key');
  // Just warmed: nothing to do on the next tick.
  expect(await warmUpstreams(20_000)).toEqual([]);
});

test('Inworld is warmed on its voice list with its Basic credential, Groq on /models with a bearer', async () => {
  for (const n of ['GROQ', 'INWORLD']) {
    process.env[`PT_INFERENCE_${n}_URL`] = `http://127.0.0.1:${server.port}/${n.toLowerCase()}`;
    process.env[`PT_INFERENCE_${n}_API_KEY`] = `${n.toLowerCase()}-key`;
  }
  try {
    seen.length = 0;
    const warmed = await warmUpstreams(20_000, Date.now() + 60_000);
    expect(warmed).toContain('inworld');
    expect(warmed).toContain('groq');
    expect(seen.find((s) => s.path === '/inworld/tts/v1/voices')?.auth).toBe('Basic inworld-key');
    expect(seen.find((s) => s.path === '/groq/models')?.auth).toBe('Bearer groq-key');
  } finally {
    for (const n of ['GROQ', 'INWORLD']) { delete process.env[`PT_INFERENCE_${n}_URL`]; delete process.env[`PT_INFERENCE_${n}_API_KEY`]; }
  }
});

test('an unreachable upstream is skipped quietly', async () => {
  process.env.PT_INFERENCE_MORPH_URL = 'http://127.0.0.1:9';
  expect(await warmUpstreams(1, Date.now() + 60_000)).not.toContain('morph');
});
