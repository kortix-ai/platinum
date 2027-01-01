// Agent runs on a real host: the pt-agents image built by the platform, and the
// real runner driven through the public exec, processes and files routes. The
// model is the scripted one, running inside the sandbox.
//
// Creates one sandbox with a 30-minute lifetime and deletes it.
//
// Skipped unless both are set:
//   PT_AGENTS_LIVE_API        e.g. https://api-dev.platinum.dev
//   PT_AGENTS_LIVE_KEY_FILE   a file holding an org API key for that API (never printed)

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandboxGuest, type SandboxRequest } from './guest';
import { agentsImageSpec, AGENT_PACKAGES } from './image';
import { cancelRun, followEvents, getRun, listRuns, sendMessage, startRun, StartBody, type RunEvent } from './service';

const { PT_AGENTS_LIVE_API: api, PT_AGENTS_LIVE_KEY_FILE: keyFile } = process.env;
const live = !!(api && keyFile);
const base = `${api}/v1/sandboxes`;
const headers = { authorization: `Bearer ${live ? readFileSync(keyFile!, 'utf8').trim() : ''}` };
const MODEL = 'http://127.0.0.1:8899';
const ENV = {
  ANTHROPIC_API_KEY: 'pt_secret_TEST', OPENAI_API_KEY: 'pt_secret_TEST', ANTHROPIC_BASE_URL: MODEL, OPENAI_BASE_URL: `${MODEL}/v1`,
};
const MODELS: Record<string, string> = {
  'claude-code': 'claude-sonnet-5-5', codex: 'gpt-5.2-codex', opencode: 'anthropic/claude-sonnet-5-5', pi: 'anthropic/claude-sonnet-5-5',
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sbx = { env: ENV, profile: null };

let id = '';
const request: SandboxRequest = async (method, path, o = {}) => {
  const q = o.query ? `?${new URLSearchParams(Object.entries(o.query).map(([k, v]): [string, string] => [k, String(v)]))}` : '';
  const r = await fetch(`${base}/${id}${path}${q}`, { method, headers, body: o.json !== undefined ? JSON.stringify(o.json) : o.bytes as any });
  return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()) };
};
const guest = sandboxGuest(request);

describe.skipIf(!live)('agent runs on a real host', () => {
  beforeAll(async () => {
    const t0 = Date.now();
    for (;;) {
      const r = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ name: `agent-runs-live-${t0}`, image: agentsImageSpec(), envVars: ENV, ttl_seconds: 1800 }) });
      const body = await r.json() as any;
      if (r.status < 300) { id = body.id; break; }
      if (body.code !== 'image_build_pending' && !body.retryable) throw new Error(`create answered ${r.status}: ${JSON.stringify(body)}`);
      await sleep(5_000);
    }
    while (((await (await fetch(`${base}/${id}`, { headers })).json()) as any).state !== 'running') await sleep(500);
    console.log(`[live] ${id} running after ${Date.now() - t0} ms, image build included`);
    await guest.write('/opt/fake/model.mjs', readFileSync(join(import.meta.dir, 'fakeModel.fixture.mjs'), 'utf8'));
    await guest.write('/root/.config/opencode/opencode.json', JSON.stringify({ provider: { anthropic: { options: { baseURL: `${MODEL}/v1` } } } }));
    await guest.write('/root/.pi/agent/models.json', JSON.stringify({ providers: { anthropic: { baseUrl: MODEL } } }));
    await guest.start(['node', '/opt/fake/model.mjs', '8899', '4']);
    await sleep(1_000);
  }, 1_200_000);

  afterAll(async () => {
    if (id) console.log(`[live] delete ${id}: ${(await fetch(`${base}/${id}`, { method: 'DELETE', headers })).status}`);
  }, 60_000);

  for (const agent of Object.keys(AGENT_PACKAGES)) {
    test(`${agent}: a steer reaches the running agent`, async () => {
      const t0 = Date.now();
      const run = await startRun(guest, sbx, StartBody.parse({ agent, prompt: 'say: one', model: MODELS[agent] }));
      const started = Date.now() - t0;
      const all: RunEvent[] = [];
      for await (const e of followEvents(guest, run.id, 0, () => false)) {
        if (!e) continue;
        all.push(e);
        if (e.type === 'tool_call') await sendMessage(guest, run.id, { text: 'say: two' });
      }
      console.log(`[live] ${agent}: start ${started} ms, first tool call ${Date.parse(all.find((e) => e.type === 'tool_call')!.at) - t0} ms, done ${Date.now() - t0} ms`);
      expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
      expect(all.at(-1)).toMatchObject({ type: 'status', status: 'completed' });
      expect(all.findLast((e) => e.type === 'message')!.text).toBe('heard: say: one | say: two');
      expect(await getRun(guest, run.id)).toMatchObject({ status: 'completed', error: null });
    }, 120_000);
  }

  test('cancel stops the agent and its command', async () => {
    const run = await startRun(guest, sbx, StartBody.parse({ agent: 'claude-code', prompt: 'say: one', model: MODELS['claude-code'] }));
    for await (const e of followEvents(guest, run.id, 0, () => false)) if (e?.type === 'tool_call') break;
    expect(await cancelRun(guest, run.id)).toMatchObject({ status: 'cancelled' });
    // The scripted command, by its exact arguments: the sandbox runs sleeps of its own.
    expect((await guest.exec(['pgrep', '-fx', 'sleep 4'])).exit_code).toBe(1);
    const runs = await listRuns(guest);
    expect(runs[0]!.id).toBe(run.id);
    expect(runs.map((r) => r.status)).toEqual(['cancelled', 'completed', 'completed', 'completed', 'completed']);
  }, 120_000);
});
