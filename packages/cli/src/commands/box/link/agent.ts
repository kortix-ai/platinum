// `pt box link-agent`: runs on the box as dev. docs/internal/ptxp.md "The link".
//
// One HTTP server on :47000, reached from the user's computer through the
// box's private preview URL:
//   /tcp?port=N   raw TCP to 127.0.0.1:N (a forwarded port)
//   /ports        the ports box processes listen on, pushed when they change
//   /link         the computer's request channel (one at a time; the newest wins)
// and a unix socket for processes on the box (`ptxp local …`) whose requests go
// out over /link and come back with the computer's answer.
//
// Every request to :47000 carries the link secret (/run/pt-link/secret) the
// computer wrote there over exec; without it the agent answers 401.
import { createServer, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { AGENT_PORT, SOCKET_PATH, SECRET_PATH, NOT_FORWARDED, type LinkRequest, type LinkResponse } from './protocol';

function secretOk(req: IncomingMessage): boolean {
  let want: Buffer;
  try { want = readFileSync(SECRET_PATH); } catch { return false; }
  const got = Buffer.from(String(req.headers['x-pt-link-secret'] ?? ''));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Listening TCP ports from /proc/net/tcp and tcp6 (state 0A). */
export function listeningPorts(text: string[]): number[] {
  const out = new Set<number>();
  for (const t of text) {
    for (const line of t.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 4 || f[3] !== '0A') continue;
      const port = parseInt(f[1].split(':').pop() ?? '', 16);
      if (port && !NOT_FORWARDED(port)) out.add(port);
    }
  }
  return [...out].sort((a, b) => a - b);
}
function readPorts(): number[] {
  const t: string[] = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) { try { t.push(readFileSync(f, 'utf8')); } catch { /* no v6 */ } }
  return listeningPorts(t);
}

export async function runAgent(): Promise<void> {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let link: WebSocket | null = null;
  let seq = 0;
  const pending = new Map<number, (r: LinkResponse) => void>();

  const http = createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200).end('ok'); return; }
    res.writeHead(404).end();
  });

  http.on('upgrade', (req, sock, head) => {
    if (!secretOk(req)) { sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/tcp') {
      const port = Number(url.searchParams.get('port'));
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === AGENT_PORT) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      const up = connect({ host: '127.0.0.1', port });
      up.once('error', () => sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
      up.once('connect', () => {
        up.removeAllListeners('error');
        wss.handleUpgrade(req, sock, head, (ws) => {
          up.setNoDelay(true);
          ws.on('message', (d: Buffer) => { if (!up.write(d)) ws.pause?.(); });
          up.on('drain', () => ws.resume?.());
          up.on('data', (d) => ws.send(d, { binary: true }));
          const end = () => { try { ws.close(); } catch { /* closed */ } up.destroy(); };
          ws.on('close', end); ws.on('error', end); up.on('close', end); up.on('error', end);
        });
      });
      return;
    }
    if (url.pathname === '/ports') {
      wss.handleUpgrade(req, sock, head, (ws) => {
        let last = '';
        const tick = () => {
          const now = JSON.stringify(readPorts());
          if (now !== last) { last = now; ws.send(now); }
        };
        tick();
        const iv = setInterval(tick, 700);
        ws.on('close', () => clearInterval(iv));
      });
      return;
    }
    if (url.pathname === '/link') {
      wss.handleUpgrade(req, sock, head, (ws) => {
        try { link?.close(4000, 'replaced'); } catch { /* gone */ }
        link = ws;
        ws.on('message', (d: Buffer) => {
          try {
            const r = JSON.parse(d.toString()) as LinkResponse;
            pending.get(r.id)?.(r);
            pending.delete(r.id);
          } catch { /* not ours */ }
        });
        ws.on('close', () => {
          if (link !== ws) return;
          link = null;
          for (const [id, cb] of pending) cb({ id, ok: false, error: 'the computer went away' });
          pending.clear();
        });
      });
      return;
    }
    sock.end('HTTP/1.1 404 Not Found\r\n\r\n');
  });

  // Processes on the box: POST a LinkRequest (without id), get the LinkResponse.
  const local = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const reply = (r: Omit<LinkResponse, 'id'>) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r)); };
      let q: Omit<LinkRequest, 'id'>;
      try { q = JSON.parse(body); } catch { return reply({ ok: false, error: 'bad request' }); }
      if (q.op === 'status') return reply({ ok: true, result: { connected: !!link, ports: readPorts() } });
      if (!link) return reply({ ok: false, error: 'your computer is not connected: open a terminal with `ptxp attach` (or run `ptxp link`) on it' });
      const id = ++seq;
      const t = setTimeout(() => { pending.delete(id); reply({ ok: false, error: 'the computer did not answer in time' }); }, q.op === 'exec' ? 15 * 60_000 : 120_000);
      pending.set(id, (r) => { clearTimeout(t); reply(r); });
      link.send(JSON.stringify({ ...q, id }));
    });
  });
  rmSync(SOCKET_PATH, { force: true });
  local.listen(SOCKET_PATH, () => { try { chmodSync(SOCKET_PATH, 0o600); } catch { /* best effort */ } });
  http.listen(AGENT_PORT, '0.0.0.0');
  process.stderr.write(`link agent on :${AGENT_PORT} and ${SOCKET_PATH}\n`);
  await new Promise(() => {});
}
