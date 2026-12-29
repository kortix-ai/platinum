// Child process for terminalEarlyKeys.int.test.ts.
//
// Boots the REAL server with a fake host-agent on the other end of the terminal
// tunnel: a TLS listener on 127.0.0.1 that speaks the aec-pty upgrade exactly as
// hosts/host-agent/cmd/host-agent/vsockrpc.go does (101, then the in-VM agent's
// length-prefixed ack frame, then raw bytes) and records every byte the control
// plane sends after the request. The WebSocket client sends its first line in
// the same tick as `open`, which is what a client on the CP box does — the case
// that lost every keystroke on bench (0 of 9).
//
// Prints one JSON line per probe; the parent asserts on them.
import postgres from 'postgres';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A host's vsock-proxy cert, minted the way infra/scripts/setup-vsock-rpc.sh does.
const dir = mkdtempSync(join(tmpdir(), 'pt-term-early-'));
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
  '-keyout', join(dir, 'host.key'), '-out', join(dir, 'host.crt'), '-days', '2',
  '-subj', '/CN=pt-term-early', '-addext', 'subjectAltName=IP:127.0.0.1',
  '-addext', 'basicConstraints=critical,CA:TRUE',
], { stdio: 'ignore' });
const cert = readFileSync(join(dir, 'host.crt'));
const key = readFileSync(join(dir, 'host.key'));
writeFileSync(join(dir, 'ca.pem'), cert);

type Session = { request: string; after: string; afterBeforeReady: string; over: boolean };
const sessions: Session[] = [];
const ACK = (() => {
  const body = new TextEncoder().encode('{"ok":true,"exit_code":0}');
  const f = new Uint8Array(4 + body.length);
  new DataView(f.buffer).setUint32(0, body.length);
  f.set(body, 4);
  return f;
})();

const fakeHost = Bun.listen<{ head: string; upgraded: boolean; s: Session }>({
  hostname: '127.0.0.1',
  port: 0,
  tls: { cert, key },
  socket: {
    open(sock) { sock.data = { head: '', upgraded: false, s: { request: '', after: '', afterBeforeReady: '', over: false } }; sessions.push(sock.data.s); },
    close(sock) { sock.data.s.over = true; },
    data(sock, chunk) {
      const st = sock.data;
      if (!st.upgraded) {
        st.head += new TextDecoder().decode(chunk);
        const end = st.head.indexOf('\r\n\r\n');
        if (end < 0) return;
        st.s.request = st.head.slice(0, end + 4);
        // Anything already behind the request was sent before the 101 existed.
        st.s.afterBeforeReady += st.head.slice(end + 4);
        st.s.after += st.head.slice(end + 4);
        st.upgraded = true;
        // The real host dials the guest and sends {"op":"pty"} first; the agent's
        // ack and the shell's prompt arrive a few ms later.
        setTimeout(() => {
          sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: aec-pty\r\nConnection: Upgrade\r\n\r\n');
          sock.write(ACK);
          sock.write('$ ');
        }, 5);
        return;
      }
      st.s.after += new TextDecoder().decode(chunk);
    },
  },
});

process.env.PORT = '0';
process.env.PT_VSOCK_PROXY_CA = join(dir, 'ca.pem');
process.env.PT_VSOCK_PROXY_PORT = String(fakeHost.port);
process.env.PT_VSOCK_PROXY_TOKEN = 'term-early-proxy-token';

const pg = postgres(process.env.DATABASE_URL!, { max: 4 });
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./factories');
const ORG = await makeOrg(pg);
const TPL = await makeTemplate(pg);
const HOST = await makeHost(pg, { state: 'ready' });
await pg`UPDATE hosts SET public_ip = '127.0.0.1', internal_ip = NULL WHERE id = ${HOST}`;
const VM = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
await pg`UPDATE sandboxes SET runtime = 'microvm' WHERE id = ${VM}`;
const keepRunning = () => pg`UPDATE sandboxes SET state = 'running' WHERE id = ${VM}`;

const srv = (await import('../server')).default as { port: number };
await Bun.sleep(1500);

async function probe(label: string, firstLine: string, opts: { delayMs: number; paste?: number }) {
  await keepRunning();
  const before = sessions.length;
  const url = `ws://127.0.0.1:${srv.port}/v1/sandboxes/${VM}/terminal?token=${encodeURIComponent(process.env.ADMIN_TOKEN!)}`;
  const closed = await new Promise<{ code: number; reason: string; prompt: boolean }>((resolve) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let prompt = false;
    let settled = false;
    const done = (v: { code: number; reason: string; prompt: boolean }) => { if (!settled) { settled = true; try { ws.close(); } catch {} resolve(v); } };
    const send = () => {
      try {
        ws.send(firstLine);
        if (opts.paste) ws.send('P'.repeat(opts.paste) + '|PASTE_END\n');
        ws.send('echo LATE_MARKER\n');
      } catch {}
    };
    ws.onopen = () => (opts.delayMs > 0 ? setTimeout(send, opts.delayMs) : send());
    ws.onmessage = (e: any) => {
      const t = typeof e.data === 'string' ? e.data : new TextDecoder().decode(new Uint8Array(e.data));
      if (t.includes('$ ')) prompt = true;
    };
    ws.onclose = (e: any) => done({ code: e.code, reason: e.reason ?? '', prompt });
    ws.onerror = () => {};
    setTimeout(() => done({ code: -2, reason: 'timeout', prompt }), 3000);
  });
  const s = sessions[before];
  const after = s?.after ?? '';
  console.log(`PROBE ${JSON.stringify({
    label,
    tunnel: !!s,
    request: (s?.request ?? '').split('\r\n')[0],
    firstLineDelivered: after.includes(firstLine),
    lateDelivered: after.includes('LATE_MARKER'),
    inOrder: after.indexOf(firstLine) >= 0 && after.indexOf(firstLine) < after.indexOf('LATE_MARKER'),
    pasteDelivered: opts.paste ? after.includes('P'.repeat(opts.paste) + '|PASTE_END') : null,
    sentBeforeReady: (s?.afterBeforeReady ?? '').length,
    prompt: closed.prompt,
  })}`);
}

// The client on the CP box: the first frame lands while the CP is still dialling.
await probe('same-tick', 'echo EARLY_SAME_TICK\n', { delayMs: 0 });
await probe('same-tick-2', 'echo EARLY_SAME_TICK_2\n', { delayMs: 0 });
// The client 36 ms away: the tunnel is already up, so this always worked.
await probe('late-client', 'echo EARLY_LATE_CLIENT\n', { delayMs: 300 });
// A 1 MiB paste as soon as the shell is there: more than one socket write takes.
await probe('paste', 'echo BEFORE_PASTE\n', { delayMs: 300, paste: 1024 * 1024 });

// A client that has gone before its terminal has reached the guest. The connect is held where it cannot be made slow
// from outside: at its start, by the table the host is looked up in, and at its end, by the call itself.
const pub = `late${process.pid}`, token = `pt_live_${pub}_${'0'.repeat(32)}`;
await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${`key_${pub}`}, ${ORG}, ${`pt_live_${pub}`}, ${createHash('sha256').update(token).digest('hex')}, '["*"]'::jsonb, 'late')`;
const { sandboxHoldStats } = await import('../sandboxHolds');
const connect = Bun.connect, every = globalThis.setInterval, stop = globalThis.clearInterval, pings = new Set<unknown>();
globalThis.setInterval = ((f: any, ms: number, ...a: any[]) => { const t = every(f, ms, ...a); if (ms === 25_000) pings.add(t); return t; }) as typeof setInterval;
globalThis.clearInterval = ((t: any) => { pings.delete(t); stop(t); }) as typeof clearInterval;
let made = 0;
async function leaves(label: string, slow: boolean) {
  await keepRunning();
  const before = sessions.length, calls = made;
  let connected!: () => void;
  const reached = new Promise<void>((done) => { connected = done; });
  (Bun as any).connect = async (o: any) => { made++; const s = await connect(o); connected(); if (slow) await Bun.sleep(700); return s; };
  let free = () => {};
  if (!slow) await new Promise<void>((locked) => { void pg.begin(async (tx) => { await tx`LOCK TABLE hosts IN ACCESS EXCLUSIVE MODE`; locked(); await new Promise<void>((r) => { free = r; }); }); });
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/v1/sandboxes/${VM}/terminal`, { headers: { authorization: `Bearer ${token}` } } as any);
  await new Promise<void>((r, no) => { ws.onopen = () => r(); ws.onclose = (e: any) => no(new Error(`refused: ${e.code} ${e.reason}`)); });
  if (slow) await reached; else await Bun.sleep(300);
  const held = sandboxHoldStats().total, timers = pings.size;
  await new Promise<void>((r) => { ws.onclose = () => r(); ws.close(); });
  free();
  await Bun.sleep(1500);
  console.log(`PROBE ${JSON.stringify({ label, held, timers, connects: made - calls, guestsLeft: sessions.slice(before).filter((s) => !s.over).length, heldAfter: sandboxHoldStats().total, timersAfter: pings.size })}`);
  (Bun as any).connect = connect;
}
await leaves('gone-before', false);
await leaves('gone-during', true);

await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${VM}`;
await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
await pg`DELETE FROM templates WHERE id = ${TPL}`;
await pg`DELETE FROM hosts WHERE id = ${HOST}`;
await cleanupOrg(pg, ORG);
await pg.end();
fakeHost.stop(true);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
