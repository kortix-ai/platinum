// Inference vendor health (inferenceVendorHealth.ts): the probes, the verdicts
// and the alerts alert-cron raises. No network, no database: fetch and sql are
// fakes. The cases replay prod 2026-10-28 to 2026-11-11, when OpenRouter (401),
// Morph and Zen (402) and Groq (401) failed and nothing paged.
import { describe, expect, test } from 'bun:test';
import {
  inferenceVendorAlerts, inferenceVendorCheck, probeModel, probeRequest, probeVendors, vendorMessage, vendorsInUse, verdictOf,
  type VendorProbe,
} from './inferenceVendorHealth';
import { AUDIO_MODELS, INFERENCE_MODELS, MIN_VENDORS_PER_MODEL, vendorSteps, type UpstreamName } from './inferenceModels';

const cfg = { windowMin: 10, unservedMin: 3 };
const ok = (upstream: UpstreamName): VendorProbe => ({ upstream, verdict: 'ok', status: 200, detail: 'ok', ms: 300 });
const allOk = (): VendorProbe[] => [...vendorsInUse().keys()].map(ok);
const withProbe = (probes: VendorProbe[], p: VendorProbe) => probes.map((x) => (x.upstream === p.upstream ? p : x));

describe('what is probed', () => {
  test('every vendor a chain or an audio model routes to, with its models in routing order; never Groq', () => {
    const v = vendorsInUse();
    expect([...v.keys()].sort()).toEqual(['google', 'inworld', 'morph', 'openrouter', 'zen']);
    expect(v.get('morph')).toContain('ergo-1.0');
    expect(v.get('zen')).toEqual(['deepseek-v4.1-flash', 'ergo-1.0', 'glm-5.3-flash', 'qwen3.8-27b', 'gpt-oss-20b', 'gemini-3.5-flash-lite']);
    expect(v.get('inworld')).toEqual(AUDIO_MODELS.map((m) => m.id));
    expect(v.get('google')).toEqual(['gemini-3.5-flash-lite', ...AUDIO_MODELS.map((m) => m.id)]);
  });

  test('the probe asks each chat vendor for the model Platinum routes there, with one tiny completion', () => {
    expect(probeModel('zen')).toBe('deepseek-v4.1-flash');
    expect(probeModel('morph')).toBe('morph-dsv41flash-1214');
    // Bedrock is wired but no chain routes there (Ergo is on Morph and Zen): nothing to probe.
    expect(probeModel('bedrock')).toBeUndefined();
    expect(probeModel('google')).toBe('gemini-3.5-flash-lite');
    const zen = probeRequest('zen', { url: 'https://zen.test/v1', key: 'zk' })!;
    expect(zen.url).toBe('https://zen.test/v1/chat/completions');
    expect((zen.init.headers as any).authorization).toBe('Bearer zk');
    expect((zen.init.headers as any)['x-opencode-session']).toBe('platinum-vendor-probe');
    expect(JSON.parse(zen.init.body as string)).toEqual({ model: 'deepseek-v4.1-flash', max_tokens: 4, messages: [{ role: 'user', content: 'Reply with OK.' }] });
    const inworld = probeRequest('inworld', { url: 'https://iw.test', key: 'ik' })!;
    expect(inworld.url).toBe('https://iw.test/tts/v1/voices');
    expect((inworld.init.headers as any).authorization).toBe('Basic ik');
    expect(probeRequest('openrouter', { url: 'https://or.test/api/v1', key: 'ok' })!.url).toBe('https://or.test/api/v1/key');
  });

  test('verdicts: a key, balance, permission or model refusal is refused; Google\'s 400 for an invalid key too; the rest is down', () => {
    expect(verdictOf('zen', 200, '')).toBe('ok');
    for (const s of [401, 402, 403, 404]) expect(verdictOf('morph', s, '')).toBe('refused');
    expect(verdictOf('google', 400, '[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}]')).toBe('refused');
    expect(verdictOf('google', 400, '{"error":{"message":"max_tokens too small"}}')).toBe('down');
    expect(verdictOf('zen', 400, 'API key not valid')).toBe('down');
    for (const s of [429, 500, 502, 503]) expect(verdictOf('zen', s, '')).toBe('down');
  });

  test('probeVendors: one request per configured vendor, in parallel; no key is unconfigured; a throw is down; no key in the detail', async () => {
    const seen: string[] = [];
    const fake = (async (url: string) => {
      seen.push(url);
      if (url.startsWith('https://zen')) return Response.json({ error: { message: 'Insufficient balance for sk-live-1234567890abcdef' } }, { status: 402 });
      if (url.startsWith('https://morph')) throw new TypeError('fetch failed');
      if (url.startsWith('https://google')) return Response.json([{ error: { code: 400, message: 'API key not valid. AIzaSyD-abcdefghijklmnop', details: [{ reason: 'API_KEY_INVALID' }] } }], { status: 400 });
      return Response.json({ voices: [] });
    }) as unknown as typeof fetch;
    const access = (u: UpstreamName) => (u === 'openrouter' ? null : { url: `https://${u}.test`, key: `${u}-key` });
    const probes = await probeVendors(fake, access);
    const by = Object.fromEntries(probes.map((p) => [p.upstream, p]));
    expect(by.zen).toMatchObject({ verdict: 'refused', status: 402 });
    expect(by.zen.detail).toBe('Insufficient balance for [key]');
    expect(by.morph).toMatchObject({ verdict: 'down' });
    expect(by.morph.detail).toContain('fetch failed');
    expect(by.google).toMatchObject({ verdict: 'refused', status: 400 });
    expect(by.google.detail).not.toContain('AIza');
    expect(by.inworld).toMatchObject({ verdict: 'ok', status: 200 });
    expect(by.openrouter).toMatchObject({ verdict: 'unconfigured' });
    expect(seen.sort()).toEqual(['https://google.test/chat/completions', 'https://inworld.test/tts/v1/voices', 'https://morph.test/chat/completions', 'https://zen.test/chat/completions']);
  });

  test('vendorMessage keeps the vendor\'s words, short, and never a credential', () => {
    expect(vendorMessage('{"error":{"message":"User not found.","code":401}}')).toBe('User not found.');
    expect(vendorMessage('{"error":"Invalid API Key gsk_abcdefghijklmnopqrstu"}')).toBe('Invalid API Key [key]');
    expect(vendorMessage('<html>' + 'x'.repeat(500))).toHaveLength(160);
  });
});

describe('the alerts', () => {
  test('all vendors serving and no refused or unserved request: silent', () => {
    const probes = allOk().map((p) => (p.upstream === 'openrouter' ? { ...p, verdict: 'unconfigured' as const } : p));
    expect(inferenceVendorAlerts(probes, [], [], cfg)).toEqual([]);
  });

  // 2026-11-11 ~17:00-19:00 UTC: Zen out of balance, 13,181 requests skipped it, 17 got no answer, nobody was told.
  test('a vendor out of balance pages critical at once, names its models and the fix, and the models left on one vendor warn', () => {
    const probes = withProbe(allOk(), { upstream: 'zen', verdict: 'refused', status: 402, detail: 'Insufficient balance', ms: 200 });
    const alerts = inferenceVendorAlerts(probes, [{ upstream: 'zen', status: 402, n: 120 }], [], cfg);
    const zen = alerts.find((a) => a.key === 'inference_vendor_refused:zen')!;
    expect(zen.severity).toBe('critical');
    expect(zen.count).toBe(120);
    expect(zen.message).toContain('inference vendor zen is out of balance (HTTP 402, seen by the probe and live requests)');
    expect(zen.message).toContain('qwen3.8-27b, gpt-oss-20b');
    expect(zen.message).toContain('top up OpenCode Zen or rotate PT_INFERENCE_ZEN_API_KEY');
    // Better Stack groups an issue by its message: no counts in it.
    expect(zen.message).not.toContain('120');
    // OpenRouter is also a step of three chains, so with Zen gone only the voice ids (Zen + Morph) drop to one vendor.
    const thin = alerts.find((a) => a.key === 'inference_redundancy_lost')!;
    expect(thin.severity).toBe('warning');
    expect(thin.message).toContain('qwen3.8-27b (morph)');
    expect(thin.message).toContain('gpt-oss-20b (morph)');
    expect(thin.message).not.toContain('glm-5.3-flash');
  });

  // OpenRouter's account was deleted ~2026-10-28 and it was the last fallback of three models for two weeks.
  test('a dormant fallback with a dead account pages from the probe alone, with no traffic at all', () => {
    const probes = withProbe(allOk(), { upstream: 'openrouter', verdict: 'refused', status: 401, detail: 'User not found.', ms: 300 });
    const alerts = inferenceVendorAlerts(probes, [], [], cfg);
    expect(alerts.map((a) => a.key)).toEqual(['inference_vendor_refused:openrouter']);
    expect(alerts[0]!.message).toContain('rejected the key (HTTP 401, seen by the probe)');
    expect(alerts[0]!.count).toBe(1);
  });

  test('refusals seen only by live requests page too (the probe can pass while a model is refused)', () => {
    const alerts = inferenceVendorAlerts(allOk(), [{ upstream: 'morph', status: 403, n: 4 }, { upstream: 'morph', status: 401, n: 1 }], [], cfg);
    const morph = alerts.find((a) => a.key === 'inference_vendor_refused:morph')!;
    expect(morph.message).toContain('rejected the key and refused the account (HTTP 401/403, seen by live requests)');
    expect(morph.count).toBe(5);
  });

  test('requests no vendor served page per model from 3 in the window; fewer stay silent', () => {
    const alerts = inferenceVendorAlerts(allOk(), [], [
      { model: 'whisper-large-v3', n: 100, errorClass: 'upstream_auth' }, { model: 'glm-5.3-flash', n: 2, errorClass: 'timeout' },
    ], cfg);
    expect(alerts.map((a) => a.key)).toEqual(['inference_unserved:whisper-large-v3']);
    expect(alerts[0]).toMatchObject({ severity: 'critical', count: 100 });
    expect(alerts[0]!.message).toContain('most common class: upstream_auth');
  });

  test('a vendor with no key leaves its models on fewer vendors: warned, never paged', () => {
    const probes = withProbe(allOk(), { upstream: 'inworld', verdict: 'unconfigured', detail: 'no key configured', ms: 0 });
    const alerts = inferenceVendorAlerts(probes, [], [], cfg);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ key: 'inference_redundancy_lost', severity: 'warning', count: AUDIO_MODELS.length });
    expect(alerts[0]!.message).toContain('whisper-large-v3 (google)');
  });

  test('every model is designed with the minimum number of vendors, but a named singleVendor one', () => {
    expect(MIN_VENDORS_PER_MODEL).toBe(2);
    for (const m of INFERENCE_MODELS) {
      const vendors = new Set(vendorSteps(m, '').map((s) => s.upstream)).size;
      if (m.singleVendor) expect(vendors, m.id).toBe(1);
      else expect(vendors, m.id).toBeGreaterThanOrEqual(MIN_VENDORS_PER_MODEL);
    }
    // Each exception is the owner's call: adding one is a deliberate edit here.
    expect(INFERENCE_MODELS.filter((m) => m.singleVendor).map((m) => m.id))
      .toEqual(['ergo-1.0', 'deepseek-v4.1-flash-abliterated']);
  });

  test('a single-vendor model is warned only when its one vendor is unusable', () => {
    const quiet = inferenceVendorAlerts(withProbe(allOk(), { upstream: 'zen', verdict: 'refused', detail: '401', ms: 0 }), [], [], cfg);
    expect(quiet.find((a) => a.key === 'inference_redundancy_lost')?.message ?? '').not.toContain('abliterated');
    const down = inferenceVendorAlerts(withProbe(allOk(), { upstream: 'morph', verdict: 'refused', detail: '401', ms: 0 }), [], [], cfg);
    const thin = down.find((a) => a.key === 'inference_redundancy_lost')!;
    expect(thin.message).toContain('ergo-1.0 (no vendor)');
    expect(thin.message).toContain('deepseek-v4.1-flash-abliterated (no vendor)');
  });
});

describe('one tick', () => {
  const fakeSql = (rows: { refusals?: any[]; unserved?: any[]; fail?: boolean }) => ((strings: TemplateStringsArray) => {
    const q = strings.join('?');
    if (rows.fail) return Promise.reject(new Error('ECONNREFUSED'));
    if (q.includes('jsonb_array_elements')) return Promise.resolve(rows.refusals ?? []);
    if (q.includes("status IN ('failed', 'unavailable')")) return Promise.resolve(rows.unserved ?? []);
    return Promise.reject(new Error(`unexpected query: ${q}`));
  }) as any;

  test('reads refusals and unserved requests from inference_requests and joins them with the probes', async () => {
    const alerts = await inferenceVendorCheck(fakeSql({
      refusals: [{ upstream: 'inworld', status: 401, n: 7 }],
      unserved: [{ model: 'inworld-tts-2', n: 7, error_class: 'upstream_auth' }],
    }), cfg, async () => allOk());
    expect(alerts.map((a) => a.key)).toEqual(['inference_vendor_refused:inworld', 'inference_unserved:inworld-tts-2', 'inference_redundancy_lost']);
  });

  test('a database that does not answer drops only the traffic checks; the probes still page', async () => {
    const probes = withProbe(allOk(), { upstream: 'google', verdict: 'refused', status: 403, detail: 'denied', ms: 1 });
    const alerts = await inferenceVendorCheck(fakeSql({ fail: true }), cfg, async () => probes);
    expect(alerts.map((a) => a.key)).toContain('inference_vendor_refused:google');
  });

  test('probes that throw drop only the probes; the traffic checks still page', async () => {
    const alerts = await inferenceVendorCheck(fakeSql({ unserved: [{ model: 'glm-5.3-flash', n: 9, error_class: 'upstream_balance' }] }), cfg,
      async () => { throw new Error('boom'); });
    expect(alerts.map((a) => a.key)).toEqual(['inference_unserved:glm-5.3-flash']);
  });
});
