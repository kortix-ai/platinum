// A browser's open pages, read the way any CDP client reads them: one connection to its CDP URL,
// one Target.getTargets, closed. The guest's CDP proxy serves only WebSocket upgrades (no
// /json/list), so this is the one way to list pages from outside the guest.
//
// Bounded in time (PAGES_TIMEOUT_MS) and in memory (PAGES_MAX_BYTES). The page list is the
// browser's to write (a page sets its own title and URL), and the runtime's WebSocket client
// buffers a message of up to ~128 MiB before handing it over, so this speaks the protocol itself
// over a plain TCP/TLS socket: every byte read is counted, a frame header announcing more than the
// cap ends the read before its payload is buffered, and nothing is kept past the cap.

import { randomBytes } from 'node:crypto';
import { isIP, connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { BrowserCompatError } from './errors';
import type { CdpPage } from './types';

export const PAGES_TIMEOUT_MS = 5000;
/** Every byte the answer may take, frames and handshake included. */
export const PAGES_MAX_BYTES = 1024 * 1024;
const HANDSHAKE_MAX = 16 * 1024;

const unreadable = (why: string) =>
  new BrowserCompatError(503, `the browser's pages could not be read: ${why}`, { code: 'browser_not_ready', retryAfterS: 2 });

/** A masked client frame (RFC 6455 5.3). */
export function clientFrame(payload: Buffer, opcode = 0x1): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

export async function cdpPages(cdpUrl: string, opts: { timeoutMs?: number; maxBytes?: number } = {}): Promise<CdpPage[]> {
  return cdpConverse<CdpPage[]>(cdpUrl, { ...opts, fail: unreadable, tooLargeWhat: 'the page list' },
    (send) => send(1, 'Target.getTargets'),
    (msg) => {
      if (msg?.id !== 1) return undefined;
      if (msg.error) return unreadable(String(msg.error.message ?? 'Target.getTargets failed').slice(0, 200));
      const infos: any[] = Array.isArray(msg.result?.targetInfos) ? msg.result.targetInfos : [];
      return { value: infos.filter((t) => t?.type === 'page')
        .map((t) => ({ id: String(t.targetId), url: String(t.url ?? ''), title: String(t.title ?? '') })) };
    });
}

/**
 * Opens `url` in the browser's first page (a new page when it has none), the way a vendor's
 * "start URL" does: Target.getTargets, attach to the page, Page.navigate, closed once Chromium took
 * the navigation (not once the page loaded). Best effort, as each vendor documents it: resolves
 * true once the navigation is under way, false on any failure, past the byte cap or after
 * `timeoutMs`. Bounded as cdpPages is.
 */
export async function cdpOpen(cdpUrl: string, url: string, opts: { timeoutMs?: number; maxBytes?: number } = {}): Promise<boolean> {
  const failed = (why: string) => new BrowserCompatError(503, `the start URL could not be opened: ${why}`, { code: 'browser_not_ready' });
  return cdpConverse<boolean>(cdpUrl, { ...opts, fail: failed, tooLargeWhat: 'the answer' },
    (send) => send(1, 'Target.getTargets'),
    (msg, send) => {
      if (typeof msg?.id !== 'number') return undefined;
      if (msg.error) return { value: false };
      if (msg.id === 1) {
        const page = (Array.isArray(msg.result?.targetInfos) ? msg.result.targetInfos : []).find((t: any) => t?.type === 'page');
        if (page) send(2, 'Target.attachToTarget', { targetId: String(page.targetId), flatten: true });
        else send(4, 'Target.createTarget', { url });
        return undefined;
      }
      if (msg.id === 2) {
        const sessionId = msg.result?.sessionId;
        if (typeof sessionId !== 'string') return { value: false };
        send(3, 'Page.navigate', { url }, sessionId);
        return undefined;
      }
      if (msg.id === 3) return { value: !msg.result?.errorText };
      if (msg.id === 4) return { value: typeof msg.result?.targetId === 'string' };
      return undefined;
    }).catch(() => false);
}

type Send = (id: number, method: string, params?: Record<string, unknown>, sessionId?: string) => void;

/**
 * One CDP conversation over a plain TCP/TLS socket, bounded in time and bytes (see the top of
 * this file). `start` sends the first command once the upgrade is answered; `onMessage` sees each
 * whole message and returns `{ value }` to end with it, an error to fail with, or undefined to
 * read on.
 */
async function cdpConverse<T>(
  cdpUrl: string,
  opts: { timeoutMs?: number; maxBytes?: number; fail: (why: string) => BrowserCompatError; tooLargeWhat: string },
  start: (send: Send) => void,
  onMessage: (msg: any, send: Send) => { value: T } | BrowserCompatError | undefined,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? PAGES_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? PAGES_MAX_BYTES;
  const fail = opts.fail;
  let u: URL;
  try { u = new URL(cdpUrl); } catch { throw fail('not a CDP URL'); }
  const secure = u.protocol === 'wss:';
  if (!secure && u.protocol !== 'ws:') throw fail('not a CDP WebSocket URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || (secure ? 443 : 80));
  const tooLarge = () => fail(`${opts.tooLargeWhat} is over ${maxBytes} bytes`);

  return await new Promise<T>((resolve, reject) => {
    let done = false;
    let upgraded = false;
    let total = 0;
    let buf: Buffer = Buffer.alloc(0);
    let parts: Buffer[] = [];
    let partsLen = 0;
    const sock: Socket = secure
      ? tlsConnect({ host, port, servername: isIP(host) ? undefined : host })
      : tcpConnect({ host, port });
    const finish = (err: BrowserCompatError | null, value?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(value as T);
    };
    const send: Send = (id, method, params = {}, sessionId) =>
      sock.write(clientFrame(Buffer.from(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))));
    const timer = setTimeout(() => finish(fail(`no answer in ${timeoutMs} ms`)), timeoutMs);
    sock.on('error', (e) => finish(fail(`the CDP connection failed (${e.message})`)));
    sock.on('close', () => finish(fail('the CDP connection closed before an answer')));
    sock.on(secure ? 'secureConnect' : 'connect', () => {
      sock.write(`GET ${u.pathname || '/'}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    sock.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes + HANDSHAKE_MAX) return finish(tooLarge());
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) { if (buf.length > HANDSHAKE_MAX) finish(fail('the CDP endpoint did not answer the upgrade')); return; }
        const status = buf.subarray(0, end).toString('latin1').split('\r\n')[0];
        if (!/^HTTP\/1\.1 101\b/.test(status)) return finish(fail(`the CDP endpoint answered ${status.slice(0, 80)}`));
        upgraded = true;
        buf = buf.subarray(end + 4);
        start(send);
      }
      for (;;) {
        if (done || buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) {
          if (buf.length < 10) return;
          const big = buf.readBigUInt64BE(2);
          if (big > BigInt(maxBytes)) return finish(tooLarge());
          len = Number(big); off = 10;
        }
        // Refused on the header: the payload is never waited for, let alone buffered.
        if (len > maxBytes || partsLen + len > maxBytes) return finish(tooLarge());
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[off - 4 + (i & 3)];
        buf = buf.subarray(off + len);
        if (opcode === 0x8) return finish(fail('the CDP endpoint closed the connection'));
        if (opcode === 0x9) { sock.write(clientFrame(payload, 0xa)); continue; }
        if (opcode === 0xa) continue;
        parts.push(payload);
        partsLen += len;
        if (!fin) continue;
        const text = Buffer.concat(parts).toString('utf8');
        parts = []; partsLen = 0;
        let msg: any;
        try { msg = JSON.parse(text); } catch { continue; }
        const out = onMessage(msg, send);
        if (out instanceof BrowserCompatError) return finish(out);
        if (out) return finish(null, out.value);
      }
    });
  });
}
