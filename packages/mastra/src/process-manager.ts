/**
 * Background processes on Platinum's managed-process API (`POST /processes`).
 *
 * A managed process belongs to the in-VM agent, not to an HTTP request: the
 * start returns in milliseconds, output accumulates in a ring buffer read by
 * absolute byte offset, and the process keeps running until it exits, its
 * `timeout` fires (the guest SIGKILLs the group) or it is killed. Each handle
 * follows its process through the SSE output stream, which resumes from the
 * last offset after a dropped connection.
 */
import { ProcessHandle, SandboxProcessManager } from '@mastra/core/workspace';
import type { CommandResult, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';
import type { ManagedProcess, ProcessHandle as PlatinumProcess } from '@platinum-dev/sdk';
import { apiError } from './api.js';
import { cleanEnv, displayCommand, runArgv } from './shell.js';
import type { PlatinumSandbox } from './sandbox.js';

/** The guest caps a managed process's own deadline at 24 h. */
const MAX_PROCESS_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** Output read in one `/logs` call when the stream could not finish the job. */
const LOGS_PAGE_BYTES = 4 * 1024 * 1024;
const HANDLE_RE = /^p_[A-Za-z0-9]+$/;

type Settled = Omit<CommandResult, 'command' | 'args'>;

/**
 * A process started (or reattached) through {@link PlatinumProcessManager}.
 * `pid` is Platinum's process handle (`p_<hex>`); `osPid` is the PID inside the guest.
 */
export class PlatinumProcessHandle extends ProcessHandle {
  readonly pid: string;
  /** PID inside the guest. */
  readonly osPid: number;
  /** Platinum's handle on the process, for operations Mastra has no verb for (signal, resize, logs). */
  readonly process: PlatinumProcess;

  private _exitCode: number | undefined;
  private readonly stdinMode: 'pipe' | 'ignore';
  private readonly timeoutMs: number | undefined;
  private readonly startTime: number;
  private readonly abort = new AbortController();
  private readonly done: Promise<Settled>;
  private stdoutOffset = 0;
  private stderrOffset = 0;
  private detachedReason: string | undefined;

  constructor(
    process: PlatinumProcess,
    options: SpawnProcessOptions & { timeoutMs?: number; startTime?: number } = {},
  ) {
    super(options);
    this.process = process;
    this.pid = process.handle;
    this.osPid = process.pid;
    this.stdinMode = options.stdinMode === 'ignore' ? 'ignore' : 'pipe';
    this.timeoutMs = options.timeoutMs;
    this.startTime = options.startTime ?? Date.now();
    this.done = this.follow();
  }

  get exitCode(): number | undefined {
    return this._exitCode;
  }

  async wait(): Promise<CommandResult> {
    return this.done;
  }

  async kill(): Promise<boolean> {
    if (this._exitCode !== undefined) return false;
    try {
      await this.process.kill();
      return true;
    } catch (e) {
      if (apiError(e)?.status === 404) return false;
      throw e;
    }
  }

  async sendStdin(data: string): Promise<void> {
    if (this._exitCode !== undefined) throw new Error(`Process ${this.pid} has already exited with code ${this._exitCode}`);
    if (this.stdinMode === 'ignore') throw new Error(`Process ${this.pid} was not started with stdin support`);
    try {
      await this.process.stdin(data);
    } catch (e) {
      // A write to a process that exited before its exit event reached this
      // handle fails with an untyped 502 (the guest's broken pipe): report it
      // as the exit it is.
      const rec = await this.process.info().catch(() => undefined);
      if (rec && !rec.running) throw new Error(`Process ${this.pid} has already exited with code ${rec.exit_code}`);
      throw e;
    }
  }

  async closeStdin(): Promise<void> {
    if (this._exitCode !== undefined) return;
    if (this.stdinMode === 'ignore') throw new Error(`Process ${this.pid} was not started with stdin support`);
    await this.process.closeStdin();
  }

  /**
   * Stop following the process without killing it: the sandbox is stopping, or
   * this provider instance is done with it. `wait()` settles with exit code -1.
   */
  detach(reason: string): void {
    if (this._exitCode !== undefined || this.detachedReason) return;
    this.detachedReason = reason;
    this.abort.abort();
  }

  /** Follow the output stream until the exit event. Never rejects. */
  private async follow(): Promise<Settled> {
    let exit: { exit_code: number; signal?: number; timed_out?: boolean } | undefined;
    let streamError: unknown;
    try {
      for await (const ev of this.process.stream({ signal: this.abort.signal })) {
        if (ev.type === 'stdout') {
          this.stdoutOffset = ev.offset;
          if (ev.text) this.emitStdout(ev.text);
        } else if (ev.type === 'stderr') {
          this.stderrOffset = ev.offset;
          if (ev.text) this.emitStderr(ev.text);
        } else if (ev.type === 'gap') {
          // The ring buffer evicted output before it was read: say so in place.
          const note = `\n[${ev.dropped} bytes of ${ev.stream} were dropped before they were read]\n`;
          if (ev.stream === 'stdout') this.emitStdout(note);
          else this.emitStderr(note);
        } else if (ev.type === 'exit') {
          exit = ev;
          break;
        }
      }
    } catch (e) {
      streamError = e;
    }
    if (!exit && !this.detachedReason) {
      // The stream gave up (or ended) before the exit event. The registry still
      // knows how the process ended: wait for it, then read the rest of its output.
      try {
        const rec = await this.process.wait({ signal: this.abort.signal });
        await this.drainLogs();
        exit = { exit_code: rec.exit_code, ...(rec.signal ? { signal: rec.signal } : {}), timed_out: rec.timed_out };
      } catch (e) {
        streamError ??= e;
      }
    }
    if (!exit) {
      const reason = this.detachedReason
        ?? `lost track of the process: ${streamError instanceof Error ? streamError.message : String(streamError)}`;
      this.emitStderr(`\n[platinum] ${reason}`);
      // Undefined exit code keeps `kill()` usable on a process that may still run.
      return { success: false, exitCode: -1, stdout: this.stdout, stderr: this.stderr, executionTimeMs: Date.now() - this.startTime };
    }
    if (exit.timed_out) {
      this.emitStderr(`\nProcess timed out after ${this.timeoutMs ?? 0}ms`);
      this._exitCode = 124;
      return {
        success: false, exitCode: 124, stdout: this.stdout, stderr: this.stderr,
        executionTimeMs: Date.now() - this.startTime, timedOut: true, killed: true,
      };
    }
    this._exitCode = exit.exit_code;
    return {
      success: exit.exit_code === 0,
      exitCode: exit.exit_code,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: Date.now() - this.startTime,
      ...(exit.signal ? { killed: true } : {}),
    };
  }

  private async drainLogs(): Promise<void> {
    for (let i = 0; i < 64; i++) {
      const logs = await this.process.logs({
        stdoutOffset: this.stdoutOffset, stderrOffset: this.stderrOffset, limit: LOGS_PAGE_BYTES, signal: this.abort.signal,
      });
      if (logs.stdout_text) this.emitStdout(logs.stdout_text);
      if (logs.stderr_text) this.emitStderr(logs.stderr_text);
      const progressed = logs.stdout_offset > this.stdoutOffset || logs.stderr_offset > this.stderrOffset;
      this.stdoutOffset = logs.stdout_offset;
      this.stderrOffset = logs.stderr_offset;
      if (!progressed) return;
    }
  }
}

export interface PlatinumProcessManagerOptions {
  env?: Record<string, string | undefined>;
}

/** Mastra's process manager on Platinum managed processes. */
export class PlatinumProcessManager extends SandboxProcessManager<PlatinumSandbox> {
  constructor(options: PlatinumProcessManagerOptions = {}) {
    super(options);
  }

  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    const env = cleanEnv({ ...this.env, ...options.env });
    const cwd = options.cwd ?? this.sandbox.workingDirectory;
    const timeoutMs = options.timeout && options.timeout > 0 ? Math.min(Math.ceil(options.timeout), MAX_PROCESS_TIMEOUT_MS) : undefined;
    const startTime = Date.now();
    const proc = await this.sandbox.withRunning((sbx) => sbx.process.start({
      cmd: runArgv(command, { nullStdin: options.stdinMode === 'ignore' }),
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    }));
    const handle = new PlatinumProcessHandle(proc, { ...options, timeoutMs, startTime });
    this._tracked.set(handle.pid, handle);
    return handle;
  }

  /**
   * Running processes as the guest's registry reports them, plus exited ones
   * this manager still holds. Exited records the registry keeps for others
   * (and this provider's own finished commands) are left out.
   */
  async list(): Promise<ProcessInfo[]> {
    const records = await this.sandbox.withRunning((sbx) => sbx.process.list());
    const infos: ProcessInfo[] = [];
    const listed = new Set<string>();
    for (const rec of records) {
      const tracked = this._tracked.get(rec.handle);
      if (!rec.running && !tracked) continue;
      if (this._dismissed.has(rec.handle)) continue;
      listed.add(rec.handle);
      infos.push(toInfo(rec, tracked));
    }
    for (const [pid, handle] of this._tracked) {
      if (listed.has(pid) || handle.exitCode === undefined) continue;
      infos.push({ pid, command: handle.command, running: false, exitCode: handle.exitCode });
    }
    return infos;
  }

  /** A tracked process, or one this manager did not start, reattached by its handle (`p_…`). */
  async get(pid: string, _options?: { release?: boolean }): Promise<ProcessHandle | undefined> {
    const tracked = this._tracked.get(pid);
    if (tracked) return tracked;
    if (!HANDLE_RE.test(pid)) return undefined;
    let proc: PlatinumProcess;
    try {
      proc = await this.sandbox.withRunning((sbx) => sbx.process.get(pid));
    } catch (e) {
      if (apiError(e)?.status === 404) return undefined;
      throw e;
    }
    const handle = new PlatinumProcessHandle(proc, {});
    handle.command = proc.last ? displayCommand(proc.last.cmd) : undefined;
    this._tracked.set(handle.pid, handle);
    return handle;
  }

  /** Stop following every tracked process (they keep running in the guest). */
  detachAll(reason: string): void {
    for (const handle of this._tracked.values()) {
      if (handle instanceof PlatinumProcessHandle) handle.detach(reason);
    }
    this._tracked.clear();
  }
}

function toInfo(rec: ManagedProcess, tracked: ProcessHandle | undefined): ProcessInfo {
  return {
    pid: rec.handle,
    command: tracked?.command ?? displayCommand(rec.cmd),
    running: rec.running,
    ...(rec.running ? {} : { exitCode: rec.timed_out ? 124 : rec.exit_code }),
  };
}
