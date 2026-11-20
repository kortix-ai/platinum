// Command lines the provider hands to Platinum. Every value travels as its own
// argv element (positional parameters), never spliced into script text, so a
// path or command string cannot change what the script does.

/** POSIX single-quote a word for a shell command line. */
export function shellQuote(value: string): string {
  if (value === '') return "''";
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A command plus Mastra's args array, each arg quoted (Mastra's own convention). */
export function joinCommand(command: string, args?: string[]): string {
  return args?.length ? `${command} ${args.map(shellQuote).join(' ')}` : command;
}

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Drop unset values; refuse a key env(1) or the API would misread. */
export function cleanEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined || value === null) continue;
    if (!ENV_KEY_RE.test(key)) throw new TypeError(`invalid environment variable name: ${JSON.stringify(key)}`);
    out[key] = String(value);
  }
  return out;
}

/**
 * Runs `$3` in bash (sh when the template has no bash): `$1` is the working
 * directory (empty: stay where the guest started), `$2` is `null` to give the
 * command EOF on stdin. Platinum's exec has no cwd field, and a managed process
 * gets an open stdin pipe that a one-shot command must not wait on.
 */
export const RUN_SCRIPT =
  'if [ -n "$1" ]; then cd "$1" || exit 1; fi; ' +
  'if [ "$2" = null ]; then exec </dev/null; fi; ' +
  'if command -v bash >/dev/null 2>&1; then exec bash -c "$3"; fi; ' +
  'exec sh -c "$3"';

export interface RunArgvOptions {
  cwd?: string;
  /** Extra environment, applied with env(1). Exec has no env field. */
  env?: Record<string, string>;
  /** Close stdin (`</dev/null`). */
  nullStdin?: boolean;
}

/** argv that runs a shell command line in the guest. */
export function runArgv(command: string, opts: RunArgvOptions = {}): string[] {
  const env = Object.entries(opts.env ?? {});
  // `--`: a value that starts with `-` is never read as an env(1) option.
  const prefix = env.length ? ['env', '--', ...env.map(([k, v]) => `${k}=${v}`)] : [];
  return [...prefix, 'sh', '-c', RUN_SCRIPT, 'mastra', opts.cwd ?? '', opts.nullStdin ? 'null' : 'pipe', command];
}

/** The user's command line out of an argv built by {@link runArgv}, else the argv joined. */
export function displayCommand(argv: string[]): string {
  const at = argv.indexOf(RUN_SCRIPT);
  if (at >= 2 && argv[at - 1] === '-c' && argv.length === at + 5) return argv[at + 4] ?? '';
  return argv.map(shellQuote).join(' ');
}

// ── file operations the files API has no verb for ──────────────────────────
// Exit codes, shared with the filesystem's error mapping.
export const FILE_EXIT = {
  notFound: 20,
  isDirectory: 21,
  exists: 22,
  notDirectory: 23,
  destIsDirectory: 24,
} as const;

const present = (v: string) => `{ [ -e "$${v}" ] || [ -L "$${v}" ]; }`;

/** `$1` temp file, `$2` destination: append the temp file's bytes, delete it. */
export const APPEND_SCRIPT = [
  'tmp=$1; dest=$2',
  `if [ -d "$dest" ]; then rm -f "$tmp"; exit ${FILE_EXIT.isDirectory}; fi`,
  'mkdir -p "$(dirname "$dest")" && cat "$tmp" >> "$dest"',
  's=$?; rm -f "$tmp"; exit $s',
].join('\n');

/**
 * `$1` temp file, `$2` destination: publish the temp file at the destination
 * only if nothing is there (link(2) is the atomic exclusivity check), then
 * delete it.
 */
export const LINK_NOCLOBBER_SCRIPT = [
  'tmp=$1; dest=$2',
  `if [ ! -d "$(dirname "$dest")" ]; then rm -f "$tmp"; exit ${FILE_EXIT.notDirectory}; fi`,
  `if ${present('dest')}; then rm -f "$tmp"; exit ${FILE_EXIT.exists}; fi`,
  `ln "$tmp" "$dest" 2>/dev/null || { rm -f "$tmp"; exit ${FILE_EXIT.exists}; }`,
  'rm -f "$tmp"',
].join('\n');

/** `$1` src, `$2` dest, `$3` recursive (1/0), `$4` overwrite (1/0). */
export const COPY_SCRIPT = [
  'src=$1; dest=$2; rec=$3; ow=$4',
  `[ -e "$src" ] || exit ${FILE_EXIT.notFound}`,
  'mkdir -p "$(dirname "$dest")" || exit 1',
  'if [ -d "$src" ]; then',
  `  [ "$rec" = 1 ] || exit ${FILE_EXIT.isDirectory}`,
  `  if [ "$ow" = 1 ]; then mkdir -p "$dest" || exit 1; else mkdir "$dest" 2>/dev/null || exit ${FILE_EXIT.exists}; fi`,
  '  cp -R -P "$src"/. "$dest"/ || exit 1',
  '  exit 0',
  'fi',
  `if [ -d "$dest" ]; then exit ${FILE_EXIT.destIsDirectory}; fi`,
  `if [ "$ow" != 1 ] && ${present('dest')}; then exit ${FILE_EXIT.exists}; fi`,
  'cp "$src" "$dest" || exit 1',
].join('\n');

/** `$1` src, `$2` dest, `$3` overwrite (1/0). */
export const MOVE_SCRIPT = [
  'src=$1; dest=$2; ow=$3',
  `${present('src')} || exit ${FILE_EXIT.notFound}`,
  `if [ "$ow" != 1 ] && ${present('dest')}; then exit ${FILE_EXIT.exists}; fi`,
  `if [ -d "$dest" ] && [ ! -d "$src" ]; then exit ${FILE_EXIT.destIsDirectory}; fi`,
  'mkdir -p "$(dirname "$dest")" || exit 1',
  'if [ "$ow" = 1 ]; then mv -f "$src" "$dest" || exit 1; exit 0; fi',
  'mv -n "$src" "$dest" || exit 1',
  `${present('src')} && exit ${FILE_EXIT.exists}`,
  'exit 0',
].join('\n');

/** `$1` destination, `$2` a directory of `part-NNNNNN` files: join them into `$1`, delete `$2`. */
export const JOIN_PARTS_SCRIPT = [
  'dest=$1; dir=$2',
  'mkdir -p "$(dirname "$dest")" && cat "$dir"/part-* > "$dest"',
  's=$?; rm -rf "$dir"; exit $s',
].join('\n');

/**
 * One `find` that lists a tree with its types, sizes and link targets, NUL
 * separated: `%y` own type, `%Y` target type, `%s` size, `%l` link target,
 * `%P` path below the root.
 */
export function findArgv(root: string, opts: { maxDepth: number; includeHidden: boolean; keepGitignore?: boolean; skipDirectoryNames?: string[] }): string[] {
  const prune: string[] = [];
  if (!opts.includeHidden) {
    prune.push('(', '-name', '.*');
    if (opts.keepGitignore) prune.push('!', '-name', '.gitignore');
    prune.push(')');
  }
  for (const name of opts.skipDirectoryNames ?? []) {
    if (prune.length) prune.push('-o');
    prune.push('(', '-type', 'd', '-name', name, ')');
  }
  const argv = ['find', root, '-mindepth', '1', '-maxdepth', String(Math.max(1, opts.maxDepth))];
  if (prune.length) argv.push('(', ...prune, ')', '-prune', '-o');
  argv.push('-printf', '%y\\0%Y\\0%s\\0%l\\0%P\\0');
  return argv;
}

export interface FoundEntry {
  path: string;
  type: 'file' | 'directory';
  size: number;
  isSymlink: boolean;
  symlinkTarget?: string;
}

/** Parse {@link findArgv} output. */
export function parseFind(stdout: string): FoundEntry[] {
  const fields = stdout.split('\0');
  const out: FoundEntry[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [own, target, size, link, path] = fields.slice(i, i + 5) as [string, string, string, string, string];
    if (!path) continue;
    const isSymlink = own === 'l';
    out.push({
      path,
      type: target === 'd' ? 'directory' : 'file',
      size: Number(size) || 0,
      isSymlink,
      ...(isSymlink && link ? { symlinkTarget: link } : {}),
    });
  }
  return out;
}
