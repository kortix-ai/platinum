/**
 * Platinum sandbox provider for Mastra workspaces.
 *
 * How Mastra's sandbox contract maps onto Platinum's API:
 *
 * - `start()` creates a sandbox named `mastra-<id>` (or reattaches to
 *   `sandboxId`, or to the active sandbox that already carries the name), and
 *   starts it again when it was stopped. `outcome` says which.
 * - `executeCommand()` with a timeout up to `timeouts.execSyncMaxMs` (80 s) and
 *   no `onStdout`/`onStderr`/`abortSignal` is one `POST /exec`. Platinum's exec
 *   holds one HTTP request, cannot outlive ~85 s, and can neither stream nor be
 *   cancelled, so anything else runs as a managed process followed through its
 *   output stream (streaming `onStdout`/`onStderr`; an abort kills it).
 * - `processes` are managed processes (`POST /processes`).
 * - `filesystem` is the files API (`/files`).
 * - `stop()` stops the sandbox: Platinum keeps its memory, processes and disk,
 *   bills only the disk, and the next `start()` resumes it. With
 *   `pauseOnStop: false` it deletes the sandbox instead.
 * - `destroy()` deletes the sandbox.
 * - `snapshot()` takes a Platinum disk snapshot of the running sandbox.
 * - `networking.getPortUrl()` publishes a port with `POST /expose`.
 *
 * Commands run as root, in bash when the template has it.
 */
import {
  MastraSandbox, SandboxAbortError, SandboxError, SandboxNotReadyError, validateSandboxFileMode,
} from '@mastra/core/workspace';
import type {
  CommandResult, ExecuteCommandOptions, InstructionsOption, MastraSandboxOptions, ProviderStatus,
  SandboxCloneOptions, SandboxFileInput, SandboxInfo, SandboxNetworking, SandboxStartOptions, SandboxStartResult,
  WriteFilesOptions,
} from '@mastra/core/workspace';
import type { RequestContext } from '@mastra/core/request-context';
import { Platinum } from '@platinum-dev/sdk';
import type {
  NetworkConfig, Sandbox as PlatinumApiSandbox, SandboxImageSpec, SandboxSpec, SandboxState, SecretAttach, VolumeMountInput,
} from '@platinum-dev/sdk';
import { apiError, isClientTimeout, isGoneState } from './api.js';
import { PlatinumSandboxFilesystem } from './filesystem.js';
import { PlatinumProcessManager } from './process-manager.js';
import { cleanEnv, joinCommand, runArgv } from './shell.js';

export const DEFAULT_WORKING_DIRECTORY = '/workspace';
const DEFAULT_TEMPLATE = 'pt-base';
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
/** Mastra's default output retention per stream. */
const DEFAULT_MAX_RETAINED_BYTES = 1_048_576;
/** Platinum's exec cannot run past ~85 s (the edge's request budget). */
const MAX_EXEC_SYNC_MS = 85_000;
const LOG_PREFIX = '[@platinum-dev/mastra]';

/** Timeouts, in milliseconds, for the operations the provider runs on Platinum. */
export interface PlatinumSandboxTimeouts {
  /** The longest command timeout served by one `POST /exec`; longer ones run as managed processes. Default 80 000, max 85 000. */
  execSyncMaxMs?: number;
  /** Waiting for a created or started sandbox to reach `running`, and for a stop to settle. Default 120 000. */
  startMs?: number;
  /** One file read or write request. Default 600 000. */
  fileTransferMs?: number;
  /** A snapshot, including the wait for an asynchronous one to land. Default 300 000. */
  snapshotMs?: number;
}

export interface PlatinumSandboxOptions extends Omit<MastraSandboxOptions, 'processes' | 'env'> {
  /** Logical id of this sandbox instance. With an explicit id, `start()` reattaches to the active sandbox named `mastra-<id>` before creating one. */
  id?: string;
  /** Platinum sandbox id (`sbx_…`) to reattach to. Read the resolved id from `sandboxId` after start. */
  sandboxId?: string;
  /** When `sandboxId` points at a sandbox that is gone: `'best-effort'` (default) creates a new one, `'required'` throws. */
  reattach?: 'best-effort' | 'required';
  /** API key. Falls back to `PT_TOKEN`. */
  apiKey?: string;
  /** API URL. Falls back to `PLATINUM_API_URL` / `PT_API_URL`, then `https://api.platinum.dev`. */
  apiUrl?: string;
  /** An existing Platinum client (`new Platinum({...})`), used instead of `apiKey`/`apiUrl`. */
  client?: Platinum;
  /** Template to boot (name or `tpl_…`). Default `pt-base`: Debian 13 with Python 3.12. */
  template?: string;
  /**
   * An image to boot instead of a template, e.g. `{ base_image: 'node:22-bookworm-slim' }`.
   * Platinum builds it on first use and caches it by content, so identical specs share one
   * build. Mutually exclusive with `template`.
   */
  image?: SandboxImageSpec;
  /** vCPUs. Default: the template's. */
  cpu?: number;
  /** Memory in MiB. Default: the template's. */
  ramMb?: number;
  /** Root disk in GiB. Default: the template's. */
  diskGb?: number;
  /** Region to place the sandbox in, e.g. `eu-west`. */
  region?: string;
  /** Sandbox name, unique among the organization's active sandboxes. Default `mastra-<id>`. */
  name?: string;
  /**
   * Environment variables set on the sandbox itself at create: every command,
   * process and terminal sees them, and they survive stop/start. For values
   * that change at runtime use `setEnv()`, which overlays them per command.
   */
  env?: Record<string, string | undefined>;
  /** Org secrets (names or ids, at most 16) the egress proxy injects into requests to their allowed hosts. The value never enters the sandbox. */
  secrets?: SecretAttach[];
  /** Idle minutes before Platinum stops the sandbox (0 = never). The next command starts it again. */
  autoStopMinutes?: number;
  /** Outbound internet access. Default true. */
  allowInternetAccess?: boolean;
  /** Fine-grained egress policy, as accepted by `sandboxes.create({ network })`. */
  network?: NetworkConfig;
  /** Platinum volumes to mount at create, keyed by guest path. */
  volumes?: Record<string, VolumeMountInput>;
  /** Metadata stored on the sandbox. */
  metadata?: Record<string, unknown>;
  /**
   * What `stop()` does (also what `Mastra.shutdown()` triggers). `true`
   * (default): stop the sandbox, keeping memory, running processes and disk;
   * only the disk is billed and `start()` resumes it. `false`: delete it, so
   * the next `start()` creates a fresh one.
   */
  pauseOnStop?: boolean;
  /** Default timeout for `executeCommand`, in ms. Default 300 000 (5 minutes). */
  timeout?: number;
  timeouts?: PlatinumSandboxTimeouts;
  /** `networking.getPortUrl()` publishes ports without a token. Default false (a signed, tokened URL). */
  publicPorts?: boolean;
  /** Replaces (string) or extends (function) the default `getInstructions()` text. */
  instructions?: InstructionsOption;
}

interface ExecOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

interface ExecWire {
  result?: { ok?: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string; timed_out?: boolean };
  error?: string;
}

function generateId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Keep the newest `max` UTF-8 bytes of `s` (Mastra's retention rule). */
function retainTail(s: string, max: number): { text: string; dropped: number } {
  if (max === Infinity) return { text: s, dropped: 0 };
  const buf = Buffer.from(s, 'utf8');
  if (buf.byteLength <= max) return { text: s, dropped: 0 };
  let start = buf.byteLength - max;
  while (start < buf.byteLength && ((buf[start] as number) & 0xc0) === 0x80) start++;
  return { text: buf.subarray(start).toString('utf8'), dropped: start };
}

/**
 * A Platinum sandbox (hardware-isolated microVM) as a Mastra workspace sandbox.
 *
 * @example
 * ```ts
 * import { Agent } from '@mastra/core/agent';
 * import { Workspace } from '@mastra/core/workspace';
 * import { PlatinumSandbox } from '@platinum-dev/mastra';
 *
 * const sandbox = new PlatinumSandbox({ cpu: 2, ramMb: 2048 });
 * const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
 * const agent = new Agent({ id: 'dev', name: 'dev', model: 'openai/gpt-5', workspace });
 * ```
 */
export class PlatinumSandbox extends MastraSandbox<PlatinumApiSandbox> {
  readonly id: string;
  readonly name = 'PlatinumSandbox';
  readonly provider = 'platinum';
  status: ProviderStatus = 'pending';
  declare readonly processes: PlatinumProcessManager;

  /** Resolved timeouts. */
  readonly timeouts: Required<PlatinumSandboxTimeouts>;

  /** Public URLs for sandbox ports (`POST /expose`). Private (tokened) unless `publicPorts`. */
  readonly networking: SandboxNetworking = {
    getPortUrl: async (port: number): Promise<string | null> => {
      try {
        const sbx = this._sandbox ?? (this._preferredSandboxId ? await this.client.sandboxes.connect(this._preferredSandboxId) : undefined);
        if (!sbx) return null;
        const r = await sbx.expose(port, this.options.publicPorts ? { public: true } : undefined);
        return r.url || null;
      } catch {
        return null;
      }
    },
  };

  private readonly options: PlatinumSandboxOptions;
  private _client: Platinum | undefined;
  private _sandbox: PlatinumApiSandbox | undefined;
  private _record: SandboxState | undefined;
  private _createdAt: Date | undefined;
  private _filesystem: PlatinumSandboxFilesystem | undefined;
  private _recovery: Promise<void> | undefined;
  private _workdirReadyFor: string | undefined;
  private readonly _preferredSandboxId: string | undefined;
  private readonly _execSyncMaxMs: number;
  /** `restore` of the last start that resumed the sandbox: `memory` or `disk_only`. */
  lastRestore: string | undefined;
  /** Whether the last stop saved memory (`false`: the next start cold-boots it). */
  lastStopMemorySaved: boolean | null | undefined;
  /** Id of the last snapshot `snapshot()` took. */
  lastSnapshotId: string | undefined;

  constructor(options: PlatinumSandboxOptions = {}) {
    const { env: _env, ...rest } = options;
    if (options.template !== undefined && options.image !== undefined) {
      throw new SandboxError('PlatinumSandbox: pass either `template` or `image`, not both', 'INVALID_ARGUMENT');
    }
    super({
      ...rest,
      name: 'PlatinumSandbox',
      workingDirectory: options.workingDirectory ?? DEFAULT_WORKING_DIRECTORY,
      processes: new PlatinumProcessManager(),
    });
    this.options = { ...options };
    this.id = options.id ?? generateId();
    this._client = options.client;
    this._preferredSandboxId = options.sandboxId;
    this.defaultCommandTimeout = options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const t = options.timeouts ?? {};
    this._execSyncMaxMs = Math.min(Math.max(t.execSyncMaxMs ?? 80_000, 100), MAX_EXEC_SYNC_MS);
    this.timeouts = {
      execSyncMaxMs: this._execSyncMaxMs,
      startMs: t.startMs ?? 120_000,
      fileTransferMs: t.fileTransferMs ?? 600_000,
      snapshotMs: t.snapshotMs ?? 300_000,
    };
  }

  /** The Platinum client (created on first use from `apiKey`/`apiUrl` or the environment). */
  get client(): Platinum {
    this._client ??= new Platinum({
      ...(this.options.apiKey ? { token: this.options.apiKey } : {}),
      ...(this.options.apiUrl ? { apiUrl: this.options.apiUrl } : {}),
    });
    return this._client;
  }

  /**
   * The Platinum sandbox handle, for operations Mastra has no verb for
   * (snapshots and restore, fork, metrics, network policy, volumes).
   *
   * @throws {SandboxNotReadyError} before the sandbox has started
   */
  get platinum(): PlatinumApiSandbox {
    if (!this._sandbox) throw new SandboxNotReadyError(this.id);
    return this._sandbox;
  }

  /** The Platinum sandbox id (`sbx_…`), once started. Persist it to reattach with `sandboxId`. */
  get sandboxId(): string | undefined {
    return this._sandbox?.id;
  }

  /** The disk through Platinum's files API. Pass it as the workspace `filesystem` to back the file tools. */
  get filesystem(): PlatinumSandboxFilesystem {
    this._filesystem ??= new PlatinumSandboxFilesystem(this);
    return this._filesystem;
  }

  /** A sibling sandbox with this one's configuration. No I/O: it provisions on its own `start()`. */
  clone(options: SandboxCloneOptions = {}): PlatinumSandbox {
    const { id: _id, sandboxId: _sandboxId, name: _name, ...base } = this.options;
    return new PlatinumSandbox({
      ...base,
      ...(options.id !== undefined ? { id: options.id } : {}),
      ...(options.sandboxId !== undefined ? { sandboxId: options.sandboxId } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.workingDirectory !== undefined ? { workingDirectory: options.workingDirectory } : {}),
      ...(options.idleTimeoutMinutes !== undefined ? { autoStopMinutes: options.idleTimeoutMinutes } : {}),
    });
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /**
   * Get-or-create: resume the sandbox this instance holds, reattach to
   * `sandboxId`, or create one named `mastra-<id>` (adopting the active
   * sandbox that already has the name).
   */
  async start(options?: SandboxStartOptions): Promise<SandboxStartResult> {
    const signal = options?.abortSignal;
    if (this._sandbox) {
      if (await this.bringUp(this._sandbox, signal)) return { outcome: 'connected' };
      this.logger.debug(`${LOG_PREFIX} sandbox ${this._sandbox.id} is gone; creating a new one for ${this.id}`);
      this._sandbox = undefined;
    }
    if (this._preferredSandboxId) {
      const sbx = await this.lookup(this._preferredSandboxId);
      if (sbx && await this.bringUp(sbx, signal)) {
        await this.adopt(sbx, true);
        return { outcome: 'connected' };
      }
      if (this.options.reattach === 'required') {
        throw new SandboxError(
          `Platinum sandbox ${this._preferredSandboxId} could not be reattached (gone); refusing to create a replacement because reattach is 'required'.`,
          'SANDBOX_REATTACH_FAILED', { provider: this.provider, sandboxId: this._preferredSandboxId, logicalId: this.id },
        );
      }
    }
    const name = this.sandboxName;
    try {
      const sbx = await this.createBackend(name, signal);
      await this.adopt(sbx, false);
      return { outcome: 'created' };
    } catch (e) {
      if (apiError(e)?.code !== 'name_taken') throw e;
      const existing = await this.findByName(name);
      if (!existing || !(await this.bringUp(existing, signal))) throw e;
      await this.adopt(existing, true);
      return { outcome: 'connected' };
    }
  }

  /** Stop the sandbox, keeping memory, processes and disk (or delete it under `pauseOnStop: false`). */
  async stop(): Promise<void> {
    const sbx = this._sandbox;
    this.processes.detachAll('output stream closed: the sandbox was stopped');
    if (!sbx) return;
    if (this.options.pauseOnStop === false) {
      await this.deleteQuietly(sbx);
      this._sandbox = undefined;
      return;
    }
    try {
      const r = await sbx.stop({ waitForStopped: true, waitTimeoutMs: this.timeouts.startMs });
      this.lastStopMemorySaved = r.memory_saved;
    } catch (e) {
      if (apiError(e)?.status !== 404) throw e;
      this._sandbox = undefined;
    }
  }

  /** Delete the sandbox. */
  async destroy(): Promise<void> {
    this.processes.detachAll('output stream closed: the sandbox was destroyed');
    const sbx = this._sandbox;
    if (sbx) {
      await this.deleteQuietly(sbx);
    } else if (this._preferredSandboxId) {
      await this.client.sandboxes.delete(this._preferredSandboxId).catch((e: unknown) => {
        if (apiError(e)?.status !== 404) throw e;
      });
    }
    this._sandbox = undefined;
    this._record = undefined;
  }

  /**
   * Take a Platinum disk snapshot of the running sandbox. Restore it with
   * `restoreSnapshot()`, or boot a new sandbox from it with
   * `sandbox.platinum.clone({ snapshotId })`. A snapshot holds the disk only.
   */
  async snapshot(): Promise<void> {
    const deadline = Date.now() + this.timeouts.snapshotMs;
    const r = await this.withRunning((sbx) => sbx.client.request<{ id: string; state?: string }>(
      'POST', `/v1/sandboxes/${sbx.id}/snapshot`, {}, { timeoutMs: this.timeouts.snapshotMs },
    ));
    if (r.state === 'in_progress') {
      // Still copying on the host: the row appears under this id once it lands.
      const sbx = this.platinum;
      for (;;) {
        const rows = await sbx.listSnapshots();
        if (rows.some((row) => row.id === r.id)) break;
        if (Date.now() >= deadline) throw new SandboxError(`snapshot ${r.id} did not complete within ${this.timeouts.snapshotMs}ms`, 'SNAPSHOT_TIMEOUT', { snapshotId: r.id });
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
    this.lastSnapshotId = r.id;
  }

  /** Roll the sandbox's disk back to a snapshot (the last one `snapshot()` took by default). Running processes do not survive. */
  async restoreSnapshot(snapshotId: string | undefined = this.lastSnapshotId): Promise<void> {
    if (!snapshotId) throw new SandboxError('no snapshot to restore: call snapshot() first or pass an id', 'INVALID_ARGUMENT');
    const sbx = this.platinum;
    this.processes.detachAll('output stream closed: the sandbox was restored from a snapshot');
    await sbx.restore({ snapshotId });
    await sbx.waitRunning({ timeoutMs: this.timeouts.startMs });
    this._record = await sbx.refresh();
  }

  async getInfo(): Promise<SandboxInfo> {
    const rec = this._record;
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this._createdAt ?? new Date(),
      ...(rec?.lastActivityAt ? { lastUsedAt: new Date(rec.lastActivityAt) } : {}),
      ...(rec ? { resources: { cpuCores: rec.cpu, memoryMB: rec.ramMb, diskMB: rec.diskGb * 1024 } } : {}),
      metadata: {
        ...this.options.metadata,
        ...(this._sandbox ? { sandboxId: this._sandbox.id, sandboxName: this.sandboxName } : {}),
        ...(rec ? { state: rec.state, region: rec.region, template: rec.templateName ?? rec.templateId } : {}),
        ...(this.lastSnapshotId ? { lastSnapshotId: this.lastSnapshotId } : {}),
        workingDirectory: this.workingDirectory,
      },
    };
  }

  getInstructions(opts?: { requestContext?: RequestContext }): string {
    const override = this.options.instructions;
    if (override === undefined) return this.defaultInstructions();
    if (typeof override === 'string') return override;
    return override({ defaultInstructions: this.defaultInstructions(), requestContext: opts?.requestContext });
  }

  private defaultInstructions(): string {
    const cwd = this.workingDirectory ?? '/';
    const template = this.options.template ?? DEFAULT_TEMPLATE;
    const parts = [`Platinum sandbox: an isolated microVM. Commands run as root in bash, starting in ${cwd}; relative paths resolve there.`];
    if (this.options.image) {
      parts.push(`It boots from the "${this.options.image.base_image}" image.`);
    } else if (template === DEFAULT_TEMPLATE) {
      parts.push(
        'The OS is Debian 13 (trixie) with Python 3.12 (python3, pip), bash and apt-get.',
        'git, Node.js and curl are not installed: install what you need first, e.g. `apt-get update && apt-get install -y git curl nodejs npm`.',
      );
    } else {
      parts.push(`It boots from the "${template}" template.`);
    }
    if (this.options.allowInternetAccess === false) parts.push('Outbound internet access is disabled.');
    return parts.join(' ');
  }

  // ── commands ─────────────────────────────────────────────────────────────

  /**
   * Run a shell command and wait for it. A command with a timeout up to
   * `timeouts.execSyncMaxMs` and nothing watching it (no `onStdout`/`onStderr`,
   * no `abortSignal`) is one `POST /exec`, whose output arrives when it ends.
   * Anything else runs as a managed process: output streams to the callbacks as
   * it is produced, and an abort kills the process in the guest.
   *
   * An abort resolves with a failed result (as Mastra's built-in implementation
   * does) carrying the output produced so far; a signal that is already aborted
   * runs nothing.
   */
  async executeCommand(command: string, args?: string[], options: ExecuteCommandOptions = {}): Promise<CommandResult> {
    const full = joinCommand(command, args);
    const timeout = options.timeout ?? this.defaultCommandTimeout;
    if (options.abortSignal?.aborted) {
      return {
        success: false,
        exitCode: -1,
        stdout: '',
        stderr: 'Command aborted before it started',
        executionTimeMs: 0,
        command: full,
        ...(args?.length ? { args: [...args] } : {}),
      };
    }
    const watched = !!(options.onStdout || options.onStderr || options.abortSignal);
    if (watched || timeout === undefined || timeout <= 0 || timeout > this._execSyncMaxMs) {
      return this.executeManaged(full, args, { ...options, timeout: timeout && timeout > 0 ? timeout : undefined });
    }
    const started = Date.now();
    const env = cleanEnv({ ...this.getEnv(), ...options.env });
    const cwd = options.cwd ?? this.workingDirectory;
    const out = await this.exec(runArgv(full, { cwd, env, nullStdin: true }), timeout);
    if (out.timedOut) out.stderr += `\nCommand timed out after ${timeout}ms`;
    const max = options.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES;
    const stdout = retainTail(out.stdout, max);
    const stderr = retainTail(out.stderr, max);
    const exitCode = out.timedOut ? 124 : out.exitCode;
    return {
      success: exitCode === 0,
      exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      executionTimeMs: Date.now() - started,
      ...(out.timedOut ? { timedOut: true, killed: true } : {}),
      stdoutTruncated: stdout.dropped > 0,
      stderrTruncated: stderr.dropped > 0,
      stdoutDroppedBytes: stdout.dropped,
      stderrDroppedBytes: stderr.dropped,
      command: full,
      ...(args?.length ? { args: [...args] } : {}),
    };
  }

  /** A managed process, waited for: Mastra's spawn-and-wait, the same path a background command takes. */
  private async executeManaged(full: string, args: string[] | undefined, options: ExecuteCommandOptions): Promise<CommandResult> {
    const handle = await this.processes.spawn(full, {
      ...options,
      maxRetainedBytes: options.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES,
      stdinMode: 'ignore',
    });
    try {
      const result = await handle.wait();
      if (handle.exitCode === undefined) await handle.kill().catch(() => false);
      return { ...result, command: full, ...(args?.length ? { args: [...args] } : {}) };
    } finally {
      this.processes.release(handle.pid);
    }
  }

  /**
   * Run an argv with one `POST /exec` (at most `timeouts.execSyncMaxMs`).
   * @internal Used by the filesystem for the operations its API has no verb for.
   */
  async execArgv(argv: string[], opts: { timeoutMs?: number } = {}): Promise<ExecOutcome> {
    return this.exec(argv, Math.min(opts.timeoutMs ?? 30_000, this._execSyncMaxMs));
  }

  private async exec(argv: string[], timeoutMs: number): Promise<ExecOutcome> {
    const guestMs = Math.max(100, Math.round(timeoutMs));
    let wire: ExecWire;
    try {
      wire = await this.withRunning((sbx) => sbx.client.request<ExecWire>(
        'POST', `/v1/sandboxes/${sbx.id}/exec`, { cmd: argv, timeout_ms: guestMs },
        { timeoutMs: guestMs + 15_000 },
      ));
    } catch (e) {
      // The guest deadline fired and the API said so with a typed 504, or the
      // client's own deadline (past the guest's) fired: either way, a timeout.
      if (apiError(e)?.code === 'exec_timeout' || isClientTimeout(e)) return { stdout: '', stderr: '', exitCode: -1, timedOut: true };
      throw e;
    }
    const r = wire?.result;
    if (!r || typeof r !== 'object') throw new SandboxError('malformed exec response from Platinum', 'EXEC_FAILED', { response: wire });
    const timedOut = r.timed_out === true;
    let stderr = r.stderr ?? '';
    // The guest could not start the command (exit 127): its reason is the only output.
    if (r.ok === false && !timedOut && r.error && !stderr) stderr = r.error;
    const exitCode = typeof r.exit_code === 'number' ? r.exit_code : (r.ok === false ? 1 : 0);
    return { stdout: r.stdout ?? '', stderr, exitCode, timedOut };
  }

  /** Bulk-write files through the files API. An explicit `mode` is applied exactly. */
  async writeFiles(files: SandboxFileInput[], options?: WriteFilesOptions): Promise<void> {
    for (const f of files) if (f.mode !== undefined) validateSandboxFileMode(f.mode);
    const signal = options?.abortSignal;
    if (signal?.aborted) throw new SandboxAbortError('writeFiles', signal.reason);
    const queue = [...files];
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        if (signal?.aborted) throw new SandboxAbortError('writeFiles', signal.reason);
        const file = f;
        const path = this.filesystem.resolvePath(file.path);
        await this.withRunning((sbx) => sbx.client.request('PUT', `/v1/sandboxes/${sbx.id}/files`, undefined, {
          query: { path, ...(file.mode !== undefined ? { mode: file.mode.toString(8).padStart(4, '0') } : {}) },
          rawBody: typeof file.content === 'string' ? file.content : new Uint8Array(file.content),
          timeoutMs: this.timeouts.fileTransferMs,
          ...(signal ? { signal } : {}),
        }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
  }

  // ── plumbing ─────────────────────────────────────────────────────────────

  /**
   * Run `op` against the running sandbox. A sandbox that stopped behind this
   * instance's back (auto-stop) is started and `op` runs once more; one that
   * was deleted is replaced (the get-or-create contract) and `op` runs once
   * more. Neither case ran `op` the first time.
   * @internal
   */
  async withRunning<T>(op: (sbx: PlatinumApiSandbox) => Promise<T>): Promise<T> {
    await this.ensureRunning();
    const sbx = this._sandbox;
    if (!sbx) throw new SandboxNotReadyError(this.id);
    try {
      return await op(sbx);
    } catch (e) {
      const err = apiError(e);
      const notRunning = err?.status === 409 && err.code === 'sandbox_not_running';
      const gone = err?.status === 404 && err.code === 'sandbox_not_found';
      if (!notRunning && !gone) throw e;
      // Concurrent operations that hit the same stopped or deleted sandbox share one recovery.
      this._recovery ??= this.recover(sbx, gone).finally(() => { this._recovery = undefined; });
      await this._recovery;
      const again = this._sandbox;
      if (!again) throw new SandboxNotReadyError(this.id);
      return op(again);
    }
  }

  private async recover(sbx: PlatinumApiSandbox, gone: boolean): Promise<void> {
    if (this._sandbox !== sbx) return; // another operation already moved on to a new sandbox
    this.logger.debug(`${LOG_PREFIX} sandbox ${sbx.id} ${gone ? 'is gone' : 'is not running'}; recovering`);
    this.processes.detachAll(`output stream closed: the sandbox ${gone ? 'was deleted' : 'stopped'}`);
    if (gone) this._sandbox = undefined;
    this.status = 'stopped';
    await this.ensureRunning();
  }

  private get sandboxName(): string {
    return this.options.name ?? `mastra-${this.id}`;
  }

  private async createBackend(name: string, signal?: AbortSignal): Promise<PlatinumApiSandbox> {
    const o = this.options;
    const env = cleanEnv(o.env);
    const spec: SandboxSpec = {
      name,
      ...(o.image ? { image: o.image } : { template: o.template ?? DEFAULT_TEMPLATE }),
      ...(o.cpu !== undefined ? { cpu: o.cpu } : {}),
      ...(o.ramMb !== undefined ? { ram_mb: o.ramMb } : {}),
      ...(o.diskGb !== undefined ? { disk_gb: o.diskGb } : {}),
      ...(o.region !== undefined ? { region: o.region } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(o.secrets?.length ? { secrets: o.secrets } : {}),
      ...(o.autoStopMinutes !== undefined ? { auto_stop_minutes: o.autoStopMinutes } : {}),
      ...(o.allowInternetAccess !== undefined ? { allowInternetAccess: o.allowInternetAccess } : {}),
      ...(o.network !== undefined ? { network: o.network } : {}),
      ...(o.volumes !== undefined ? { volumes: o.volumes } : {}),
      metadata: { ...o.metadata, 'mastra-sandbox-id': this.id },
    };
    this.logger.debug(`${LOG_PREFIX} creating sandbox ${name}`);
    try {
      return await this.client.sandboxes.create(spec, {
        waitForRunning: true, waitTimeoutMs: this.timeouts.startMs, ...(signal ? { signal } : {}),
      });
    } catch (e) {
      // A wait that failed after the create succeeded still made a sandbox: its
      // record is the error body. Do not leave it running.
      const orphan = apiError(e)?.status === 0 ? (apiError(e)?.body as { id?: unknown } | undefined)?.id : undefined;
      if (typeof orphan === 'string' && orphan.startsWith('sbx_')) {
        await this.client.sandboxes.delete(orphan).catch((cleanup: unknown) => {
          this.logger.warn(`${LOG_PREFIX} cleanup of ${orphan} after a failed create failed`, { error: cleanup });
        });
      }
      throw e;
    }
  }

  /** Make `sbx` the attached sandbox and prepare it. */
  private async adopt(sbx: PlatinumApiSandbox, connected: boolean): Promise<void> {
    this._sandbox = sbx;
    this._createdAt ??= new Date();
    if (connected) {
      const env = cleanEnv(this.options.env);
      if (Object.keys(env).length) {
        // Values given now (a rotated key, say) replace the ones it was created with.
        await sbx.setEnv(env).catch((e: unknown) => this.logger.warn(`${LOG_PREFIX} env refresh on ${sbx.id} failed`, { error: e }));
      }
    }
    await this.ensureWorkingDirectory(sbx);
    this._record ??= await sbx.refresh().catch(() => undefined);
  }

  private async ensureWorkingDirectory(sbx: PlatinumApiSandbox): Promise<void> {
    const dir = this.workingDirectory;
    if (!dir || this._workdirReadyFor === `${sbx.id}:${dir}`) return;
    await sbx.files.mkdir(dir);
    this._workdirReadyFor = `${sbx.id}:${dir}`;
  }

  /**
   * Bring `sbx` to `running`: start it when stopped or archived, join a start
   * in flight. False when it is gone for good.
   */
  private async bringUp(sbx: PlatinumApiSandbox, signal?: AbortSignal): Promise<boolean> {
    const waitMs = this.timeouts.startMs;
    let rec: SandboxState;
    try {
      rec = await sbx.refresh();
    } catch (e) {
      if (apiError(e)?.status === 404) return false;
      throw e;
    }
    if (isGoneState(rec.state)) return false;
    if (rec.state === 'stopping' || rec.state === 'archiving') {
      rec = await sbx.waitState(rec.state === 'stopping' ? 'stopped' : 'archived', { timeoutMs: waitMs, ...(signal ? { signal } : {}) });
    }
    if (rec.state !== 'running') {
      if (rec.state === 'stopped' || rec.state === 'archived' || rec.state.startsWith('failed')) {
        const r = await sbx.start({ waitForRunning: true, waitTimeoutMs: waitMs }) as { restore?: unknown };
        this.lastRestore = typeof r?.restore === 'string' ? r.restore : undefined;
      } else {
        await sbx.waitState('running', { timeoutMs: waitMs, ...(signal ? { signal } : {}) });
      }
      rec = await sbx.refresh();
    }
    this._record = rec;
    await this.ensureWorkingDirectory(sbx);
    return true;
  }

  private async lookup(sandboxId: string): Promise<PlatinumApiSandbox | undefined> {
    try {
      return await this.client.sandboxes.connect(sandboxId);
    } catch (e) {
      if (apiError(e)?.status === 404) return undefined;
      throw e;
    }
  }

  /** The active sandbox with this name. Names are unique among an org's active sandboxes. */
  private async findByName(name: string): Promise<PlatinumApiSandbox | undefined> {
    for await (const row of this.client.sandboxes.iterate({ pageSize: 200 })) {
      if (row.name === name && !isGoneState(row.state)) return this.client.sandboxes.connect(row.id);
    }
    return undefined;
  }

  private async deleteQuietly(sbx: PlatinumApiSandbox): Promise<void> {
    try {
      await sbx.delete();
    } catch (e) {
      if (apiError(e)?.status !== 404) throw e;
    }
  }
}
