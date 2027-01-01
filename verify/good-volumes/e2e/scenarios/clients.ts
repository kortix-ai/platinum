// The clients on top of the API: the `pt` CLI (run from source), the MCP
// server (in process) and the TS SDK, against the rig. Each scenario is named
// after the bug it pins. They need `bun install` in packages/sdk-ts (built),
// packages/mcp and packages/cli; PT_PKGS points them at another checkout's
// packages/ (to see a fix go red on the old code).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Skip, type Ctx, type Scenario } from '../lib/harness';
import { upload, type UploadFile } from '../lib/util';

const PKGS = process.env.PT_PKGS ?? join(import.meta.dir, '..', '..', '..', '..', 'packages');
const CLI = join(PKGS, 'cli', 'src', 'main.ts');
const enc = (s: string) => new TextEncoder().encode(s);

type Run = { code: number; out: string; err: string; ms: number };

/** Run `pt` against the rig with a throwaway HOME. */
async function pt(ctx: Ctx, args: string[], stdin?: string): Promise<Run> {
  if (!existsSync(CLI)) throw new Skip(`no CLI at ${CLI}`);
  const home = mkdtempSync(join(tmpdir(), 'pt-e2e-home-'));
  const t = performance.now();
  const p = Bun.spawn([process.execPath, CLI, ...args], {
    stdin: stdin === undefined ? 'ignore' : enc(stdin), stdout: 'pipe', stderr: 'pipe',
    env: {
      ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), NO_COLOR: '1', PT_NO_UPDATE_CHECK: '1',
      PLATINUM_API_KEY: ctx.rig.apiKey, PLATINUM_API_URL: ctx.rig.cp,
    },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err, ms: performance.now() - t };
}

async function ok(ctx: Ctx, args: string[], stdin?: string): Promise<Run> {
  const r = await pt(ctx, args, stdin);
  ctx.check(r.code === 0, `pt ${args.join(' ')} exited ${r.code}: ${r.err.slice(0, 400)}`);
  return r;
}

/** A volume named with this agent's prefix, deleted at the end. */
async function vol(ctx: Ctx, suffix: string, mode: 'git' | 'drive' = 'drive') {
  const v = await ctx.api.createVolume(`st-cli-${ctx.runTag}-${suffix}`.slice(0, 63).replace(/[^A-Za-z0-9._-]/g, '-'), mode);
  ctx.defer(() => ctx.deleteVolumeWhenFree(v.id));
  return v;
}

const paths = async (ctx: Ctx, v: string, dir = '/') => (await ctx.api.lsAll(v, dir)).map((e) => e.path).sort();

// `pt vol cp -r` dropped every entry directly under the copied folder whose
// name starts with `..` (`..env`, `...dots`), exit 0; downloads lost mode and
// mtime and fetched one file at a time.
const treeCopy: Scenario = {
  id: 'cl01-cli-dotdot-names-and-download-meta', title: 'pt vol cp -r keeps ..names, modes and mtimes, down and across volumes', tags: ['fast', 'client'],
  async run(ctx) {
    const a = await vol(ctx, 'a');
    const b = await vol(ctx, 'b');
    const files: UploadFile[] = [
      { path: '/t/..env', data: enc('dotdot') },
      { path: '/t/...dots', data: enc('dots') },
      { path: '/t/run.sh', data: enc('#!/bin/sh\n'), mode: 0o755 },
      { path: '/t/sub/..nested', data: enc('nested') },
      ...Array.from({ length: 60 }, (_, i) => ({ path: `/t/many/f${i}`, data: enc(`file ${i}`) })),
    ];
    await upload(ctx.api, a.id, files);
    const want = files.map((f) => f.path.slice('/t'.length)).sort();

    const dir = mkdtempSync(join(tmpdir(), 'pt-e2e-dl-'));
    const r = await ok(ctx, ['vol', 'cp', '-r', `${a.name}:/t`, join(dir, 'out')]);
    ctx.metric('cli_download_64_files_ms', r.ms);
    ctx.log(`   64-file download ${r.ms.toFixed(0)} ms`);
    for (const f of files) {
      const local = join(dir, 'out', ...f.path.split('/').slice(2));
      ctx.check(existsSync(local), `downloaded ${f.path}`);
      ctx.eq(readFileSync(local, 'utf8'), new TextDecoder().decode(f.data), `content of ${f.path}`);
    }
    const st = await ctx.api.stat(a.id, '/t/run.sh');
    const ls = statSync(join(dir, 'out', 'run.sh'));
    ctx.eq((ls.mode & 0o777).toString(8), '755', 'run.sh keeps its mode');
    ctx.check(Math.abs(ls.mtimeMs - st.mtime) < 1000, `run.sh keeps its mtime (${ls.mtimeMs} vs ${st.mtime})`);
    ctx.bar('cli_download_64_files_ms', 50, 15_000);

    await ok(ctx, ['vol', 'cp', '-r', `${a.name}:/t`, `${b.name}:/t2`]);
    ctx.eq((await ctx.api.lsAll(b.id, '/t2')).filter((e) => e.type === 'file').map((e) => e.path.slice('/t2'.length)).sort(), want,
      'a cross-volume copy lands every file');
  },
};

// Write commands printed nothing on stdout under -o json; a copy onto an
// existing folder (no trailing /) was refused or replaced the folder; `cp x
// data:` said the root cannot be copied; stdin to `data:/d/` made a FILE /d.
const writes: Scenario = {
  id: 'cl02-cli-json-output-and-into-dir', title: 'pt vol write commands print their result with -o json, and copy INTO an existing folder', tags: ['fast', 'client'],
  async run(ctx) {
    const a = await vol(ctx, 'w');
    await upload(ctx.api, a.id, [{ path: '/d/keep', data: enc('keep') }, { path: '/h.txt', data: enc('h') }]);
    const dir = mkdtempSync(join(tmpdir(), 'pt-e2e-up-'));
    const local = join(dir, 'local.txt');
    writeFileSync(local, 'local');

    const w = JSON.parse((await ok(ctx, ['vol', 'cp', '-', `${a.name}:/j.txt`, '-o', 'json'], 'from stdin')).out);
    ctx.eq(w.head_commit_id, (await ctx.api.getVolume(a.id)).head_commit_id, 'stdin copy prints its commit');
    const t = JSON.parse((await ok(ctx, ['vol', 'tag', a.name, 'cl02', '-o', 'json'])).out);
    ctx.eq(t.commit_id, w.head_commit_id, 'tag prints the tagged commit');
    const f = JSON.parse((await ok(ctx, ['vol', 'fork', a.name, `${a.name}-f`, '-o', 'json'])).out);
    ctx.check(/^vol_/.test(f.id), 'fork prints the new volume');
    ctx.defer(() => ctx.deleteVolumeWhenFree(f.id));

    await ok(ctx, ['vol', 'cp', local, `${a.name}:/d`]);
    await ok(ctx, ['vol', 'cp', `${a.name}:/h.txt`, `${a.name}:/d/`, '--overwrite']);
    await ok(ctx, ['vol', 'mv', `${a.name}:/j.txt`, `${a.name}:/d`]);
    await ok(ctx, ['vol', 'cp', local, `${a.name}:`]);
    // A folder copied onto an existing folder lands inside it too, from disk and from another volume.
    mkdirSync(join(dir, 'tree'));
    writeFileSync(join(dir, 'tree', 'x'), 'x');
    await ok(ctx, ['vol', 'cp', '-r', join(dir, 'tree'), `${a.name}:/d`]);
    const b = await vol(ctx, 'w2');
    await upload(ctx.api, b.id, [{ path: '/src/y', data: enc('y') }]);
    await ok(ctx, ['vol', 'cp', '-r', `${b.name}:/src`, `${a.name}:/d`]);
    const bad = await pt(ctx, ['vol', 'cp', '-', `${a.name}:/e/`], 'x');
    ctx.check(bad.code !== 0, 'stdin to a folder path is refused');
    ctx.eq((await paths(ctx, a.id)).filter((p) => p !== '/lost+found'), ['/d', '/d/h.txt', '/d/j.txt', '/d/keep', '/d/local.txt', '/d/src', '/d/src/y', '/d/tree', '/d/tree/x', '/h.txt', '/local.txt'],
      'every copy landed inside /d, and /d is still a folder');

    for (const args of [['--limit', '0'], ['--limit', 'abc'], ['--before', 'bogus'], ['--before', `vc_${'0'.repeat(26)}`]]) {
      const r = await pt(ctx, ['vol', 'log', a.name, ...args]);
      ctx.check(r.code !== 0, `vol log ${args.join(' ')} is an error`);
    }
  },
};

// No CLI way to attach or detach a volume on a running sandbox; `pt sandbox
// exec ID echo hi there` ran only `echo`; a refused volume delete did not say
// which sandbox holds it. Plus the MCP mount error that blamed the sandbox.
const attach: Scenario = {
  id: 'cl03-cli-attach-exec-delete-busy', title: 'pt vol attach/detach, pt sandbox exec with arguments, and a busy delete that names the sandbox', tags: ['client', 'guest'],
  async run(ctx) {
    const a = await vol(ctx, 'm');
    await upload(ctx.api, a.id, [{ path: '/hello.txt', data: enc('hello from the volume') }]);
    const sbx = await ctx.sandbox({ host: 0 });
    await ok(ctx, ['vol', 'attach', sbx.id, `${a.name}:/data`]);
    ctx.eq((await ok(ctx, ['sandbox', 'exec', sbx.id, 'cat', '/data/hello.txt'])).out, 'hello from the volume', 'exec runs every word');
    ctx.eq((await ok(ctx, ['sandbox', 'exec', sbx.id, 'echo', 'hi', 'there'])).out.trim(), 'hi there', 'exec keeps the arguments');
    const busy = await pt(ctx, ['vol', 'delete', a.name]);
    ctx.check(busy.code !== 0 && busy.err.includes(`${sbx.id}:/data`), `a busy delete names the mount: ${busy.err.slice(0, 300)}`);

    const mcp = await mcpClient(ctx);
    try {
      const r = await mcp.call('sandbox_volume_commit', { sandbox_id: sbx.id, mount_path: '/nope' });
      ctx.check(r.isError && r.text.includes('No volume is mounted at /nope') && r.text.includes('/data'), `unknown mount: ${r.text.slice(0, 300)}`);
    } finally { await mcp.close(); }

    await ok(ctx, ['vol', 'detach', `${sbx.id}:/data`]);
    ctx.eq((await ctx.api.sandboxMounts(sbx.id)).mounts.length, 0, 'detached');
  },
};

/** The MCP server over an in-memory transport, with every permission. */
async function mcpClient(ctx: Ctx) {
  let mods: any[];
  try {
    mods = await Promise.all([
      import(join(PKGS, 'mcp', 'src', 'server.ts')),
      import(join(PKGS, 'mcp', 'node_modules', '@platinum-dev', 'sdk', 'dist', 'index.js')),
      import(join(PKGS, 'mcp', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js')),
      import(join(PKGS, 'mcp', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'inMemory.js')),
    ]);
  } catch (e) { throw new Skip(`MCP package not installed: ${String(e).slice(0, 200)}`); }
  const [{ buildServer, ALL_PERMISSIONS }, { Platinum }, { Client }, { InMemoryTransport }] = mods;
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildServer(new Platinum({ token: ctx.rig.apiKey, apiUrl: ctx.rig.cp }), { permissions: ALL_PERMISSIONS }).connect(st);
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(ct);
  return {
    async call(name: string, args: Record<string, unknown>) {
      const r: any = await client.callTool({ name, arguments: args });
      return { ...r, text: (r.content ?? []).map((b: any) => b.text ?? '').join('\n') } as { isError?: boolean; text: string; structuredContent?: any };
    },
    close: () => client.close(),
  };
}

// MCP: errors that blamed the sandbox for a missing commit, a 1 MiB cap that
// counted characters, reads that returned binary as text, a missing_ok delete
// that claimed a deletion, and no sync_mode on create.
const mcpTools: Scenario = {
  id: 'cl04-mcp-volume-tool-answers', title: 'MCP volume tools name the wrong object, cap bytes, page reads, base64 binary', tags: ['fast', 'client'],
  async run(ctx) {
    const a = await vol(ctx, 'mcp');
    await upload(ctx.api, a.id, [{ path: '/bin', data: new Uint8Array([104, 105, 0, 255, 1]) }, { path: '/big.txt', data: enc('é'.repeat(40_000)) }]);
    const mcp = await mcpClient(ctx);
    try {
      for (const [tool, args] of [['volume_restore', { volume: a.name, ref: 'nope' }], ['volume_fork', { volume: a.name, name: `${a.name}-x`, at: 'nope' }],
        ['volume_ls', { volume: a.name, at: 'nope' }]] as const) {
        const r = await mcp.call(tool, args);
        ctx.check(r.isError && r.text.includes('Commit or tag not found') && !/sandbox/i.test(r.text), `${tool} unknown ref: ${r.text.slice(0, 200)}`);
      }
      const big = await mcp.call('volume_write', { volume: a.name, path: '/cjk.txt', content: '字'.repeat(400_000) });
      ctx.check(big.isError && big.text.includes('1200000 bytes'), `volume_write counts bytes: ${big.text.slice(0, 200)}`);
      const bin = await mcp.call('volume_read', { volume: a.name, path: '/bin' });
      ctx.eq(bin.structuredContent?.encoding, 'base64', 'binary comes back base64');
      const p1 = await mcp.call('volume_read', { volume: a.name, path: '/big.txt' });
      ctx.check(p1.structuredContent?.next_offset > 0, 'a large text file pages');
      const p2 = await mcp.call('volume_read', { volume: a.name, path: '/big.txt', offset: p1.structuredContent.next_offset });
      ctx.eq((p1.structuredContent.content + p2.structuredContent.content).length, 40_000, 'two pages are the whole file');
      const del = await mcp.call('volume_delete', { volume: `st-cli-${ctx.runTag}-never`.slice(0, 63), missing_ok: true });
      ctx.eq(del.structuredContent?.deleted, false, 'missing_ok on a missing volume deletes nothing');
      const c = await mcp.call('volume_create', { name: `st-cli-${ctx.runTag}-git`.slice(0, 63), sync_mode: 'git' });
      ctx.eq(c.structuredContent?.sync_mode, 'git', 'volume_create takes sync_mode');
      if (c.structuredContent?.id) ctx.defer(() => ctx.deleteVolumeWhenFree(c.structuredContent.id));
    } finally { await mcp.close(); }
  },
};

export const clientScenarios: Scenario[] = [treeCopy, writes, attach, mcpTools];
