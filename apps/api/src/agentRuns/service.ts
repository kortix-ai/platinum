// Agent runs: one coding agent working on one prompt inside a sandbox.
//
// The run lives in the sandbox. runner.mjs starts the agent, normalizes what it
// does and keeps the event log and the state on the sandbox's disk; nothing is
// stored in the control plane's database. A run is found again by its id, which
// names its directory and is in its process's argv.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { z } from 'zod';
import { AGENTS, agentById, providerById, type Agent } from '../agentProfiles/catalog';
import { MODEL_RE } from '../agentProfiles/expand';
import type { ProfileAgents } from '../agentProfiles/schema';
import { AGENT_PACKAGES, AGENTS_TEMPLATE, AGENTS_WORKDIR } from './image';
import { GuestError, type Guest } from './guest';

const RUNS_DIR = '/var/lib/platinum/agent-runs';
const RUNNER = readFileSync(join(import.meta.dir, 'runner.mjs'));
/** One read of the event log: more than its longest line (runner.mjs TEXT_MAX, RAW_MAX). */
export const EVENTS_WINDOW = 1024 * 1024;
const LIST_MAX = 50;
const RUN_ID_RE = /^run_[0-9A-HJKMNP-TV-Z]{26}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/** Variables an agent signs in with besides its providers' API keys. */
const OTHER_CREDENTIALS: Record<string, readonly string[]> = {
  'claude-code': ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  // The runner hands Codex a key under this name itself. A ChatGPT login counts through its provider's env name.
  codex: ['OPENAI_API_KEY'],
};
/** The provider as OpenCode names it in a model: a ChatGPT login is its OpenAI provider (chatgpt/files.ts). */
const modelProvider = (id: string) => (id === 'chatgpt' ? 'openai' : id);

export class AgentRunError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) { super(message); }
}

export interface RunState {
  id: string; agent: string; model: string | null; cwd: string;
  status: 'running' | 'idle' | 'completed' | 'failed' | 'cancelled';
  session_id: string | null; usage: Record<string, number | null> | null; error: string | null;
  created_at: string; finished_at: string | null; last_seq: number;
}
export type RunEvent = { seq: number; at: string; type: string; cursor: number; [k: string]: unknown };

const text = z.string().min(1).max(200_000);
export const StartBody = z.object({
  agent: z.string().optional(),
  prompt: text,
  model: z.string().regex(MODEL_RE, 'not a model id').optional(),
  cwd: z.string().max(4096).regex(/^\/[^\0]*$/, 'must be an absolute path').optional(),
  // 0: the run ends when the agent has nothing left to do. More: it waits this long for another message.
  idle_timeout_s: z.number().int().min(0).max(86_400).default(0),
}).strict();
export const MessageBody = z.object({ text }).strict();

/** What the run reads of the sandbox it is in. */
export interface RunSandbox { env: Record<string, string>; profile: { defaultAgent: string | null; agents: ProfileAgents } | null }

/** The agent, its model, and a refusal if the sandbox holds no key it could use. */
export function resolveAgent(body: { agent?: string; model?: string }, sbx: RunSandbox): { agent: Agent; model: string | null } {
  const id = body.agent ?? sbx.profile?.defaultAgent;
  const agent = id ? agentById(id) : undefined;
  if (!agent || !AGENT_PACKAGES[agent.id]) {
    throw new AgentRunError(400, 'invalid_agent', `agent must be one of ${AGENTS.filter((a) => AGENT_PACKAGES[a.id]).map((a) => a.id).join(', ')}`);
  }
  const settings = sbx.profile?.agents[agent.id] ?? {};
  const has = (name: string) => !!sbx.env[name];
  const refuse = (names: string[]) => new AgentRunError(409, 'agent_key_missing',
    `${agent.label} has no key in this sandbox: it needs ${[...new Set(names)].join(' or ')}. Create the sandbox with an agent profile that holds one, or attach the secret under that name`);

  if (agent.via) {
    // Its provider was settled by the sandbox's env when the sandbox was created, and so was the profile's model.
    const needs = agent.providers.map((p) => {
      const via = agent.via![p];
      return [via?.keyEnv ?? providerById(p)!.env, ...Object.keys(via?.env ?? {})];
    });
    if (!needs.some((n) => n.every(has)) && !(OTHER_CREDENTIALS[agent.id] ?? []).some(has)) throw refuse(needs.map((n) => n[0]!));
    return { agent, model: body.model ?? (agent.modelEnv && sbx.env[agent.modelEnv]) ?? settings.model ?? null };
  }

  // The others name a model `provider/model`. A profile keeps the two apart; a
  // request may name both, or the model alone when the provider is known.
  const ids = [...new Set(agent.providers.map(modelProvider))];
  const envsOf = (id: string) => agent.providers.filter((p) => modelProvider(p) === id).map((p) => providerById(p)!.env);
  const held = ids.filter((id) => envsOf(id).some(has));
  let provider = settings.provider ? modelProvider(settings.provider) : held.length === 1 ? held[0] : undefined;
  let model = body.model ?? settings.model ?? null;
  if (model) {
    const named = ids.find((id) => model!.startsWith(`${id}/`));
    if (body.model && named) provider = named;
    else if (!provider) throw new AgentRunError(400, 'invalid_model', `${agent.label} needs the provider in the model, as in ${ids[0]}/<model>`);
    else if (!model.startsWith(`${provider}/`)) model = `${provider}/${model}`;
  }
  const wanted = (provider ? [provider] : ids).flatMap(envsOf);
  if (!wanted.some(has)) throw refuse(wanted);
  return { agent, model };
}

// Checks what the run needs before anything starts, then lays out its
// directory: the runner, the first state and an empty log, so a read right
// after the start finds both. Arguments: dir, CLI, cwd, runner, state.
const PREPARE = `
PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
command -v node >/dev/null 2>&1 && command -v "$2" >/dev/null 2>&1 || exit 41
[ "$3" = ${AGENTS_WORKDIR} ] || [ -d "$3" ] || exit 42
umask 077
mkdir -p "$1" && printf %s "$4" | base64 -d > "$1/runner.mjs" && printf %s "$5" > "$1/state.json" && : > "$1/events.jsonl"
`;

export async function startRun(guest: Guest, sbx: RunSandbox, body: z.infer<typeof StartBody>): Promise<RunState> {
  const { agent, model } = resolveAgent(body, sbx);
  const id = `run_${ulid()}`;
  const dir = `${RUNS_DIR}/${id}`;
  const state: RunState = {
    id, agent: agent.id, model, cwd: body.cwd ?? AGENTS_WORKDIR, status: 'running', session_id: null, usage: null,
    error: null, created_at: new Date().toISOString(), finished_at: null, last_seq: 0,
  };
  const { bin } = AGENT_PACKAGES[agent.id]!;
  const r = await guest.exec(['sh', '-c', PREPARE, 'sh', dir, bin, state.cwd, RUNNER.toString('base64'), JSON.stringify(state)]);
  if (r.exit_code === 41) throw new AgentRunError(409, 'agent_not_installed', `${agent.label} is not installed in this sandbox (${bin} and node must be on the PATH). Create it from the ${AGENTS_TEMPLATE} template, or install them`);
  if (r.exit_code === 42) throw new AgentRunError(400, 'invalid_cwd', `${state.cwd} is not a directory in this sandbox`);
  if (r.exit_code !== 0) throw new GuestError(502, { error: `could not prepare the run: ${r.stderr || `exit ${r.exit_code}`}`, code: 'agent_run_prepare_failed' });
  await guest.write(`${dir}/spec.json`, JSON.stringify({ ...state, prompt: body.prompt, idle_timeout_s: body.idle_timeout_s }));
  await guest.start(['node', `${dir}/runner.mjs`, dir]);
  return state;
}

function runDir(id: string): string {
  if (!RUN_ID_RE.test(id)) throw new AgentRunError(404, 'agent_run_not_found', 'no such agent run in this sandbox');
  return `${RUNS_DIR}/${id}`;
}

async function readState(guest: Guest, id: string): Promise<RunState> {
  const bytes = await guest.read(`${runDir(id)}/state.json`, 0, EVENTS_WINDOW);
  if (!bytes?.length) throw new AgentRunError(404, 'agent_run_not_found', 'no such agent run in this sandbox');
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function processOf(guest: Guest, id: string): Promise<string | null> {
  return (await guest.processes()).find((p) => p.running && p.cmd.includes(runDir(id)))?.handle ?? null;
}

/** The run's state. One whose process is gone without saying so has failed: a stop without memory or an out-of-memory kill ends it that way. */
export async function getRun(guest: Guest, id: string): Promise<RunState> {
  const state = await readState(guest, id);
  if (TERMINAL.has(state.status) || await processOf(guest, id)) return state;
  // It may have finished between the two reads.
  const again = await readState(guest, id);
  return TERMINAL.has(again.status) ? again : { ...again, status: 'failed', error: 'the run was cut off: its process is gone' };
}

/** The newest runs first. */
export async function listRuns(guest: Guest): Promise<RunState[]> {
  const ids = (await guest.list(RUNS_DIR)).filter((n) => RUN_ID_RE.test(n)).sort().reverse().slice(0, LIST_MAX);
  const runs = await Promise.all(ids.map((id) => getRun(guest, id).catch((e) => { if (e instanceof AgentRunError) return null; throw e; })));
  return runs.filter((r) => r !== null);
}

async function command(guest: Guest, id: string, cmd: Record<string, unknown>): Promise<void> {
  const ended = () => new AgentRunError(409, 'agent_run_finished', 'the run has ended. Start another, or start runs with idle_timeout_s to keep them open for more messages');
  const state = await getRun(guest, id);
  const handle = TERMINAL.has(state.status) ? null : await processOf(guest, id);
  if (!handle) throw ended();
  try { await guest.stdin(handle, `${JSON.stringify(cmd)}\n`); }
  catch (e) {
    if (e instanceof GuestError && (e.code === 'process_not_running' || e.code === 'process_not_found')) throw ended();
    throw e;
  }
}

/** Hands the running agent another message. The event with this id says it was delivered. */
export async function sendMessage(guest: Guest, id: string, body: z.infer<typeof MessageBody>): Promise<{ id: string; run_id: string }> {
  const msg = `msg_${ulid()}`;
  await command(guest, id, { type: 'message', id: msg, text: body.text });
  return { id: msg, run_id: id };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stops the agent and the commands it is running. Cancelling a run that has ended answers with how it ended. */
export async function cancelRun(guest: Guest, id: string): Promise<RunState> {
  try { await command(guest, id, { type: 'cancel' }); }
  catch (e) { if (e instanceof AgentRunError && e.code === 'agent_run_finished') return getRun(guest, id); throw e; }
  // The runner gives its agent 5 s to exit, then kills it.
  for (let i = 0; i < 20; i++) {
    const state = await readState(guest, id);
    if (TERMINAL.has(state.status)) return state;
    await sleep(400);
  }
  const handle = await processOf(guest, id);
  if (handle) await guest.kill(handle);
  return getRun(guest, id);
}

/** One window of the event log from `cursor`, the byte offset after the last event read. */
export async function readEvents(guest: Guest, id: string, cursor: number): Promise<{ events: RunEvent[]; cursor: number; full: boolean }> {
  const bytes = await guest.read(`${runDir(id)}/events.jsonl`, cursor, EVENTS_WINDOW);
  if (!bytes) throw new AgentRunError(404, 'agent_run_not_found', 'no such agent run in this sandbox');
  const events: RunEvent[] = [];
  let at = 0;
  // Whole lines only: the last one may still be being written.
  for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, at)) {
    const line = new TextDecoder().decode(bytes.subarray(at, nl));
    at = nl + 1;
    // A cursor that is not one we gave out lands inside a line: that line is skipped.
    try { events.push({ ...JSON.parse(line), cursor: cursor + at }); } catch { /* partial line */ }
  }
  return { events, cursor: cursor + at, full: bytes.length === EVENTS_WINDOW };
}

const POLL_MIN_MS = 200;
const POLL_MAX_MS = 1_000;
const ALIVE_CHECK_MS = 5_000;

/** The events after `cursor`, live, ending with the run. Returns early once `stopped()`. */
export async function* followEvents(guest: Guest, id: string, cursor: number, stopped: () => boolean): AsyncGenerator<RunEvent | null> {
  let nap = POLL_MIN_MS;
  let checked = 0;
  while (!stopped()) {
    const page = await readEvents(guest, id, cursor);
    cursor = page.cursor;
    for (const e of page.events) {
      yield e;
      if (e.type === 'status' && TERMINAL.has(String(e.status))) return;
    }
    if (page.full) continue;
    if (page.events.length) nap = POLL_MIN_MS;
    else {
      yield null;   // nothing new: the caller's chance to keep the connection alive
      if (Date.now() - checked >= ALIVE_CHECK_MS) {
        checked = Date.now();
        const run = await getRun(guest, id);
        if (TERMINAL.has(run.status)) {
          // Either the reader started past the end, or the last lines landed since the read above.
          const rest = await readEvents(guest, id, cursor);
          yield* rest.events;
          if (rest.events.some((e) => e.type === 'status' && TERMINAL.has(String(e.status)))) return;
          // Not in the log: the run was cut off before it could write it.
          yield { seq: run.last_seq, at: new Date().toISOString(), type: 'status', status: run.status, ...(run.error ? { reason: run.error } : {}), cursor: rest.cursor };
          return;
        }
      }
    }
    await sleep(nap);
    nap = Math.min(POLL_MAX_MS, Math.round(nap * 1.5));
  }
}
