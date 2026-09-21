// Directory transfer for `pt volume files upload|download` on JuiceFS volumes.
//
// A directory goes up as tar batches (each at most ARCHIVE_BATCH_BYTES of file
// data) to PUT /v1/volumes/:id/files/archive and comes down as one streamed
// tar from GET .../files/archive, piped into the local `tar`. One request per
// batch instead of one per file is what makes a tree of small files fast.

import { spawn } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const ARCHIVE_BATCH_BYTES = 64 * 1024 * 1024;

export type ArchivePlan = {
  /** Each batch: relative paths (directories first) packed into one tar. */
  batches: string[][];
  /** Files too large for a batch; uploaded with a single-file PUT each. */
  large: Array<{ rel: string; size: number }>;
  /** Symlinks, devices and names tar cannot list safely. */
  skipped: string[];
  files: number;
  directories: number;
};

/** Walk `root` and group its entries into upload batches. */
export function planArchive(root: string, batchBytes = ARCHIVE_BATCH_BYTES): ArchivePlan {
  const dirs: string[] = [];
  const files: Array<{ rel: string; size: number }> = [];
  const skipped: string[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      // tar -T reads one name per line; a name it cannot represent is skipped.
      if (/[\n\r]/.test(child)) { skipped.push(child); continue; }
      const st = lstatSync(join(root, child));
      if (st.isDirectory()) { dirs.push(child); walk(child); }
      else if (st.isFile()) files.push({ rel: child, size: st.size });
      else skipped.push(child);
    }
  };
  walk('');
  const batches: string[][] = [];
  const large: Array<{ rel: string; size: number }> = [];
  let current: string[] = [...dirs];
  let bytes = 0;
  for (const f of files) {
    if (f.size > batchBytes) { large.push(f); continue; }
    if (bytes + f.size > batchBytes && current.length) { batches.push(current); current = []; bytes = 0; }
    current.push(f.rel);
    bytes += f.size;
  }
  if (current.length) batches.push(current);
  return { batches, large, skipped, files: files.length, directories: dirs.length };
}

function run(cmd: string, args: string[], opts: { input?: string; stdin?: ReadableStream<Uint8Array> | null; cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE stops macOS tar from adding AppleDouble `._*` entries.
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 500)}`)));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else if (opts.stdin) {
      (async () => {
        const reader = opts.stdin!.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!child.stdin.write(value)) await new Promise((r) => child.stdin.once('drain', r));
          }
          child.stdin.end();
        } catch (error) { child.kill(); reject(error); }
      })();
    } else child.stdin.end();
  });
}

/** Pack `entries` (relative to `root`) into the tar file `out`. */
export function buildTar(root: string, entries: string[], out: string): Promise<void> {
  const extra = process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs'] : [];
  return run('tar', [...extra, '--no-recursion', '-cf', out, '-C', root, '-T', '-'], { input: entries.join('\n') + '\n' });
}

/** Extract a streamed tar into `dest`. */
export function extractTar(stream: ReadableStream<Uint8Array> | null, dest: string): Promise<void> {
  return run('tar', ['-xf', '-', '-C', dest], { stdin: stream });
}
