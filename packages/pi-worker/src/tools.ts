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

/** An image the model can be shown, by its first bytes: the read tool answers with the picture, not its bytes as text. */
function imageType(b: Buffer): string | null {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function computerTools(computer: Computer, cwd: string, names: Set<BuiltinToolName>): ToolDefinition<any, any>[] {
  const out: ToolDefinition<any, any>[] = [];
  const fileOps = {
    readFile: (p: string) => computer.readFile(p),
    detectImageMimeType: async (p: string) => (/\.(png|jpe?g|gif|webp)$/i.test(p) ? imageType(await computer.readFile(p)) : null),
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
          const r = await computer.exec(`ls -1A ${shellQuote(p)}`, '/', 10_000);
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
        const cmd = `if command -v rg >/dev/null; then rg -n --no-heading${i}${rgGlob} -e ${shellQuote(p.pattern)} ${where}; ` +
          `else grep -rnE${i}${grepGlob} -e ${shellQuote(p.pattern)} ${where}; fi`;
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
      if (!/^https?:\/\//i.test(p.url)) throw new Error('url must start with http:// or https://');
      const res = await fetch(p.url, { signal, redirect: 'follow' });
      const body = await res.text();
      return text(`HTTP ${res.status} ${res.headers.get('content-type') ?? ''}\n\n${clip(body, FETCH_MAX_BYTES)}`);
    },
  });
}

export function text(s: string) {
  return { content: [{ type: 'text' as const, text: s }], details: undefined };
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n[cut at ${max} characters of ${s.length}]` : s;
}
