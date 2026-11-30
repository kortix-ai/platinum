import { BaseSandbox, type BackendFactory, type ExecuteResponse, type FileDownloadResponse, type FileOperationError, type FileUploadResponse } from 'deepagents';
import { Platinum, PlatinumError, type PlatinumOptions, type Sandbox, type SandboxSpec } from '@platinum-dev/sdk';

export interface PlatinumSandboxOptions extends PlatinumOptions {
  name?: string;
  template?: string;
  cpu?: number;
  ramMb?: number;
  env?: Record<string, string>;
  /** Guest command deadline in milliseconds, default 30 seconds (maximum 80 seconds). */
  commandTimeoutMs?: number;
}

function timeout(options: PlatinumSandboxOptions): number {
  const ms = options.commandTimeoutMs ?? 30_000;
  if (!Number.isInteger(ms) || ms < 100 || ms > 80_000) throw new RangeError('commandTimeoutMs must be an integer from 100 to 80000');
  return ms;
}
function fileError(error: unknown): FileOperationError {
  if (!(error instanceof PlatinumError) || error.status === 0 || error.status === 401 || error.status >= 500 || /sandbox|org|quota/.test(error.code ?? '')) throw error;
  const msg = error.message.toLowerCase();
  if (/permission|eacces/.test(msg)) return 'permission_denied';
  if (/not found|no such file|enoent/.test(msg)) return 'file_not_found';
  if (/is a directory|eisdir/.test(msg)) return 'is_directory';
  if (/invalid.*path|path.*invalid/.test(msg)) return 'invalid_path';
  throw error;
}

/** Deep Agents' POSIX file tools and shell commands in a Platinum microVM. */
export class PlatinumSandbox extends BaseSandbox {
  private closed = false;
  private constructor(readonly instance: Sandbox, private readonly commandTimeoutMs: number) { super(); }
  get id(): string { return this.instance.id; }
  static async create(options: PlatinumSandboxOptions = {}): Promise<PlatinumSandbox> {
    const ms = timeout(options);
    const client = new Platinum(options);
    const spec: SandboxSpec = {
      template: options.template ?? 'pt-base',
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.cpu !== undefined ? { cpu: options.cpu } : {}),
      ...(options.ramMb !== undefined ? { ram_mb: options.ramMb } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    };
    const sandbox = await client.sandboxes.create(spec);
    try {
      await sandbox.waitRunning({ timeoutMs: 120_000 });
      return new PlatinumSandbox(sandbox, ms);
    } catch (error) {
      await sandbox.delete();
      throw error;
    }
  }
  static async connect(id: string, options: PlatinumSandboxOptions = {}): Promise<PlatinumSandbox> {
    const ms = timeout(options);
    const sandbox = await new Platinum(options).sandboxes.connect(id);
    return new PlatinumSandbox(sandbox, ms);
  }
  private assertOpen(): void { if (this.closed) throw new Error('Platinum sandbox is closed'); }
  async execute(command: string): Promise<ExecuteResponse> {
    this.assertOpen();
    const result = await this.instance.exec(['sh', '-c', command], { timeoutMs: this.commandTimeoutMs });
    return { output: result.stdout + result.stderr, exitCode: result.exit_code, truncated: false };
  }
  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    this.assertOpen();
    const results: FileUploadResponse[] = [];
    for (const [path, content] of files) {
      try {
        await this.instance.files.write(path, content);
        results.push({ path, error: null });
      } catch (error) { results.push({ path, error: fileError(error) }); }
    }
    return results;
  }
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    this.assertOpen();
    const results: FileDownloadResponse[] = [];
    for (const path of paths) {
      try { results.push({ path, content: await this.instance.files.read(path), error: null }); }
      catch (error) { results.push({ path, content: null, error: fileError(error) }); }
    }
    return results;
  }
  /** Deletes even a connected sandbox. Failed deletion can be retried. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.instance.delete();
    this.closed = true;
  }
}

/** Async creation helper, like Daytona's: call once per thread and persist the id. */
export function createPlatinumSandboxFactory(options: PlatinumSandboxOptions = {}): () => Promise<PlatinumSandbox> {
  return () => PlatinumSandbox.create(options);
}
/** Synchronous backend factory for an already-created, caller-owned sandbox. */
export function createPlatinumSandboxFactoryFromSandbox(sandbox: PlatinumSandbox): BackendFactory {
  return () => sandbox;
}
