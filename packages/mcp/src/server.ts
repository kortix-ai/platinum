// buildServer(client) — the Platinum MCP server factory.
//
// One factory, N transports: an McpServer instance can connect to exactly one
// transport (the SDK throws "Already connected" on a second connect), so the
// stdio entry (index.ts / `pt mcp start`) and any future Streamable-HTTP
// mount each call buildServer() for a fresh instance over shared tool code.
//
// Design rules (see MCP-BUILDOUT.md):
// - Task-shaped tools, 11 total, three groups (sandbox / fs / exec). No git.
// - Every API call goes through @platinum-dev/sdk — no raw fetch in here.
// - Every text payload is capped with SIGNPOSTED truncation (output.ts).
// - Errors are prescriptive (errors.ts); 429/402 explicitly say "do not retry".
// - sandbox_id is optional on exec tools (reuse-or-create, defaultSandbox.ts)
//   and on fs tools (reuse-only — reading never silently creates a billable VM).
// - Frozen contract: no create-retry, no 429-retry, resume-once-then-advise.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  Platinum, Sandbox, PlatinumError, ConflictError, NotFoundError,
} from '@platinum-dev/sdk';
export { Platinum };
import { toolErrorMessage, isSandboxNotFound } from './errors.js';
import { capBytes, capList, capStrings, truncationNote, utf8Window, MAX_TEXT_BYTES } from './output.js';
import { DefaultSandboxManager, DEFAULT_TAG } from './defaultSandbox.js';

export const VERSION = '0.3.0';

/** Tool groups for permission-scoped registration. A tool outside the granted
 *  set is never REGISTERED — the model never sees it (prompt-injection
 *  blast-radius reduction; defense-in-depth, not the security boundary — the
 *  control plane's scope gate remains the real enforcement). */
export type Permission = 'read' | 'exec' | 'write' | 'manage';
export const ALL_PERMISSIONS: Permission[] = ['read', 'exec', 'write', 'manage'];
/** Fresh-install default: everything EXCEPT manage. `manage` (sandbox
 *  create/delete/expose and, later, egress) is opt-in — a bare `pt mcp start`
 *  can read, run, and write files but cannot create, delete, or publish
 *  infrastructure until the operator grants it (--permissions read,exec,write,manage). */
export const DEFAULT_PERMISSIONS: Permission[] = ['read', 'exec', 'write'];

/** Every registered tool that resolves + acts on a specific sandbox id (via
 *  resolveSandbox). Confinement enforcement lives in resolveSandbox, so any NEW
 *  id-taking tool MUST both call resolveSandbox and be listed here — the
 *  confinement test asserts this list equals the set of registered tools that
 *  accept a sandbox_id, catching a future tool that silently skips the gate. */
export const SANDBOX_BOUND_TOOLS: string[] = [
  'run_command', 'run_code', 'fs_read', 'fs_write', 'fs_list', 'fs_search', 'fs_stat',
  'fs_mkdir', 'fs_delete', 'sandbox_expose', 'sandbox_unexpose', 'sandbox_revoke_exposure',
  'sandbox_set_egress',
];

export interface BuildServerOpts {
  /** Template for the auto-created default sandbox. Unset → resolve a usable
   *  one at create time (a ready pt-base, else the first ready template). */
  defaultTemplate?: string;
  /** auto_stop_minutes for the auto-created default sandbox (default: 15). */
  autoStopMinutes?: number;
  /** Pin the default sandbox to a specific id: tools that would reuse/create
   *  the tagged default box use this instead, and NEVER auto-create. A pinned
   *  box that disappears is a prescriptive error, not a silent replacement. */
  pinnedSandboxId?: string;
  /** Which tool groups to register (default: DEFAULT_PERMISSIONS = read,exec,
   *  write — NOT manage). read = list/read/search; exec = run_command/run_code
   *  (may auto-create the default sandbox); write = fs_write; manage =
   *  sandbox_create/delete/expose (opt-in). */
  permissions?: Permission[];
  /** HARD scope: every sandbox-bound tool is locked to this id. Implies pin.
   *  An explicit foreign sandbox_id is rejected BEFORE any SDK call;
   *  sandbox_create / sandbox_delete are not registered; a missing box is a
   *  terminal error, never auto-created. */
  confinedSandboxId?: string;
  /** Allow sandbox_expose with public:true (default false → private tokenized
   *  URLs only). */
  allowPublicExpose?: boolean;
}

/** Wrap fetch so every control-plane call is attributable to the MCP surface
 *  in the audit log (user-agent: pt-mcp/<version>). Uses the Headers API so it
 *  preserves whatever the SDK passes — a plain object OR a Headers instance
 *  (a bare object-spread would silently drop a Headers object, including auth). */
export function mcpFetch(base: typeof fetch = fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers);
    headers.set('user-agent', `pt-mcp/${VERSION}`);
    return base(input, { ...init, headers });
  }) as typeof fetch;
}

type TextContent = { type: 'text'; text: string };
type ToolResult = {
  content: TextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (t: string): TextContent => ({ type: 'text', text: t });

function errResult(e: unknown, ctx?: { sandboxId?: string }): ToolResult {
  return { content: [text(`Error: ${toolErrorMessage(e, ctx)}`)], isError: true };
}

/** A plain (non-exception) validation/guard error result. */
const errText = (msg: string): ToolResult => ({ content: [text(`Error: ${msg}`)], isError: true });

/** An error result with an appended hint (used to enrich a create failure with
 *  the list of available regions). */
function errResultWithHint(e: unknown, hint: string): ToolResult {
  return { content: [text(`Error: ${toolErrorMessage(e)} — ${hint}`)], isError: true };
}

/** The "path does not exist" fs_stat result (a missing path is NOT an error). */
function statMissing(sandboxId: string, path: string, notes: string[]): ToolResult {
  const head = notes.map((n) => `[${n}]`);
  return {
    content: [text([...head, `${path}: does not exist`].join('\n'))],
    structuredContent: {
      sandbox_id: sandboxId, path, exists: false,
      size: null, mode_octal: null, mtime_ms: null, is_dir: null,
    },
  };
}

// ── egress policy: task-shaped actions, inverted-mode translation ────────────
// A CIDR is validated by shape (regex) AND range (refine) so a malformed or
// injected value is rejected at the schema layer, before any host firewall call.
const CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const cidr = z.string().max(18).regex(CIDR_RE, 'IPv4 CIDR like 10.0.0.0/8')
  .refine((s) => {
    const m = CIDR_RE.exec(s)!;
    return +m[1] <= 255 && +m[2] <= 255 && +m[3] <= 255 && +m[4] <= 255 && +m[5] <= 32;
  }, 'octets 0-255, prefix 0-32');

/** The four agent-visible egress actions. The host firewall's own vocabulary
 *  (an inverted list role) never appears here — it lives ONLY in toSdkPolicy. */
type EgressPolicy =
  | { action: 'block_all' }
  | { action: 'allow_only'; cidrs: string[] }
  | { action: 'block'; cidrs: string[] }
  | { action: 'allow_all' };

/** Translate an agent action into the raw host-firewall policy. The host's
 *  list-role flag is INVERTED relative to intuition — 'allow' names a BLOCK
 *  list (listed CIDRs blocked, all else allowed); 'deny' names an ALLOW list
 *  (listed CIDRs allowed, all else blocked). This function is the ONE place
 *  that flag is named or produced; do NOT "fix" the inversion here without
 *  changing the host nftables semantics, and never surface it to the agent.
 *
 *    block_all  → { deny,  [] }        allow-list of nothing → everything blocked
 *    allow_only → { deny,  cidrs }     allow-list → only cidrs reachable
 *    block      → { allow, cidrs }     block-list → cidrs blocked, all else reachable
 *    allow_all  → { allow, [] }        empty block-list → the default (nothing blocked) */
function toSdkPolicy(p: EgressPolicy): { mode: 'allow' | 'deny'; cidrs: string[] } {
  switch (p.action) {
    case 'block_all':  return { mode: 'deny',  cidrs: [] };
    case 'allow_only': return { mode: 'deny',  cidrs: p.cidrs };
    case 'block':      return { mode: 'allow', cidrs: p.cidrs };
    case 'allow_all':  return { mode: 'allow', cidrs: [] };
  }
}

/** Human summary of an egress action. Deliberately avoids the words the host
 *  firewall uses ('mode'/'allow'/'deny') so an inverted-flag leak can never
 *  reach the agent through the result text (uses "reachable"/"permitted"/
 *  "restricted"/"blocked" instead). */
function egressHuman(p: EgressPolicy): string {
  switch (p.action) {
    case 'block_all':
      return 'egress: all outbound blocked';
    case 'allow_only':
      return `egress: outbound restricted to ${p.cidrs.join(', ')} `
        + `(${p.cidrs.length} CIDR${p.cidrs.length === 1 ? '' : 's'}); everything else blocked`;
    case 'block':
      return `egress: blocked ${p.cidrs.length} CIDR${p.cidrs.length === 1 ? '' : 's'}; `
        + 'other destinations remain reachable';
    case 'allow_all':
      return 'egress: policy cleared — all outbound permitted (the default)';
  }
}

/** Run `fn` over `items` with at most `limit` in flight — a bounded pool so a
 *  batch (e.g. sandbox_delete) can't fan out to hundreds of concurrent requests.
 *  `fn` must not throw (callers fold failures into the result value); results
 *  keep input order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Shape shared by exec/run-code results after normalization. */
interface ExecLike { stdout: string; stderr: string; exit_code: number | null; error?: string }

/** Normalize an exec/run-code call to ExecLike, recovering PARTIAL output when
 *  the guest failed/timed out. Both exec (which throws exec_failed with the
 *  partial in the error body) and run-code (which returns the error inline)
 *  flow through here so the two tools never diverge on timeout handling. */
async function toExecLike(
  p: Promise<{ stdout: string; stderr: string; exit_code: number; error?: string }>,
): Promise<ExecLike> {
  try {
    const r = await p;
    return { stdout: r.stdout, stderr: r.stderr, exit_code: r.exit_code, error: r.error };
  } catch (e) {
    if (e instanceof PlatinumError && e.code === 'exec_failed') {
      const partial = (e.body as { result?: { stdout?: string; stderr?: string; exit_code?: number } } | undefined)?.result;
      if (partial) {
        return { stdout: partial.stdout ?? '', stderr: partial.stderr ?? '', exit_code: partial.exit_code ?? null, error: e.message };
      }
    }
    throw e;
  }
}

export function buildServer(client: Platinum, opts: BuildServerOpts = {}): McpServer {
  const server = new McpServer({ name: 'platinum-mcp', version: VERSION });
  const defaults = new DefaultSandboxManager(client, {
    template: opts.defaultTemplate,
    autoStopMinutes: opts.autoStopMinutes,
  });
  const perms = new Set<Permission>(opts.permissions ?? DEFAULT_PERMISSIONS);
  const enabled = (p: Permission) => perms.has(p);
  // Hard confinement (--confine-sandbox) implies the soft pin at the same id.
  const confined = opts.confinedSandboxId;
  const pinned = confined ?? opts.pinnedSandboxId;
  /** manage tools register only when granted AND (for create/delete) when NOT
   *  confined: creation escapes the scope, and deleting the confined box bricks
   *  the session — both belong to the operator, not the agent. */
  const canRegister = (p: Permission, tool: string) =>
    enabled(p) && !(confined && (tool === 'sandbox_create' || tool === 'sandbox_delete'));

  // ── target resolution ────────────────────────────────────────────────────
  // ONE centralized resolver every sandbox-bound tool calls as its FIRST await.
  // Confinement is enforced HERE, before any SDK call: an explicit foreign id
  // throws without revealing whether it exists. Exec tools may CREATE the
  // default box; fs tools only REUSE it (a read never silently spawns a billable
  // VM). A pinned id (pt mcp start --sandbox) replaces both paths and never
  // auto-creates. `wasExplicit` (true for explicit / pinned / confined ids)
  // feeds withRecovery so only an AUTO-resolved default gets the 404 re-resolve.
  type Access = 'exec' | 'fs-read' | 'fs-write' | 'net';
  async function resolveSandbox(
    explicit: string | undefined,
    access: Access,
    notes: string[],
  ): Promise<{ id: string; wasExplicit: boolean }> {
    if (confined) {
      if (explicit !== undefined && explicit !== confined) {
        // Reject BEFORE any SDK call. Do not reveal whether `explicit` exists.
        throw new Error(
          `This MCP server is confined to sandbox ${confined} and cannot touch ${explicit}. `
          + `Use the confined sandbox (omit sandbox_id), or ask the operator to restart `
          + `pt mcp start without --confine-sandbox.`);
      }
      notes.push(`sandbox ${confined} (confined)`);
      return { id: confined, wasExplicit: true };
    }
    if (explicit) return { id: explicit, wasExplicit: true };
    if (pinned) { notes.push(`sandbox ${pinned} (pinned)`); return { id: pinned, wasExplicit: true }; }
    if (access === 'net') throw new Error('internal: net tools require sandbox_id');
    if (access === 'exec') {
      const r = await defaults.resolve();
      notes.push(r.created
        ? `sandbox ${r.id} (auto-created: ephemeral default, auto-stops after ~${opts.autoStopMinutes ?? 15}m idle, then archives and self-deletes)`
        : `sandbox ${r.id} (reused default)`);
      return { id: r.id, wasExplicit: false };
    }
    const found = await defaults.find();   // fs-read / fs-write: reuse-only
    if (!found) {
      throw new Error('No sandbox_id given and no default sandbox exists yet. '
        + 'Pass sandbox_id, or run run_command first (it auto-creates the default sandbox).');
    }
    notes.push(`sandbox ${found.id} (default)`);
    return { id: found.id, wasExplicit: false };
  }

  /** Confinement-aware error result: a sandbox_not_found under confinement means
   *  the locked box was deleted out from under the session — say exactly that
   *  (restart with a valid --confine-sandbox) instead of the generic
   *  "create a fresh one", which the agent cannot do while confined. */
  function toolError(e: unknown, sandboxId?: string): ToolResult {
    if (confined && isSandboxNotFound(e)) {
      return {
        content: [text(`Error: confined sandbox ${confined} no longer exists — restart `
          + `pt mcp start with a valid --confine-sandbox id. `
          + toolErrorMessage(e, { sandboxId: sandboxId ?? confined }))],
        isError: true,
      };
    }
    return errResult(e, { sandboxId });
  }

  // ── recovery wrapper ─────────────────────────────────────────────────────
  // 409 sandbox_not_running:
  //   - allowStart (exec/write/expose): auto-resume a stopped/archived box, poll
  //     to running, retry ONCE. Resume can brick (known platform failure modes),
  //     so on a resume failure the error says "create a fresh sandbox" — no loop.
  //   - !allowStart (read tools): a stopped/archived box is NOT started — that
  //     would violate readOnlyHint and resume billing. Throw a prescriptive
  //     error instead. A TRANSITIONAL box (starting/resuming/…) is still waited
  //     on regardless — we aren't causing the start, just riding a slow boot.
  // 404 that means the SANDBOX is gone, on an AUTO-resolved id → the
  //   reaper/lifecycle deleted the default box underneath us: re-resolve
  //   (creates a fresh tagged box), retry ONCE, and SAY so. A legacy ambiguous
  //   /files 404 is NOT treated as a sandbox 404, so it can't wrongly recreate.
  async function withRecovery<T>(
    id: string,
    wasExplicit: boolean,
    allowStart: boolean,
    notes: string[],
    run: (sbx: Sandbox) => Promise<T>,
  ): Promise<{ id: string; value: T }> {
    const attempt = (sid: string) => run(new Sandbox(client, sid));
    try {
      return { id, value: await attempt(id) };
    } catch (e) {
      if (e instanceof ConflictError && e.code === 'sandbox_not_running') {
        const sbx = new Sandbox(client, id);
        const resumeFailed = (cause: unknown) => new Error(
          `Sandbox ${id} was not running and could not be brought up `
          + `(${toolErrorMessage(cause, { sandboxId: id })}). Do not retry in a loop — `
          + `create a fresh sandbox with sandbox_create and continue there.`);
        let st;
        try { st = await sbx.refresh(); } catch (refreshErr) { throw resumeFailed(refreshErr); }
        const down = st.state === 'stopped' || st.state === 'archived';
        if (down && !allowStart) {
          throw new Error(`Sandbox ${id} is stopped. Read tools do not start sandboxes `
            + `(read-only). Start it by running a command (run_command/run_code), then retry the read.`);
        }
        try {
          if (down) {
            // Genuinely down — start it (unarchives if needed).
            await sbx.start({ waitForRunning: true, waitTimeoutMs: 60_000 });
          } else if (st.state !== 'running') {
            // Transitional (starting/resuming/…): a slow boot, not a stopped box.
            // start() would 409 here; just wait for it to come up.
            await sbx.waitRunning({ timeoutMs: 60_000 });
          }
        } catch (resumeErr) { throw resumeFailed(resumeErr); }
        notes.push(`sandbox ${id} was not running — brought it up`);
        return { id, value: await attempt(id) };
      }
      // Only a SANDBOX 404 (not a missing file/dir, not a legacy ambiguous
      // /files 404) means the default box is gone and should be re-resolved.
      if (!wasExplicit && isSandboxNotFound(e)) {
        const fresh = await defaults.resolve();
        notes.push(`previous default sandbox was deleted (expired or reaped) — `
          + `${fresh.created ? 'created replacement' : 'switched to'} ${fresh.id}`);
        return { id: fresh.id, value: await attempt(fresh.id) };
      }
      throw e;
    }
  }

  // ── exec result formatting ───────────────────────────────────────────────
  // maxBytes is agent-tunable but LOWER-ONLY: raising it past the fixed cap
  // would defeat the point (Claude Code silently truncates ~25k tokens
  // client-side; the server-side signposted cap must stay under that).
  function execResult(sandboxId: string, r: ExecLike, notes: string[], timedOut: boolean, timeoutMs: number, maxBytes?: number): ToolResult {
    // ONE shared byte budget across stdout+stderr: the result echoes both
    // channels in BOTH the human text and structuredContent, so a per-channel
    // cap would let a single call carry ~4×the budget. Cap stdout to the budget,
    // stderr to whatever's left — stdout+stderr stays ~one budget per copy — and
    // reuse the SAME capped strings in text and structuredContent.
    const cap = Math.min(maxBytes ?? MAX_TEXT_BYTES, MAX_TEXT_BYTES);
    const out = capBytes(r.stdout, cap);
    const err = capBytes(r.stderr, Math.max(0, cap - out.shownBytes));
    const lines: string[] = [];
    for (const n of notes) lines.push(`[${n}]`);
    if (timedOut) {
      lines.push(`[timed out after ${timeoutMs}ms — the process was killed; PARTIAL output below. `
        + `Re-run with a higher timeout_ms, or daemonize long work with setsid]`);
    } else if (r.error) {
      lines.push(`[guest error: ${r.error}]`);
    }
    lines.push(`exit_code: ${r.exit_code ?? 'none (killed)'}`);
    lines.push('--- stdout ---');
    lines.push(out.text + truncationNote(out, 're-run and pipe through head/tail/grep to narrow it'));
    if (err.text.length || err.truncated) {
      lines.push('--- stderr ---');
      lines.push(err.text + truncationNote(err, 'narrow the command output'));
    }
    return {
      content: [text(lines.join('\n'))],
      structuredContent: {
        sandbox_id: sandboxId,
        exit_code: r.exit_code,
        timed_out: timedOut,
        stdout: out.text,
        stderr: err.text,
        stdout_truncated: out.truncated,
        stderr_truncated: err.truncated,
        notes,
      },
    };
  }

  const execOutputShape = {
    sandbox_id: z.string(),
    exit_code: z.number().int().nullable(),
    timed_out: z.boolean(),
    stdout: z.string(),
    stderr: z.string(),
    stdout_truncated: z.boolean(),
    stderr_truncated: z.boolean(),
    notes: z.array(z.string()),
  };

  const timedOutRe = /time[d\s-]*out/i;

  // ═══ Process & code execution ════════════════════════════════════════════

  if (enabled('exec')) server.registerTool('run_command', {
    title: 'Run shell command',
    description:
      'Run a shell command in a Platinum sandbox microVM (executed via sh -c). '
      + 'sandbox_id is OPTIONAL: when omitted, a small ephemeral default sandbox is reused or '
      + 'auto-created (auto-stops after ~15 min idle, later self-deletes; auto-resumed on the next command). '
      + 'Every result names the sandbox it ran on. Background processes are killed when the command '
      + 'returns — daemonize with setsid if something must keep running. On timeout you get PARTIAL '
      + 'output back. stdout and stderr share one ~50 KB output budget, with the cut clearly marked. '
      + 'The default pt-base template is busybox-based (sh, nc, wget — no python/git); '
      + 'use template_list + sandbox_create for richer images.',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id, as returned by sandbox_create, sandbox_list, or echoed in every run_command result. Omit to reuse the tagged default sandbox (auto-created on first use).'),
      command: z.string().min(1).max(262_144).describe('Shell command line, run via sh -c (max 256 KiB — for a bigger script, write it with fs_write and run `sh /path`).'),
      timeout_ms: z.number().int().min(100).max(300_000).default(30_000),
      max_bytes: z.number().int().min(1_000).max(MAX_TEXT_BYTES).optional()
        .describe(`Optional LOWER cap on returned stdout/stderr bytes (default and ceiling: ${MAX_TEXT_BYTES}). Use to save context on chatty commands.`),
    },
    outputSchema: execOutputShape,
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ sandbox_id, command, timeout_ms, max_bytes }, extra) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'exec', notes);
      // extra.signal fires when the MCP client cancels this request; threading it
      // into the SDK call stops the client from WAITING on a run it no longer
      // wants (it does NOT itself kill the guest process — that needs the CP).
      const { id: ranOn, value } = await withRecovery(id, wasExplicit, true, notes,
        (sbx) => toExecLike(sbx.sh(command, { timeoutMs: timeout_ms, signal: extra.signal })));
      const timedOut = !!value.error && timedOutRe.test(value.error);
      return execResult(ranOn, value, notes, timedOut, timeout_ms, max_bytes);
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('exec')) server.registerTool('run_code', {
    title: 'Run code snippet',
    description:
      'Run a code snippet in a Platinum sandbox (python | node | bash | sh). Same sandbox handling '
      + 'as run_command: sandbox_id optional (reuse-or-create the ephemeral default, auto-resume when '
      + 'stopped), capped + signposted output, partial output on timeout. The interpreter must exist '
      + 'in the guest image — the default pt-base template is busybox-based (sh only); pick a '
      + 'python/node template via template_list + sandbox_create for those languages.',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id, as returned by sandbox_create, sandbox_list, or echoed in every run_code result. Omit to reuse the tagged default sandbox (auto-created on first use).'),
      code: z.string().min(1).max(1_048_576).describe('Source code, up to 1 MiB.'),
      lang: z.enum(['python', 'bash', 'node', 'sh']).optional()
        .describe("Language. Omitted → the sandbox's create-time language (server default: python)."),
      timeout_ms: z.number().int().min(100).max(300_000).default(30_000),
      max_bytes: z.number().int().min(1_000).max(MAX_TEXT_BYTES).optional()
        .describe(`Optional LOWER cap on returned stdout/stderr bytes (default and ceiling: ${MAX_TEXT_BYTES}).`),
    },
    outputSchema: execOutputShape,
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ sandbox_id, code, lang, timeout_ms, max_bytes }, extra) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'exec', notes);
      // extra.signal: MCP request cancellation stops the client-side wait (see
      // run_command). It does not itself terminate the running code in the guest.
      const { id: ranOn, value } = await withRecovery(id, wasExplicit, true, notes,
        (sbx) => toExecLike(sbx.runCode(code, { lang, timeoutMs: timeout_ms, signal: extra.signal })));
      const timedOut = !!value.error && timedOutRe.test(value.error);
      return execResult(ranOn, value, notes, timedOut, timeout_ms, max_bytes);
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  // ═══ File system ═════════════════════════════════════════════════════════

  if (enabled('read')) server.registerTool('fs_read', {
    title: 'Read file',
    description:
      'Read a file from a sandbox. encoding="utf8" (default) returns UTF-8 text, capped at 50 KB, '
      + 'boundary-safe (a paged read never splits a multibyte character). encoding="base64" returns '
      + 'the raw bytes base64-encoded — use it for binary files or to guarantee a byte-exact round '
      + 'trip; the base64 string is capped so it stays under the 50 KB budget (about 37 KB of source '
      + 'bytes per page). A truncated read says how many bytes remain and which offset to pass next. '
      + 'sandbox_id optional (uses the default sandbox if one exists; reading never creates one).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096),
      offset: z.number().int().min(0).max(1_073_741_824).default(0).describe('Byte offset to start from (for paging large files).'),
      limit: z.number().int().min(1).max(MAX_TEXT_BYTES).default(MAX_TEXT_BYTES).describe('Max bytes to return.'),
      encoding: z.enum(['utf8', 'base64']).default('utf8').describe("'utf8' (default) = decoded text, UTF-8 boundary-safe; 'base64' = raw bytes base64-encoded (binary-safe, byte-exact round trip)."),
    },
    outputSchema: {
      sandbox_id: z.string(), path: z.string(), content: z.string(), encoding: z.string(),
      offset: z.number().int(), shown_bytes: z.number().int(), total_bytes: z.number().int(),
      truncated: z.boolean(), next_offset: z.number().int().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path, offset, limit, encoding }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-read', notes);
      if (encoding === 'base64') {
        // Raw byte window — NO UTF-8 snapping (base64 is byte-oriented). Cap the
        // source span so the encoded string (4 chars per 3 bytes) stays under the
        // 50 KB budget: 37 500 bytes → 50 000 base64 chars. A RANGED read pulls only
        // this window off the guest (never the whole file); next_offset is the raw
        // end, so paging by it reproduces the file byte-for-byte.
        const limB = Math.min(limit, 37_500);
        const { id: ranOn, value } = await withRecovery(id, wasExplicit, false, notes,
          (sbx) => sbx.files.readRange(path, { offset, length: limB }));
        const { data, totalBytes: total } = value;
        const content = Buffer.from(data).toString('base64');
        const shown = data.length;
        const end = offset + shown;
        const more = end < total;
        const nextOffset = more ? end : null;
        const markers: string[] = [];
        if (offset > total) {
          markers.push(`[offset ${offset} is past end of file (${total} bytes)]`);
        } else if (offset > 0 || more) {
          markers.push(`[base64 of bytes ${offset}–${end} of ${total}${more ? `; re-call with offset=${nextOffset} for more` : ''}]`);
        }
        const head = notes.map((n) => `[${n}]`).concat(markers);
        return {
          content: [text([...head, content].join('\n'))],
          structuredContent: {
            sandbox_id: ranOn, path, content, encoding: 'base64',
            offset, shown_bytes: shown, total_bytes: total,
            truncated: more, next_offset: nextOffset,
          },
        };
      }
      // utf8: RANGED read of [offset, offset+limit) PLUS 3 bytes of lookahead. The
      // lookahead lets utf8Window tell a limit-split (a multibyte char straddling
      // `limit`, with more file after it) from true EOF (the file itself ends
      // mid-sequence): a real split leaves bytes past `limit` in the window so `end`
      // snaps back, while at EOF the window is short and is left unsnapped. Snapping
      // to sequence boundaries means a paged read never splits a character (no
      // U+FFFD) and paging by next_offset stays byte-exact; the ONLY place a
      // replacement char survives is a file that itself ends mid-sequence.
      const { id: ranOn, value } = await withRecovery(id, wasExplicit, false, notes,
        (sbx) => sbx.files.readRange(path, { offset, length: limit + 3 }));
      const { data, totalBytes: total } = value;
      // utf8Window operates on the LOCAL window (data starts at file byte `offset`);
      // map its [start, end) back to FILE coordinates for the markers/next_offset.
      const { start, end, startAdjusted } = utf8Window(data, 0, limit);
      const slice = new TextDecoder('utf-8', { fatal: false }).decode(data.subarray(start, end));
      const fileStart = offset + start;
      const fileEnd = offset + end;
      const shown = end - start;
      const more = fileEnd < total;
      const nextOffset = more ? fileEnd : null;
      const pastEof = offset > total;
      const markers: string[] = [];
      if (pastEof) {
        markers.push(`[offset ${offset} is past end of file (${total} bytes)]`);
      } else {
        if (startAdjusted) markers.push(`[offset ${offset} was mid-character; started at byte ${fileStart}]`);
        if (fileStart > 0 || more) {
          markers.push(`[showing bytes ${fileStart}–${fileEnd} of ${total}${more ? `; re-call with offset=${nextOffset} for more` : ''}]`);
        }
      }
      const head = notes.map((n) => `[${n}]`).concat(markers);
      return {
        content: [text([...head, slice].join('\n'))],
        structuredContent: {
          sandbox_id: ranOn, path, content: slice, encoding: 'utf8',
          offset, shown_bytes: shown, total_bytes: total,
          truncated: more, next_offset: nextOffset,
        },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  const FS_WRITE_MAX = 5 * 1024 * 1024;
  // Longest base64 string that can decode to ≤ FS_WRITE_MAX bytes (4 chars per 3
  // bytes): ceil(5MB / 3) * 4 = 6_990_508. A longer string is rejected pre-decode.
  const B64_MAX_CHARS = Math.ceil(FS_WRITE_MAX / 3) * 4;

  if (enabled('write')) server.registerTool('fs_write', {
    title: 'Write file',
    description:
      'Write to a file in a sandbox (creates or overwrites). encoding="utf8" (default) writes the '
      + 'string as UTF-8 text; encoding="base64" decodes the string and writes the raw bytes (for '
      + 'binary files). Content is capped at 5 MB of DECODED bytes — for bigger payloads, generate '
      + 'the data inside the sandbox with run_command instead. Parent directories must exist '
      + '(fs_mkdir first). To move or rename, use run_command with mv. sandbox_id optional '
      + '(uses the default sandbox if one exists).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096),
      // Pre-parse CHARACTER bound (Zod, before the handler runs). The
      // authoritative 5 MB BYTE cap is enforced in-handler below — for utf8 a
      // char is up to 4 UTF-8 bytes, and for base64 four chars encode three
      // bytes, so this ceiling sits above 5 MB either way and only rejects the
      // pathologically huge before we bother encoding/decoding it.
      content: z.string().max(7_100_000),
      encoding: z.enum(['utf8', 'base64']).default('utf8').describe("'utf8' (default) = write the string as text; 'base64' = decode the string and write the raw bytes (binary-safe)."),
    },
    outputSchema: {
      sandbox_id: z.string(), path: z.string(), bytes_written: z.number().int(),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path, content, encoding }) => {
    const notes: string[] = [];
    try {
      let payload: Uint8Array | string;
      let size: number;
      if (encoding === 'base64') {
        // Reject before decoding: a base64 string longer than ceil(5MB/3)*4 chars
        // must decode to more than 5 MB, so refuse it without allocating.
        if (content.length > B64_MAX_CHARS) {
          return errText(`base64 input decodes to more than ${FS_WRITE_MAX} bytes (5 MB). `
            + `Write large data from INSIDE the sandbox instead (run_command with wget/curl or a generator script).`);
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4 !== 0) {
          return errText('content is not valid base64 (expected standard base64: A–Z a–z 0–9 + / '
            + 'with optional = padding, total length a multiple of 4).');
        }
        const decoded = new Uint8Array(Buffer.from(content, 'base64'));
        size = decoded.length;
        if (size > FS_WRITE_MAX) {
          return errText(`decoded content is ${size} bytes — fs_write caps at ${FS_WRITE_MAX} (5 MB). `
            + `Write large data from INSIDE the sandbox instead (run_command with wget/curl or a generator script).`);
        }
        payload = decoded;
      } else {
        size = new TextEncoder().encode(content).length;
        if (size > FS_WRITE_MAX) {
          return errText(`content is ${size} bytes — fs_write caps at ${FS_WRITE_MAX} (5 MB). `
            + `Write large data from INSIDE the sandbox instead (run_command with wget/curl or a generator script).`);
        }
        payload = content;
      }
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-write', notes);
      const { id: ranOn } = await withRecovery(id, wasExplicit, true, notes,
        (sbx) => sbx.files.write(path, payload));
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head, `wrote ${size} bytes to ${path}`].join('\n'))],
        structuredContent: { sandbox_id: ranOn, path, bytes_written: size },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('read')) server.registerTool('fs_list', {
    title: 'List directory',
    description:
      'List a directory in a sandbox. Returns name/size/is_dir per entry, capped at 500 entries '
      + 'with the overflow reported. sandbox_id optional (uses the default sandbox if one exists).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096).default('/root'),
    },
    outputSchema: {
      sandbox_id: z.string(), path: z.string(),
      entries: z.array(z.object({ name: z.string(), size: z.number(), is_dir: z.boolean() })),
      shown: z.number().int(), total: z.number().int(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-read', notes);
      const { id: ranOn, value: entries } = await withRecovery(id, wasExplicit, false, notes,
        (sbx) => sbx.files.list(path));
      const capped = capList(entries, 500);
      const lines = capped.items.map((e) => `${e.is_dir ? 'd' : '-'} ${String(e.size).padStart(10)} ${e.name}`);
      const head = notes.map((n) => `[${n}]`);
      if (capped.truncated) head.push(`[showing 500 of ${capped.total} entries — list a subdirectory to narrow]`);
      return {
        content: [text([...head, `${path}:`, ...lines].join('\n'))],
        structuredContent: {
          sandbox_id: ranOn, path,
          entries: capped.items.map(({ name, size, is_dir }) => ({ name, size, is_dir })),
          shown: capped.items.length, total: capped.total,
        },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('read')) server.registerTool('fs_search', {
    title: 'Search files',
    description:
      "Search a sandbox's filesystem. mode='name' finds FILENAMES matching a glob (find -name, "
      + "e.g. '*.py'); mode='content' greps file CONTENTS with an extended regex (grep -E, NOT a "
      + "glob) returning file:line:content. Results are capped — the cap is reported, so narrow "
      + 'the path or pattern rather than paging blindly. sandbox_id optional (uses the default sandbox).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096).default('/root').describe('Directory to search under.'),
      pattern: z.string().min(1).max(512),
      mode: z.enum(['name', 'content']).describe("'name' = glob on filenames; 'content' = regex grep in files."),
      max: z.number().int().min(1).max(500).default(100),
    },
    outputSchema: {
      sandbox_id: z.string(), path: z.string(), mode: z.string(),
      matches: z.array(z.string()), shown: z.number().int(), capped: z.boolean(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path, pattern, mode, max }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-read', notes);
      const { id: ranOn, value: matches } = await withRecovery(id, wasExplicit, false, notes, (sbx) =>
        mode === 'name' ? sbx.files.find(path, pattern, { max }) : sbx.files.grep(path, pattern, { max }));
      // The API caps at `max` server-side; hitting the cap exactly means "maybe more".
      const atCap = matches.length >= max;
      const body = capBytes(matches.join('\n'));
      // Byte-cap the STRUCTURED matches too — a count-only cap let a single huge
      // match smuggle past MAX_TEXT_BYTES in structuredContent.
      const structured = capStrings(matches, max, MAX_TEXT_BYTES);
      const head = notes.map((n) => `[${n}]`);
      if (atCap) head.push(`[showing ${matches.length} matches (cap hit) — narrow the path or make the pattern more specific]`);
      if (body.truncated) head.push(`[match text truncated at ${body.shownBytes} bytes]`);
      if (matches.length === 0) {
        head.push(mode === 'content'
          ? `[0 matches — note the pattern is an extended REGEX (grep -E), not a glob]`
          : `[0 matches — note the pattern is a GLOB (find -name), e.g. '*.py']`);
      }
      return {
        content: [text([...head, body.text].join('\n'))],
        structuredContent: {
          sandbox_id: ranOn, path, mode,
          matches: structured.items, shown: matches.length, capped: atCap || structured.capped,
        },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('read')) server.registerTool('fs_stat', {
    title: 'Stat path',
    description:
      'Stat a path in a sandbox: whether it exists, its size, permission bits, mtime, and whether '
      + "it's a directory. A missing path is NOT an error — exists:false is returned so you can probe "
      + 'safely. sandbox_id optional (uses the default sandbox if one exists; never creates one).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096),
    },
    outputSchema: {
      sandbox_id: z.string(), path: z.string(), exists: z.boolean(),
      size: z.number().int().nullable(), mode_octal: z.string().nullable(),
      mtime_ms: z.number().int().nullable(), is_dir: z.boolean().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-read', notes);
      try {
        const { id: ranOn, value: st } = await withRecovery(id, wasExplicit, false, notes,
          (sbx) => sbx.files.stat(path));
        // Guest-fallback shape: a stat that failed in-guest answers { ok:false }
        // rather than throwing — treat it as "does not exist".
        if ((st as { ok?: boolean }).ok === false) return statMissing(ranOn, path, notes);
        const mode = st.mode ?? 0;
        const modeOctal = '0' + (mode & 0o7777).toString(8);
        const mtimeMs = typeof st.mtime === 'number' ? st.mtime : null;
        const isDir = typeof st.is_dir === 'boolean' ? st.is_dir : null;
        const head = notes.map((n) => `[${n}]`);
        return {
          content: [text([...head, `${path}: exists — ${st.size ?? 0} bytes, mode ${modeOctal}${isDir ? ', directory' : ''}`].join('\n'))],
          structuredContent: {
            sandbox_id: ranOn, path, exists: true,
            size: st.size ?? null, mode_octal: modeOctal, mtime_ms: mtimeMs, is_dir: isDir,
          },
        };
      } catch (e) {
        // A file-level 404 (the path is gone, the sandbox is fine) is not an
        // error — report exists:false. A sandbox-level 404 propagates.
        if (e instanceof NotFoundError && !isSandboxNotFound(e)) return statMissing(id, path, notes);
        throw e;
      }
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('write')) server.registerTool('fs_mkdir', {
    title: 'Make directory',
    description:
      'Create a directory in a sandbox. Uses mkdir -p semantics: parent directories are created as '
      + 'needed, and creating a directory that already exists succeeds (not an error). sandbox_id '
      + 'optional (uses the default sandbox if one exists).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096),
    },
    outputSchema: { sandbox_id: z.string(), path: z.string(), created: z.boolean() },
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ sandbox_id, path }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-write', notes);
      try {
        const { id: ranOn } = await withRecovery(id, wasExplicit, true, notes,
          (sbx) => sbx.files.mkdir(path));
        const head = notes.map((n) => `[${n}]`);
        return {
          content: [text([...head, `created directory ${path}`].join('\n'))],
          structuredContent: { sandbox_id: ranOn, path, created: true },
        };
      } catch (e) {
        // Defensive: a CP that reports an already-existing directory as a
        // conflict (the busybox/Go guest uses mkdir -p and does not) still
        // counts as idempotent success. sandbox_not_running is handled by
        // withRecovery and never reaches here.
        if (e instanceof ConflictError && e.code !== 'sandbox_not_running') {
          const head = notes.concat('already existed').map((n) => `[${n}]`);
          return {
            content: [text([...head, `directory ${path} already existed`].join('\n'))],
            structuredContent: { sandbox_id: id, path, created: false },
          };
        }
        throw e;
      }
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  // Exact rootfs paths whose removal kernel-panics the sandbox on its next cold
  // boot. This is a FOOTGUN guard, NOT a security boundary — it is exact-match
  // (so /bin/ls is fine) and rejects pre-SDK.
  const CRITICAL_PATHS = new Set(['/', '/bin', '/sbin', '/lib', '/lib64', '/usr', '/etc', '/init', '/root']);

  if (enabled('write')) server.registerTool('fs_delete', {
    title: 'Delete path',
    description:
      'Delete a file or directory in a sandbox. Pass recurse:true to delete a non-empty directory. '
      + 'Idempotent: deleting a path that is already gone still succeeds. Refuses to delete core '
      + 'rootfs directories (deleting them bricks the sandbox on its next boot). To move or rename, '
      + 'use run_command with mv. sandbox_id optional (uses the default sandbox if one exists).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
      path: z.string().min(1).max(4096),
      recurse: z.boolean().default(false).describe('Required to delete a non-empty directory.'),
    },
    outputSchema: { sandbox_id: z.string(), path: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ sandbox_id, path, recurse }) => {
    const notes: string[] = [];
    // Footgun guard FIRST (pre-SDK): normalize trailing slashes, exact-match only.
    const norm = path.replace(/\/+$/, '') || '/';
    if (CRITICAL_PATHS.has(norm)) {
      return errText(`refusing to delete ${norm}: removing core rootfs paths kernel-panics the sandbox `
        + `on its next cold boot. Delete specific files under it instead, or use run_command if you truly mean it.`);
    }
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'fs-write', notes);
      try {
        const { id: ranOn } = await withRecovery(id, wasExplicit, true, notes,
          (sbx) => sbx.files.delete(path, { recurse }));
        const head = notes.map((n) => `[${n}]`);
        return {
          content: [text([...head, `deleted ${path}`].join('\n'))],
          structuredContent: { sandbox_id: ranOn, path, deleted: true },
        };
      } catch (e) {
        // A file-level 404 (already absent) is idempotent success; a
        // sandbox-level 404 propagates.
        if (e instanceof NotFoundError && !isSandboxNotFound(e)) {
          const head = notes.concat('already absent').map((n) => `[${n}]`);
          return {
            content: [text([...head, `deleted ${path}`].join('\n'))],
            structuredContent: { sandbox_id: id, path, deleted: true },
          };
        }
        throw e;
      }
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  // ═══ Sandbox management ══════════════════════════════════════════════════

  if (canRegister('manage', 'sandbox_create')) server.registerTool('sandbox_create', {
    title: 'Create sandbox',
    description:
      'Create a Platinum sandbox microVM explicitly (for a specific template/size — for quick '
      + 'command runs just call run_command, which manages a default sandbox for you). '
      + "type='ephemeral' (default) auto-stops after idle, archives, then self-deletes; "
      + "type='persistent' stays until deleted. NEVER call this twice for one intended sandbox — "
      + 'creation is not retried and a duplicate costs real money; if the result is unclear, '
      + 'check sandbox_list first. Boot typically takes a few seconds.',
    inputSchema: {
      template: z.string().max(128).default('pt-base').describe('Template name or id — see template_list.'),
      name: z.string().max(128).optional().describe('Display label, unique within the org.'),
      region: z.string().min(1).max(64).optional().describe("Region to schedule in (e.g. 'fr-par'). Omit for the default region. An unknown region errors and lists what is available."),
      type: z.enum(['persistent', 'ephemeral']).default('ephemeral'),
      cpu: z.number().int().min(1).max(16).default(1),
      // Default 512: the pt-base template rejects less (template minimum).
      ram_mb: z.number().int().min(128).max(32_768).default(512),
      disk_gb: z.number().int().min(1).max(100).default(2),
      env: z.record(z.string().max(128), z.string().max(4096))
        .refine((o) => Object.keys(o).length <= 64, 'at most 64 env vars')
        .optional().describe('Env vars set in the guest (≤64 vars; key ≤128, value ≤4096 chars).'),
      language: z.enum(['python', 'bash', 'node', 'sh']).optional().describe('Default language for run_code.'),
      auto_stop_minutes: z.number().int().min(0).default(15).describe('Auto-stop after N idle minutes. 0 disables.'),
    },
    outputSchema: {
      sandbox_id: z.string(), name: z.string().nullable(), state: z.string(), type: z.string(),
      template: z.string(), auto_stop_minutes: z.number().int(), region: z.string().nullable(),
    },
    // Not destructive (creates, doesn't mutate/destroy) but spends money and
    // provisions real infra reachable beyond this process.
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async (a, extra) => {
    try {
      // extra.signal: an MCP request cancellation stops the SDK from WAITING on
      // the create's running-wait. It does NOT undo a create already in flight
      // server-side (that needs platform support) — so a cancelled create may
      // still leave a running sandbox; sandbox_list will surface it.
      const sbx = await client.sandboxes.create({
        template: a.template, name: a.name, type: a.type, region: a.region,
        cpu: a.cpu, ram_mb: a.ram_mb, disk_gb: a.disk_gb,
        env: a.env, language: a.language, auto_stop_minutes: a.auto_stop_minutes,
      }, { waitForRunning: true, waitTimeoutMs: 60_000, signal: extra.signal });
      const st = await client.sandboxes.get(sbx.id);
      const lifecycle = a.type === 'ephemeral'
        ? `ephemeral: auto-stops after ${a.auto_stop_minutes}m idle, archives after ~7d, self-deletes after ~30d`
        : `persistent: auto-stops after ${a.auto_stop_minutes}m idle${a.auto_stop_minutes === 0 ? ' (disabled)' : ''}, never auto-deletes — delete it when done`;
      const region = st.region ?? a.region ?? null;
      return {
        content: [text(`created sandbox ${sbx.id} (${st.state}) from template ${a.template}${region ? ` in ${region}` : ''}\n[${lifecycle}]`)],
        structuredContent: {
          sandbox_id: sbx.id, name: st.name ?? null, state: st.state, type: a.type,
          template: a.template, auto_stop_minutes: a.auto_stop_minutes, region,
        },
      };
    } catch (e) {
      // A region-scoped failure that isn't a server error is most likely an
      // unknown/unavailable region — enrich the message with the live list so
      // the agent can pick a valid one. If listing regions itself fails, fall
      // back to the plain error.
      if (a.region && e instanceof PlatinumError && e.status < 500) {
        try {
          const regions = await client.regions.list();
          return errResultWithHint(e, `available regions: ${regions.map((r) => r.region).join(', ') || '(none)'}`);
        } catch { /* fall through to the plain error */ }
      }
      return errResult(e);
    }
  });

  if (enabled('read')) server.registerTool('sandbox_list', {
    title: 'List sandboxes',
    description:
      "List your org's sandboxes (id, name, state, size, template). Use this to recover a lost "
      + 'sandbox id, to check state before acting, and to find leftovers: DELETE sandboxes you '
      + 'created once a task is done (sandbox_delete) — running sandboxes consume capacity and credits.',
    inputSchema: {
      state: z.string().max(32).optional().describe("Filter by state, e.g. 'running', 'stopped'."),
      limit: z.number().int().min(1).max(200).default(25),
    },
    outputSchema: {
      sandboxes: z.array(z.object({
        id: z.string(), name: z.string().nullable(), state: z.string(),
        type: z.string().nullable(), cpu: z.number(), ram_mb: z.number(),
        template: z.string().nullable(), created_at: z.string(), is_default: z.boolean(),
      })),
      shown: z.number().int(), total: z.number().int(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ state, limit }) => {
    try {
      if (confined) {
        // Confined: never page the org — surface only the confined box (one GET),
        // mapped to the same row shape. state/limit are accepted but can only
        // filter that single row.
        let s;
        try {
          s = await client.sandboxes.get(confined);
        } catch (e) {
          if (isSandboxNotFound(e)) {
            return {
              content: [text(`[confined sandbox ${confined} no longer exists]`)],
              structuredContent: { sandboxes: [], shown: 0, total: 0 },
            };
          }
          throw e;
        }
        const row = {
          id: s.id, name: s.name ?? null, state: s.state,
          type: s.type ?? null, cpu: s.cpu, ram_mb: s.ramMb,
          template: s.templateName ?? s.templateId ?? null,
          created_at: s.createdAt,
          is_default: (s.metadata as Record<string, unknown> | undefined)?.[DEFAULT_TAG] === true,
        };
        const rows = state && s.state !== state ? [] : [row];
        const lines = rows.map((r) =>
          `${r.id}  ${r.state.padEnd(9)} ${(r.name ?? '-').padEnd(20)} ${r.cpu}cpu/${r.ram_mb}mb  ${r.template ?? ''}${r.is_default ? '  [mcp default]' : ''}`);
        return {
          content: [text([`[confined to sandbox ${confined} — listing that sandbox only]`,
            ...(lines.length ? lines : ['(state filter excluded the confined sandbox)'])].join('\n'))],
          structuredContent: { sandboxes: rows, shown: rows.length, total: rows.length },
        };
      }
      const page = await client.sandboxes.list({ state, limit });
      const rows = page.rows.map((r) => ({
        id: r.id, name: r.name ?? null, state: r.state,
        type: r.type ?? null, cpu: r.cpu, ram_mb: r.ramMb,
        template: r.templateName ?? r.templateId ?? null,
        created_at: r.createdAt,
        is_default: (r.metadata as Record<string, unknown> | undefined)?.[DEFAULT_TAG] === true,
      }));
      const lines = rows.map((r) =>
        `${r.id}  ${r.state.padEnd(9)} ${(r.name ?? '-').padEnd(20)} ${r.cpu}cpu/${r.ram_mb}mb  ${r.template ?? ''}${r.is_default ? '  [mcp default]' : ''}`);
      const head: string[] = [];
      if (page.total > rows.length) head.push(`[showing ${rows.length} of ${page.total} — raise limit or filter by state]`);
      return {
        content: [text([...head, ...(lines.length ? lines : ['(no sandboxes)'])].join('\n'))],
        structuredContent: { sandboxes: rows, shown: rows.length, total: page.total },
      };
    } catch (e) {
      return errResult(e);
    }
  });

  if (canRegister('manage', 'sandbox_delete')) server.registerTool('sandbox_delete', {
    title: 'Delete sandboxes',
    description:
      'Delete one or more sandboxes by id. Safe to repeat: an already-deleted id counts as success. '
      + 'Delete sandboxes you created when a task finishes — they otherwise bill until their '
      + 'lifecycle reaps them (ephemeral) or forever (persistent).',
    inputSchema: {
      ids: z.array(z.string().min(1).max(128)).min(1).max(100).describe('Sandbox ids to delete (max 100 per call) — from sandbox_list, or as echoed by sandbox_create / run_command results.'),
    },
    outputSchema: {
      results: z.array(z.object({
        id: z.string(), deleted: z.boolean(), note: z.string().optional(),
      })),
      all_deleted: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ ids }) => {
    // Dedupe (a repeated id is one delete) and bound concurrency so a big batch
    // can't fan out to one request per id all at once.
    const unique = [...new Set(ids)];
    const results = await mapPool(unique, 8, async (id) => {
      try {
        await client.sandboxes.delete(id);
        return { id, deleted: true };
      } catch (e) {
        if (e instanceof NotFoundError) return { id, deleted: true, note: 'already gone' };
        return { id, deleted: false, note: toolErrorMessage(e, { sandboxId: id }) };
      }
    });
    const allDeleted = results.every((r) => r.deleted);
    const lines = results.map((r) => `${r.id}: ${r.deleted ? 'deleted' : 'FAILED'}${r.note ? ` (${r.note})` : ''}`);
    return {
      content: [text(lines.join('\n'))],
      structuredContent: { results, all_deleted: allDeleted },
      // Partial success is a success (per-id notes carry the failures);
      // only an all-failure run is a tool error.
      ...(results.some((r) => r.deleted) ? {} : { isError: true as const }),
    };
  });

  if (enabled('manage')) server.registerTool('sandbox_expose', {
    title: 'Expose port',
    description:
      'Expose a TCP port from a sandbox through the edge proxy and get back the FULL preview URL, '
      + 'ready to open. Default is a private tokenized URL; public=true makes it accessible without '
      + 'the token (anyone with the link). ttl_seconds bounds how long a private URL stays valid. '
      + 'The service must be listening on that port inside the sandbox first (and remember: '
      + 'processes started by run_command die when the command returns — use setsid).',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).describe('Sandbox running the service — from sandbox_create, sandbox_list, or the sandbox_id echoed by run_command.'),
      port: z.number().int().min(1).max(65_535),
      public: z.boolean().default(false),
      ttl_seconds: z.number().int().min(1).max(2_592_000).optional(),
    },
    outputSchema: {
      sandbox_id: z.string(), url: z.string(), port: z.number().int(), public: z.boolean(),
    },
    // Publishes a port to the internet through the edge proxy.
    annotations: { openWorldHint: true },
  }, async ({ sandbox_id, port, public: isPublic, ttl_seconds }) => {
    const notes: string[] = [];
    try {
      // Confinement gate FIRST (rejects a foreign id before any SDK call and
      // before the public gate, so a confined-server error names the scope).
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'net', notes);
      if (isPublic && !opts.allowPublicExpose) {
        return {
          content: [text('Error: public exposure is disabled on this MCP server. Use the default '
            + 'private tokenized URL (omit public), or have the operator restart pt mcp start '
            + 'with --allow-public-expose.')],
          isError: true,
        };
      }
      const { value: r } = await withRecovery(id, wasExplicit, true, notes, (sbx) =>
        sbx.expose(port, { public: isPublic, ttlSeconds: ttl_seconds }));
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head, `port ${port} exposed${isPublic ? ' (PUBLIC)' : ' (private, tokenized URL)'}: ${r.url}`].join('\n'))],
        structuredContent: { sandbox_id: id, url: r.url, port: r.port, public: r.public },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('manage')) server.registerTool('sandbox_unexpose', {
    title: 'Unexpose port',
    description:
      'Remove a port exposure from a sandbox: tears down the edge-proxy route and invalidates the '
      + 'preview URLs for that port. Idempotent — unexposing a port that was never exposed still '
      + 'succeeds. Does NOT start a stopped sandbox.',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).describe('Sandbox the port belongs to — from sandbox_create, sandbox_list, or a run_command result.'),
      port: z.number().int().min(1).max(65_535),
    },
    outputSchema: { sandbox_id: z.string(), port: z.number().int(), unexposed: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ sandbox_id, port }) => {
    const notes: string[] = [];
    try {
      // Confinement gate first; allowStart FALSE — never boot a stopped box to
      // unexpose (the exposure is already inert while it's down).
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'net', notes);
      try {
        const { id: ranOn } = await withRecovery(id, wasExplicit, false, notes,
          (sbx) => sbx.unexpose(port));
        const head = notes.map((n) => `[${n}]`);
        return {
          content: [text([...head, `port ${port} unexposed`].join('\n'))],
          structuredContent: { sandbox_id: ranOn, port, unexposed: true },
        };
      } catch (e) {
        // A 404 on the /expose/:port route with no sandbox_not_found code means
        // the PORT was not exposed (the sandbox is fine) → idempotent success.
        // isSandboxNotFound() keys off the /files path shape and would misread an
        // /expose 404, so gate on the precise sandbox_not_found code here instead.
        const sandboxGone = e instanceof PlatinumError && e.code === 'sandbox_not_found';
        if (e instanceof NotFoundError && !sandboxGone) {
          const head = notes.concat(`port ${port} was not exposed — nothing to do`).map((n) => `[${n}]`);
          return {
            content: [text([...head, `port ${port} unexposed`].join('\n'))],
            structuredContent: { sandbox_id: id, port, unexposed: true },
          };
        }
        throw e;
      }
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('manage')) server.registerTool('sandbox_revoke_exposure', {
    title: 'Revoke exposure token',
    description:
      'Revoke ONE preview-URL token for a sandbox without tearing down the port: the leaked link '
      + 'stops working while other clients keep theirs. Use this to kill a token that got shared by '
      + 'mistake. Does NOT start a stopped sandbox.',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).describe('Sandbox the exposure belongs to.'),
      token: z.string().min(1).max(512).describe('The preview-URL token to kill.'),
      reason: z.string().max(256).optional().describe('Optional audit note for why the token was revoked.'),
    },
    outputSchema: { sandbox_id: z.string(), revoked: z.boolean() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ sandbox_id, token, reason }) => {
    const notes: string[] = [];
    try {
      // Confinement gate; allowStart FALSE, no retry — a token belonging to a
      // different sandbox is rejected by the CP and passed straight through.
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'net', notes);
      const { id: ranOn } = await withRecovery(id, wasExplicit, false, notes,
        (sbx) => sbx.revokeExposeToken(token, reason));
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head, 'exposure token revoked'].join('\n'))],
        structuredContent: { sandbox_id: ranOn, revoked: true },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('manage')) server.registerTool('sandbox_set_egress', {
    title: 'Set egress policy',
    description:
      "Set a sandbox's outbound network policy (enforced by the host firewall). Pick an action: "
      + 'block_all cuts ALL outbound; allow_only permits outbound ONLY to the listed CIDRs and blocks '
      + 'everything else; block blocks the listed CIDRs while leaving everything else reachable; '
      + 'allow_all clears the policy (all outbound permitted — the default). CIDRs are IPv4, e.g. '
      + '10.0.0.0/8.',
    inputSchema: {
      sandbox_id: z.string().min(1).max(128).describe('Sandbox to apply the policy to.'),
      policy: z.discriminatedUnion('action', [
        z.object({ action: z.literal('block_all') })
          .describe('Cut ALL outbound network from the sandbox.'),
        z.object({ action: z.literal('allow_only'), cidrs: z.array(cidr).min(1).max(64) })
          .describe('Allow outbound ONLY to these CIDRs; everything else is blocked.'),
        z.object({ action: z.literal('block'), cidrs: z.array(cidr).min(1).max(64) })
          .describe('Block outbound to these CIDRs; everything else stays reachable.'),
        z.object({ action: z.literal('allow_all') })
          .describe('Clear the policy: all outbound permitted (the default).'),
      ]),
    },
    outputSchema: {
      sandbox_id: z.string(), action: z.string(), cidrs: z.array(z.string()), ok: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ sandbox_id, policy }) => {
    const notes: string[] = [];
    try {
      const { id, wasExplicit } = await resolveSandbox(sandbox_id, 'net', notes);
      const { id: ranOn } = await withRecovery(id, wasExplicit, true, notes,
        (sbx) => sbx.setEgressPolicy(toSdkPolicy(policy)));
      const cidrs = 'cidrs' in policy ? policy.cidrs : [];
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head, egressHuman(policy)].join('\n'))],
        structuredContent: { sandbox_id: ranOn, action: policy.action, cidrs, ok: true },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('read')) server.registerTool('template_list', {
    title: 'List templates',
    description:
      'List available sandbox templates (name, state, default sizes). Use a template NAME from here '
      + 'in sandbox_create — templates define the guest image, so this is how you find one with '
      + 'python, node, git, etc. installed.',
    inputSchema: {},
    outputSchema: {
      templates: z.array(z.object({
        id: z.string(), name: z.string(), state: z.string(),
        default_cpu: z.number().nullable(), default_ram_mb: z.number().nullable(),
      })),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async () => {
    try {
      const rows = await client.templates.list();
      const templates = rows.map((t) => ({
        id: t.id, name: t.name, state: t.state,
        default_cpu: t.defaultCpu ?? null, default_ram_mb: t.defaultRamMb ?? null,
      }));
      const lines = templates.map((t) =>
        `${t.name.padEnd(24)} ${t.state.padEnd(8)} ${t.default_cpu ?? '?'}cpu/${t.default_ram_mb ?? '?'}mb  (${t.id})`);
      return {
        content: [text(lines.length ? lines.join('\n') : '(no templates)')],
        structuredContent: { templates },
      };
    } catch (e) {
      return errResult(e);
    }
  });

  return server;
}
