// Runners: the image's own files (scripts, config) as ONE gzipped tar,
// copied in by a single step and unpacked by a single `tar -x`, instead of a
// copy step per file. A copy step carries its file base64-encoded in the
// template spec, which the control plane stores and serves with the
// template; compressed together the files are a fraction of that.
//
// Deterministic: the same files in the same order give the same tar, byte for
// byte (fixed mtime, uid/gid 0, no directory entries), so the template name,
// which hashes the recipe, changes only when a file does. The name hashes the
// UNCOMPRESSED tar (Bundle.identity), not the gzip bytes, so a different zlib
// on another machine cannot rename the template.
//
// Only file entries: tar creates missing parent directories and leaves
// existing ones (their owner and mode) alone.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

export type BundleFile = { path: string; mode: string; body: Buffer | string };

/** Where the bundle is copied to; the unpack step removes it. */
export const BUNDLE_DST = '/tmp/ci-image-files.tar.gz';
/** The inline copy size this bundle stays under. */
export const COPY_MAX = 256 * 1024;

const BLOCK = 512;

function header(path: string, mode: number, size: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  let name = path, prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = path.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(path.slice(cut + 1)) > 100) throw new Error(`bundle: path too long for ustar: ${path}`);
    prefix = path.slice(0, cut); name = path.slice(cut + 1);
  }
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  h.write(name, 0, 100, 'utf8');
  h.write(oct(mode, 8), 100, 'ascii');
  h.write(oct(0, 8), 108, 'ascii'); // uid
  h.write(oct(0, 8), 116, 'ascii'); // gid
  h.write(oct(size, 12), 124, 'ascii');
  h.write(oct(0, 12), 136, 'ascii'); // mtime: fixed; unpacked with -m
  h.write(' '.repeat(8), 148, 'ascii'); // checksum placeholder
  h.write('0', 156, 'ascii'); // regular file
  h.write('ustar\0' + '00', 257, 'ascii');
  h.write('root', 265, 'ascii');
  h.write('root', 297, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}

/** A ustar archive of `files`, in the given order. Paths are absolute in the image; stored relative to /. */
export function tar(files: BundleFile[]): Buffer {
  const parts: Buffer[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    if (!f.path.startsWith('/') || f.path.split('/').some(p => p === '..' || p === '.') || f.path.endsWith('/')) throw new Error(`bundle: bad path ${f.path}`);
    if (seen.has(f.path)) throw new Error(`bundle: ${f.path} twice`);
    seen.add(f.path);
    if (!/^0[0-7]{3}$/.test(f.mode)) throw new Error(`bundle: bad mode ${f.mode} for ${f.path}`);
    const body = typeof f.body === 'string' ? Buffer.from(f.body) : f.body;
    parts.push(header(f.path.slice(1), parseInt(f.mode, 8), body.length), body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

export type Bundle = { gz: Buffer; identity: string; files: BundleFile[] };

/** The gzipped tar, and what the template name hashes in its place. */
export function bundle(files: BundleFile[]): Bundle {
  const raw = tar(files);
  const gz = gzipSync(raw, { level: 9 });
  gz[9] = 3; // gzip header OS byte: zlib writes 19 on macOS, 3 on Linux
  if (gz.length > COPY_MAX) throw new Error(`bundle: ${gz.length} bytes gzipped, over the ${COPY_MAX}-byte copy limit`);
  return { gz, identity: `sha256:${createHash('sha256').update(raw).digest('hex')}`, files };
}

/**
 * A shell script as the image ships it: whole-line comments and blank lines
 * dropped. The source files keep their comments; the image only runs the
 * commands, and the comments were most of the bundle. Kept as written: a
 * shebang on line 1, every line of a here-document body (up to its
 * terminator), and the line after one ending in a backslash (a continuation).
 * Comments after a command stay. A '#' line inside a multi-line quoted string
 * would be data, not a comment: bundle.test.ts checks that bash parses every
 * shipped script to the same commands as its source, which catches that.
 */
export function stripShellComments(src: string): string {
  const out: string[] = [];
  const heredocs: Array<{ tag: string; tabs: boolean }> = [];
  let body: { tag: string; tabs: boolean } | undefined;
  const nl = src.endsWith('\n');
  (nl ? src.slice(0, -1) : src).split('\n').forEach((line, i) => {
    if (body) {
      out.push(line);
      if ((body.tabs ? line.replace(/^\t+/, '') : line) === body.tag) body = heredocs.shift();
      return;
    }
    const continued = /(^|[^\\])(\\\\)*\\$/.test(out.at(-1) ?? '');
    const shebang = i === 0 && line.startsWith('#!');
    if (!continued && !shebang && /^\s*(#.*)?$/.test(line)) return;
    out.push(line);
    // <<TAG, <<-TAG, <<'TAG', <<"TAG", <<\TAG; not <<< (a here-string).
    // A false match (an arithmetic shift, a '<<' in a string) only keeps more lines.
    for (const m of line.matchAll(/(?<!<)<<(-?)\s*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) heredocs.push({ tag: m[3]!, tabs: m[1] === '-' });
    body = heredocs.shift();
  });
  return out.join('\n') + (nl ? '\n' : '');
}

/** The unpack step: preserves modes, owner root, mtime now; removes the bundle. */
export const unpackCmd = (dst = BUNDLE_DST) => `tar -xzf ${dst} -C / --no-same-owner -m && rm -f ${dst}`;

/** Read back a bundle's files (tests, debugging): path -> { mode, body }. */
export function readBundle(gz: Buffer): Map<string, { mode: string; body: Buffer }> {
  const raw = gunzipSync(gz);
  const out = new Map<string, { mode: string; body: Buffer }>();
  for (let o = 0; o + BLOCK <= raw.length;) {
    const h = raw.subarray(o, o + BLOCK);
    if (h.every(b => b === 0)) break;
    const str = (a: number, n: number) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const name = str(0, 100), prefix = str(345, 155);
    const size = parseInt(str(124, 12), 8);
    const path = '/' + (prefix ? `${prefix}/${name}` : name);
    out.set(path, { mode: '0' + (parseInt(str(100, 8), 8) & 0o777).toString(8).padStart(3, '0'), body: Buffer.from(raw.subarray(o + BLOCK, o + BLOCK + size)) });
    o += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  return out;
}
