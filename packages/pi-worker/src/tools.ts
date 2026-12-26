// The built-in tools. bash, read, write, edit and ls are PI's own tool
// definitions with their operations run through the session's computer, so the
// model sees exactly the tools stock PI ships, and each runs as the computer's
// unprivileged user rather than as the worker. grep and glob are small tools of
// our own over the same computer (ripgrep where the image has it). web_fetch is
// a plain fetch through the sandbox's egress policy.

import {
  createBashToolDefinition,
  createEditToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { shellQuote, type Computer } from './computer.ts';
import type { BuiltinToolName } from './protocol.ts';

/** Longest a single bash call may run. The control plane caps exec at the same. */
export const BASH_TIMEOUT_MS = 80_000;
/** Most output a search tool hands back to the model. */
const SEARCH_MAX_BYTES = 50_000;
const FETCH_MAX_BYTES = 100_000;

export function computerTools(computer: Computer, cwd: string, names: Set<BuiltinToolName>): ToolDefinition<any, any>[] {
  const out: ToolDefinition<any, any>[] = [];
  const fileOps = {
    readFile: (p: string) => computer.readFile(p),
    writeFile: (p: string, content: string) => computer.writeFile(p, content),
    access: (p: string) => computer.access(p),
    mkdir: (p: string) => computer.mkdir(p),
  };
  if (names.has('bash')) {
    out.push(createBashToolDefinition(cwd, {
      exposeSessionEnvironment: false,
      operations: {
        async exec(command, dir, opts) {
          const timeout = Math.min(opts.timeout ? opts.timeout * 1000 : BASH_TIMEOUT_MS, BASH_TIMEOUT_MS);
          const r = await computer.exec(command, dir, timeout, opts.signal);
          if (r.output) opts.onData(Buffer.from(r.output));
          if (r.timedOut) opts.onData(Buffer.from(`\n[timed out after ${Math.round(timeout / 1000)}s]\n`));
          return { exitCode: r.exitCode };
        },
      },
    }));
  }
  if (names.has('read')) out.push(createReadToolDefinition(cwd, { operations: fileOps }));
  if (names.has('write')) out.push(createWriteToolDefinition(cwd, { operations: fileOps }));
  if (names.has('edit')) out.push(createEditToolDefinition(cwd, { operations: fileOps }));
  if (names.has('ls')) {
    out.push(createLsToolDefinition(cwd, {
      operations: {
        exists: async (p) => computer.access(p).then(() => true, () => false),
        stat: async (p) => {
          const r = await computer.exec(`test -d ${shellQuote(p)}`, '/', 10_000);
          return { isDirectory: () => r.exitCode === 0 };
        },
        readdir: async (p) => {
          const r = await computer.exec(`ls -1A -- ${shellQuote(p)}`, '/', 10_000);
          if (r.exitCode !== 0) throw new Error(r.output.trim() || `cannot list ${p}`);
          return r.output.split('\n').filter(Boolean);
        },
      },
    }));
  }
  if (names.has('grep')) {
    out.push(defineTool({
      name: 'grep',
      label: 'grep',
      description: 'Search file contents with a regular expression. Returns matching lines as path:line:text. Uses ripgrep when the computer has it, else grep -rn.',
      parameters: Type.Object({
        pattern: Type.String({ description: 'Regular expression to search for' }),
        path: Type.Optional(Type.String({ description: 'File or directory to search. Default: the working directory' })),
        glob: Type.Optional(Type.String({ description: 'Only search files matching this glob, e.g. *.ts' })),
        ignore_case: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, p, signal) {
        const where = shellQuote(p.path ?? '.');
        const i = p.ignore_case ? ' -i' : '';
        const rgGlob = p.glob ? ` -g ${shellQuote(p.glob)}` : '';
        const grepGlob = p.glob ? ` --include=${shellQuote(p.glob)}` : '';
        const cmd = `if command -v rg >/dev/null; then rg -n --no-heading${i}${rgGlob} -e ${shellQuote(p.pattern)} -- ${where}; ` +
          `else grep -rnE${i}${grepGlob} -e ${shellQuote(p.pattern)} -- ${where}; fi`;
        const r = await computer.exec(cmd, cwd, 30_000, signal);
        // Exit 1 is "no matches" for both rg and grep.
        if (r.exitCode > 1) throw new Error(r.output.trim() || `grep failed with exit ${r.exitCode}`);
        return text(r.exitCode === 1 ? 'No matches.' : clip(r.output, SEARCH_MAX_BYTES));
      },
    }));
  }
  if (names.has('glob')) {
    out.push(defineTool({
      name: 'glob',
      label: 'glob',
      description: 'List files whose path matches a glob pattern such as **/*.ts or src/*.json, relative to the search directory.',
      parameters: Type.Object({
        pattern: Type.String(),
        path: Type.Optional(Type.String({ description: 'Directory to search. Default: the working directory' })),
      }),
      async execute(_id, p, signal) {
        // find -path matches the whole relative path, where * also crosses
        // directories, so **/ collapses to */ and a bare name matches at any depth.
        const pat = p.pattern.replace(/\*\*\//g, '*/').replace(/^\.\//, '');
        const expr = pat.includes('/') ? `-path ${shellQuote(`./${pat}`)}` : `-name ${shellQuote(pat)}`;
        const r = await computer.exec(`find . -type f ${expr} -not -path '*/.git/*' -not -path '*/node_modules/*' | sed 's|^\\./||' | head -1000`,
          p.path ?? cwd, 30_000, signal);
        if (r.exitCode !== 0) throw new Error(r.output.trim() || `glob failed with exit ${r.exitCode}`);
        return text(r.output.trim() || 'No files matched.');
      },
    }));
  }
  return out;
}

export function webFetchTool(): ToolDefinition<any, any> {
  return defineTool({
    name: 'web_fetch',
    label: 'web_fetch',
    description: 'Fetch a URL over HTTP(S) and return the response body as text (HTML tags are not stripped). Large bodies are cut.',
    parameters: Type.Object({ url: Type.String({ description: 'http:// or https:// URL' }) }),
    async execute(_id, p, signal) {
      let cur = p.url;
      const timeout = AbortSignal.timeout(30_000);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res: Response | null = null;
      for (let hops = 0; hops < 6; hops++) {
        if (!/^https?:\/\//i.test(cur)) throw new Error('url must start with http:// or https://');
        const u = new URL(cur);
        if (isDisallowedFetchHost(u.hostname)) throw new Error(`refusing to fetch local or private host: ${u.hostname}`);
        res = await fetch(cur, { signal: sig, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          await res.body?.cancel().catch(() => {});
          if (!loc) break;
          cur = new URL(loc, cur).toString();
          continue;
        }
        break;
      }
      if (!res) throw new Error('no response');
      const { text: body, truncated } = await readTextBounded(res.body, FETCH_MAX_BYTES);
      const suffix = truncated ? `\n[cut at ${FETCH_MAX_BYTES} bytes]` : '';
      return text(`HTTP ${res.status} ${res.headers.get('content-type') ?? ''}\n\n${body}${suffix}`);
    },
  });
}

function isDisallowedFetchHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (/^127\.|^10\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  if (/^(fe[89ab]|fc|fd|::ffff:(?:127\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.))/i.test(h)) return true;
  return false;
}

async function readTextBounded(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > maxBytes) {
      const keep = Math.max(0, maxBytes - total);
      if (keep > 0) chunks.push(value.subarray(0, keep));
      total += keep;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return { text: new TextDecoder().decode(buf), truncated };
}

export function text(s: string) {
  return { content: [{ type: 'text' as const, text: s }], details: undefined };
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n[cut at ${max} characters of ${s.length}]` : s;
}
