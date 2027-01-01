// Runner tools: CI runner VMs on demand. A runner is an ordinary sandbox the API
// sizes, images and places for CI work, with a hard lifetime and optional named
// caches (each a volume this VM mounts its own fork of).
//
// Groups: manage = runner_create (bills) and runner_finish (deletes the VM);
// exec = runner_run; read = runner_caches_list. None register under
// --confine-sandbox: a runner is outside the confined sandbox, and the id these
// tools take is `runner_id`, not the `sandbox_id` the confinement resolver owns.
//
// runner_run starts a managed process and follows its output stream until it
// exits. A CI log's useful end is its tail, so output is capped by keeping the
// LAST bytes of each stream (one shared budget, the same ceiling as
// run_command), with the cut signposted. A cancelled call kills the process:
// nothing is left running that no tool result will ever report.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  type Platinum, type RunnerCreateOptions, type RunnerFinishResult, RUNNER_SIZES, RUNNER_IMAGES, RUNNER_FINISH_OUTCOMES,
  CACHE_TAG_PATTERN, CACHE_SIZE_GB_MAX, MAX_CACHES_PER_RUNNER, TTL_MIN_SECONDS, TTL_MAX_SECONDS, Sandbox,
} from '@platinum-dev/sdk';
import { toolErrorMessage } from './errors.js';
import { MAX_TEXT_BYTES } from './output.js';

type Permission = 'read' | 'exec' | 'write' | 'manage' | 'solve';
type TextContent = { type: 'text'; text: string };
type ToolResult = { content: TextContent[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const text = (t: string): TextContent => ({ type: 'text', text: t });
const errResult = (e: unknown, id?: string): ToolResult => ({
  content: [text(`Error: ${toolErrorMessage(e, id ? { sandboxId: id } : undefined)}`)],
  isError: true,
});

/** Longest runner_run waits for its command (the process's own deadline). */
export const RUNNER_RUN_MAX_MS = 3_600_000;
export const RUNNER_RUN_DEFAULT_MS = 600_000;

const dec = new TextDecoder('utf-8', { fatal: false });

/** Bytes of one stream, keeping only the last `keep` (plus slack) in memory. */
export class TailBuffer {
  private chunks: Uint8Array[] = [];
  private held = 0;
  total = 0;
  constructor(private readonly keep: number) {}
  push(b: Uint8Array): void {
    this.total += b.length;
    this.chunks.push(b);
    this.held += b.length;
    while (this.chunks.length > 1 && this.held - this.chunks[0].length >= this.keep) {
      this.held -= this.chunks.shift()!.length;
    }
  }
  /** The last `max` bytes as text, starting on a UTF-8 sequence boundary. */
  tail(max: number): { text: string; truncated: boolean; shownBytes: number; totalBytes: number } {
    const all = new Uint8Array(this.held);
    let o = 0;
    for (const c of this.chunks) { all.set(c, o); o += c.length; }
    let start = Math.max(0, all.length - Math.max(0, max));
    while (start < all.length && (all[start] & 0xc0) === 0x80) start++;
    const shown = all.subarray(start);
    return { text: dec.decode(shown), truncated: shown.length < this.total, shownBytes: shown.length, totalBytes: this.total };
  }
}

/** A finish's answer as tool text and structured caches: each cache's own
 *  outcome as the API decided it, never inferred from the success asked for. */
export function finishReport(id: string, r: RunnerFinishResult): {
  lines: string[]; caches: Array<{ tag: string; outcome: RunnerFinishResult['caches'][number]['outcome']; reason?: string }>;
} {
  const caches = (Array.isArray(r.caches) ? r.caches : []).map((c) => ({
    tag: c.tag, outcome: c.outcome, ...(c.outcome === 'discarding' && c.reason ? { reason: c.reason } : {}),
  }));
  const lines = [`finished runner ${id} (${r.success ? 'success' : 'failure'}): `
    + (r.deleted ? 'VM deleted' : `VM NOT deleted: ${r.error ?? 'the delete failed'}`)];
  if (!caches.length) lines.push('[no caches]');
  for (const c of caches) {
    lines.push(`[cache ${c.tag}: ${c.outcome === 'promoting' ? 'kept, becomes its next version' : `discarded${c.reason ? `: ${c.reason}` : ''}`}]`);
  }
  return { lines, caches };
}

const runnerIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'invalid runner id')
  .describe('Runner id (its sandbox id), as returned by runner_create.');

export function registerRunnerTools(server: McpServer, client: Platinum, opts: { can: (p: Permission) => boolean }): void {
  const { can } = opts;

  if (can('manage')) server.registerTool('runner_create', {
    title: 'Create runner VM',
    description:
      'Create a CI runner VM: an Ubuntu micro-VM the platform sizes and places for build and test work, '
      + 'with a hard lifetime (it is DELETED at expires_at; default 1h, max 24h) and optional named caches '
      + '(each cache tag is a volume; this VM mounts its own fork at the path). Run commands with runner_run, '
      + 'then call runner_finish: success keeps its cache writes for the next runner, failure drops them; '
      + 'both delete the VM. NEVER call this twice for one intended runner: it bills from creation.',
    inputSchema: {
      size: z.enum(RUNNER_SIZES).describe('vCPUs (memory and disk follow the size).'),
      image: z.enum(RUNNER_IMAGES).optional().describe('Default ubuntu-2404.'),
      caches: z.array(z.object({
        tag: z.string().regex(CACHE_TAG_PATTERN, '1-63 of A-Z a-z 0-9 . _ -, starting with a letter or digit')
          .describe('Cache name, shared by every runner in the org that names it.'),
        path: z.string().min(2).max(255).regex(/^\//, 'absolute path').describe('Where this VM mounts its fork.'),
        size_gb: z.number().int().min(1).max(CACHE_SIZE_GB_MAX).optional().describe('Size in GB when this create makes the cache (first use).'),
      })).max(MAX_CACHES_PER_RUNNER).optional(),
      ttl_seconds: z.number().int().min(TTL_MIN_SECONDS).max(TTL_MAX_SECONDS).optional()
        .describe('Hard lifetime in seconds (default 3600).'),
      name: z.string().max(128).optional(),
      region: z.string().min(1).max(64).optional(),
      env: z.record(z.string().max(128), z.string().max(4096))
        .refine((o) => Object.keys(o).length <= 64, 'at most 64 env vars').optional(),
      ssh_keys: z.array(z.string().min(1).max(16_384)).max(16).optional().describe('OpenSSH public keys for root.'),
    },
    outputSchema: {
      runner_id: z.string(), state: z.string(), size: z.string(), image: z.string(), expires_at: z.string().nullable(),
      caches: z.array(z.object({
        tag: z.string(), path: z.string(),
        volume_id: z.string().nullable().describe('The cache version the fork started from; null on first use (empty).'),
        fork_volume_id: z.string(),
      })),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async (a, extra) => {
    try {
      const spec: RunnerCreateOptions = { size: a.size };
      if (a.image) spec.image = a.image;
      if (a.caches) spec.caches = a.caches;
      if (a.ttl_seconds !== undefined) spec.ttl_seconds = a.ttl_seconds;
      if (a.name) spec.name = a.name;
      if (a.region) spec.region = a.region;
      if (a.env) spec.env = a.env;
      if (a.ssh_keys) spec.ssh_keys = a.ssh_keys;
      const r = await client.runners.create(spec, { waitForRunning: true, waitTimeoutMs: 180_000, signal: extra.signal });
      const caches = r.runner.caches.map((c) => ({ tag: c.tag, path: c.path, volume_id: c.volume_id, fork_volume_id: c.fork_volume_id }));
      const lines = [`created runner ${r.id} (${r.state}): ${r.runner.size} ${r.runner.image}`,
        `[deleted at ${r.expires_at ?? 'its TTL'} unless runner_finish runs first]`];
      if (caches.length) lines.push(`[caches: ${caches.map((c) => `${c.tag} at ${c.path}`).join(', ')}]`);
      return {
        content: [text(lines.join('\n'))],
        structuredContent: { runner_id: r.id, state: r.state, size: r.runner.size, image: r.runner.image, expires_at: r.expires_at, caches },
      };
    } catch (e) { return errResult(e); }
  });

  if (can('exec')) server.registerTool('runner_run', {
    title: 'Run command on runner',
    description:
      'Run a shell command (sh -c) on a runner VM as a managed process and wait for it to exit: builds and '
      + 'test suites that take minutes are fine (timeout_ms up to 1h; the command is killed at it). Returns '
      + `the exit code and the TAIL of stdout and stderr (one ~${Math.round(MAX_TEXT_BYTES / 1000)} KB budget, the cut marked). `
      + 'Cancelling the call kills the command.',
    inputSchema: {
      runner_id: runnerIdSchema,
      command: z.string().min(1).max(262_144).describe('Shell command line, run via sh -c.'),
      cwd: z.string().max(4096).optional().describe('Working directory (default /).'),
      env: z.record(z.string().max(128), z.string().max(4096))
        .refine((o) => Object.keys(o).length <= 64, 'at most 64 env vars').optional(),
      timeout_ms: z.number().int().min(1_000).max(RUNNER_RUN_MAX_MS).default(RUNNER_RUN_DEFAULT_MS)
        .describe('Kill the command after this long.'),
      max_bytes: z.number().int().min(1_000).max(MAX_TEXT_BYTES).optional()
        .describe(`Optional LOWER cap on returned output bytes (default and ceiling: ${MAX_TEXT_BYTES}).`),
    },
    outputSchema: {
      runner_id: z.string(), exit_code: z.number().int().nullable(), timed_out: z.boolean(),
      stdout: z.string(), stderr: z.string(), stdout_truncated: z.boolean(), stderr_truncated: z.boolean(),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async (a, extra) => {
    let killOnAbort: (() => void) | undefined;
    try {
      const sbx = await client.sandboxes.connect(a.runner_id).catch(() => new Sandbox(client, a.runner_id));
      const p = await sbx.process.start(a.command, { cwd: a.cwd, env: a.env, timeoutMs: a.timeout_ms, signal: extra.signal });
      killOnAbort = () => { p.kill().catch(() => {}); };
      extra.signal.addEventListener('abort', killOnAbort, { once: true });
      const cap = Math.min(a.max_bytes ?? MAX_TEXT_BYTES, MAX_TEXT_BYTES);
      const out = new TailBuffer(cap), err = new TailBuffer(cap);
      let exit: { exit_code?: number; signal?: number; timed_out?: boolean } | undefined;
      for await (const ev of p.stream({ signal: extra.signal })) {
        if (ev.type === 'stdout') out.push(ev.data);
        else if (ev.type === 'stderr') err.push(ev.data);
        else if (ev.type === 'exit') exit = ev;
      }
      if (extra.signal.aborted) return errResult(new Error('cancelled: the command was killed'), a.runner_id);
      const rec = await p.wait({ signal: extra.signal }).catch(() => undefined);
      const final = { ...exit, ...rec };
      // One budget: stderr gets up to half of it, stdout what stderr leaves.
      const errShow = err.tail(Math.min(err.total, Math.floor(cap / 2)));
      const outShow = out.tail(cap - errShow.shownBytes);
      const timedOut = final.timed_out === true;
      const code = typeof final.exit_code === 'number' ? final.exit_code : null;
      const lines = [`exit_code: ${code ?? 'none'}${final.signal ? ` (signal ${final.signal})` : ''}`];
      if (timedOut) lines.unshift(`[killed at timeout_ms=${a.timeout_ms}]`);
      lines.push('--- stdout ---');
      if (outShow.truncated) lines.push(`[… first ${outShow.totalBytes - outShow.shownBytes} of ${outShow.totalBytes} bytes cut; the tail follows]`);
      lines.push(outShow.text);
      if (errShow.totalBytes) {
        lines.push('--- stderr ---');
        if (errShow.truncated) lines.push(`[… first ${errShow.totalBytes - errShow.shownBytes} of ${errShow.totalBytes} bytes cut; the tail follows]`);
        lines.push(errShow.text);
      }
      return {
        content: [text(lines.join('\n'))],
        structuredContent: {
          runner_id: a.runner_id, exit_code: code, timed_out: timedOut,
          stdout: outShow.text, stderr: errShow.text, stdout_truncated: outShow.truncated, stderr_truncated: errShow.truncated,
        },
      };
    } catch (e) {
      return errResult(e, a.runner_id);
    } finally {
      if (killOnAbort) extra.signal.removeEventListener('abort', killOnAbort);
    }
  });

  if (can('manage')) server.registerTool('runner_finish', {
    title: 'Finish runner VM',
    description:
      'Finish a runner VM: success=true keeps its cache writes as the next version of each cache (last '
      + 'writer wins), success=false discards them. Either way the VM is DELETED. Each cache reports its own '
      + 'outcome: a cache that could not be stopped cleanly is discarded even with success=true.',
    inputSchema: {
      runner_id: runnerIdSchema,
      success: z.boolean().describe('Whether the job passed (keep cache writes) or failed (drop them).'),
    },
    outputSchema: {
      runner_id: z.string(), success: z.boolean(),
      deleted: z.boolean().describe('false: the verdict stands but the VM is still there until its ttl.'),
      caches: z.array(z.object({
        tag: z.string(), outcome: z.enum(RUNNER_FINISH_OUTCOMES), reason: z.string().optional(),
      })).describe('promoting: becomes the cache\'s next version; discarding: dropped, reason says why.'),
    },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ runner_id, success }) => {
    try {
      const r = await client.runners.finish(runner_id, { success });
      const { lines, caches } = finishReport(runner_id, r);
      return {
        content: [text(lines.join('\n'))],
        structuredContent: { runner_id, success: r.success ?? success, deleted: r.deleted === true, caches },
      };
    } catch (e) { return errResult(e, runner_id); }
  });

  if (can('read')) server.registerTool('runner_caches_list', {
    title: 'List runner caches',
    description: "List the organization's named runner caches: tag, size in bytes, last use and how many versions it has.",
    inputSchema: {},
    outputSchema: {
      caches: z.array(z.object({
        tag: z.string(), size: z.number().nullable(), last_used: z.string().nullable(), versions: z.number().nullable(),
      })),
    },
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const rows = (await client.runners.caches.list()).slice(0, 500)
        .map((c) => ({ tag: c.tag, size: c.size, last_used: c.last_used, versions: c.versions }));
      const lines = rows.length
        ? rows.map((c) => `${c.tag}  size=${c.size ?? '-'}  versions=${c.versions ?? '-'}  last_used=${c.last_used ?? '-'}`)
        : ['(no caches)'];
      return { content: [text(lines.join('\n'))], structuredContent: { caches: rows } };
    } catch (e) { return errResult(e); }
  });
}
