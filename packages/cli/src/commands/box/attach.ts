// `ptxp attach`: this terminal window, on the box.
//
// The same transport as the dashboard's Tabs: a raw byte pipe over the
// /terminal WebSocket, with the size set from the guest side (stty before tmux
// starts, then `tmux resize-window` over exec on every SIGWINCH), so typing
// rides one socket and a resize never injects bytes into the stream.
//
// Each window is a tmux session `tab-<id>` owned by `dev`. A dropped
// connection reconnects to the same session; closing the window (SIGHUP)
// ends it, like a local terminal. `--keep` leaves it running for later.
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../../context';
import { paint, termLines } from '../../output';
import { terminalWsUrl } from '../sandbox';
import { type Box, exec, getBox, rememberBox, wake } from './api';

export const TMUX = 'tmux -S /tmp/tmux-1000/default';

export function newTabId(): string {
  return randomBytes(3).toString('hex');
}

export async function listTabs(ctx: Ctx, box: Box): Promise<string[]> {
  const r = await exec(ctx, box.id, `${TMUX} ls -F '#{session_name}' 2>/dev/null || true`, 15_000);
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('tab-'));
}

export interface AttachOpts { tab?: string; keep?: boolean; quietBanner?: boolean }

/** Resolves with the exit code once the session ends or the user leaves. */
export async function attach(ctx: Ctx, box0: Box, opts: AttachOpts = {}): Promise<number> {
  const { default: WebSocket } = await import('ws');
  const session = 'tab-' + (opts.tab ?? newTabId()).replace(/^tab-/, '').replace(/[^A-Za-z0-9_-]/g, '');
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
  const out = process.stdout;
  const tty = !!stdin.isTTY;
  const size = () => ({ cols: Math.max(2, out.columns || 80), rows: Math.max(2, out.rows || 24) });

  let box = box0;
  if (box.state !== 'running') {
    process.stderr.write(paint.dim(`waking ${box.name}…`));
    box = await wake(ctx, box);
    process.stderr.write('\r\x1b[K');
  }

  rememberBox(box);
  let ended = false;
  let leaving = false;
  let ws: InstanceType<typeof WebSocket> | null = null;
  let attempts = 0;
  let opened = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

  const restore = () => {
    try { if (tty) stdin.setRawMode?.(false); } catch { /* gone */ }
    stdin.pause();
    if (tty) out.write('\x1b[0m\x1b[?1049l\x1b[?25h');
  };
  process.on('exit', restore);

  const pushSize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const { cols, rows } = size();
      exec(ctx, box.id, `${TMUX} resize-window -t ${session} -x ${cols} -y ${rows} 2>/dev/null; true`, 10_000).catch(() => {});
    }, 120);
  };

  const onData = (d: Buffer) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(d); };

  return await new Promise<number>((resolve) => {
    const finish = async (code: number, msg?: string) => {
      if (ended) return;
      ended = true;
      restore();
      process.off('SIGWINCH', pushSize);
      try { ws?.close(); } catch { /* closed */ }
      if (msg) process.stderr.write(msg);
      if (leaving && !opts.keep) await exec(ctx, box.id, `${TMUX} kill-session -t ${session} 2>/dev/null; true`, 10_000).catch(() => {});
      resolve(code);
    };

    // The window closed: end the session with it (unless --keep).
    for (const sig of ['SIGHUP', 'SIGTERM'] as const) process.once(sig, () => { leaving = true; void finish(0); });

    const connect = () => {
      const { cols, rows } = size();
      ws = new WebSocket(terminalWsUrl(ctx, box.id, box.raw), { headers: { authorization: `Bearer ${ctx.token}` } });
      let revealed = false;
      let pending: Buffer[] = [];
      // Hide the init line's echo until tmux takes the screen (or 2 s pass).
      const reveal = () => {
        if (revealed) return;
        revealed = true;
        const all = Buffer.concat(pending);
        pending = [];
        const i = all.indexOf('\x1b[?1049h');
        out.write(i >= 0 ? all.subarray(i) : all);
      };
      const revealTimer = setTimeout(reveal, 2000);

      ws.on('open', () => {
        opened = true;
        attempts = 0;
        if (tty) stdin.setRawMode?.(true);
        stdin.resume();
        stdin.removeListener('data', onData);
        stdin.on('data', onData);
        ws!.send(
          `export TERM=xterm-256color; stty cols ${cols} rows ${rows} 2>/dev/null; ` +
          `exec su - dev -c "tmux new-session -A -s ${session} \\; set -g status off \\; set -w window-size manual \\; resize-window -x ${cols} -y ${rows}"\n`,
        );
        setTimeout(pushSize, 600);
      });
      ws.on('message', (data: Buffer) => {
        if (revealed) { out.write(data); return; }
        pending.push(Buffer.from(data));
        if (Buffer.concat(pending).includes('\x1b[?1049h')) { clearTimeout(revealTimer); reveal(); }
      });
      ws.on('close', (code: number) => {
        clearTimeout(revealTimer);
        if (ended) return;
        // 1000 = the shell exited (tmux detached or the session ended): done.
        if (code === 1000) { leaving = false; void finish(0); return; }
        // Never connected at all (a cached box that stopped, moved or is gone): look it up once.
        if (!opened && attempts === 0) {
          attempts++;
          getBox(ctx, box.id).then((b) => wake(ctx, b)).then((b) => { box = b; rememberBox(b); connect(); },
            (e) => void finish(1, paint.red(`\r\n✗ ${box.name}: ${termLines(e?.message ?? e)}\n`)));
          return;
        }
        // Anything else is the network or a restarting API: come back to the same session.
        if (++attempts > 30) { void finish(1, paint.red(`\r\n✗ lost ${box.name}; your session is still there: ptxp attach ${box.name} --tab ${session}\n`)); return; }
        out.write(paint.dim(`\r\n… reconnecting to ${box.name} (${attempts})\r\n`));
        // A box that went to sleep meanwhile is woken first.
        setTimeout(() => {
          getBox(ctx, box.id).then((b) => (b.state === 'running' ? b : wake(ctx, b))).then((b) => { box = b; }, () => {}).finally(connect);
        }, Math.min(5000, 300 * attempts));
      });
      ws.on('error', () => { /* close follows */ });
    };

    process.on('SIGWINCH', pushSize);
    if (!opts.quietBanner) process.stderr.write(paint.dim(`⬡ ${box.name} · ${session}\n`));
    connect();
  });
}
