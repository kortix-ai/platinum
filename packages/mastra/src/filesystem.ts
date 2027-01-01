/**
 * The sandbox's own disk through Platinum's filesystem API (`/files`): one
 * request per read, write, list, stat, mkdir or delete instead of a shell
 * command. Operations the API has no verb for (append, copy, move, a
 * no-clobber write, a recursive listing) run as one short command in the
 * guest, so file bytes never round-trip through the host.
 *
 * Relative paths resolve against the sandbox's working directory, the same
 * directory commands start in; absolute paths are used as they are. Nothing
 * confines paths to a root.
 */
import { posix } from 'node:path';
import {
  DirectoryNotEmptyError, DirectoryNotFoundError, FileExistsError, FileNotFoundError, IsDirectoryError,
  MastraFilesystem, NotDirectoryError, StaleFileError, getMimeType,
} from '@mastra/core/workspace';
import type {
  CopyOptions, FileContent, FileEntry, FileStat, FilesystemInfo, ListOptions, ProviderStatus, ReadOptions,
  RemoveOptions, WalkEntry, WalkOptions, WriteOptions,
} from '@mastra/core/workspace';
import type { Sandbox as PlatinumApiSandbox } from '@platinum-dev/sdk';
import { apiError } from './api.js';
import {
  APPEND_SCRIPT, COPY_SCRIPT, FILE_EXIT, JOIN_PARTS_SCRIPT, LINK_NOCLOBBER_SCRIPT, MOVE_SCRIPT, findArgv, parseFind,
} from './shell.js';
import type { PlatinumSandbox } from './sandbox.js';

/** One upload stays under the 100 MiB edge cap on `PUT /files`; larger payloads go in parts. */
export const MAX_UPLOAD_PART_BYTES = 64 * 1024 * 1024;
/** `GET /files?offset&limit` reads at most 50 MiB per range. */
const MAX_RANGE_READ_BYTES = 50 * 1024 * 1024;
/** Default recursion depth for a recursive listing, as LocalFilesystem. */
const DEFAULT_MAX_DEPTH = 100;
const FILE_OP_TIMEOUT_MS = 60_000;

type Kind = 'file' | 'dir';

function tempSibling(path: string): string {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return posix.join(posix.dirname(path), `.${posix.basename(path)}.mastra-tmp-${suffix}`);
}

function matchesExtension(name: string, extension: string | string[] | undefined): boolean {
  if (!extension) return true;
  const ext = posix.extname(name);
  return (Array.isArray(extension) ? extension : [extension]).some((e) => e === ext || e === ext.slice(1));
}

/** The disk of a {@link PlatinumSandbox}. Each operation starts the sandbox when needed. */
export class PlatinumSandboxFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'PlatinumSandboxFilesystem';
  readonly provider = 'platinum';
  status: ProviderStatus = 'ready';
  readonly #sandbox: PlatinumSandbox;

  constructor(sandbox: PlatinumSandbox) {
    super({ name: 'PlatinumSandboxFilesystem' });
    this.id = `${sandbox.id}-filesystem`;
    this.#sandbox = sandbox;
  }

  /** The directory relative paths (and commands) resolve against. */
  async getCommandCwd(): Promise<string | undefined> {
    return this.#sandbox.workingDirectory;
  }

  getInstructions(): string {
    return `Files live on the Platinum sandbox's own disk. Relative paths resolve against ${this.#sandbox.workingDirectory ?? '/'}; absolute paths are used as given.`;
  }

  getInfo(): FilesystemInfo {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      metadata: { sandboxId: this.#sandbox.sandboxId, workingDirectory: this.#sandbox.workingDirectory },
    };
  }

  /** Absolute, normalized path inside the sandbox. */
  resolvePath(path: string): string {
    if (path.startsWith('/')) return posix.normalize(path);
    return posix.join(this.#sandbox.workingDirectory ?? '/', path);
  }

  // ── reads ────────────────────────────────────────────────────────────────

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    const abs = this.resolvePath(path);
    const timeoutMs = this.#sandbox.timeouts.fileTransferMs;
    const bytes = await this.#files('readFile', path, 'file', async (sbx) => {
      try {
        return await sbx.files.read(abs, { timeoutMs });
      } catch (e) {
        if (apiError(e)?.status !== 413) throw e;
        return this.#readRanges(sbx, abs);
      }
    });
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return options?.encoding ? buffer.toString(options.encoding) : buffer;
  }

  async #readRanges(sbx: PlatinumApiSandbox, abs: string): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let offset = 0;
    for (;;) {
      const r = await sbx.files.readRange(abs, { offset, length: MAX_RANGE_READ_BYTES, timeoutMs: this.#sandbox.timeouts.fileTransferMs });
      parts.push(r.data);
      offset += r.data.byteLength;
      if (r.eof || r.data.byteLength === 0) break;
    }
    return Buffer.concat(parts);
  }

  async exists(path: string): Promise<boolean> {
    const abs = this.resolvePath(path);
    return this.#sandbox.withRunning(async (sbx) => {
      try {
        await sbx.files.stat(abs);
        return true;
      } catch (e) {
        if (apiError(e)?.status === 404 && apiError(e)?.code !== 'sandbox_not_found') return false;
        throw e;
      }
    });
  }

  async stat(path: string): Promise<FileStat> {
    const abs = this.resolvePath(path);
    const st = await this.#files('stat', path, 'file', (sbx) => sbx.files.stat(abs));
    const isDir = st.is_dir === true;
    const modifiedAt = new Date(typeof st.mtime === 'number' ? st.mtime : 0);
    return {
      name: posix.basename(abs),
      path: abs,
      type: isDir ? 'directory' : 'file',
      size: isDir ? 0 : st.size,
      createdAt: modifiedAt,
      modifiedAt,
      ...(isDir ? {} : { mimeType: getMimeType(abs) }),
    };
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const abs = this.resolvePath(path);
    if (options?.recursive) {
      const found = await this.#find(abs, path, {
        maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH, includeHidden: true,
      });
      return found
        .filter((e) => e.type === 'directory' || matchesExtension(e.path, options.extension))
        .map((e) => ({
          name: e.path,
          type: e.type,
          ...(e.type === 'file' && !e.isSymlink ? { size: e.size } : {}),
          ...(e.isSymlink ? { isSymlink: true, ...(e.symlinkTarget ? { symlinkTarget: e.symlinkTarget } : {}) } : {}),
        }));
    }
    const entries = await this.#files('readdir', path, 'dir', (sbx) => sbx.files.list(abs));
    const out: FileEntry[] = [];
    for (const e of entries) {
      const type = e.is_dir ? 'directory' : 'file';
      if (type === 'file' && !matchesExtension(e.name, options?.extension)) continue;
      out.push({ name: e.name, type, ...(type === 'file' ? { size: e.size } : {}) });
    }
    return out;
  }

  /** Every entry under `path` in one guest command (`find`), for Mastra's tree walks. */
  async walk(path: string, options?: WalkOptions): Promise<WalkEntry[]> {
    const abs = this.resolvePath(path);
    const found = await this.#find(abs, path, {
      maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
      includeHidden: options?.includeHidden === true,
      keepGitignore: options?.includeGitignoreFiles === true,
      skipDirectoryNames: options?.skipDirectoryNames,
    });
    return found.map((e) => ({
      path: e.path,
      name: posix.basename(e.path),
      type: e.type,
      ...(e.type === 'file' && !e.isSymlink ? { size: e.size } : {}),
      ...(e.isSymlink ? { isSymlink: true, ...(e.symlinkTarget ? { symlinkTarget: e.symlinkTarget } : {}) } : {}),
    }));
  }

  async #find(abs: string, path: string, opts: Parameters<typeof findArgv>[1]) {
    const st = await this.#statOrUndefined(abs);
    if (!st) throw new DirectoryNotFoundError(path);
    if (st.is_dir !== true) throw new NotDirectoryError(path);
    const r = await this.#sandbox.execArgv(findArgv(abs, opts), { timeoutMs: FILE_OP_TIMEOUT_MS });
    if (r.exitCode !== 0 && !r.stdout) throw new Error(`listing ${path} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
    return parseFind(r.stdout);
  }

  // ── writes ───────────────────────────────────────────────────────────────

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const abs = this.resolvePath(path);
    if (options?.expectedMtime) {
      const st = await this.#statOrUndefined(abs);
      if (st && typeof st.mtime === 'number' && st.mtime !== options.expectedMtime.getTime()) {
        throw new StaleFileError(path, options.expectedMtime, new Date(st.mtime));
      }
    }
    if (options?.recursive === false) await this.#assertParentDirectory(abs, path);
    if (options?.overwrite !== false) {
      await this.#upload(abs, path, content);
      return;
    }
    const tmp = tempSibling(abs);
    await this.#publishTemp(tmp, path, content, LINK_NOCLOBBER_SCRIPT, [tmp, abs], {
      [FILE_EXIT.exists]: () => new FileExistsError(path),
      [FILE_EXIT.notDirectory]: () => new NotDirectoryError(posix.dirname(path)),
    });
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    const abs = this.resolvePath(path);
    const tmp = tempSibling(abs);
    await this.#publishTemp(tmp, path, content, APPEND_SCRIPT, [tmp, abs], {
      [FILE_EXIT.isDirectory]: () => new IsDirectoryError(path),
    });
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const abs = this.resolvePath(path);
    const st = await this.#statOrUndefined(abs);
    if (!st) {
      if (options?.force) return;
      throw new FileNotFoundError(path);
    }
    if (st.is_dir === true) throw new IsDirectoryError(path);
    await this.#files('deleteFile', path, 'file', (sbx) => sbx.files.delete(abs));
  }

  async copyFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    await this.#script('copyFile', COPY_SCRIPT,
      [this.resolvePath(src), this.resolvePath(dest), options?.recursive ? '1' : '0', options?.overwrite === false ? '0' : '1'],
      `${src} -> ${dest}`, {
        [FILE_EXIT.notFound]: () => new FileNotFoundError(src),
        [FILE_EXIT.isDirectory]: () => new IsDirectoryError(src),
        [FILE_EXIT.destIsDirectory]: () => new IsDirectoryError(dest),
        [FILE_EXIT.exists]: () => new FileExistsError(dest),
      });
  }

  async moveFile(src: string, dest: string, options?: CopyOptions): Promise<void> {
    await this.#script('moveFile', MOVE_SCRIPT,
      [this.resolvePath(src), this.resolvePath(dest), options?.overwrite === false ? '0' : '1'],
      `${src} -> ${dest}`, {
        [FILE_EXIT.notFound]: () => new FileNotFoundError(src),
        [FILE_EXIT.destIsDirectory]: () => new IsDirectoryError(dest),
        [FILE_EXIT.exists]: () => new FileExistsError(dest),
      });
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const abs = this.resolvePath(path);
    if (options?.recursive === false) await this.#assertParentDirectory(abs, path);
    try {
      await this.#files('mkdir', path, 'dir', (sbx) => sbx.files.mkdir(abs));
    } catch (e) {
      if (e instanceof NotDirectoryError) throw new FileExistsError(path);
      throw e;
    }
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const abs = this.resolvePath(path);
    const st = await this.#statOrUndefined(abs);
    if (!st) {
      if (options?.force) return;
      throw new DirectoryNotFoundError(path);
    }
    if (st.is_dir !== true) throw new NotDirectoryError(path);
    await this.#files('rmdir', path, 'dir', (sbx) => sbx.files.delete(abs, { recurse: options?.recursive === true }));
  }

  // ── plumbing ─────────────────────────────────────────────────────────────

  /** Upload `content` to `abs`. Past one request's limit it goes up in parts joined in the guest. */
  async #upload(abs: string, path: string, content: FileContent): Promise<void> {
    const body = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const timeoutMs = this.#sandbox.timeouts.fileTransferMs;
    if (body.byteLength <= MAX_UPLOAD_PART_BYTES) {
      await this.#files('writeFile', path, 'file', (sbx) => sbx.files.write(abs, body, { timeoutMs }));
      return;
    }
    const dir = `/tmp/.mastra-upload-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    let index = 0;
    for (let at = 0; at < body.byteLength; at += MAX_UPLOAD_PART_BYTES, index++) {
      const part = body.subarray(at, at + MAX_UPLOAD_PART_BYTES);
      await this.#files('writeFile', path, 'file', (sbx) => sbx.files.write(`${dir}/part-${String(index).padStart(6, '0')}`, part, { timeoutMs }));
    }
    await this.#script('writeFile', JOIN_PARTS_SCRIPT, [abs, dir], path, {});
  }

  /** Upload to `tmp`, then run the script that consumes it; never leave `tmp` behind on failure. */
  async #publishTemp(
    tmp: string, path: string, content: FileContent, script: string, args: string[],
    errors: Record<number, () => Error>,
  ): Promise<void> {
    try {
      await this.#upload(tmp, path, content);
      await this.#script('writeFile', script, args, path, errors);
    } catch (e) {
      await this.#sandbox.withRunning((sbx) => sbx.files.delete(tmp)).catch(() => {});
      throw e;
    }
  }

  /** Run a file script and turn its known exit codes into typed errors. */
  async #script(operation: string, script: string, args: string[], subject: string, errors: Record<number, () => Error>): Promise<void> {
    const r = await this.#sandbox.execArgv(['sh', '-c', script, 'mastra', ...args], { timeoutMs: FILE_OP_TIMEOUT_MS });
    if (r.exitCode === 0) return;
    const toError = errors[r.exitCode];
    if (toError) throw toError();
    throw new Error(`${operation} ${subject} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
  }

  async #statOrUndefined(abs: string) {
    return this.#sandbox.withRunning(async (sbx) => {
      try {
        return await sbx.files.stat(abs);
      } catch (e) {
        if (apiError(e)?.status === 404 && apiError(e)?.code !== 'sandbox_not_found') return undefined;
        throw e;
      }
    });
  }

  async #assertParentDirectory(abs: string, path: string): Promise<void> {
    const parent = await this.#statOrUndefined(posix.dirname(abs));
    if (!parent) throw new DirectoryNotFoundError(posix.dirname(path));
    if (parent.is_dir !== true) throw new NotDirectoryError(posix.dirname(path));
  }

  /** One files-API call, with the API's answers mapped onto Mastra's filesystem errors. */
  async #files<T>(operation: string, path: string, kind: Kind, fn: (sbx: PlatinumApiSandbox) => Promise<T>): Promise<T> {
    try {
      return await this.#sandbox.withRunning(fn);
    } catch (e) {
      throw mapFilesError(e, path, kind) ?? e;
    }
  }
}

/** Platinum's files-API errors as Mastra filesystem errors (undefined: not a path error). */
export function mapFilesError(e: unknown, path: string, kind: Kind): Error | undefined {
  const err = apiError(e);
  if (!err) return undefined;
  const text = `${err.message} ${typeof (err.body as { error?: unknown } | null)?.error === 'string' ? (err.body as { error: string }).error : ''}`;
  if (err.status === 404) {
    if (err.code === 'sandbox_not_found') return undefined;
    if (/is a directory/i.test(text)) return new IsDirectoryError(path);
    if (/not a directory/i.test(text)) return new NotDirectoryError(path);
    return kind === 'dir' ? new DirectoryNotFoundError(path) : new FileNotFoundError(path);
  }
  if (err.status === 409) {
    if (err.code === 'not_a_file') return new IsDirectoryError(path);
    if (err.code === 'not_a_directory') return new NotDirectoryError(kind === 'dir' ? path : posix.dirname(path));
    if (err.code === 'directory_not_empty') return new DirectoryNotEmptyError(path);
  }
  return undefined;
}
