// Prototype inference models: private models on our own GPU box, registered live in app_config
// (inference.prototype_models) instead of in code. Validation, registry, grant gating, and one request served end to
// end by a fake box through the real router. No database: the value is set through the validated test seam.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { inferenceRoute } from './api/inference';
import { __setConfigValueForTest, configValidationError, orgMayUseInferenceModel, redactConfigValue, REGISTRY, validatePrototypeModels } from './config';
import { __resetCapacityForTest, INFERENCE_MODELS, inferenceModel, namedInferenceModels, routeOrder, selfSteps } from './inferenceModels';

const KEY = 'inference.prototype_models';
const BOX_KEY = 'inference.prototype_key';
const PROTO_KEY = 'fake-prototype-bearer'.padEnd(40, 'x'); // a test value, bearer-shaped (32+ chars)
const CODE_MODEL = INFERENCE_MODELS.find((m) => !m.private)!;
const proto = (over: Record<string, unknown> = {}) => ({
  id: 'hula-proto', name: 'Hula (prototype)', url: 'https://gpu-proto.example.internal/v1/', model: 'hula', capacity: 4,
  contextLength: 131072, maxOutputTokens: 16384, price: { input: 0.1, cachedInput: 0.01, output: 0.4 }, ...over,
});

let box: ReturnType<typeof Bun.serve>;
let seen: Array<{ auth: string | null; body: any }> = [];
beforeAll(() => {
  box = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as any;
      seen.push({ auth: req.headers.get('authorization'), body });
      return Response.json({
        id: 'c1', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
      });
    },
  });
});
afterAll(() => { box.stop(true); });
afterEach(() => {
  __setConfigValueForTest(KEY, undefined);
  __setConfigValueForTest(BOX_KEY, undefined);
  __resetCapacityForTest();
  seen = [];
});

test('a valid prototype list is accepted', () => {
  expect(validatePrototypeModels([])).toBeNull();
  expect(validatePrototypeModels([proto(), proto({ id: 'hula-b', fallback: CODE_MODEL.id, vision: true, cost: { output: 0.05 } })])).toBeNull();
  expect(validatePrototypeModels([proto({ url: 'http://127.0.0.1:8100/v1' })])).toBeNull();
});

test('every malformed prototype is refused with the field it names', () => {
  const bad: Array<[unknown, RegExp]> = [
    [{}, /ARRAY/],
    [[proto({ extra: 1 })], /extra is not a prototype model field/],
    [[proto({ id: 'Hula Proto' })], /\.id must be a model id/],
    [[proto(), proto()], /listed twice/],
    [[proto({ name: '' })], /\.name/],
    [[proto({ url: 'http://gpu.example/v1' })], /\.url must be the https/],
    [[proto({ url: 'https://gpu.example/v1?key=x' })], /\.url/],
    [[proto({ model: '' })], /\.model/],
    [[proto({ capacity: 0 })], /\.capacity/],
    [[proto({ contextLength: 100 })], /\.contextLength/],
    [[proto({ maxOutputTokens: 200000 })], /\.maxOutputTokens/],
    [[proto({ price: undefined })], /\.price must be/],
    [[proto({ price: { input: -1, cachedInput: 0, output: 0 } })], /\.price\.input/],
    [[proto({ price: { input: 100000, cachedInput: 0, output: 0 } })], /\.price\.input/],
    [[proto({ cost: { output: 'x' } })], /\.cost\.output/],
    [[proto({ fallback: 'Not An Id' })], /\.fallback/],
    [[proto({ vision: 'yes' })], /\.vision/],
    [Array.from({ length: 21 }, (_, i) => proto({ id: `p${i}` })), /at most 20/],
  ];
  for (const [value, re] of bad) expect(validatePrototypeModels(value)).toMatch(re);
  expect(() => __setConfigValueForTest(KEY, [proto({ capacity: 0 })])).toThrow(/capacity/);
});

test('the box key is a secret config value: redacted, and only a bearer-shaped value is accepted', () => {
  expect(redactConfigValue(BOX_KEY, PROTO_KEY)).toEqual({ value: null, set: true });
  expect(configValidationError(REGISTRY[BOX_KEY]!, '')).toBeNull();
  expect(configValidationError(REGISTRY[BOX_KEY]!, PROTO_KEY)).toBeNull();
  expect(configValidationError(REGISTRY[BOX_KEY]!, 'short')).toMatch(/32-512/);
  expect(configValidationError(REGISTRY[BOX_KEY]!, `${PROTO_KEY} x`)).toMatch(/no spaces/);
});

test('a registered prototype is a private named model whose own box comes first', () => {
  expect(inferenceModel('hula-proto')).toBeUndefined();
  __setConfigValueForTest(BOX_KEY, PROTO_KEY);
  __setConfigValueForTest(KEY, [proto()]);
  const m = inferenceModel('hula-proto')!;
  expect(m).toMatchObject({ id: 'hula-proto', name: 'Hula (prototype)', private: true, contextLength: 131072, maxOutputTokens: 16384, chain: [] });
  expect(m.price).toEqual({ input: 100_000, cachedInput: 10_000, output: 400_000 }); // µ$ per 1M
  expect(namedInferenceModels().map((x) => x.id)).toContain('hula-proto');
  const [step] = selfSteps('hula-proto');
  expect(step).toMatchObject({ upstream: 'self', name: 'proto-hula-proto', url: 'https://gpu-proto.example.internal/v1', model: 'hula', capacity: 4, key: PROTO_KEY });
  expect(routeOrder(m, 's1')[0]).toEqual(step);
  __setConfigValueForTest(BOX_KEY, `${PROTO_KEY}-rotated`);
  expect(selfSteps('hula-proto')[0]!.key).toBe(`${PROTO_KEY}-rotated`);
  // Private: no org sees or calls it until granted.
  expect(orgMayUseInferenceModel('org_plain', m)).toBe(false);
  // Removed from config: gone on the next read.
  __setConfigValueForTest(KEY, []);
  expect(inferenceModel('hula-proto')).toBeUndefined();
});

test("a fallback puts that code model's vendor chain behind the box; a code model's id is never shadowed", () => {
  __setConfigValueForTest(KEY, [proto({ fallback: CODE_MODEL.id }), proto({ id: CODE_MODEL.id, name: 'Shadow' })]);
  expect(inferenceModel('hula-proto')!.chain).toEqual(CODE_MODEL.chain);
  expect(inferenceModel('hula-proto')!.zdr).toBe(CODE_MODEL.zdr === false ? false : undefined);
  expect(routeOrder(inferenceModel('hula-proto')!, 's1').slice(1)).toEqual([...CODE_MODEL.chain]);
  expect(inferenceModel(CODE_MODEL.id)).toBe(CODE_MODEL);
  expect(namedInferenceModels().filter((x) => x.id === CODE_MODEL.id)).toHaveLength(1);
});

test('a chat request for a prototype is served by its box with the prototype key, and it is listed', async () => {
  __setConfigValueForTest(BOX_KEY, PROTO_KEY);
  __setConfigValueForTest(KEY, [proto({ url: `http://127.0.0.1:${box.port}/v1` })]);
  const admin = new Hono<{ Variables: { auth: any } }>()
    .use('*', async (c, next) => { c.set('auth', { orgId: 'org_admin', userId: 'u1', role: 'admin' }); await next(); })
    .route('/v1/inference', inferenceRoute);
  const r = await admin.request('/v1/inference/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'hula-proto', messages: [{ role: 'user', content: 'Say ok.' }] }),
  });
  expect(r.status).toBe(200);
  const j = (await r.json()) as any;
  expect(j.choices[0].message.content).toBe('ok');
  expect(j.model).toBe('hula-proto'); // the caller sees the public id, never the box's
  expect(seen).toHaveLength(1);
  expect(seen[0].auth).toBe(`Bearer ${PROTO_KEY}`);
  expect(seen[0].body.model).toBe('hula');
  const list = (await (await admin.request('/v1/inference/models')).json()) as any;
  expect(list.data.find((x: any) => x.id === 'hula-proto')).toMatchObject({ private: true, context_length: 131072 });
});

test('an ungranted org gets 404 for a prototype, as for a model that does not exist', async () => {
  __setConfigValueForTest(KEY, [proto({ url: `http://127.0.0.1:${box.port}/v1` })]);
  const plain = new Hono<{ Variables: { auth: any } }>()
    .use('*', async (c, next) => { c.set('auth', { orgId: 'org_plain', userId: 'u1', role: 'org' }); await next(); })
    .route('/v1/inference', inferenceRoute);
  const r = await plain.request('/v1/inference/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'hula-proto', messages: [{ role: 'user', content: 'Say ok.' }] }),
  });
  expect(r.status).toBe(404);
  expect(seen).toHaveLength(0);
});
