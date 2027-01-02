// buildServer(client) — the Platinum MCP server factory.
//
// One factory, N transports: an McpServer instance can connect to exactly one
// transport (the SDK throws "Already connected" on a second connect), so the
// stdio entry (index.ts / `pt mcp start`) and any future Streamable-HTTP
// mount each call buildServer() for a fresh instance over shared tool code.
//
// Design rules (see MCP-BUILDOUT.md):
// - Task-shaped tools, grouped (sandbox / fs / exec / secrets). No git.
// - Every API call goes through @platinum-dev/sdk — no raw fetch in here. For
//   the secrets tools that is load-bearing, not stylistic: the SDK's projection
//   is what guarantees a credential can never come back out (see the block
//   comment above the secrets group, which also says what is deliberately
//   NOT exposed there and why).
// - Every text payload is capped with SIGNPOSTED truncation (output.ts).
// - Errors are prescriptive (errors.ts); 429/402 explicitly say "do not retry".
// - sandbox_id is optional on exec tools (reuse-or-create, defaultSandbox.ts)
//   and on fs tools (reuse-only — reading never silently creates a billable VM).
// - Frozen contract: no create-retry, no 429-retry, resume-once-then-advise.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  Platinum, Sandbox, PlatinumError, ConflictError, NotFoundError, VolumeMountSpec,
  type CommitResult, type Volume, type ComputerAction, type ComputerResult,
  VOLUME_CONVERT_TARGETS,
} from '@platinum-dev/sdk';
export { Platinum };
import { toolErrorMessage, isSandboxNotFound } from './errors.js';
import { capBytes, capList, capStrings, truncationNote, utf8Window, MAX_TEXT_BYTES } from './output.js';
import {
  DefaultSandboxManager, DEFAULT_TAG, EPHEMERAL_ARCHIVE_DAYS, EPHEMERAL_DELETE_DAYS,
} from './defaultSandbox.js';
import { registerBrowserTools } from './browserTools.js';
import { registerRunnerTools } from './runnerTools.js';
import { registerAppTools } from './appTools.js';
import { registerAppDomainTools } from './appDomainTools.js';
import { BrowserPool, defaultBrowserPool } from './browserPool.js';
export { BrowserPool };
import { ALL_TOOLSETS, DEFAULT_TOOLSETS, toolsetOf, type Toolset } from './toolsets.js';
export { ALL_TOOLSETS, DEFAULT_TOOLSETS, toolsetOf, type Toolset };
export type { CdpRoute } from './browserPool.js';

export const VERSION = '0.3.0';

/** Tool groups for permission-scoped registration. A tool outside the granted
 *  set is never REGISTERED — the model never sees it (prompt-injection
 *  blast-radius reduction; defense-in-depth, not the security boundary — the
 *  control plane's scope gate remains the real enforcement). */
export type Permission = 'read' | 'exec' | 'write' | 'manage' | 'solve';
export const ALL_PERMISSIONS: Permission[] = ['read', 'exec', 'write', 'manage', 'solve'];
/** Fresh-install default: everything EXCEPT manage and solve. `manage` (sandbox
 *  create/delete/expose and, later, egress) is opt-in — a bare `pt mcp start`
 *  can read, run, and write files but cannot create, delete, or publish
 *  infrastructure until the operator grants it (--permissions read,exec,write,manage).
 *  `solve` (browser_captcha_solve) is opt-in too: solving a CAPTCHA can break a
 *  site's terms, so it is never on unless the operator asks for it. */
export const DEFAULT_PERMISSIONS: Permission[] = ['read', 'exec', 'write'];

/** Every registered tool that resolves + acts on a specific sandbox id (via
 *  resolveSandbox). Confinement enforcement lives in resolveSandbox, so any NEW
 *  id-taking tool MUST both call resolveSandbox and be listed here — the
 *  confinement test asserts this list equals the set of registered tools that
 *  accept a sandbox_id, catching a future tool that silently skips the gate. */
export const SANDBOX_BOUND_TOOLS: string[] = [
  'run_command', 'run_code', 'fs_read', 'fs_write', 'fs_list', 'fs_search', 'fs_stat',
  'fs_mkdir', 'fs_delete', 'sandbox_expose', 'sandbox_unexpose', 'sandbox_revoke_exposure',
  'sandbox_set_egress', 'sandbox_secrets_list', 'secret_bind',
  'sandbox_volume_commit', 'sandbox_volume_pull', 'computer_screenshot', 'computer_action',
];

export interface BuildServerOpts {
  /** Template for the auto-created default sandbox. Unset → resolve a usable
   *  one at create time (a ready pt-base, else the first ready template that is not a GPU one). */
  defaultTemplate?: string;
  /** auto_stop_minutes for the auto-created default sandbox (default: 15). */
  autoStopMinutes?: number;
  /** Pin the default sandbox to a specific id: tools that would reuse/create
   *  the tagged default box use this instead, and NEVER auto-create. A pinned
   *  box that disappears is a prescriptive error, not a silent replacement. */
  pinnedSandboxId?: string;
  /** Which tool groups to register (default: DEFAULT_PERMISSIONS = read,exec,
   *  write — NOT manage or solve). read = list/read/search; exec = run_command/run_code
   *  (may auto-create the default sandbox); write = fs_write; manage =
   *  sandbox_create/delete/expose (opt-in); solve = browser_captcha_solve (opt-in). */
  permissions?: Permission[];
  /** HARD scope: every sandbox-bound tool is locked to this id. Implies pin.
   *  An explicit foreign sandbox_id is rejected BEFORE any SDK call;
   *  sandbox_create / sandbox_delete are not registered; a missing box is a
   *  terminal error, never auto-created. */
  confinedSandboxId?: string;
  /** Allow sandbox_expose with public:true (default false → private tokenized
   *  URLs only). */
  allowPublicExpose?: boolean;
  /** Where the browser tools keep their CDP connections. Default: one pool per
   *  process, shared by every server built in it; entries are keyed by the
   *  client's API URL + key, so callers never share a connection. */
  browserPool?: BrowserPool;
  /** Which product areas' tools to register (toolsets.ts). Default:
   *  DEFAULT_TOOLSETS, every area but apps. Orthogonal to `permissions`: a tool needs its group granted AND its
   *  area chosen. */
  toolsets?: Toolset[];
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
type ImageContent = { type: 'image'; data: string; mimeType: string };
type ToolResult = {
  content: Array<TextContent | ImageContent>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (t: string): TextContent => ({ type: 'text', text: t });

const volumeLabel = (type?: string) =>
  type === 'sharedfs' || type === 'shared' ? 'Drive' : type === 'block' ? 'Disk' : type ?? 'Volume';

/** How a Disk mount stays in step with other writers. Tool
 *  descriptions reuse it. */
const VOLUME_SYNC_NOTE =
  "A Disk (type block) syncs on its own, "
  + "committing every few seconds and taking in other sandboxes' commits within seconds, even under a running program; "
  + 'when two writers change the same file, both versions are kept (one under a "(conflict …)" name). '
  + 'A volume made before with sync_mode "git" changes only when you pull (sandbox_volume_pull) until it is converted.';

/** No volume is mounted at the path a sandbox_volume_* call named. */
class MountMissing extends Error {
  constructor(sandboxId: string, path: string, mounted: string[]) {
    super(`No volume is mounted at ${path} in sandbox ${sandboxId} (the sandbox exists). `
      + (mounted.length ? `Its mounts: ${mounted.join(', ')}.` : 'It has no volume mounts.'));
  }
}

/** Bytes of one volume_read window. */
const VOLUME_READ_MAX = MAX_TEXT_BYTES;
/** volume_write's content cap, in UTF-8 bytes (not characters). */
const VOLUME_WRITE_MAX = 1_048_576;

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

/** What sandbox_create's `type` shorthand actually puts on the wire.
 *
 *  The expansion happens HERE because `type` is not a server field: it was
 *  removed with migration 0019, and the create schema drops unknown keys
 *  silently, so passing it through returned 200 and changed nothing while the
 *  tool told the model its box would self-delete. Only the day counts are real.
 *
 *  'persistent' pins nothing but the delete: auto-archive is deliberately left
 *  to the org's retention policy (the server default), because an archive is an
 *  S3 offload that the next start restores transparently — it is not the
 *  destruction 'persistent' promises to prevent, and opting out of it would pin
 *  local host disk on a box nobody is using. */
const LIFECYCLE: Record<'ephemeral' | 'persistent', { auto_archive_days?: number; auto_delete_days: number }> = {
  ephemeral:  { auto_archive_days: EPHEMERAL_ARCHIVE_DAYS, auto_delete_days: EPHEMERAL_DELETE_DAYS },
  persistent: { auto_delete_days: 0 },
};

/** How an idle-stop window is described to the model.
 *
 *  Both the archive and the delete clocks only start once a box is STOPPED, so
 *  0 minutes is not "stops after 0m" — it means nothing starts them until the
 *  platform's own idle cap force-stops the box. Say that rather than printing a
 *  window that never opens. `approx` marks the numbers that come from this
 *  process's configured default (tool DESCRIPTIONS, written once at registration)
 *  rather than from the box actually being created. */
function idlePhrase(minutes: number, approx = false): string {
  return minutes > 0
    ? `auto-stops after ${approx ? '~' : ''}${minutes}m idle`
    : 'auto-stop disabled (stopped only by the platform idle cap, ~7d fully idle)';
}

/** How many array elements and object keys the SDK walks in ONE tool call
 *  before it refuses the call (GHSA-46jr-4wx8-v453). Field schemas bound each
 *  value, but a schema such as the env map's "≤ 64 keys" refine only runs after
 *  zod has walked every key, so a request inside the body cap could still make
 *  the server validate millions of entries. The largest legitimate input is a
 *  few hundred (≤ 100 delete ids, ≤ 64 cidrs, ≤ 64 env vars, small maps). */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

export function buildServer(client: Platinum, opts: BuildServerOpts = {}): McpServer {
  const server = new McpServer(
    { name: 'platinum-mcp', version: VERSION },
    { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS },
  );
  const defaults = new DefaultSandboxManager(client, {
    template: opts.defaultTemplate,
    autoStopMinutes: opts.autoStopMinutes,
  });
  const perms = new Set<Permission>(opts.permissions ?? DEFAULT_PERMISSIONS);
  const enabled = (p: Permission) => perms.has(p);
  // Toolsets filter at the one place every tool passes through, this server's
  // registerTool (browserTools.ts registers through it too), so no tool can be
  // added outside an area. A tool outside the chosen areas is never registered;
  // nothing reads registerTool's handle, so a skipped one returns an inert stub.
  {
    const areas = new Set<Toolset>(opts.toolsets ?? DEFAULT_TOOLSETS);
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    const skipped = { enabled: false, enable() {}, disable() {}, remove() {}, update() {} };
    server.registerTool = ((name: string, ...rest: unknown[]) =>
      areas.has(toolsetOf(name)) ? register(name, ...rest) : skipped) as typeof server.registerTool;
  }
  // Hard confinement (--confine-sandbox) implies the soft pin at the same id.
  const confined = opts.confinedSandboxId;
  const pinned = confined ?? opts.pinnedSandboxId;
  /** manage tools register only when granted AND (for create/delete) when NOT
   *  confined: creation escapes the scope, and deleting the confined box bricks
   *  the session — both belong to the operator, not the agent. secret_delete is
   *  in the same class: it revokes EVERY binding org-wide, so it reaches boxes
   *  the confined session is not allowed to touch. */
  const CONFINEMENT_EXCLUDED = new Set(['sandbox_create', 'sandbox_delete', 'secret_delete']);
  const canRegister = (p: Permission, tool: string) =>
    enabled(p) && !(confined && CONFINEMENT_EXCLUDED.has(tool));
  const stableIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'invalid resource id');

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
        ? `sandbox ${r.id} (auto-created: ephemeral default, ${idlePhrase(opts.autoStopMinutes ?? 15, true)}, `
          + `archives ${EPHEMERAL_ARCHIVE_DAYS}d after that, self-deletes ${EPHEMERAL_DELETE_DAYS}d after it last stopped)`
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
        // stopping/archiving are on their way down: let them settle, then start.
        const settling = st.state === 'stopping' || st.state === 'archiving';
        const down = settling || st.state === 'stopped' || st.state === 'archived';
        if (down && !allowStart) {
          throw new Error(`Sandbox ${id} is stopped. Read tools do not start sandboxes `
            + `(read-only). Start it by running a command (run_command/run_code), then retry the read.`);
        }
        try {
          if (down) {
            if (settling) {
              // Waiting for running would never succeed: the box is heading to
              // stopped/archived. Wait for that, then bring it back up.
              await sbx.waitState(st.state === 'stopping' ? 'stopped' : 'archived', { timeoutMs: 60_000 });
            }
            // Genuinely down — start it (unarchives if needed).
            await sbx.start({ waitForRunning: true, waitTimeoutMs: 60_000 });
          } else if (st.state !== 'running') {
            // Transitional (starting/resuming/…): a slow boot, not a stopped box.
            // A start is already in flight; waiting is cheaper than another call
            // (POST /start now joins it, it no longer 409s).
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
      + `auto-created (${idlePhrase(opts.autoStopMinutes ?? 15, true)}, then self-deletes `
      + `${EPHEMERAL_DELETE_DAYS} days after its last stop; auto-resumed on the next command). `
      + 'Every result names the sandbox it ran on. Background processes are killed when the command '
      + 'returns — daemonize with setsid if something must keep running. On timeout you get PARTIAL '
      + 'output back. stdout and stderr share one ~50 KB output budget, with the cut clearly marked. '
      + 'The default pt-base template is Debian with Python 3.12, pip and bash (no git, node, curl or wget: '
      + 'apt-get installs them), or use template_list + sandbox_create for richer images.',
    inputSchema: {
      sandbox_id: stableIdSchema.optional().describe('Sandbox id, as returned by sandbox_create, sandbox_list, or echoed in every run_command result. Omit to reuse the tagged default sandbox (auto-created on first use).'),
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
      + 'in the guest image — the default pt-base template has python, bash and sh (no node); '
      + 'install node with apt-get or pick a template via template_list + sandbox_create.',
    inputSchema: {
      sandbox_id: stableIdSchema.optional().describe('Sandbox id, as returned by sandbox_create, sandbox_list, or echoed in every run_code result. Omit to reuse the tagged default sandbox (auto-created on first use).'),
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

  // ═══ Computer use ════════════════════════════════════════════════════════
  // The desktop of a sandbox made from the pt-desktop template, driven by
  // screenshot, mouse and keyboard (POST /v1/sandboxes/:id/computer/*). Always an
  // explicit sandbox: the default sandbox (pt-base) has no display.

  const computerResult = (id: string, notes: string[], r: ComputerResult): ToolResult => {
    const lines = [...notes, `${r.action} on ${id}: cursor at (${r.cursor.x}, ${r.cursor.y})`];
    if (r.display && r.screenshot) lines.push(`screen ${r.display.width}x${r.display.height}, png ${r.screenshot.bytes} bytes`);
    if (r.screenshot_error) lines.push(`The action was done, but its screenshot failed (${r.screenshot_error}). Call computer_screenshot; do not repeat the action.`);
    return {
      content: [text(lines.join('\n')), ...(r.screenshot ? [{ type: 'image' as const, data: r.screenshot.data, mimeType: r.screenshot.type }] : [])],
      structuredContent: { sandbox_id: id, action: r.action, cursor: r.cursor, display: r.display ?? null, screenshot_error: r.screenshot_error ?? null, duration_ms: r.duration_ms },
    };
  };
  const computerSandboxId = stableIdSchema.describe('A sandbox created from the pt-desktop template (sandbox_create with template "pt-desktop"). Others answer desktop_unavailable.');

  if (enabled('exec')) server.registerTool('computer_screenshot', {
    title: 'Screenshot the desktop',
    description: 'Take a screenshot of a desktop sandbox (template pt-desktop): returns the screen as a PNG image, '
      + 'its size and the cursor position. Coordinates for computer_action are pixels of this image.',
    inputSchema: { sandbox_id: computerSandboxId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ sandbox_id }, extra) => {
    const notes: string[] = [];
    try {
      const { id } = await resolveSandbox(sandbox_id, 'net', notes);
      const { id: ranOn, value } = await withRecovery(id, true, false, notes,
        (sbx) => sbx.computer.screenshot({ signal: extra.signal }));
      return computerResult(ranOn, notes, value);
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('exec')) server.registerTool('computer_action', {
    title: 'Mouse and keyboard on the desktop',
    description: 'One mouse or keyboard action on a desktop sandbox (template pt-desktop), then a screenshot of the result. '
      + 'Actions: mouse_move, left_click, right_click, middle_click, double_click, triple_click (coordinate optional: click where the pointer is), '
      + 'left_click_drag (start_coordinate to coordinate), left_mouse_down, left_mouse_up, scroll (scroll_direction, scroll_amount), '
      + 'key (text: xdotool key names like "Return", "ctrl+l", "ctrl+a Delete"), hold_key (text, duration), type (text), '
      + 'cursor_position, wait (duration seconds), screenshot. For clicks and scroll, text holds modifiers ("shift", "ctrl").',
    inputSchema: {
      sandbox_id: computerSandboxId,
      action: z.enum(['screenshot', 'cursor_position', 'mouse_move', 'left_click', 'right_click', 'middle_click', 'double_click',
        'triple_click', 'left_click_drag', 'left_mouse_down', 'left_mouse_up', 'scroll', 'key', 'hold_key', 'type', 'wait']),
      coordinate: z.tuple([z.number().int().min(0), z.number().int().min(0)]).optional().describe('[x, y] in screen pixels.'),
      start_coordinate: z.tuple([z.number().int().min(0), z.number().int().min(0)]).optional().describe('left_click_drag: where the drag starts.'),
      text: z.string().max(4000).optional(),
      scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      scroll_amount: z.number().int().min(1).max(50).optional(),
      duration: z.number().min(0).max(30).optional().describe('Seconds, for wait and hold_key.'),
      screenshot: z.boolean().optional().describe('Return a screenshot after the action (default true).'),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ sandbox_id, ...input }, extra) => {
    const notes: string[] = [];
    try {
      const { id } = await resolveSandbox(sandbox_id, 'net', notes);
      const { id: ranOn, value } = await withRecovery(id, true, true, notes,
        (sbx) => sbx.computer.action(input as ComputerAction, { signal: extra.signal }));
      return computerResult(ranOn, notes, value);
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      // utf8: RANGED read of [offset, offset+limit) PLUS 6 bytes of lookahead (up
      // to 3 skipped when the offset lands mid-character, 3 to finish the last). The
      // lookahead lets utf8Window tell a limit-split (a multibyte char straddling
      // `limit`, with more file after it) from true EOF (the file itself ends
      // mid-sequence): a real split leaves bytes past `limit` in the window so `end`
      // snaps back, while at EOF the window is short and is left unsnapped. Snapping
      // to sequence boundaries means a paged read never splits a character (no
      // U+FFFD) and paging by next_offset stays byte-exact; the ONLY place a
      // replacement char survives is a file that itself ends mid-sequence.
      const { id: ranOn, value } = await withRecovery(id, wasExplicit, false, notes,
        (sbx) => sbx.files.readRange(path, { offset, length: limit + 6 }));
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      sandbox_id: stableIdSchema.optional().describe('Sandbox id from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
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
      + `type='ephemeral' (default) auto-stops after idle, archives ${EPHEMERAL_ARCHIVE_DAYS}d later, then `
      + `self-deletes ${EPHEMERAL_DELETE_DAYS}d after it last stopped; type='persistent' still auto-stops `
      + 'and still archives to S3 once idle (an archived box resumes transparently on next use) but is '
      + 'NEVER auto-deleted — delete it yourself when done. '
      + 'NEVER call this twice for one intended sandbox — '
      + 'creation is not retried and a duplicate costs real money; if the result is unclear, '
      + 'check sandbox_list first. Boot typically takes a few seconds.',
    inputSchema: {
      template: z.string().max(128).default('pt-base').describe('Template name or id — see template_list.'),
      name: z.string().max(128).optional().describe('Display label, unique within the org.'),
      region: z.string().min(1).max(64).optional().describe("Region to schedule in (e.g. 'fr-par'). Omit for the default region. An unknown region errors and lists what is available."),
      type: z.enum(['persistent', 'ephemeral']).default('ephemeral')
        .describe('Lifecycle shorthand, expanded client-side into the auto-archive/auto-delete windows below. '
          + "'ephemeral' self-deletes; 'persistent' never does and is yours to delete."),
      cpu: z.number().int().min(1).max(64).default(1).describe('vCPUs: at most 16, or up to 64 (within the plan) with gpus'),
      // Default 512: the pt-base template rejects less (template minimum).
      ram_mb: z.number().int().min(128).max(262_144).default(512).describe("RAM MB: at most 32768, or up to 65536 (within the plan) for a sandbox whose root disk is a volume, or up to 262144 with gpus"),
      disk_gb: z.number().int().min(1).max(1000).default(2).describe("Disk GB: at most 100, or up to 1000 (within the plan) for a sandbox whose root disk is a volume"),
      gpus: z.number().int().min(0).max(8).optional().describe('Whole GPUs to attach; only for organizations with GPU access.'),
      gpu_type: z.string().min(1).max(32).optional()
        .describe("With gpus: the GPU model, e.g. 'h100', 'l40s', 'rtx-4090', or a PCI id like '10de:2330'. Omit for any. An unavailable one errors and lists the valid types."),
      env: z.record(z.string().max(128), z.string().max(4096))
        .refine((o) => Object.keys(o).length <= 64, 'at most 64 env vars')
        .optional().describe('Env vars set in the guest (≤64 vars; key ≤128, value ≤4096 chars).'),
      language: z.enum(['python', 'bash', 'node', 'sh']).optional().describe('Default language for run_code.'),
      auto_stop_minutes: z.number().int().min(0).default(15).describe('Auto-stop after N idle minutes. 0 disables.'),
      pool: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'pool name').optional()
        .describe("Host pool to place on (e.g. 'fast'); omit for the general fleet. Falls back to the general fleet when the pool is full."),
      ssh_keys: z.array(z.string().min(1).max(16_384)).max(16).optional()
        .describe('OpenSSH public keys written to /root/.ssh/authorized_keys.'),
      ttl_seconds: z.number().int().min(60).max(86_400).optional()
        .describe('Hard lifetime: the sandbox is DELETED (not stopped) this many seconds after creation.'),
      // Attaching a credential at create is the same authority secret_bind
      // needs, and sandbox_create is already `manage`, so this adds no reach a
      // granted session did not have. It just does it in one call, before the
      // box boots — which is also the only ordering in which the sandbox is
      // never up with the destination reachable and the credential absent.
      secrets: z.array(z.union([
        z.string().min(1).max(128),
        z.object({
          secret: z.string().min(1).max(128).describe('Secret id (sec_…) or name.'),
          alias: z.string().max(64).optional().describe("Key this binding is addressed by. Defaults to the secret's name."),
          header: z.string().max(64).optional().describe("Which of the secret's own headers[] the value is written into."),
        }),
      ])).max(16).optional().describe(
        'Org secrets this sandbox may spend, from secret_list. A bare string is a secret id or name. '
        + 'The sandbox holds NOTHING: the host proxy writes each value into the named header on outbound '
        + 'HTTPS to that secret\'s allowed hostnames, and the egress those hostnames need is derived and '
        + 'applied before first boot. No env var, no placeholder, nothing readable from inside. An entry '
        + 'that does not resolve fails the create. Check what landed with sandbox_secrets_list.'),
      volumes: z.record(
        z.string().min(2).max(255).regex(/^\//, 'absolute mount path'),
        z.object({
          volume: z.string().min(1).max(63).describe('Volume name or id, from volume_list.'),
          read_only: z.boolean().default(false),
          subdir: z.string().max(1024).optional().describe('Mount only this subdirectory (created if missing).'),
          required: z.boolean().default(true).describe('false: the create never fails for this mount. When it cannot be mounted the sandbox starts without it and the mount is held (state "pending" or "failed" with a code); the platform attaches it once it can.'),
        }),
      ).refine((o) => Object.keys(o).length <= 8, 'at most 8 mounts').optional().describe(
        'Volumes to mount before boot, keyed by guest mount path, e.g. {"/data": {"volume": "data"}}. '
        + VOLUME_SYNC_NOTE),
    },
    outputSchema: {
      sandbox_id: z.string(), name: z.string().nullable(), state: z.string(), type: z.string(),
      template: z.string(), auto_stop_minutes: z.number().int(), region: z.string().nullable(),
      expires_at: z.string().nullable().optional().describe('Only with ttl_seconds: when the sandbox is deleted.'),
      secrets: z.array(z.object({ alias: z.string(), state: z.string() })).optional()
        .describe('Only when secrets were attached: what landed, and whether the datapath carries it yet.'),
      mounts: z.array(z.object({
        mount_path: z.string(), volume: z.string(), read_only: z.boolean(), subdir: z.string(), state: z.string(),
        code: z.string().nullable().optional().describe('Why an optional mount is not mounted yet (held "pending" or "failed"); null otherwise.'),
      })).optional().describe('Only when volumes were requested: each mount and its state.'),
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
        template: a.template, name: a.name, region: a.region,
        cpu: a.cpu, ram_mb: a.ram_mb, disk_gb: a.disk_gb,
        env: a.env, language: a.language, auto_stop_minutes: a.auto_stop_minutes,
        ...LIFECYCLE[a.type],
        ...(a.gpus ? { gpus: a.gpus } : {}),
        ...(a.gpu_type ? { gpu_type: a.gpu_type } : {}),
        ...(a.pool ? { pool: a.pool } : {}),
        ...(a.ssh_keys ? { ssh_keys: a.ssh_keys } : {}),
        ...(a.ttl_seconds !== undefined ? { ttl_seconds: a.ttl_seconds } : {}),
        secrets: a.secrets,
        volumes: a.volumes
          ? Object.fromEntries(Object.entries(a.volumes).map(([p, m]) => {
              let spec = new VolumeMountSpec(m.volume);
              if (m.subdir) spec = spec.subdir(m.subdir);
              if (m.required === false) spec = spec.optional();
              return [p, m.read_only ? spec.readOnly() : spec];
            }))
          : undefined,
      }, { waitForRunning: true, waitTimeoutMs: 60_000, signal: extra.signal });
      const st = await client.sandboxes.get(sbx.id);
      const idle = idlePhrase(a.auto_stop_minutes);
      const lifecycle = a.type === 'ephemeral'
        ? `ephemeral: ${idle}, archives ${EPHEMERAL_ARCHIVE_DAYS}d after it stops, self-deletes ${EPHEMERAL_DELETE_DAYS}d after it stops`
        : `persistent: ${idle}, archives to S3 once stopped past your org's retention window `
          + '(resumes transparently on next use), '
          + (a.ttl_seconds !== undefined ? 'deleted at its hard lifetime below' : 'never auto-deletes — delete it when done');
      const region = st.region ?? a.region ?? null;
      // Attached credentials are reported back by ALIAS and STATE, never by
      // value (there is none to report). Best effort: the box exists either
      // way, and a failed read-back must not turn a good create into an error —
      // sandbox_secrets_list answers the same question on its own.
      let attached: Array<{ alias: string; state: string }> | undefined;
      if (a.secrets?.length) {
        attached = await new Sandbox(client, sbx.id).secrets.list()
          .then((s) => s.secrets.map((x) => ({ alias: x.alias, state: x.state })))
          .catch(() => undefined);
      }
      // Mounts are read back the same way: best effort, the box exists either way.
      let mounts: Array<{ mount_path: string; volume: string; read_only: boolean; subdir: string; state: string; code?: string | null }> | undefined;
      if (a.volumes && Object.keys(a.volumes).length) {
        mounts = await new Sandbox(client, sbx.id).volumes.list()
          .then((ms) => ms.map((m) => ({ mount_path: m.mount_path, volume: m.volume_name || m.volume_id, read_only: !!m.read_only, subdir: m.subdir || '/', state: m.state, ...(m.code ? { code: m.code } : {}) })))
          .catch(() => undefined);
      }
      const lines = [`created sandbox ${sbx.id} (${st.state}) from template ${a.template}${region ? ` in ${region}` : ''}`,
        `[${lifecycle}]`];
      const expiresAt = a.ttl_seconds !== undefined ? (st.expires_at ?? null) : undefined;
      if (a.ttl_seconds !== undefined) lines.push(`[hard lifetime: deleted at ${expiresAt ?? `${a.ttl_seconds}s after creation`}]`);
      if (a.pool && st.placedPool && st.placedPool !== a.pool) lines.push(`[pool ${a.pool} was full: placed on ${st.placedPool}]`);
      if (mounts?.length) {
        lines.push(`[volumes: ${mounts.map((m) => `${m.volume}${m.subdir !== '/' ? `:${m.subdir}` : ''} at ${m.mount_path}${m.read_only ? ' (ro)' : ''} ${m.state}${m.code ? ` (${m.code})` : ''}`).join(', ')}]`);
      }
      if (attached?.length) {
        lines.push(`[secrets: ${attached.map((x) => `${x.alias}=${x.state}`).join(', ')} — the guest holds none of them; `
          + `'arming' means the host has not leased them yet, retry the request rather than reconfiguring]`);
      }
      return {
        content: [text(lines.join('\n'))],
        structuredContent: {
          sandbox_id: sbx.id, name: st.name ?? null, state: st.state, type: a.type,
          template: a.template, auto_stop_minutes: a.auto_stop_minutes, region,
          ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
          ...(attached ? { secrets: attached } : {}),
          ...(mounts ? { mounts } : {}),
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
      'Expose a port from a sandbox through the edge proxy and get back the FULL preview URL, '
      + 'ready to open. Default is a private tokenized URL; public=true makes it accessible without '
      + 'the token (anyone with the link). ttl_seconds bounds how long a private URL stays valid. '
      + 'protocol="tcp" is for a service that does not speak HTTP (a game server, a database, SSH): '
      + 'it returns host and public_port for a raw TCP client, and is always public. '
      + 'The service must be listening on that port inside the sandbox first (and remember: '
      + 'processes started by run_command die when the command returns — use setsid).',
    inputSchema: {
      sandbox_id: stableIdSchema.describe('Sandbox running the service — from sandbox_create, sandbox_list, or the sandbox_id echoed by run_command.'),
      port: z.number().int().min(1).max(65_535),
      public: z.boolean().default(false),
      ttl_seconds: z.number().int().min(1).max(2_592_000).optional(),
      protocol: z.enum(['http', 'tcp']).default('http'),
    },
    outputSchema: {
      sandbox_id: z.string(), url: z.string(), port: z.number().int(), public: z.boolean(),
      protocol: z.enum(['http', 'tcp']).optional(), host: z.string().optional(), public_port: z.number().int().optional(),
    },
    // Publishes a port to the internet through the edge proxy.
    annotations: { openWorldHint: true },
  }, async ({ sandbox_id, port, public: requestedPublic, ttl_seconds, protocol }) => {
    // A tcp exposure is public by construction, so it passes the same gate.
    const isPublic = requestedPublic || protocol === 'tcp';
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
        sbx.expose(port, protocol === 'tcp' ? { protocol } : { public: isPublic, ttlSeconds: ttl_seconds }));
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head, r.protocol === 'tcp'
          ? `port ${port} exposed as raw TCP (PUBLIC): connect to ${r.host}:${r.public_port}`
          : `port ${port} exposed${isPublic ? ' (PUBLIC)' : ' (private, tokenized URL)'}: ${r.url}`].join('\n'))],
        structuredContent: {
          sandbox_id: id, url: r.url, port: r.port, public: r.public,
          ...(r.protocol === 'tcp' ? { protocol: 'tcp' as const, host: r.host, public_port: r.public_port } : {}),
        },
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
      sandbox_id: stableIdSchema.describe('Sandbox the port belongs to — from sandbox_create, sandbox_list, or a run_command result.'),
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
      sandbox_id: stableIdSchema.describe('Sandbox the exposure belongs to.'),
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
      + '10.0.0.0/8. Every action replaces the whole policy: it also drops domain and header rules and '
      + 'turns off a residential proxy.',
    inputSchema: {
      sandbox_id: stableIdSchema.describe('Sandbox to apply the policy to.'),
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

  // ═══ Org secrets ═════════════════════════════════════════════════════════
  //
  // A secret is an org credential the sandbox NEVER holds: the host's egress
  // proxy writes the value into the headers you named, on HTTPS only, for the
  // exact hostnames on the allowlist. Nothing in the guest can read it, and no
  // endpoint returns it. These tools go through client.secrets, so the SDK's
  // explicit projection ("a raw response body is never handed back") is
  // INHERITED here rather than reimplemented — if a future server ever put a
  // `value` in a secrets response, it would stop in toSecret()/toBinding()
  // instead of landing in the model's context.
  //
  // WHAT IS DELIBERATELY NOT EXPOSED, and why — do not "complete the API" here:
  //
  //   secret_create, secret_rotate — both take the PLAINTEXT VALUE as a tool
  //     argument. A tool argument is not a private channel: it lands in the
  //     model's context, in the conversation transcript, in the MCP client's
  //     request log, and in whatever telemetry that client ships. That is the
  //     exact disclosure the CLI's stdin-only rule (no --value, ever: shell
  //     history, `ps`, CI logs) exists to prevent, and an agent tool is a
  //     strictly worse channel than a shell. Storing a value stays a human
  //     action: `printf %s "$KEY" | pt secret create …`.
  //
  //   secret_update — editing `allow` / `headers` IS disclosure by design:
  //     add a host you control, spend the credential against it once, and you
  //     have read it out. The control plane says so structurally by demanding
  //     `secrets:use` ON TOP OF `secrets:write` for exactly those fields. An
  //     agent that can widen an allowlist can exfiltrate every secret bound to
  //     any box it can run code in, so this belongs to a human with the panel
  //     or the CLI, not to a tool call.
  //
  //   PUT /:id/secrets (the declarative set-REPLACE) and DELETE
  //     /:id/secrets/:alias — deliberately no tool either, for a different
  //     reason: they are whole-set operations. A set-replace sent with a
  //     partial list silently REVOKES every credential the caller forgot to
  //     include, and an agent reconstructing a set from context is exactly the
  //     caller most likely to forget one. secret_bind adds one binding and
  //     secret_unbind removes one binding, which is the same power expressed so
  //     that a mistake costs one credential rather than all of them. A human
  //     redeploying a set uses the SDK or `pt`.
  //
  // What IS exposed is the metadata + wiring surface an agent legitimately
  // needs: see what exists (secret_list / secret_get, metadata only), see what
  // ONE SANDBOX carries and whether it is live (sandbox_secrets_list), attach
  // and detach one from a sandbox (secret_bind / secret_unbind), and remove one
  // entirely (secret_delete). Attaching AT CREATE (sandbox_create's `secrets`)
  // is the same authority as secret_bind, in the same `manage` group.
  // Reads are `read`; the mutations are `manage` (opt-in), matching the sandbox
  // lifecycle tools.

  /** Metadata row for one secret. No `value`, no `placeholder` — not here, not
   *  on the wire, not anywhere. */
  const secretRowShape = {
    id: z.string(), name: z.string(), description: z.string().nullable(),
    current_gen: z.number().int(), allow: z.array(z.string()), headers: z.array(z.string()),
    on_echo: z.string(), created_at: z.string().nullable(), last_used_at: z.string().nullable(),
  };
  type SecretRowOut = {
    id: string; name: string; description: string | null; current_gen: number;
    allow: string[]; headers: string[]; on_echo: string;
    created_at: string | null; last_used_at: string | null;
  };
  const secretRow = (s: {
    id: string; name: string; description: string | null; current_gen: number;
    allow: string[]; headers: string[]; on_echo: string;
    created_at: string | null; last_used_at: string | null;
  }): SecretRowOut => ({
    id: s.id, name: s.name, description: s.description, current_gen: s.current_gen,
    allow: s.allow, headers: s.headers, on_echo: s.on_echo,
    created_at: s.created_at, last_used_at: s.last_used_at,
  });
  const secretLine = (s: SecretRowOut) =>
    `${s.name.padEnd(24)} ${s.id}  gen ${s.current_gen}  →${s.allow.join(',') || '-'}  `
    + `hdr:${s.headers.join(',') || '-'}  on_echo:${s.on_echo}`;

  if (enabled('read')) server.registerTool('secret_list', {
    title: 'List org secrets',
    description:
      "List your org's secrets — METADATA ONLY. A secret's value is never returned by any endpoint "
      + 'to anyone, so this shows names, ids, the exact hostnames the value may be sent to (allow), '
      + 'the request headers it is written into, and the current generation. Use it to find the '
      + 'secret id/name to pass to secret_bind. Cursor-paginated: pass the returned cursor back for '
      + 'the next page. To CREATE or ROTATE a secret, a human runs the CLI '
      + "(`printf %s \"$KEY\" | pt secret create …`) — the value must never travel as a tool argument.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(50).describe('Page size (server caps at 200).'),
      cursor: z.string().min(1).max(128).optional().describe('Cursor from a previous secret_list result.'),
    },
    outputSchema: {
      secrets: z.array(z.object(secretRowShape)),
      shown: z.number().int(),
      total: z.number().int().nullable().describe('Live secrets in the whole org, not this page.'),
      cursor: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ limit, cursor }) => {
    try {
      const page = await client.secrets.list({ limit, cursor });
      const capped = capList(page.items.map(secretRow), 200);
      const head: string[] = [];
      if (capped.truncated) head.push(`[showing 200 of ${capped.total} returned rows]`);
      if (page.cursor) head.push(`[more pages — re-call with cursor="${page.cursor}"]`);
      const lines = capped.items.map(secretLine);
      return {
        content: [text([...head, ...(lines.length ? lines : ['(no secrets)'])].join('\n'))],
        structuredContent: {
          secrets: capped.items, shown: capped.items.length,
          total: page.total, cursor: page.cursor,
        },
      };
    } catch (e) {
      return errResult(e);
    }
  });

  if (enabled('read')) server.registerTool('secret_get', {
    title: 'Get one secret',
    description:
      'Show one secret by id — METADATA plus its live bindings (which sandboxes may spend it, and '
      + 'under which alias). The value is NOT part of this result and cannot be obtained through '
      + 'any tool. Use it to find the binding_id that secret_unbind takes, and to check the allowlist '
      + 'before binding a sandbox to it.',
    inputSchema: {
      secret_id: z.string().min(1).max(128).describe('Secret id (sec_…) from secret_list.'),
    },
    outputSchema: {
      ...secretRowShape,
      bindings: z.array(z.object({
        binding_id: z.string(), sandbox_id: z.string(),
        // Both spellings, always equal — see the SDK's SecretBinding.
        alias: z.string(), env_name: z.string(),
        header: z.string().nullable(),
        created_at: z.string().nullable(),
      })),
      bindings_shown: z.number().int(),
      bindings_total: z.number().int(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ secret_id }) => {
    try {
      const s = await client.secrets.get(secret_id);
      const notes: string[] = [];
      // Confinement: sandbox_list already refuses to enumerate the org, and a
      // binding list is an enumeration of OTHER sandboxes by another name. Show
      // only the confined box's bindings so a confined session cannot discover
      // (and then secret_unbind) a binding that belongs to somebody else's box.
      let bindings = s.bindings;
      if (confined) {
        const mine = bindings.filter((b) => b.sandbox_id === confined);
        if (mine.length !== bindings.length) {
          notes.push(`confined to sandbox ${confined} — bindings for other sandboxes are hidden`);
        }
        bindings = mine;
      }
      const capped = capList(bindings.map((b) => ({
        binding_id: b.id, sandbox_id: b.sandbox_id, alias: b.alias, env_name: b.env_name,
        header: b.header, created_at: b.created_at,
      })), 200);
      const head = notes.map((n) => `[${n}]`);
      if (capped.truncated) head.push(`[showing 200 of ${capped.total} bindings]`);
      const lines = capped.items.map((b) => `  ${b.binding_id}  ${b.sandbox_id}  ${b.alias}`);
      return {
        content: [text([
          ...head,
          secretLine(secretRow(s)),
          s.description ? `  ${s.description}` : '',
          capped.items.length ? 'bindings (binding_id / sandbox / alias):' : '(no live bindings)',
          ...lines,
        ].filter(Boolean).join('\n'))],
        structuredContent: {
          ...secretRow(s),
          bindings: capped.items,
          bindings_shown: capped.items.length,
          bindings_total: capped.total,
        },
      };
    } catch (e) {
      return errResult(e);
    }
  });

  // The one question an agent inside the loop actually has: can THIS box spend
  // that credential right now, and if not, is that a wait or a fix?
  //
  // A `read` tool, and safe as one: it returns descriptors only — no value, no
  // placeholder, not even a redaction marker standing in for one. That is a
  // property of the endpoint, not a filter applied here. Without it, "the API
  // call 401'd" is indistinguishable from "the credential is attached but the
  // host has not leased it yet", and the agent's next move (retry vs. tell the
  // human to fix something) is a coin flip.
  if (enabled('read')) server.registerTool('sandbox_secrets_list', {
    title: 'List the secrets attached to a sandbox',
    description:
      'Show which org secrets ONE sandbox may spend, and whether the datapath is carrying them yet. '
      + 'METADATA ONLY: no value, no placeholder, nothing that could be spent from this result — the '
      + 'credential never exists inside the sandbox either, so this is the only way to see what is '
      + 'attached. Read `state` before debugging an HTTP failure from inside the box: '
      + "'armed' = the host has it, the request WILL carry it (a 401 from the origin is then the "
      + "origin's answer, not a wiring problem); 'arming' = attached and consistent but the host has "
      + 'not leased it yet (still booting, or the ~15s lease cycle has not run) — WAIT AND RETRY, do '
      + "not reconfigure; 'unavailable' = waiting will not help (the secret was deleted, its header is "
      + "taken by another binding, or this sandbox's egress policy cannot carry a credential at all). "
      + 'Also reports the hostnames that are reachable BECAUSE of these bindings.',
    inputSchema: {
      sandbox_id: stableIdSchema.optional()
        .describe('Sandbox to inspect — from sandbox_create/sandbox_list or a run_command result. Omit to use the existing default sandbox (never creates one).'),
    },
    outputSchema: {
      sandbox_id: z.string(),
      state: z.string().describe("Worst case over the bindings: armed | arming | unavailable. No bindings = 'armed' (the host carries exactly what it should, which is nothing)."),
      epoch: z.number().int().describe('Configuration version the control plane wants the host to carry.'),
      leased_epoch: z.number().int().describe('What the host last leased. Behind `epoch` = still arming.'),
      secrets: z.array(z.object({
        alias: z.string(), secret_id: z.string(), secret_name: z.string().nullable(),
        header: z.string().nullable().describe('Request header the value is written into, once placed.'),
        hosts: z.array(z.string()).describe('EXACT hostnames this credential may be spent against.'),
        gen: z.number().int().nullable(), state: z.string(), binding_id: z.string(),
      })),
      egress_domains: z.array(z.string()).describe('Hostnames reachable because of these bindings (not stored: derived from them).'),
      policy_blocked: z.array(z.string()).nullable()
        .describe("Non-null = this sandbox's egress policy cannot carry a credential at all; each entry names a rule it is missing."),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ sandbox_id }) => {
    const notes: string[] = [];
    try {
      // Confinement gate FIRST, and 'fs-read' access: a read never spawns a
      // billable VM, and never starts a stopped one — the binding rows live in
      // the control plane, so this answers on a stopped box too.
      const { id } = await resolveSandbox(sandbox_id, 'fs-read', notes);
      const s = await new Sandbox(client, id).secrets.list();
      const rows = s.secrets.map((x) => ({
        alias: x.alias, secret_id: x.secret_id, secret_name: x.secret_name,
        header: x.header, hosts: x.hosts, gen: x.gen, state: x.state, binding_id: x.binding_id,
      }));
      const head = notes.map((n) => `[${n}]`);
      const lines = rows.map((r) =>
        `${r.alias.padEnd(20)} ${r.state.padEnd(12)} ${r.secret_name ?? '(deleted)'}  `
        + `→${r.hosts.join(',') || '-'}  hdr:${r.header ?? '-'}`);
      const tail: string[] = [`set: ${s.state} (epoch ${s.epoch}, host leased ${s.leased_epoch})`];
      if (s.policy_blocked?.length) {
        tail.push(`this sandbox's egress policy cannot carry a credential: ${s.policy_blocked.join('; ')}`);
      }
      return {
        content: [text([...head, ...(lines.length ? lines : ['(no secrets attached)']), ...tail].join('\n'))],
        structuredContent: {
          sandbox_id: id, state: s.state, epoch: s.epoch, leased_epoch: s.leased_epoch,
          secrets: rows, egress_domains: s.implied_egress.domains,
          policy_blocked: s.policy_blocked?.length ? s.policy_blocked : null,
        },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('manage')) server.registerTool('secret_bind', {
    title: 'Bind a secret to a sandbox',
    description:
      'Authorize ONE sandbox to spend ONE secret. The sandbox still holds nothing: the host proxy '
      + 'writes the value into the named headers on its outbound HTTPS requests to the allowed '
      + 'hostnames. There is no env var and no placeholder inside the guest, so nothing in the '
      + 'sandbox can read the credential — but anything running in it can SPEND the credential '
      + 'against every host on the allowlist. Check that list with secret_get first.',
    inputSchema: {
      sandbox_id: stableIdSchema.describe('Sandbox that will be allowed to spend the secret.'),
      secret: z.string().min(1).max(128).describe('Secret id (sec_…) or its name — from secret_list.'),
      // `alias` is the name the API uses; `env_name` is the spelling this tool
      // shipped with and still answers to, so a session holding the old schema
      // keeps working. One field, two spellings: give either.
      alias: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/, "letters, digits, '_' and '-'")
        .optional()
        .describe("Key this binding is addressed by (e.g. 'search-api'). NOT an env var: nothing of this name exists inside the guest. Defaults to nothing — give this or env_name."),
      env_name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/, "letters, digits, '_' and '-'")
        .optional()
        .describe('Deprecated spelling of `alias`. Same field; send one of the two.'),
    },
    outputSchema: {
      binding_id: z.string(), sandbox_id: z.string(), secret_id: z.string(),
      alias: z.string(), env_name: z.string().describe('Always equal to `alias`.'),
      header: z.string().nullable(),
    },
    // Grants a real credential to a real VM that talks to the internet.
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ sandbox_id, secret, alias, env_name }) => {
    const notes: string[] = [];
    try {
      // Confinement gate FIRST, before any SDK call: binding a credential to a
      // foreign box is exactly the escape confinement exists to stop.
      const { id } = await resolveSandbox(sandbox_id, 'net', notes);
      // Two spellings that DISAGREE are two intentions in one call; honouring
      // either attaches the credential under a key the caller will then fail to
      // find. Refused here with the same message the API uses.
      if (alias !== undefined && env_name !== undefined && alias !== env_name) {
        return errText('alias and env_name are the same field and were given different values — send one of them');
      }
      const key = alias ?? env_name;
      if (!key) return errText("give an alias — the key this binding is addressed by, e.g. alias: 'search-api'");
      const b = await client.secrets.bind({ sandbox_id: id, secret, alias: key });
      const head = notes.map((n) => `[${n}]`);
      return {
        content: [text([...head,
          `bound secret ${b.secret_id} to sandbox ${b.sandbox_id} as ${b.alias} (binding ${b.id})`,
          'the sandbox holds nothing — the proxy writes the value onto its outbound requests to the allowed hosts',
          'check it is actually live with sandbox_secrets_list (a fresh binding reads `arming` until the host leases it)',
        ].join('\n'))],
        structuredContent: {
          binding_id: b.id, sandbox_id: b.sandbox_id, secret_id: b.secret_id,
          alias: b.alias, env_name: b.env_name, header: b.header,
        },
      };
    } catch (e) {
      return toolError(e, sandbox_id);
    }
  });

  if (enabled('manage')) server.registerTool('secret_unbind', {
    title: 'Revoke a secret binding',
    description:
      'Revoke ONE binding by binding_id (from secret_get): the sandbox can no longer spend that '
      + 'secret and the host zeroizes the credential on its next lease. IMPORTANT: the result may '
      + 'carry a warning — the revoke always lands, but if the host rejects the updated egress '
      + 'policy, every request from that sandbox to the allowed hostname then FAILS CLOSED until the '
      + 'policy is re-applied (sandbox_set_egress, or a restart). Treat a warning as work still to do.',
    inputSchema: {
      binding_id: z.string().min(1).max(128).describe('Binding id (sb_…) — from secret_get.'),
    },
    outputSchema: {
      binding_id: z.string(), sandbox_id: z.string(),
      alias: z.string(), env_name: z.string().describe('Always equal to `alias`.'),
      revoked: z.boolean(),
      warning: z.string().nullable().describe('Non-null = the sandbox is now failing closed to the allowed hostname.'),
    },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, async ({ binding_id }) => {
    try {
      const b = await client.secrets.unbind(binding_id);
      const lines: string[] = [];
      // Lead with it. A warning here means a live datapath is broken; reporting
      // it after the success line is how it gets skimmed past.
      if (b.warning) lines.push(`[WARNING — the sandbox is now failing closed: ${b.warning}]`);
      lines.push(`revoked binding ${b.id || binding_id}${b.sandbox_id ? ` on sandbox ${b.sandbox_id}` : ''}`
        + ' — the credential is gone on the host\'s next lease');
      return {
        content: [text(lines.join('\n'))],
        structuredContent: {
          binding_id: b.id || binding_id, sandbox_id: b.sandbox_id,
          alias: b.alias, env_name: b.env_name,
          revoked: true, warning: b.warning ?? null,
        },
      };
    } catch (e) {
      return errResult(e);
    }
  });

  if (canRegister('manage', 'secret_delete')) server.registerTool('secret_delete', {
    title: 'Delete a secret',
    description:
      'Delete one secret: revokes EVERY binding across the org and erases the stored value (the '
      + 'ciphertext is overwritten, not merely flagged). Irreversible — the value cannot be read '
      + 'back before or after, so a delete by mistake means the credential has to be re-supplied by '
      + 'a human. Every sandbox that was spending it stops being able to. Use secret_get first to '
      + 'see who is bound.',
    inputSchema: {
      secret_id: z.string().min(1).max(128).describe('Secret id (sec_…) from secret_list.'),
    },
    outputSchema: {
      secret_id: z.string(), name: z.string(), deleted: z.boolean(), value_erased: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ secret_id }) => {
    try {
      const r = await client.secrets.delete(secret_id);
      return {
        content: [text(`deleted secret ${r.name || r.id} (${r.id}) — every binding revoked, `
          + `stored value ${r.value_erased ? 'erased' : 'NOT reported as erased'}`)],
        structuredContent: {
          secret_id: r.id, name: r.name, deleted: r.deleted, value_erased: r.value_erased,
        },
      };
    } catch (e) {
      // An already-deleted secret is idempotent success, mirroring sandbox_delete.
      if (e instanceof NotFoundError) {
        return {
          content: [text(`[already gone]\ndeleted secret ${secret_id}`)],
          structuredContent: { secret_id, name: '', deleted: true, value_erased: true },
        };
      }
      return errResult(e);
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

  // ═══ Volumes ═════════════════════════════════════════════════════════════
  // Volume tools act on the VOLUME, not a sandbox: files are readable and
  // writable with no sandbox running. Under --confine-sandbox none of them are
  // registered (they reach storage outside the confined box); the two
  // sandbox_volume_* tools stay, since they only touch the confined box's own
  // mounts. Bulk bytes are deliberately not an MCP concern: volume_read pages
  // through a file 50 KB at a time, and large data moves with `pt vol cp`.
  const canVolumeRegister = (p: Permission) => enabled(p) && !confined;
  const volumeRef = z.string().min(1).max(63).describe('Volume name or id (vol_…), from volume_list.');
  const volPath = z.string().min(1).max(4096).regex(/^\//, 'absolute path').describe('Absolute path inside the volume, e.g. /data/a.txt.');
  const refSchema = z.string().min(1).max(128).describe('Commit id (vc_…), tag, or head.');
  const commitShape = {
    commit_id: z.string(), outcome: z.string(), head_commit_id: z.string(),
    overwritten: z.array(z.object({ path: z.string(), reason: z.string() })),
    overwritten_count: z.number().int(),
  };
  const commitOut = (r: CommitResult) => ({
    commit_id: r.commit_id, outcome: r.outcome, head_commit_id: r.head_commit_id,
    overwritten: (r.overwritten ?? []).slice(0, 100), overwritten_count: r.overwritten_count ?? (r.overwritten ?? []).length,
  });
  const commitLines = (what: string, r: CommitResult): string[] => {
    const lines = [`${what} → commit ${r.commit_id} (${r.outcome})`];
    const ow = r.overwritten ?? [];
    if (ow.length) {
      lines.push(`[replaced ${r.overwritten_count ?? ow.length} path(s) someone else had changed since this copy's base — per-file last writer wins:]`);
      for (const o of ow.slice(0, 20)) lines.push(`  ${o.path} (${o.reason})`);
      if (ow.length > 20) lines.push(`  … ${ow.length - 20} more in structuredContent`);
    }
    for (const sk of (r.skipped ?? []).slice(0, 20)) lines.push(`  kept ${sk.path} (${sk.reason})`);
    return lines;
  };
  const openVol = (v: string): Promise<Volume> => client.volumes.get(v);
  const volLine = (v: Volume) =>
    `${v.name.padEnd(24)} ${v.id}  ${volumeLabel(v.type)}  ${v.fileCount ?? '?'} files  ${v.logicalBytes ?? '?'} B  mounts:${v.liveMounts ?? 0}  head:${v.headCommitId}`;

  if (canVolumeRegister('read')) server.registerTool('volume_list', {
    title: 'List volumes',
    description:
      "List the org's volumes: named, versioned filesystems that outlive any sandbox. Mount one into a "
      + 'sandbox with sandbox_create (volumes), or read and write its files directly with the volume_* tools.',
    inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
    outputSchema: {
      volumes: z.array(z.object({
        id: z.string(), name: z.string(), head_commit_id: z.string().nullable(), sync_mode: z.string(),
        file_count: z.number().nullable(), logical_bytes: z.number().nullable(), live_mounts: z.number().nullable(),
      })),
      next_cursor: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ limit }) => {
    try {
      const page = await client.volumes.list({ limit });
      const volumes = page.volumes.map((v) => ({
        id: v.id, name: v.name, head_commit_id: v.headCommitId ?? null, sync_mode: v.syncMode,
        file_count: v.fileCount ?? null, logical_bytes: v.logicalBytes ?? null, live_mounts: v.liveMounts ?? null,
      }));
      const lines = page.volumes.map(volLine);
      if (page.nextCursor) lines.push('[more volumes exist — raise limit (max 200)]');
      return { content: [text(lines.length ? lines.join('\n') : '(no volumes)')], structuredContent: { volumes, next_cursor: page.nextCursor } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('manage')) server.registerTool('volume_create', {
    title: 'Create volume',
    description: 'Create an empty named volume. Fails with volume_exists if the name is taken. Defaults to a Drive where available, otherwise a Disk. ' + VOLUME_SYNC_NOTE,
    inputSchema: {
      name: z.string().min(1).max(63).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, . _ -'),
      type: z.enum(['sharedfs', 'block']).optional().describe('sharedfs for a Drive (one live filesystem) or block for a Disk (a synced copy per mount).'),
      sync_mode: z.enum(['drive', 'git']).optional().describe('Deprecated alias for type block (Disk).'),
    },
    outputSchema: { id: z.string(), name: z.string(), type: z.string(), sync_mode: z.string() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ name, type, sync_mode }) => {
    if (sync_mode && type === 'sharedfs') return errText('sync_mode cannot be combined with type sharedfs');
    const volumeType = sync_mode ? 'block' : type;
    try {
      const v = await client.volumes.create(name, { ...(volumeType ? { type: volumeType } : {}) });
      const how = volumeLabel(v.type);
      return { content: [text(`created volume ${v.name} (${v.id}, ${how})`)], structuredContent: { id: v.id, name: v.name, type: v.type, sync_mode: v.syncMode } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('manage')) server.registerTool('volume_delete', {
    title: 'Delete volume',
    description:
      'Delete a volume and every version of it. Refused (volume_busy) while any sandbox has it mounted. '
      + 'Irreversible — prefer volume_fork or volume_restore when you only want to undo changes.',
    inputSchema: { volume: volumeRef, missing_ok: z.boolean().default(false) },
    outputSchema: { volume: z.string(), deleted: z.boolean() },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, async ({ volume, missing_ok }) => {
    try {
      await client.volumes.delete(volume);
      return { content: [text(`deleted volume ${volume}`)], structuredContent: { volume, deleted: true } };
    } catch (e) {
      // missing_ok makes a missing volume a success, but not a deletion.
      if (missing_ok && e instanceof PlatinumError && e.code === 'volume_not_found') {
        return { content: [text(`volume ${volume} does not exist; nothing was deleted`)], structuredContent: { volume, deleted: false } };
      }
      return errResult(e);
    }
  });

  if (canVolumeRegister('read')) server.registerTool('volume_ls', {
    title: 'List volume files',
    description:
      'List a directory in a volume (no sandbox needed), one page at a time. `at` reads an older commit or tag. '
      + 'When next_cursor is set, call again with cursor=next_cursor and at=commit_id to read the rest of the same version.',
    inputSchema: {
      volume: volumeRef,
      path: volPath.default('/'),
      recursive: z.boolean().default(false),
      at: refSchema.optional(),
      limit: z.number().int().min(1).max(1000).default(500).describe('Entries per page.'),
      cursor: z.string().min(1).max(4096).optional().describe('next_cursor from the previous page.'),
    },
    outputSchema: {
      entries: z.array(z.object({ path: z.string(), type: z.string(), size: z.number(), mtime: z.number() })),
      next_cursor: z.string().nullable(), commit_id: z.string(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ volume, path, recursive, at, limit, cursor }) => {
    try {
      const v = await openVol(volume);
      const page = await v.files.listPage(path, { recursive, at, limit, cursor });
      const line = (e: { type: string; size: number; path: string }) =>
        `${e.type === 'dir' ? 'd' : e.type === 'symlink' ? 'l' : e.type === 'file' ? '-' : '?'} ${String(e.type === 'dir' ? '' : e.size).padStart(12)}  ${e.path}`;
      // Stay inside the text budget. The cursor is the last path shown, so a
      // page cut short here resumes exactly where it stopped.
      const entries: typeof page.entries = [];
      const lines: string[] = [];
      let bytes = 0;
      for (const e of page.entries) {
        const l = line(e);
        if (entries.length && bytes + l.length + 1 > MAX_TEXT_BYTES) break;
        entries.push(e); lines.push(l); bytes += l.length + 1;
      }
      const nextCursor = entries.length < page.entries.length ? entries[entries.length - 1].path : page.nextCursor;
      if (nextCursor) lines.push(`[more entries: call volume_ls again with cursor="${nextCursor}" and at="${page.commitId}"]`);
      return {
        content: [text(entries.length ? lines.join('\n') : `(empty: ${volume}:${path})`)],
        structuredContent: { entries, next_cursor: nextCursor, commit_id: page.commitId },
      };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('read')) server.registerTool('volume_read', {
    title: 'Read volume file',
    description:
      `Read a file from a volume (no sandbox needed), at most ${VOLUME_READ_MAX} bytes per call from \`offset\`; `
      + 'when next_offset is set, call again with offset=next_offset to read on. UTF-8 text comes back as text; '
      + 'anything else (NUL bytes, invalid UTF-8) comes back base64-encoded with encoding: "base64". '
      + '`at` reads an older commit or tag. Move large files with `pt vol cp NAME:/path ./local`.',
    inputSchema: {
      volume: volumeRef, path: volPath, at: refSchema.optional(),
      offset: z.number().int().min(0).default(0).describe('Byte offset to start at.'),
      length: z.number().int().min(1).max(VOLUME_READ_MAX).default(VOLUME_READ_MAX).describe('Bytes to read.'),
    },
    outputSchema: {
      path: z.string(), size: z.number(), offset: z.number(), next_offset: z.number().nullable(),
      encoding: z.enum(['utf-8', 'base64']), content: z.string(), commit_id: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ volume, path, at, offset, length }) => {
    try {
      const v = await openVol(volume);
      const st = await v.files.stat(path, { at });
      if (st.type !== 'file') return errText(`${volume}:${path} is a ${st.type}, not a file — use volume_ls for directories.`);
      // Every window reads the commit the stat saw, so size and bytes agree.
      const pin = st.commit_id ?? at;
      const start = Math.min(offset, st.size);
      // 6 extra bytes: up to 3 of a character the offset lands inside (skipped),
      // and up to 3 more to finish the window's last character.
      const want = Math.min(length + 6, st.size - start);
      const buf = want > 0 ? await v.files.readBytes(path, { at: pin, range: { offset: start, length: want } }) : new Uint8Array(0);
      // Text when the window is NUL-free UTF-8 (a character split by the window
      // edge is left for the neighbouring window, and one wider than `length`
      // is taken whole); base64 otherwise. Only the window itself is judged,
      // never the lookahead past it.
      const w = utf8Window(buf, 0, length);
      let content = '';
      let binary = start === 0 && w.startAdjusted;
      if (!binary) {
        const win = buf.subarray(w.start, w.end);
        binary = win.includes(0);
        if (!binary) {
          try { content = new TextDecoder('utf-8', { fatal: true }).decode(win); } catch { binary = true; }
        }
      }
      let body: Uint8Array; let from: number; let end: number;
      if (binary) {
        body = buf.subarray(0, Math.min(length, buf.length));
        from = start;
        end = start + body.length;
        content = Buffer.from(body).toString('base64');
      } else {
        body = buf.subarray(w.start, w.end);
        from = start + w.start;
        end = start + w.end;
      }
      const next = end < st.size ? end : null;
      const lines = [content];
      if (binary) lines.unshift(`[binary: ${body.length} bytes from offset ${from}, base64-encoded]`);
      else if (from !== offset && from < st.size) lines.unshift(`[offset ${offset} was mid-character; text starts at byte ${from}]`);
      if (next !== null) lines.push(`\n[${st.size - end} more bytes: call volume_read with offset=${next}]`);
      return {
        content: [text(lines.join('\n'))],
        structuredContent: {
          path, size: st.size, offset: from, next_offset: next, encoding: binary ? 'base64' : 'utf-8', content, commit_id: st.commit_id ?? null,
        },
      };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('write')) server.registerTool('volume_write', {
    title: 'Write volume file',
    description:
      'Write a text file into a volume as one commit (no sandbox needed). Missing parent directories are '
      + "created. Mounted sandboxes take it in on their own in a drive-mode volume, and after their next pull in a "
      + 'git-mode one. overwrite=false refuses an existing path; overwrite=true replaces a file, and never a directory '
      + "(write to a path inside it instead).",
    inputSchema: {
      volume: volumeRef, path: volPath,
      content: z.string().max(VOLUME_WRITE_MAX).describe('UTF-8 text, at most 1 MiB once encoded.'),
      overwrite: z.boolean().default(true),
    },
    outputSchema: { path: z.string(), size: z.number(), ...commitShape },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ volume, path, content, overwrite }) => {
    if (path.endsWith('/')) return errText(`${path} ends in "/": volume_write needs a file path (e.g. ${path}notes.txt).`);
    const size = new TextEncoder().encode(content).byteLength;
    if (size > VOLUME_WRITE_MAX) {
      return errText(`content is ${size} bytes as UTF-8; volume_write takes at most ${VOLUME_WRITE_MAX}. `
        + `Split it, or copy the file in with \`pt vol cp ./file ${volume}:${path}\`.`);
    }
    try {
      const v = await openVol(volume);
      // A directory at the path would be replaced by the file: refuse that outright.
      if (overwrite) {
        const st = await v.files.stat(path).catch(() => null);
        if (st?.type === 'dir') return errText(`${volume}:${path} is a directory; write to a path inside it (e.g. ${path}/notes.txt).`);
      }
      const r = await v.files.write(path, content, { overwrite });
      return { content: [text(commitLines(`wrote ${volume}:${path} (${r.size} bytes)`, r).join('\n'))], structuredContent: { path, size: r.size, ...commitOut(r) } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('write')) server.registerTool('volume_remove', {
    title: 'Remove volume path',
    description:
      'Delete a file (or, with recursive, a directory tree) from a volume as one commit. Older commits keep '
      + 'it: volume_history + volume_restore bring it back.',
    inputSchema: { volume: volumeRef, path: volPath, recursive: z.boolean().default(false) },
    outputSchema: { path: z.string(), ...commitShape },
    annotations: { destructiveHint: true },
  }, async ({ volume, path, recursive }) => {
    if (/^\/+$/.test(path)) return errText('refusing to remove the volume root — use volume_delete for the whole volume.');
    try {
      const r = await (await openVol(volume)).files.remove(path, { recursive });
      return { content: [text(commitLines(`removed ${volume}:${path}`, r).join('\n'))], structuredContent: { path, ...commitOut(r) } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('write')) server.registerTool('volume_move', {
    title: 'Move volume path',
    description: 'Move or rename a file or directory inside one volume, as one commit.',
    inputSchema: { volume: volumeRef, src: volPath, dst: volPath, overwrite: z.boolean().default(false) },
    outputSchema: { src: z.string(), dst: z.string(), ...commitShape },
    annotations: { destructiveHint: true },
  }, async ({ volume, src, dst, overwrite }) => {
    try {
      const r = await (await openVol(volume)).files.move(src, dst, { overwrite });
      return { content: [text(commitLines(`moved ${volume}:${src} → ${dst}`, r).join('\n'))], structuredContent: { src, dst, ...commitOut(r) } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('read')) server.registerTool('volume_history', {
    title: 'Volume history',
    description: 'List commits on a volume, newest first. Each is a version you can read (at=…), restore or fork.',
    inputSchema: {
      volume: volumeRef,
      limit: z.number().int().min(1).max(100).default(20),
      before: z.string().max(256).optional().describe('next_cursor from a previous page.'),
    },
    outputSchema: {
      commits: z.array(z.object({
        id: z.string(), kind: z.string(), created_at: z.string(), author: z.string(),
        file_count: z.number().nullable(), overwritten_count: z.number().nullable(), tags: z.array(z.string()),
      })),
      next_cursor: z.string().nullable(),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ volume, limit, before }) => {
    try {
      const page = await (await openVol(volume)).history({ limit, before });
      const commits = page.commits.map((c) => ({
        id: c.id, kind: c.kind, created_at: c.created_at, author: `${c.author?.kind ?? '?'}:${c.author?.id ?? '?'}`,
        file_count: c.file_count ?? null, overwritten_count: c.overwritten_count ?? null, tags: c.tags ?? [],
      }));
      const lines = commits.map((c) => `${c.id}  ${c.created_at}  ${c.kind.padEnd(8)} ${c.author}${c.tags.length ? `  [${c.tags.join(',')}]` : ''}`);
      if (page.nextCursor) lines.push(`[older commits: before="${page.nextCursor}"]`);
      return { content: [text(lines.length ? lines.join('\n') : '(no commits)')], structuredContent: { commits, next_cursor: page.nextCursor } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('manage')) server.registerTool('volume_restore', {
    title: 'Restore volume version',
    description:
      "Make an earlier commit or tag the volume's head again. This is a NEW commit — the replaced head stays "
      + 'in history, so a restore can itself be undone. Mounted sandboxes take it in on their own in a drive-mode '
      + 'volume, and after sandbox_volume_pull in a git-mode one.',
    inputSchema: { volume: volumeRef, ref: refSchema },
    outputSchema: { volume: z.string(), head_commit_id: z.string(), restored: z.string() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ volume, ref }) => {
    try {
      const c = await (await openVol(volume)).restore(ref);
      return { content: [text(`${volume} head → ${c.id} (restored ${ref})`)], structuredContent: { volume, head_commit_id: c.id, restored: ref } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('manage')) server.registerTool('volume_fork', {
    title: 'Fork volume',
    description: 'Create a new volume starting at a commit or tag (default head) of another. No bytes are copied.',
    inputSchema: {
      volume: volumeRef,
      name: z.string().min(1).max(63).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, . _ -'),
      at: refSchema.optional(),
    },
    outputSchema: { id: z.string(), name: z.string(), forked_from: z.string() },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ volume, name, at }) => {
    try {
      const f = await (await openVol(volume)).fork(name, { at });
      return { content: [text(`forked ${volume}${at ? `@${at}` : ''} → ${f.name} (${f.id})`)], structuredContent: { id: f.id, name: f.name, forked_from: volume } };
    } catch (e) { return errResult(e); }
  });

  if (canVolumeRegister('manage')) server.registerTool('volume_convert', {
    title: 'Convert a volume',
    description:
      `Convert a volume, live and in place (to: ${VOLUME_CONVERT_TARGETS.join(' or ')}): the same id, name, size `
      + 'and mount paths; running sandboxes are switched without a restart (writes under the mount path are '
      + 'refused for a moment, never lost). It runs in the background: call again with status=true to read it. '
      + 'dry_run=true only checks. Refused with a code: not_drive_mode (detach all mounts and wait for the platform to update the legacy sync mode), '
      + 'own_retention (clear retention first), temporary_volume, root_disk, already_shared, already_block, '
      + 'exclusive_mount, guest_cannot_share, host_cannot_share, too_large, block_head_gone, convert_in_progress, '
      + 'sharedfs_unavailable. result "busy": a sandbox held the mount; run it again once that sandbox is stopped.',
    inputSchema: {
      volume: volumeRef,
      to: z.enum(VOLUME_CONVERT_TARGETS).optional().describe('shared for a Drive or block for a Disk. Needed unless status=true.'),
      dry_run: z.boolean().default(false).describe('Check only; start nothing.'),
      status: z.boolean().default(false).describe('Read the latest conversion instead of starting one.'),
    },
    outputSchema: {
      volume: z.string(), state: z.string(), result: z.string().nullable(), detail: z.string().nullable(),
      eligible: z.boolean().optional(), type: z.string().optional(),
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  }, async ({ volume, to, dry_run, status }) => {
    try {
      if (!status && !to) return errResult(new Error(`to is needed to start a conversion: ${VOLUME_CONVERT_TARGETS.join(' or ')}`));
      const v = await openVol(volume);
      if (status) {
        const r = await v.conversion();
        const line = r.state === 'done' ? `${r.result}${r.detail && r.result !== 'converted' ? `: ${r.detail}` : ''}` : r.state;
        return { content: [text(`${volume}: ${line} (${volumeLabel(r.type)})`)], structuredContent: { volume, state: r.state, result: r.result ?? null, detail: r.detail ?? null, ...(r.type ? { type: r.type } : {}) } };
      }
      if (dry_run) {
        await v.convert(to!, { dryRun: true });
        return { content: [text(`${volume} can be converted to ${volumeLabel(to)} (nothing started)`)], structuredContent: { volume, state: 'none', result: null, detail: null, eligible: true } };
      }
      const r = await v.convert(to!);
      return { content: [text(`converting ${volume} to ${volumeLabel(to)} (${r.id}); read it with status=true`)], structuredContent: { volume, state: r.state, result: r.result ?? null, detail: r.detail ?? null } };
    } catch (e) { return errResult(e); }
  });

  const mountPathSchema = z.string().min(2).max(255).regex(/^\//, 'absolute mount path').describe('Where the volume is mounted in the sandbox, e.g. /data.');
  // Address the mount by its vm_ id: a path is a percent-encoded URL segment,
  // which the API refuses from a scoped (confined) key.
  const mountHandle = async (sandboxId: string, mountPath: string) => {
    const sbx = new Sandbox(client, sandboxId);
    const want = mountPath.replace(/\/+$/, '') || '/';
    const all = await sbx.volumes.list();
    const m = all.find((x) => x.mount_path === want);
    if (!m) throw new MountMissing(sandboxId, want, all.map((x) => x.mount_path));
    return sbx.volumes.get(m.id);
  };

  if (enabled('write')) server.registerTool('sandbox_volume_commit', {
    title: 'Commit a sandbox volume mount',
    description:
      "Commit a mounted volume's changes now and wait until they are durable. Mounts also commit on their "
      + 'own every few seconds and when the sandbox stops; call this when another sandbox must see the '
      + 'writes right away. If someone else committed meanwhile, changes merge per file: in a git-mode volume the '
      + 'last writer wins and the result lists what was replaced; a drive-mode volume keeps both versions of a file '
      + 'two writers changed.',
    inputSchema: {
      sandbox_id: stableIdSchema.optional().describe('Sandbox id. Omit to use the default sandbox.'),
      mount_path: mountPathSchema,
    },
    outputSchema: { sandbox_id: z.string(), mount_path: z.string(), ...commitShape },
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ sandbox_id, mount_path }) => {
    const notes: string[] = [];
    let id: string | undefined;
    try {
      ({ id } = await resolveSandbox(sandbox_id, 'fs-write', notes));
      const r = await (await mountHandle(id, mount_path)).commit();
      return {
        content: [text([...notes.map((n) => `[${n}]`), ...commitLines(`committed ${mount_path}`, r)].join('\n'))],
        structuredContent: { sandbox_id: id, mount_path, ...commitOut(r) },
      };
    } catch (e) { return e instanceof MountMissing ? errText(e.message) : toolError(e, id); }
  });

  if (enabled('write')) server.registerTool('sandbox_volume_pull', {
    title: 'Pull latest into a sandbox volume mount',
    description:
      "Commit the mount's pending changes, then switch it to the volume's latest head so the sandbox sees "
      + 'what others committed (a drive-mode mount also does this on its own every few seconds). Fails with volume_busy (listing the processes) while any process holds a '
      + 'file open or has its working directory on the mount — stop them or cd out, then retry.',
    inputSchema: {
      sandbox_id: stableIdSchema.optional().describe('Sandbox id. Omit to use the default sandbox.'),
      mount_path: mountPathSchema,
    },
    outputSchema: { sandbox_id: z.string(), mount_path: z.string(), mounted_commit_id: z.string(), generation: z.number() },
    annotations: { destructiveHint: false },
  }, async ({ sandbox_id, mount_path }) => {
    const notes: string[] = [];
    let id: string | undefined;
    try {
      ({ id } = await resolveSandbox(sandbox_id, 'fs-write', notes));
      const r = await (await mountHandle(id, mount_path)).pull();
      const lines = notes.map((n) => `[${n}]`);
      if (r.commit) lines.push(...commitLines(`committed pending changes on ${mount_path}`, r.commit));
      lines.push(`${mount_path} now at ${r.mounted_commit_id} (head ${r.head_commit_id}, generation ${r.generation})`);
      return {
        content: [text(lines.join('\n'))],
        structuredContent: { sandbox_id: id, mount_path, mounted_commit_id: r.mounted_commit_id, generation: r.generation },
      };
    } catch (e) { return e instanceof MountMissing ? errText(e.message) : toolError(e, id); }
  });

  // ═══ Browsers ════════════════════════════════════════════════════════════
  // See browserTools.ts. A browser is not the confined sandbox, so none of these
  // register under --confine-sandbox (the same rule as the volume tools).
  if (!confined) {
    registerBrowserTools(server, client, { can: enabled, pool: opts.browserPool ?? defaultBrowserPool });
  }

  // ═══ Runners ═════════════════════════════════════════════════════════════
  // See runnerTools.ts. A runner VM is outside the confined sandbox too.
  if (!confined) registerRunnerTools(server, client, { can: enabled });

  // ═══ Apps ════════════════════════════════════════════════════════════════
  // See appTools.ts. An app is outside the confined sandbox too.
  if (!confined) {
    registerAppTools(server, client, { can: enabled });
    registerAppDomainTools(server, client, { can: enabled });
  }

  return server;
}
