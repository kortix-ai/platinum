// The display stream on the real display server: Xtigervnc started with the headful supervisor's
// own command line (image.ts HEADFUL_DISPLAY), the guest bridge (screen.cjs) in front of it. Every
// viewer reaches Xvnc through the bridge, so Xvnc sees one peer: viewers that close before the RFB
// handshake (a drawer closed, a network dropped) must never get that peer blacklisted, or every
// later viewer is refused and falls back to the screencast for good.
// Skipped where no Xtigervnc is found (PT_TEST_XVNC, or on the PATH).
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HEADFUL_SUPERVISOR, guestFiles } from '../image';

const xvnc = process.env.PT_TEST_XVNC ?? Bun.which('Xtigervnc');
const dir = mkdtempSync('/tmp/pt-xvnc-');
const SOCKET = join(dir, 'rfb');
const procs: { kill: () => void }[] = [];
let port = 0;

/** The supervisor's Xtigervnc arguments, on a display and a socket of this test's. */
export function displayArgs(display: string, socket: string): string[] {
  const line = guestFiles(HEADFUL_SUPERVISOR)['display.sh'].split('\n').find((l) => l.includes(' Xtigervnc '))!;
  const args = line.slice(line.indexOf(' Xtigervnc ') + ' Xtigervnc '.length).trim().split(/\s+/);
  return args.map((a) => (a === ':1' ? display : a === '/run/pt-browser/screen/rfb' ? socket : a));
}

beforeAll(async () => {
  if (!xvnc) return;
  let n = 90;
  while (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) n++;
  procs.push(Bun.spawn([xvnc, ...displayArgs(`:${n}`, SOCKET)], { stdout: 'ignore', stderr: 'ignore' }));
  for (let i = 0; i < 100 && !existsSync(SOCKET); i++) await Bun.sleep(50);
  const js = `const s=require('http').createServer();s.on('upgrade',(q,c)=>c.end('HTTP/1.1 418 x\\r\\n\\r\\n'));`
    + `s.listen(0,'127.0.0.1',()=>console.log('port',s.address().port));`;
  const p = Bun.spawn(['node', '-e', js], {
    env: { ...process.env, NODE_OPTIONS: `--require=${join(import.meta.dir, 'screen.cjs')}`, PT_SCREEN_SOCKET: SOCKET }, stdout: 'pipe', stderr: 'inherit',
  });
  procs.push(p);
  const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
  let out = '';
  while (!/port (\d+)/.test(out)) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value); }
  port = Number(/port (\d+)/.exec(out)?.[1]);
});
afterAll(() => { for (const p of procs) p.kill(); rmSync(dir, { recursive: true, force: true }); });

/** A viewer through the bridge: its first `n` RFB bytes, after sending `send` once it has the greeting. */
async function viewer(opts: { abort: boolean }): Promise<number[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/.pt/screen`, ['binary']);
  ws.binaryType = 'arraybuffer';
  const got: number[] = [];
  let wake = () => {};
  ws.onmessage = (e) => { got.push(...new Uint8Array(e.data as ArrayBuffer)); wake(); };
  const closed = new Promise<void>((r) => { ws.onclose = () => { r(); wake(); }; });
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const until = async (n: number) => { for (let i = 0; i < 100 && got.length < n; i++) await Promise.race([new Promise<void>((r) => { wake = r; }), Bun.sleep(50)]); };
  await until(12);
  if (opts.abort) { ws.close(); await closed; return got; }
  ws.send(new TextEncoder().encode('RFB 003.008\n'));
  await until(13);
  await until(12 + 1 + got[12]! || 13);
  ws.close();
  return got;
}

test.skipIf(!xvnc)('twelve viewers that close before the handshake, and the next one is still offered security type None', async () => {
  for (let i = 0; i < 12; i++) {
    const g = await viewer({ abort: true });
    expect(new TextDecoder().decode(Uint8Array.from(g.slice(0, 12)))).toBe('RFB 003.008\n');
    await Bun.sleep(50);
  }
  const g = await viewer({ abort: false });
  // A blacklisted peer is offered no security type (0, then a reason); this one gets [None].
  console.log(`[xvnc e2e] after 12 aborted viewers the next is offered ${JSON.stringify(g.slice(12, 14))}`);
  expect(g.slice(12, 14)).toEqual([1, 1]);
}, 30_000);
