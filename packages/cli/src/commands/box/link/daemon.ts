// `ptxp link`: this computer's side of the link to one box.
// docs/internal/ptxp.md "The link".
//
// Forwards every port the box listens on to the same port here (VS Code Remote
// style), and answers the box's requests (`ptxp local …`) within the policy the
// user chose at onboarding. Transport: the box's private preview URL for its
// link agent, plus a per-link secret.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir, hostname, platform, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ApiError } from '../../../client';
import { termLines, termSafe } from '../../../output';
import type { Ctx } from '../../../context';
import { browserLink, launch, shownLink } from '../../../browser';
import { type Box, exec, getBox, wake } from '../api';
import { BOX_PREFIX } from '../spec';
import { AGENT_PORT, DEFAULT_POLICY, SECRET_PATH, type LinkPolicy, type LinkRequest } from './protocol';

const home = () => process.env.HOME || homedir();
const cfgDir = () => join(home(), '.config', 'platinum');
const log = (s: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${s}\n`);

export function readPolicy(): LinkPolicy {
  try { return { ...DEFAULT_POLICY, ...JSON.parse(readFileSync(join(cfgDir(), 'link.json'), 'utf8')) }; } catch { return DEFAULT_POLICY; }
}
export function writePolicy(p: LinkPolicy): void {
  mkdirSync(cfgDir(), { recursive: true });
  writeFileSync(join(cfgDir(), 'link.json'), JSON.stringify(p, null, 2) + '\n');
}

// ── this computer's answers ──────────────────────────────────────────────────

const expand = (p: string) => resolve(String(p ?? '').replace(/^~(?=$|\/)/, home()));

/** A path the policy allows, resolved through symlinks (a new file: through its parent). */
export function allowedPath(policy: LinkPolicy, p: string, forWrite = false): string {
  if (forWrite && !policy.write) throw new Error('writing to this computer is not allowed (ptxp link --allow-write)');
  const abs = expand(p);
  // Resolve through symlinks; a path that does not exist yet resolves through
  // its nearest existing ancestor (so a new file, or mkdir -p, is checked too).
  let real = abs, rest = '';
  for (;;) {
    try { real = join(realpathSync(real), rest); break; } catch {
      const parent = dirname(real);
      if (parent === real) break;
      rest = join(real.slice(parent.length + 1), rest);
      real = parent;
    }
  }
  const roots = policy.files.map((r) => { try { return realpathSync(expand(r)); } catch { return null; } }).filter(Boolean) as string[];
  if (!roots.some((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep))) {
    throw new Error(roots.length ? `${p} is outside what boxes may reach (${policy.files.join(', ')})` : 'boxes may not reach files on this computer (ptxp link --allow-files ~)');
  }
  return real;
}

const MAX_READ = 100 * 1024 * 1024;

export async function answer(policy: LinkPolicy, q: LinkRequest, portMap: Map<number, number>): Promise<any> {
  const a = q.args ?? {};
  switch (q.op) {
    case 'info':
      return { hostname: hostname(), user: userInfo().username, home: home(), os: platform(), policy };
    case 'fs.list': {
      const p = allowedPath(policy, a.path ?? '~');
      return readdirSync(p, { withFileTypes: true }).map((e) => {
        let size = 0, mtime = 0;
        try { const st = statSync(join(p, e.name)); size = st.size; mtime = st.mtimeMs; } catch { /* vanished */ }
        return { name: e.name, dir: e.isDirectory(), size, mtime };
      });
    }
    case 'fs.stat': {
      const st = statSync(allowedPath(policy, a.path));
      return { size: st.size, dir: st.isDirectory(), mtime: st.mtimeMs, mode: st.mode & 0o777 };
    }
    case 'fs.read': {
      const p = allowedPath(policy, a.path);
      const st = statSync(p);
      if (st.isDirectory()) throw new Error(`${a.path} is a directory`);
      if (st.size > MAX_READ) throw new Error(`${a.path} is over 100 MB: put it on your home volume instead (pt vol cp)`);
      return { b64: readFileSync(p).toString('base64'), mode: st.mode & 0o777 };
    }
    case 'fs.write': {
      const p = allowedPath(policy, a.path, true);
      mkdirSync(dirname(p), { recursive: true });
      // Strip special mode bits (setuid/setgid/sticky); keep only rwx perms.
      const rawMode = typeof a.mode === 'number' && Number.isFinite(a.mode) ? (a.mode & 0o777) : 0o644;
      writeFileSync(p, Buffer.from(String(a.b64 ?? ''), 'base64'), { mode: rawMode || 0o644 });
      return { path: p };
    }
    case 'fs.mkdir': {
      const p = allowedPath(policy, a.path, true);
      mkdirSync(p, { recursive: true });
      return { path: p };
    }
    case 'open': {
      if (!policy.open) throw new Error('opening links on this computer is not allowed');
      // What a box may open here, on purpose: any web page, also over http, which a dev server on the box speaks, and a mail.
      let url = browserLink(a.url, ['http:', 'mailto:']);
      if (!url) throw new Error(`only http(s) and mailto links open, without a name or password in them: ${shownLink(a.url)}`);
      // A box's localhost:N is this computer's forwarded port.
      url = url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d+))?/i, (_m, s, _h, port) => {
        const p = Number(port || (s.toLowerCase() === 'https://' ? 443 : 80));
        return `${s}localhost:${portMap.get(p) ?? p}`;
      });
      // An error, not a field of the answer: a box with an older CLI prints it too.
      if (await launch(url) !== 'opened') throw new Error(`no browser on your computer opened the link: ${shownLink(url)}`);
      return { url };
    }
    case 'clipboard.copy':
      if (!policy.clipboard) throw new Error('the clipboard is not shared');
      spawnSync(platform() === 'darwin' ? 'pbcopy' : 'xclip', platform() === 'darwin' ? [] : ['-selection', 'clipboard'], { input: String(a.text ?? '') });
      return {};
    case 'clipboard.paste':
      if (!policy.clipboard) throw new Error('the clipboard is not shared');
      return { text: spawnSync(platform() === 'darwin' ? 'pbpaste' : 'xclip', platform() === 'darwin' ? [] : ['-selection', 'clipboard', '-o'], { encoding: 'utf8' }).stdout };
    case 'notify':
      notify(String(a.title ?? 'Platinum'), String(a.body ?? ''));
      return {};
    case 'exec': {
      if (!policy.exec) throw new Error('running commands on this computer is not allowed (ptxp link --allow-exec)');
      const r = spawnSync('/bin/sh', ['-lc', String(a.cmd ?? '')], { cwd: a.cwd ? allowedPath({ ...policy, files: policy.files.length ? policy.files : ['~'] }, a.cwd) : home(), encoding: 'utf8', timeout: 14 * 60_000, maxBuffer: 64 << 20 });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    }
    default:
      throw new Error(`unknown request ${q.op}`);
  }
}

export function notify(title: string, body: string): void {
  if (platform() !== 'darwin') return;
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  spawn('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`], { stdio: 'ignore', detached: true }).unref();
}

// ── the daemon ───────────────────────────────────────────────────────────────

type Where = Pick<Ctx, 'profile' | 'apiUrl'>;
type Linked = Pick<Box, 'id' | 'name'>;

/** The pid of a box's link. Named by API address and box id: two profiles can each have a box called `main`. */
export function pidFile(apiUrl: string, id: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) || id === '.' || id === '..') {
    throw new Error(`invalid box id: ${id}`);
  }
  const api = createHash('sha256').update(apiUrl.replace(/\/+$/, '')).digest('hex').slice(0, 12);
  return join(cfgDir(), `box-link-${api}-${id}.pid`);
}
/** The live process a pid file names. */
function livePid(file: string): number | undefined {
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 1) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch { return undefined; }
}

/** The command line of a process, or undefined when this computer does not show it. */
function commandOf(pid: number): string | undefined {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() || undefined; } catch { /* no /proc here */ }
  return spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() || undefined;
}

/** What a link's command line looks like, first match wins, and what names its box there. Anything else is not a link. */
const FORMS: [RegExp, 'id' | 'name' | 'ptxp'][] = [
  [/ box link (?:.* )?(sbx_\w+)/, 'id'],         // what attach starts
  [/ box link(?= |$)(.*)/, 'name'],              // typed, and all that earlier versions start
  [/ptxp\S*(?: .*)? link (\S+)/, 'ptxp'],        // records the id of its box in link-<name>.id
];
const FLAGS_WITH_VALUE = / (?:--(?:profile|api-url|apiUrl|output|allow-files|allowFiles)|-o)[ =]\S+/g;
/** The box a command line's link is for; an empty one when it names none. A name can have spaces, which a command line does
 *  not tell from the ones between words, so a name is all of the words up to a flag. */
export function linkOf(cmd: string): { by: 'id' | 'name' | 'ptxp'; box: string } | undefined {
  for (const [form, by] of FORMS) {
    const m = form.exec(cmd);
    if (m) return { by, box: by === 'name' ? m[1]!.replace(FLAGS_WITH_VALUE, '').replace(/^( -\S+)+/, '').replace(/ -.*/, '').trim() : m[1]! };
  }
}

/** A link that serves this box (`this`), one that an earlier version of this CLI started for a box of this name without
 *  recording which (`older`), or a live process whose command cannot be read or does not settle it (`unknown`). */
export interface Link { pid: number; file: string; serves: 'this' | 'older' | 'unknown' }

/** The links that serve this box, or can. Earlier versions, and `ptxp`, name the file by the box's name alone. A link that
 *  ended leaves its file, and its number can belong to any process by now: a file whose process is not a link of this
 *  box is removed. */
export function links(apiUrl: string, box: Linked, command = commandOf): Link[] {
  const own = pidFile(apiUrl, box.id), named = join(cfgDir(), `link-${box.name}.pid`);
  return [own, named].flatMap((file): Link[] => {
    const pid = livePid(file);
    if (!pid) return [];
    const cmd = command(pid);
    if (cmd === undefined) return livePid(file) ? [{ pid, file, serves: 'unknown' }] : [];
    const l = linkOf(cmd);
    if (l?.by === 'id' && l.box === box.id) return [{ pid, file, serves: 'this' }];
    if (l?.by === 'name' && ['', box.name, BOX_PREFIX + box.name].includes(l.box)) return [{ pid, file, serves: file === own ? 'this' : 'older' }];
    // Its name is among other words: a second word that was ignored, or a name with a dash. That cannot be told apart.
    if (l?.by === 'name' && `${cmd} `.includes(` ${box.name} `, cmd.indexOf(' box link') + 9)) return [{ pid, file, serves: 'unknown' }];
    if (l?.by === 'ptxp' && file === named) {   // its own file, which it keeps
      try { if (readFileSync(join(cfgDir(), `link-${box.name}.id`), 'utf8').trim() === box.id) return [{ pid, file, serves: 'this' }]; } catch { /* not known to be this box's */ }
      return [];
    }
    if (livePid(file) === pid) rmSync(file, { force: true });
    return [];
  });
}
/** Stops a link; one that is not known to be this box's is left alone. */
export function stopLink(l: Link): void {
  if (l.serves === 'unknown') return;
  process.kill(l.pid);
  // Its own file only: ptxp locks and keeps the one named by the box's name.
  if (l.serves === 'older' || l.file.includes('box-link-')) rmSync(l.file, { force: true });
}
/** The link that keeps another from starting for this box. An older one that may serve another box is stopped instead:
 *  two links to one box take its secret from each other. The other box's next attach starts its own. */
export function linkInPlace(apiUrl: string, box: Linked): Link | undefined {
  const all = links(apiUrl, box), stays = all.find((l) => l.serves === 'this') ?? all.find((l) => l.serves === 'unknown');
  if (!stays) for (const l of all) stopLink(l);
  return stays;
}
export const unknownLink = (l: Link) => `cannot tell whether process ${l.pid}, named in ${termSafe(l.file)}, is this box's link; if it is not, remove that file`;

/** Starts `pt box link <id>` in the background unless one runs, with the profile and API of this command. */
export function ensureLinkDaemon(ctx: Where, box: Linked): void {
  const stays = linkInPlace(ctx.apiUrl, box);
  if (stays?.serves === 'unknown') process.stderr.write(`${unknownLink(stays)}. No link was started\n`);
  if (stays) return;
  mkdirSync(cfgDir(), { recursive: true });
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], 'box', 'link', box.id], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, PLATINUM_PROFILE: ctx.profile, PLATINUM_API_URL: ctx.apiUrl, PT_LINK_DAEMON: '1' },
  });
  child.unref();
}

interface Transport { base: string; token: string; secret: string }

/** Secret on the box, link agent running, private preview minted. */
async function prepare(ctx: Ctx, box: Box): Promise<Transport> {
  const secret = randomBytes(24).toString('base64url');
  const script = [
    'set -e',
    `install -d -m 750 -o root -g dev ${dirname(SECRET_PATH)}`,
    `printf %s '${secret}' > ${SECRET_PATH}.new && chown root:dev ${SECRET_PATH}.new && chmod 640 ${SECRET_PATH}.new && mv ${SECRET_PATH}.new ${SECRET_PATH}`,
    `if ! (exec 3<>/dev/tcp/127.0.0.1/${AGENT_PORT}) 2>/dev/null; then su - dev -c 'nohup ~/.local/bin/pt box link-agent >/tmp/pt-link.log 2>&1 &'; fi`,
    `for i in $(seq 1 50); do (exec 3<>/dev/tcp/127.0.0.1/${AGENT_PORT}) 2>/dev/null && exit 0; sleep 0.1; done; tail -5 /tmp/pt-link.log; exit 1`,
  ].join('\n');
  const r = await exec(ctx, box.id, `bash -c ${JSON.stringify(script)}`);
  if (r.code !== 0) throw new Error(`link agent did not start on ${box.name}: ${(r.stdout + r.stderr).trim().slice(-300)}`);
  const e: any = await ctx.client.post(`/v1/sandboxes/${box.id}/expose`, { port: AGENT_PORT, ttl_seconds: 7 * 86400 });
  if (!e?.url || !e?.token) throw new Error('the link preview came back without a url or token');
  return { base: String(e.url).replace(/\?.*$/, '').replace(/\/+$/, '').replace(/^http/, 'ws'), token: String(e.token), secret };
}

/** The API's own answer that this box is deleted, to a read of the box. Not another 404, a refused key, an outage or a
 *  network error: the box can be there behind those. */
export function boxGone(e: unknown, id: string): boolean {
  return e instanceof ApiError && e.status === 404 && e.code === 'sandbox_not_found' && !!e.path?.endsWith(`/v1/sandboxes/${id}`);
}

export async function runLinkDaemon(ctx: Ctx, box0: Box): Promise<void> {
  const { default: WebSocket } = await import('ws');
  mkdirSync(cfgDir(), { recursive: true });
  // Recorded before the box is woken (by the first channel), which can take minutes: a second terminal then finds this link.
  const record = pidFile(ctx.apiUrl, box0.id);
  writeFileSync(record, String(process.pid));
  let box = box0;
  let end!: () => void;
  const deleted = new Promise<void>((r) => { end = r; });
  const policy = () => readPolicy();
  const portMap = new Map<number, number>();             // box port → local port
  const listeners = new Map<number, Server[]>();          // box port → servers
  let t: Transport | null = null;
  const headers = () => ({ 'x-pt-preview-token': t!.token, 'x-pt-link-secret': t!.secret });

  const MAX_FORWARDED_PORTS = 64;
  const forward = (boxPort: number) => {
    if (!Number.isInteger(boxPort) || boxPort < 1024 || boxPort > 65535 || boxPort === AGENT_PORT) return;
    if (listeners.has(boxPort) || listeners.size >= MAX_FORWARDED_PORTS) return;
    const onConn = (sock: Socket) => {
      if (!t) { sock.destroy(); return; }   // between two connections to the box
      sock.setNoDelay(true);
      sock.pause();
      const ws = new WebSocket(`${t.base}/tcp?port=${boxPort}`, { headers: headers(), perMessageDeflate: false });
      ws.on('open', () => { sock.resume(); });
      sock.on('data', (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); else ws.once('open', () => ws.send(d)); });
      ws.on('message', (d: Buffer) => sock.write(d));
      const end = () => { sock.destroy(); try { ws.close(); } catch { /* closed */ } };
      ws.on('close', end); ws.on('error', end); sock.on('close', end); sock.on('error', end);
    };
    const tryPort = (local: number, attempt: number) => {
      const servers: Server[] = [];
      const v4 = createServer(onConn);
      v4.once('error', () => { if (attempt < 20) tryPort(local + 1, attempt + 1); });
      v4.listen(local, '127.0.0.1', () => {
        servers.push(v4);
        const v6 = createServer(onConn);
        v6.once('error', () => { /* no IPv6 loopback, or taken: v4 is enough */ });
        v6.listen(local, '::1', () => servers.push(v6));
        listeners.set(boxPort, servers);
        portMap.set(boxPort, local);
        const where = local === boxPort ? `localhost:${local}` : `localhost:${local} (box port ${boxPort}; ${boxPort} is busy here)`;
        log(`forwarding ${where}`);
        notify(`Platinum · ${box.name}`, `${where} is ready`);
      });
    };
    tryPort(boxPort, 0);
  };
  const unforward = (boxPort: number) => {
    for (const s of listeners.get(boxPort) ?? []) s.close();
    listeners.delete(boxPort);
    portMap.delete(boxPort);
    log(`stopped forwarding box port ${boxPort}`);
  };

  // One at a time: the channels share it, and a second secret would shut out the first.
  let connecting: Promise<void> | undefined;
  const connect = () => connecting ??= (async () => { box = await wake(ctx, await getBox(ctx, box.id)); t = await prepare(ctx, box); })().finally(() => { connecting = undefined; });

  // Each socket reconnects on its own; a refusal (expired token, new box host) re-prepares.
  const channel = (path: string, onMsg: (d: Buffer, ws: InstanceType<typeof WebSocket>) => void) => {
    let tries = 0;
    const open = async () => {
      try {
        if (!t) await connect();
      } catch (e: any) {
        log(`link: ${termLines(e?.message ?? e)}`);
        if (boxGone(e, box.id)) return end();
        setTimeout(open, Math.min(30_000, 1000 * 2 ** Math.min(tries++, 5)));
        return;
      }
      const ws = new WebSocket(`${t!.base}${path}`, { headers: headers(), perMessageDeflate: false });
      let opened = false;
      ws.on('open', () => { opened = true; tries = 0; log(`${path} connected`); });
      ws.on('message', (d: Buffer) => onMsg(d, ws));
      ws.on('unexpected-response', (_req: unknown, res: { statusCode?: number }) => {
        log(`${path}: ${res.statusCode}`);
        if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404) t = null;
        ws.terminate();   // ws leaves a refused handshake open once this is listened to: `close` never came
      });
      ws.on('error', () => { /* close follows */ });
      ws.once('close', () => {
        if (!opened && tries > 2) t = null;
        setTimeout(open, Math.min(30_000, 500 * 2 ** Math.min(tries++, 6)));
      });
    };
    void open();
  };

  channel('/ports', (d) => {
    let ports: number[] = [];
    try { ports = JSON.parse(d.toString()); } catch { return; }
    const want = new Set(ports);
    for (const p of want) forward(p);
    for (const p of [...listeners.keys()]) if (!want.has(p)) unforward(p);
  });
  channel('/link', (d, ws) => {
    let q: LinkRequest;
    try { q = JSON.parse(d.toString()); } catch { return; }
    answer(policy(), q, portMap).then(
      (result) => ws.send(JSON.stringify({ id: q.id, ok: true, result })),
      (e) => ws.send(JSON.stringify({ id: q.id, ok: false, error: String(e?.message ?? e) })),
    );
  });

  log(`link to ${termSafe(box.name)} (${box.id})`);
  await deleted;
  if (livePid(record) === process.pid) rmSync(record, { force: true });
  log(`${termSafe(box.name)} was deleted: the link has ended`);
  process.exit(0);   // frees the forwarded ports, and the other channel's retry
}

