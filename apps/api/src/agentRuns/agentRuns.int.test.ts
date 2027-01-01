// Agent runs end to end: the real routes over HTTP, a real Postgres for the
// sandbox and its profile, and the real runner driving an agent process. The
// sandbox is this machine (localGuest.fixture.ts) and the model a scripted
// endpoint (fakeModel.fixture.mjs).
//
// The lifecycle runs on a stand-in for Claude Code, so it needs nothing
// installed. Each real CLI found on the PATH then does the same run.
//
// Run: DATABASE_URL=... bun test src/agentRuns

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { __setConfigValueForTest } from '../config';
import { agentRunsRoute, setAgentRunGuestForTests } from '../api/agentRuns';
import { AGENT_PACKAGES } from './image';
import { sandboxGuest } from './guest';
import { localSandbox } from './localGuest.fixture';
import { startFakeModel } from './fakeModel.fixture.mjs';
import { resolveAgent } from './service';
import { codexAuthJson } from '../agentProfiles/chatgpt/files';
import { requiredScope } from '../scopes';

const pg = intPg(2);
const root = mkdtempSync(join(tmpdir(), 'agent-runs-'));
const NODE_DIR = dirname(Bun.which('node') ?? '/usr/bin/node');
const stubBin = join(root, 'bin');
let orgId = '';
let otherOrg = '';
let templateId = '';
let server: ReturnType<typeof Bun.serve>;
let model: Awaited<ReturnType<typeof startFakeModel>>;
const guests = new Map<string, ReturnType<typeof localSandbox>>();

/** A sandbox row whose guest is a directory here, with `env` in both. */
async function sandbox(env: Record<string, string>, o: { path?: string; metadata?: Record<string, unknown> } = {}): Promise<string> {
  const id = await makeSandbox(pg, { orgId, templateId });
  await pg`UPDATE sandboxes SET env_vars = ${pg.json(env)}, metadata = ${pg.json((o.metadata ?? {}) as any)} WHERE id = ${id}`;
  const home = join(root, id);
  for (const d of ['.config/opencode', '.pi/agent', '.codex']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, '.config/opencode/opencode.json'), JSON.stringify({ provider: { anthropic: { options: { baseURL: `${model.url}/v1` } } } }));
  writeFileSync(join(home, '.pi/agent/models.json'), JSON.stringify({ providers: { anthropic: { baseUrl: model.url } } }));
  guests.set(id, localSandbox(home, {
    HOME: home, PATH: o.path ?? `${stubBin}:${NODE_DIR}:/usr/bin:/bin`,
    ANTHROPIC_BASE_URL: model.url, OPENAI_BASE_URL: `${model.url}/v1`, ...env,
  }));
  return id;
}

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() as any };
}

/** Follows a run's SSE to the end of the stream, or until `until` says so. */
async function follow(path: string, until: (e: any) => boolean = () => false, after = 0): Promise<any[]> {
  const ac = new AbortController();
  const r = await fetch(`http://127.0.0.1:${server.port}/v1/sandboxes/${path}/events`, { headers: { 'last-event-id': String(after) }, signal: ac.signal });
  expect(r.headers.get('content-type')).toContain('text/event-stream');
  const seen: any[] = [];
  let buf = '';
  for await (const chunk of r.body!.pipeThrough(new TextDecoderStream() as any) as any) {
    buf += chunk;
    const frames = buf.split('\n\n');
    buf = frames.pop()!;
    for (const f of frames) {
      const data = f.split('\n').find((l) => l.startsWith('data: '));
      if (!data) continue;
      const e = JSON.parse(data.slice(6));
      expect(f).toContain(`id: ${e.cursor}`);
      seen.push(e);
      if (until(e)) { ac.abort(); return seen; }
    }
  }
  return seen;
}
const kinds = (events: any[]) => events.map((e) => (e.type === 'status' ? e.status : e.type));
const isCall = (e: any) => e.type === 'tool_call';

beforeAll(async () => {
  model = await startFakeModel({ toolSeconds: 3 });
  mkdirSync(stubBin);
  copyFileSync(join(import.meta.dir, 'claudeStub.fixture.mjs'), join(stubBin, 'claude'));
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, userId: 'usr_runs_int', role: 'org' }); await next(); });
  app.route('/v1/sandboxes', agentRunsRoute);
  app.notFound((c) => c.json({ error: 'no such route', code: 'not_found' }, 404));   // as server.ts
  server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
  __setConfigValueForTest('flags.agents_enabled', true);
  __setConfigValueForTest('flags.agent_profiles', true);
  setAgentRunGuestForTests((_auth, id) => sandboxGuest((...a) => guests.get(id)!.request(...a)));
});

afterAll(async () => {
  for (const g of guests.values()) g.killAll();
  await model.close();
  if (DB_READY) {
    server.stop(true);
    setAgentRunGuestForTests(null);
    __setConfigValueForTest('flags.agents_enabled', false);
    __setConfigValueForTest('flags.agent_profiles', false);
    for (const org of [orgId, otherOrg]) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
  rmSync(root, { recursive: true, force: true });
});

const KEY = { ANTHROPIC_API_KEY: 'pt_secret_TEST' };

describe('the lifecycle of a run', () => {
  dbTest('start, steer, follow to the end, resume the stream from any event', async () => {
    const id = await sandbox(KEY);
    const run = await call('POST', `${id}/agent-runs`, { agent: 'claude-code', prompt: 'say: one' });
    expect(run).toMatchObject({ status: 201, body: { agent: 'claude-code', status: 'running', sandbox_id: id, cwd: '/workspace' } });
    const path = `${id}/agent-runs/${run.body.id}`;
    await follow(path, isCall);
    const sent = await call('POST', `${path}/messages`, { text: 'say: two' });
    expect(sent.status).toBe(202);

    const all = await follow(path);
    expect(kinds(all)).toEqual(['running', 'message', 'tool_call', 'message', 'tool_result', 'message', 'usage', 'completed']);
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
    expect(all[3]).toMatchObject({ role: 'user', id: sent.body.id, text: 'say: two' });
    expect(all[5]).toMatchObject({ role: 'assistant', text: 'heard: say: one | say: two' });
    expect(all[2].raw.message.content[0].type).toBe('tool_use');
    for (const e of all.slice(0, -1)) expect(await follow(path, undefined, e.cursor)).toEqual(all.slice(e.seq));

    expect((await call('GET', path)).body).toMatchObject({ status: 'completed', session_id: 'stub-session', error: null, usage: { input_tokens: 100, cost_usd: 0.001 } });
    expect((await call('GET', `${path}/events?follow=false&after=${all[5].cursor}`)).body).toMatchObject({ data: all.slice(6), has_more: false });
    expect((await call('GET', `${id}/agent-runs`)).body.data.map((r: any) => r.id)).toEqual([run.body.id]);
    expect(await call('POST', `${path}/messages`, { text: 'late' })).toMatchObject({ status: 409, body: { code: 'agent_run_finished' } });
    // A stream opened past the end still ends, saying how the run did.
    expect(kinds(await follow(path, undefined, all.at(-1).cursor))).toEqual(['completed']);
  }, 30_000);

  dbTest('idle_timeout_s keeps the run open for the next message; cancel ends it', async () => {
    const id = await sandbox({ ...KEY, STUB_TOOL_MS: '50' });
    const run = await call('POST', `${id}/agent-runs`, { agent: 'claude-code', prompt: 'say: one', idle_timeout_s: 60 });
    const path = `${id}/agent-runs/${run.body.id}`;
    const idle = (await follow(path, (e) => e.status === 'idle')).at(-1);
    expect((await call('GET', path)).body.status).toBe('idle');
    await call('POST', `${path}/messages`, { text: 'say: two' });
    const next = await follow(path, (e) => e.status === 'idle', idle.cursor);
    expect(kinds(next)).toEqual(['running', 'message', 'message', 'usage', 'idle']);
    expect(await call('POST', `${path}/cancel`)).toMatchObject({ status: 200, body: { status: 'cancelled' } });
    expect(await call('POST', `${path}/cancel`)).toMatchObject({ status: 200, body: { status: 'cancelled' } });
  }, 30_000);

  dbTest('a run whose process is killed is reported failed, and its stream ends', async () => {
    const id = await sandbox({ ...KEY, STUB_TOOL_MS: '60000' });
    const run = await call('POST', `${id}/agent-runs`, { agent: 'claude-code', prompt: 'say: one' });
    const path = `${id}/agent-runs/${run.body.id}`;
    const at = (await follow(path, isCall)).at(-1).cursor;
    guests.get(id)!.killAll();
    expect(await follow(path, undefined, at)).toMatchObject([{ type: 'status', status: 'failed' }]);
    expect((await call('GET', path)).body).toMatchObject({ status: 'failed', error: 'the run was cut off: its process is gone' });
  }, 30_000);

  dbTest('refusals', async () => {
    const ask = async (id: string, body: object) => { const r = await call('POST', `${id}/agent-runs`, body); return [r.status, r.body.code]; };
    const ok = await sandbox(KEY);
    expect(await ask(await sandbox({}), { agent: 'claude-code', prompt: 'x' })).toEqual([409, 'agent_key_missing']);
    expect(await ask(ok, { agent: 'codex', prompt: 'x' })).toEqual([409, 'agent_key_missing']);
    expect(await ask(await sandbox(KEY, { path: `${NODE_DIR}:/usr/bin:/bin` }), { agent: 'pi', prompt: 'x' })).toEqual([409, 'agent_not_installed']);
    expect(await ask(ok, { agent: 'claude-code', prompt: 'x', cwd: '/no/such/dir' })).toEqual([400, 'invalid_cwd']);
    expect(await ask(ok, { agent: 'nope', prompt: 'x' })).toEqual([400, 'invalid_agent']);
    expect(await ask(ok, { agent: 'claude-code' })).toEqual([400, 'invalid_request']);
    expect(await call('GET', `${ok}/agent-runs/run_nope`)).toMatchObject({ status: 404, body: { code: 'agent_run_not_found' } });
    const theirs = await makeSandbox(pg, { orgId: otherOrg, templateId });
    expect(await ask(theirs, { agent: 'claude-code', prompt: 'x' })).toEqual([404, 'sandbox_not_found']);
    for (const flag of ['flags.agents_enabled', 'flags.agent_profiles']) {
      __setConfigValueForTest(flag, false);
      try { expect(await ask(ok, { agent: 'claude-code', prompt: 'x' })).toEqual([404, 'not_found']); }
      finally { __setConfigValueForTest(flag, true); }
    }
  }, 30_000);
});

describe('the real CLIs, against the fake model', () => {
  const MODELS: Record<string, string> = {
    'claude-code': 'claude-sonnet-5-5', codex: 'gpt-5.2-codex', opencode: 'anthropic/claude-sonnet-5-5', pi: 'anthropic/claude-sonnet-5-5',
  };
  for (const [agent, { bin }] of Object.entries(AGENT_PACKAGES)) {
    const at = Bun.which(bin);
    test.skipIf(!DB_READY || !at)(`${agent} takes a steer mid-run and sends the sandbox's key`, async () => {
      model.keys.clear();
      const id = await sandbox({ ANTHROPIC_API_KEY: 'pt_secret_TEST', OPENAI_API_KEY: 'pt_secret_TEST' }, { path: `${dirname(at!)}:${NODE_DIR}:/usr/bin:/bin` });
      const run = await call('POST', `${id}/agent-runs`, { agent, prompt: 'say: one', model: MODELS[agent] });
      expect(run.status).toBe(201);
      const path = `${id}/agent-runs/${run.body.id}`;
      await follow(path, isCall);
      await call('POST', `${path}/messages`, { text: 'say: two' });
      const all = await follow(path);
      expect(kinds(all).at(-1)).toBe('completed');
      expect(all.find((e) => e.type === 'tool_result').output).toContain('tool-ran-42');
      expect(all.findLast((e) => e.type === 'message').text).toBe('heard: say: one | say: two');
      expect([...model.keys]).toEqual(['pt_secret_TEST']);
    }, 90_000);
  }
});

// The sandbox a profile makes when Codex runs on a ChatGPT login and another agent on an OpenAI key: the
// files and env are the ones a create writes (agentProfiles/chatgpt/files.ts), the endpoint is the fake one.
const codexAt = Bun.which('codex');
test.skipIf(!DB_READY || !codexAt)('codex runs on a ChatGPT login, not on the OpenAI key beside it', async () => {
  model.keys.clear();
  const id = await sandbox({ CHATGPT_PLAN_TOKEN: 'pt_secret_PLAN', OPENAI_API_KEY: 'pt_secret_KEY' }, { path: `${dirname(codexAt!)}:${NODE_DIR}:/usr/bin:/bin` });
  const home = join(root, id, '.codex');
  writeFileSync(join(home, 'auth.json'), codexAuthJson({ kind: 'plan', account: { accountId: 'acct-1', userId: null, plan: 'plus', email: null } }, 'pt_secret_PLAN'));
  writeFileSync(join(home, 'config.toml'), `openai_base_url = "${model.url}/v1"\nchatgpt_base_url = "${model.url}/backend-api/"\n`);
  const run = await call('POST', `${id}/agent-runs`, { agent: 'codex', prompt: 'say: one', model: 'gpt-5.2-codex' });
  expect(run.status).toBe(201);
  const all = await follow(`${id}/agent-runs/${run.body.id}`);
  expect(kinds(all).at(-1)).toBe('completed');
  expect([...model.keys]).toEqual(['pt_secret_PLAN']);
}, 90_000);

test('reads need sandboxes:read, everything else sandboxes:write', () => {
  const run = '/v1/sandboxes/sbx_1/agent-runs';
  expect(requiredScope('GET', `${run}/run_1/events`)).toEqual({ resource: 'sandboxes', action: 'read' });
  for (const path of [run, `${run}/run_1/messages`, `${run}/run_1/cancel`]) {
    expect(requiredScope('POST', path)).toEqual({ resource: 'sandboxes', action: 'write' });
  }
});

describe('which agent, model and key', () => {
  const env = (...names: string[]) => Object.fromEntries(names.map((n) => [n, 'pt_secret_X']));
  const of = (body: any, e: Record<string, string>, agents: any = {}, defaultAgent: string | null = null) => {
    const r = resolveAgent(body, { env: e, profile: { agents, defaultAgent } });
    return [r.agent.id, r.model];
  };
  test('the profile fills in what the request leaves out', () => {
    expect(of({}, env('ANTHROPIC_API_KEY'), { 'claude-code': { model: 'claude-opus-5-5' } }, 'claude-code')).toEqual(['claude-code', 'claude-opus-5-5']);
    expect(of({ agent: 'pi' }, env('OPENROUTER_API_KEY'), { pi: { provider: 'openrouter', model: 'anthropic/claude-sonnet-5-5' } })).toEqual(['pi', 'openrouter/anthropic/claude-sonnet-5-5']);
    expect(of({ agent: 'opencode', model: 'openai/gpt-5.2' }, env('OPENAI_API_KEY', 'ANTHROPIC_API_KEY'), { opencode: { provider: 'anthropic' } })).toEqual(['opencode', 'openai/gpt-5.2']);
    expect(of({ agent: 'opencode', model: 'deepseek-v4' }, env('DEEPSEEK_API_KEY'))).toEqual(['opencode', 'deepseek/deepseek-v4']);
  });
  test('an agent on one provider at a time keeps the model as it is named, on whatever its sandbox was set up with', () => {
    const kimi = { ...env('ANTHROPIC_AUTH_TOKEN', 'MOONSHOT_API_KEY'), ANTHROPIC_BASE_URL: 'https://api.moonshot.ai/anthropic', ANTHROPIC_MODEL: 'kimi-k3[1m]' };
    // The profile moved on since; the sandbox did not.
    expect(of({ agent: 'claude-code' }, kimi, { 'claude-code': { provider: 'anthropic', model: 'claude-opus-5-5' } })).toEqual(['claude-code', 'kimi-k3[1m]']);
    expect(of({ agent: 'claude-code', model: 'claude-opus-5-5' }, env('ANTHROPIC_API_KEY'))).toEqual(['claude-code', 'claude-opus-5-5']);
    // A key for another agent is not one Claude Code is pointed at.
    expect(() => of({ agent: 'claude-code' }, env('MOONSHOT_API_KEY'))).toThrow('ANTHROPIC_AUTH_TOKEN');
    for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CHATGPT_PLAN_TOKEN', 'CHATGPT_ACCESS_TOKEN']) {
      expect(of({ agent: 'codex', model: 'gpt-5.2-codex' }, env(key), { codex: { provider: 'openai' } })).toEqual(['codex', 'gpt-5.2-codex']);
    }
  });
  test('OpenCode on a ChatGPT login names its models openai/', () => {
    const plan = env('CHATGPT_PLAN_TOKEN');
    expect(of({ agent: 'opencode' }, plan, { opencode: { provider: 'chatgpt', model: 'gpt-5.2' } })).toEqual(['opencode', 'openai/gpt-5.2']);
    expect(of({ agent: 'opencode', model: 'openai/gpt-5.2' }, plan)).toEqual(['opencode', 'openai/gpt-5.2']);
    expect(() => of({ agent: 'pi', model: 'openai/gpt-5.2' }, plan)).toThrow('OPENAI_API_KEY');
  });
  test('a model whose provider has no key here, or that names none, is refused', () => {
    expect(() => of({ agent: 'opencode', model: 'openai/gpt-5.2' }, env('ANTHROPIC_API_KEY'))).toThrow('OPENAI_API_KEY');
    expect(() => of({ agent: 'pi', model: 'some-model' }, env('OPENAI_API_KEY', 'ANTHROPIC_API_KEY'))).toThrow('needs the provider');
  });
});
