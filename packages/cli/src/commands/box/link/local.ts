// `ptxp local …`: on a box, reach the computer you are working from.
// Requests go to the link agent's unix socket, over the link, and are answered
// by `ptxp link` on that computer within what its user allowed.
import { defineCommand } from 'citty';
import { request } from 'node:http';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CliError } from '../../../context';
import { paint, render } from '../../../output';
import { GLOBAL_ARGS } from '../../../util';
import { shownLink } from '../../../browser';
import { boxHandler as handler } from '../gate';
import { SOCKET_PATH, type LinkOp } from './protocol';

export function call(op: LinkOp, args?: Record<string, unknown>): Promise<any> {
  return new Promise((ok, fail) => {
    const req = request({ socketPath: SOCKET_PATH, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const r = JSON.parse(body);
          if (r.ok) ok(r.result); else fail(new CliError(r.error ?? 'failed'));
        } catch { fail(new CliError('the link agent answered nonsense')); }
      });
    });
    req.on('error', () => fail(new CliError('no link agent on this box', 'it starts when your computer connects: run `ptxp attach` there')));
    req.end(JSON.stringify({ op, args }));
  });
}

const MAC = /^(mac|local):/;
const noAuth = { auth: false } as const;

const info = defineCommand({
  meta: { name: 'info', description: 'The computer this box is linked to, and what it allows.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await call('info'), ctx.output === 'table' ? 'yaml' : ctx.output), noAuth),
});

const ls = defineCommand({
  meta: { name: 'ls', description: 'List a folder on your computer (default: its home).' },
  args: { ...GLOBAL_ARGS, path: { type: 'positional', required: false } },
  run: handler(async (ctx, args) => {
    const rows: any[] = await call('fs.list', { path: String(args.path ?? '~').replace(MAC, '') });
    if (ctx.output !== 'table') return render(rows, ctx.output);
    for (const r of rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))) {
      process.stdout.write(r.dir ? paint.cyan(r.name + '/') + '\n' : r.name + '\n');
    }
  }, noAuth),
});

const cat = defineCommand({
  meta: { name: 'cat', description: 'Print a file from your computer.' },
  args: { ...GLOBAL_ARGS, path: { type: 'positional', required: true } },
  run: handler(async (_ctx, args) => {
    const r = await call('fs.read', { path: String(args.path).replace(MAC, '') });
    process.stdout.write(Buffer.from(r.b64, 'base64'));
  }, noAuth),
});

const cp = defineCommand({
  meta: { name: 'cp', description: 'Copy a file between your computer (mac:PATH) and this box.' },
  args: { ...GLOBAL_ARGS, src: { type: 'positional', required: true }, dst: { type: 'positional', required: true } },
  run: handler(async (ctx, args) => {
    const src = String(args.src), dst = String(args.dst);
    if (MAC.test(src) && !MAC.test(dst)) {
      const r = await call('fs.read', { path: src.replace(MAC, '') });
      let out = resolve(dst);
      try { if (statSync(out).isDirectory()) out = join(out, basename(src.replace(MAC, ''))); } catch { /* new file */ }
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, Buffer.from(r.b64, 'base64'), { mode: r.mode });
      if (!ctx.quiet) process.stderr.write(`${paint.green('✓')} ${out}\n`);
    } else if (!MAC.test(src) && MAC.test(dst)) {
      const buf = readFileSync(resolve(src));
      let to = dst.replace(MAC, '');
      if (to.endsWith('/')) to += basename(src);
      const r = await call('fs.write', { path: to, b64: buf.toString('base64'), mode: statSync(resolve(src)).mode & 0o777 });
      if (!ctx.quiet) process.stderr.write(`${paint.green('✓')} mac:${r.path}\n`);
    } else {
      throw new CliError('one side must be mac:PATH, the other a path on this box', 'ptxp local cp mac:~/Downloads/data.csv .   ·   ptxp local cp out.pdf mac:~/Desktop/');
    }
  }, noAuth),
});

const open = defineCommand({
  meta: { name: 'open', description: 'Open a link in your computer\'s browser (localhost links reach this box).' },
  args: { ...GLOBAL_ARGS, url: { type: 'positional', required: true } },
  run: handler(async (_ctx, args) => {
    const r = await call('open', { url: String(args.url) });
    if (r?.opened === false) process.stderr.write(`your computer did not open it: ${shownLink(r.url)}\n`);
  }, noAuth),
});

const copy = defineCommand({
  meta: { name: 'copy', description: 'Put stdin on your computer\'s clipboard.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    await call('clipboard.copy', { text: Buffer.concat(chunks).toString('utf8') });
  }, noAuth),
});

const paste = defineCommand({
  meta: { name: 'paste', description: 'Print your computer\'s clipboard.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async () => { process.stdout.write((await call('clipboard.paste')).text ?? ''); }, noAuth),
});

const notifyCmd = defineCommand({
  meta: { name: 'notify', description: 'Show a notification on your computer.' },
  args: { ...GLOBAL_ARGS, message: { type: 'positional', required: true }, title: { type: 'string' } },
  run: handler(async (_ctx, args) => { await call('notify', { title: args.title ?? `Platinum · ${process.env.PT_BOX ?? 'box'}`, body: String(args.message) }); }, noAuth),
});

const execCmd = defineCommand({
  meta: { name: 'exec', description: 'Run a command on your computer (only if you allowed it there).' },
  args: { ...GLOBAL_ARGS, command: { type: 'positional', required: true }, cwd: { type: 'string' } },
  run: handler(async (_ctx, args) => {
    const r = await call('exec', { cmd: [args.command, ...(args._ ?? []).slice(1)].join(' '), cwd: args.cwd });
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    process.exit(r.code ?? 0);
  }, noAuth),
});

const status = defineCommand({
  meta: { name: 'status', description: 'Is your computer connected, and which ports does it forward.' },
  args: { ...GLOBAL_ARGS },
  run: handler(async (ctx) => render(await call('status'), ctx.output === 'table' ? 'yaml' : ctx.output), noAuth),
});

export const localCommand = defineCommand({
  meta: { name: 'local', description: 'On a box: reach the computer you are working from (files, links, clipboard).' },
  subCommands: { info, status, ls, cat, cp, open, copy, paste, notify: notifyCmd, exec: execCmd },
});
