// `pt mcp` — run the Platinum MCP server over stdio, and wire it into coding
// agents (Claude Code / Cursor / Windsurf).
//
// Frozen contract (mirror the mcp package's rules):
//   • stdout is the JSON-RPC channel for `pt mcp start` — NOTHING but protocol
//     frames may touch it. Every log/banner/status goes to stderr.
//   • No token is EVER written into an agent config by default. `pt mcp start`
//     reads credentials from the pt credentials file at launch (the same store
//     `pt login` writes). Only the explicit `pt mcp config --with-token` escape
//     hatch emits a plaintext key, and it warns loudly when it does.
import { defineCommand } from 'citty';
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Platinum } from '@platinum-dev/sdk';
import { buildServer, mcpFetch, ALL_PERMISSIONS, DEFAULT_PERMISSIONS, VERSION as MCP_VERSION, type Permission } from '@platinum-dev/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GLOBAL_ARGS, handler, note } from '../util';
import { getToken } from '../auth';
import { CliError, refuseOtherKey } from '../context';
import { paint } from '../output';

// The stdio server entry every agent points at. Auth is intentionally absent —
// `pt mcp start` picks the key up from the credentials file, so the config file
// carries no secret and is safe to commit / sync.
type ServerEntry = { type: 'stdio'; command: 'pt'; args: string[]; env?: Record<string, string> };
function serverEntry(withToken?: { token: string; apiUrl: string }): ServerEntry {
  // Emit the least-privilege grant EXPLICITLY (read,exec,write — no manage) so a
  // written config is self-documenting and stable even if the server default
  // shifts. To allow create/delete/expose, the operator edits this to
  // read,exec,write,manage.
  const entry: ServerEntry = { type: 'stdio', command: 'pt', args: ['mcp', 'start', '--permissions', 'read,exec,write'] };
  // The env variant is opt-in only (`pt mcp config --with-token`); PT_TOKEN and
  // PT_API_URL are exactly what `pt mcp start` reads (see auth.ts / config.ts).
  if (withToken) entry.env = { PT_TOKEN: withToken.token, PT_API_URL: withToken.apiUrl };
  return entry;
}
const wrap = (entry: ServerEntry) => ({ mcpServers: { platinum: entry } });

// ── pt mcp start ────────────────────────────────────────────────────────────
// Boot the MCP server on this stdio pair. Requires auth (fails with a `pt login`
// hint via resolveCtx when no key is present). apiUrl is passed EXPLICITLY from
// the resolved CLI context — the SDK's own default is 127.0.0.1:3000, so relying
// on it would silently point at the wrong host.
// Parse a permissions CSV (flag or PT_MCP_PERMISSIONS env) into tool groups.
// Ungranted groups are never REGISTERED — the model never sees those tools
// (prompt-injection blast-radius reduction; the CP scope gate stays the real
// security boundary).
function parsePermissions(raw: string): Permission[] {
  const valid = new Set<string>(ALL_PERMISSIONS);
  const parts = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = parts.filter((p) => !valid.has(p));
  if (bad.length) throw new CliError(`unknown permission group(s): ${bad.join(', ')}`, `valid: ${ALL_PERMISSIONS.join(', ')}`);
  if (!parts.length) throw new CliError('empty --permissions', `valid: ${ALL_PERMISSIONS.join(', ')}`);
  return parts as Permission[];
}

const start = defineCommand({
  meta: { name: 'start', description: 'Run the Platinum MCP server on stdio (for coding agents).' },
  args: {
    ...GLOBAL_ARGS,
    readonly: { type: 'boolean', description: 'Register only read tools (list/read/search) — no exec, write, create, delete, or expose' },
    permissions: { type: 'string', description: `Comma-separated tool groups to register (${ALL_PERMISSIONS.join(',')}); default: ${DEFAULT_PERMISSIONS.join(',')} (manage and solve are opt-in); env: PT_MCP_PERMISSIONS` },
    sandbox: { type: 'string', description: 'Pin all default-sandbox tools to this sandbox id (never auto-creates); env: PT_MCP_SANDBOX' },
    'confine-sandbox': { type: 'string', description: 'HARD-scope every tool to this sandbox id: explicit foreign ids are rejected, create/delete are not registered; env: PT_MCP_CONFINE_SANDBOX' },
    'allow-public-expose': { type: 'boolean', description: 'Permit sandbox_expose public:true (default: private tokenized URLs only); env: PT_MCP_ALLOW_PUBLIC_EXPOSE' },
  },
  run: handler(async (ctx, args) => {
    // Imports are static (top of file) so tsup bundles them into the single
    // dist/pt.js — a dynamic import() would be left as a runtime import (tsup
    // runs with splitting:false) and resolve to the raw .ts source at runtime.
    //
    // mcpFetch tags every control-plane call (user-agent: pt-mcp/<version>) so
    // agent-driven actions are attributable in the audit log.
    const client = new Platinum({ apiUrl: ctx.apiUrl, token: ctx.token, fetch: mcpFetch() });
    const permsRaw = args.readonly ? 'read'
      : (args.permissions ? String(args.permissions) : process.env.PT_MCP_PERMISSIONS);
    const permissions = permsRaw ? parsePermissions(permsRaw) : undefined;

    // Confinement resolution (flag > env). Fail BEFORE connect on a bad combo —
    // a mid-session throw would kill the whole agent's MCP transport.
    const rawConfine = args['confine-sandbox'] !== undefined
      ? String(args['confine-sandbox'])
      : process.env.PT_MCP_CONFINE_SANDBOX;
    let confinedSandboxId: string | undefined;
    if (rawConfine !== undefined) {
      if (rawConfine.trim() === '') throw new CliError('empty --confine-sandbox', 'pass a sandbox id, e.g. --confine-sandbox sbx_123');
      confinedSandboxId = rawConfine;
    }
    const pinnedSandboxId = args.sandbox ? String(args.sandbox) : process.env.PT_MCP_SANDBOX || undefined;
    if (confinedSandboxId && pinnedSandboxId && pinnedSandboxId !== confinedSandboxId) {
      throw new CliError('--sandbox and --confine-sandbox disagree', 'pass only --confine-sandbox');
    }
    const allowPublicExpose = !!args['allow-public-expose'] || truthyEnv(process.env.PT_MCP_ALLOW_PUBLIC_EXPOSE);

    // connect() resolves once the transport is wired; the StdioServerTransport
    // keeps process.stdin flowing, which keeps the process alive afterwards.
    await buildServer(client, { permissions, pinnedSandboxId, confinedSandboxId, allowPublicExpose })
      .connect(new StdioServerTransport());

    // stderr only — stdout is the protocol channel. Format (spec §1.5):
    // tools=<granted groups> ALWAYS; then exactly one of confined=/pin=/neither;
    // then a manage hint only when manage is absent AND the user made no explicit
    // permission choice (no --readonly/--permissions/PT_MCP_PERMISSIONS).
    const effective = permissions ?? DEFAULT_PERMISSIONS;
    const scopeNote = ` · tools=${effective.join(',')}`;
    const bindNote = confinedSandboxId ? ` · confined=${confinedSandboxId}`
      : (pinnedSandboxId ? ` · pin=${pinnedSandboxId}` : '');
    const manageHint = (!effective.includes('manage') && permsRaw === undefined)
      ? ' (manage not granted — pass --permissions read,exec,write,manage for create/delete/expose)'
      : '';
    process.stderr.write(`[platinum-mcp] ready · API=${ctx.apiUrl} · v${MCP_VERSION}${scopeNote}${bindNote}${manageHint}\n`);
  }),
});

/** Truthy-env helper for boolean flags mirrored to env: anything set and not an
 *  explicit false-ish value counts as on. */
function truthyEnv(v: string | undefined): boolean {
  return v != null && !['', '0', 'false', 'no', 'off'].includes(v.toLowerCase());
}

// ── pt mcp config [agent] ─────────────────────────────────────────────────────
// Print the server snippet to stdout (pipeable). No auth needed for the default,
// token-less snippet; --with-token requires a key and emits it in plaintext.
const config = defineCommand({
  meta: { name: 'config', description: 'Print the MCP server config snippet (paste into an agent).' },
  args: {
    ...GLOBAL_ARGS,
    agent: { type: 'positional', required: false, description: 'claude | cursor | windsurf (for the where-it-goes hint)' },
    'with-token': { type: 'boolean', description: 'Embed PT_TOKEN + PT_API_URL in the snippet (PLAINTEXT credential)' },
  },
  run: handler(async (ctx, args) => {
    let entry: ServerEntry;
    if (args['with-token']) {
      refuseOtherKey(args.profile);
      if (!getToken(ctx.profile)) {   // not ctx.token: keys that cannot be read are an error here
        throw new CliError('not authenticated — nothing to embed', 'run `pt login`, or set PLATINUM_API_KEY');
      }
      // Loud, on stderr so it never lands in the piped JSON.
      process.stderr.write(paint.yellow('! ') + paint.dim('--with-token embeds a PLAINTEXT API key in the config — prefer the default (token-less) snippet where you can\n'));
      entry = serverEntry({ token: ctx.token, apiUrl: ctx.apiUrl });
    } else {
      entry = serverEntry();
    }
    process.stdout.write(JSON.stringify(wrap(entry), null, 2) + '\n');
    const agent = args.agent ? String(args.agent) : undefined;
    if (agent) note(ctx, paint.dim(`  → for ${agent}, run \`pt mcp init ${agent}\` to write this in place`));
  }, { auth: false }),
});

// ── pt mcp init <agent> ───────────────────────────────────────────────────────
// Merge the platinum server entry into an agent's MCP config file, preserving
// every other server and every other top-level key. No token is written.

// Merge-not-clobber write. Reads any existing file, JSON.parse, sets
// mcpServers.platinum, writes back pretty-printed. Backs the file up to
// <file>.bak on first touch (only if the file already existed and no backup
// exists yet — never clobbers a prior backup).
function writeMerged(file: string, entry: ServerEntry): { created: boolean; backedUp: boolean } {
  const existed = existsSync(file);
  let doc: Record<string, unknown> = {};
  if (existed) {
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); } catch (e) { throw new CliError(`cannot read ${file}: ${(e as Error).message}`); }
    if (raw.trim()) {
      try { doc = JSON.parse(raw) as Record<string, unknown>; }
      catch { throw new CliError(`${file} is not valid JSON`, 'fix or move it aside, then re-run'); }
    }
  }
  let backedUp = false;
  if (existed && !existsSync(file + '.bak')) { copyFileSync(file, file + '.bak'); backedUp = true; }

  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object')
    ? (doc.mcpServers as Record<string, unknown>)
    : {};
  servers.platinum = entry;                 // set/overwrite only our own key
  doc.mcpServers = servers;                  // preserve every other top-level key

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  return { created: !existed, backedUp };
}

// Verified 2026-07-18 against current official docs (see report for source URLs).
function cursorPath(project: boolean): string {
  return project ? join(process.cwd(), '.cursor', 'mcp.json') : join(homedir(), '.cursor', 'mcp.json');
}
const claudeProjectPath = () => join(process.cwd(), '.mcp.json');
const windsurfPath = () => join(homedir(), '.codeium', 'windsurf', 'mcp_config.json');

function report(ctx: any, agent: string, file: string, r: { created: boolean; backedUp: boolean }): void {
  note(ctx, paint.green('✓') + ` ${r.created ? 'created' : 'updated'} ${file}` + (r.backedUp ? paint.dim(`  (backup: ${file}.bak)`) : ''));
  note(ctx, paint.dim(`  → restart ${agent}, then ask it to list Platinum tools`));
}

const init = defineCommand({
  meta: { name: 'init', description: 'Wire the Platinum MCP server into an agent (claude | cursor | windsurf).' },
  args: {
    ...GLOBAL_ARGS,
    agent: { type: 'positional', required: true, description: 'claude | cursor | windsurf' },
    global: { type: 'boolean', description: 'claude: register user-wide via the claude CLI (default: project .mcp.json)' },
    project: { type: 'boolean', description: 'cursor: write ./.cursor/mcp.json (default: ~/.cursor/mcp.json)' },
  },
  run: handler(async (ctx, args) => {
    const agent = String(args.agent).toLowerCase();
    const entry = serverEntry();   // NEVER a token in an agent config file

    if (agent === 'claude') {
      if (args.global) {
        // User scope lives in ~/.claude.json, which the claude CLI owns — shell
        // out to it rather than hand-edit an undocumented internal file.
        const probe = spawnSync('claude', ['--version'], { stdio: 'ignore' });
        if (probe.error) {
          note(ctx, paint.yellow('! ') + 'the `claude` CLI was not found on PATH.');
          note(ctx, paint.dim('  → register it yourself with:'));
          note(ctx, '    ' + paint.cyan('claude mcp add --scope user platinum -- pt mcp start --permissions read,exec,write'));
          return;
        }
        const add = spawnSync('claude', ['mcp', 'add', '--scope', 'user', 'platinum', '--', 'pt', 'mcp', 'start', '--permissions', 'read,exec,write'], { stdio: 'inherit' });
        if (add.status !== 0) throw new CliError('`claude mcp add` failed', 'run it manually: claude mcp add --scope user platinum -- pt mcp start --permissions read,exec,write');
        note(ctx, paint.green('✓') + ' registered platinum (user scope) via the claude CLI');
        note(ctx, paint.dim('  → restart Claude Code, then ask it to list Platinum tools'));
        return;
      }
      report(ctx, 'Claude Code', claudeProjectPath(), writeMerged(claudeProjectPath(), entry));
      return;
    }

    if (agent === 'cursor') {
      const file = cursorPath(!!args.project);
      report(ctx, 'Cursor', file, writeMerged(file, entry));
      return;
    }

    if (agent === 'windsurf') {
      const file = windsurfPath();
      report(ctx, 'Windsurf', file, writeMerged(file, entry));
      return;
    }

    throw new CliError(`unknown agent "${agent}"`, 'one of: claude | cursor | windsurf');
  }, { auth: false }),
});

export const mcpCommand = defineCommand({
  meta: { name: 'mcp', description: 'Run the Platinum MCP server + wire it into coding agents.' },
  subCommands: { start, config, init },
});
