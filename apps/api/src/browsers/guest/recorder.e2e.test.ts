// The session recorder (recorder.cjs) run for real: a local Chromium with the guest's switches,
// fingerprint and CDP proxy, a client that does what Playwright does (Runtime on its page), and
// ffmpeg. It proves a page sees nothing of the recorder (its own view of itself, the client's view
// of the browser, and the client's own screencast are the same with the recorder running), that the
// recording is a valid H.264 MP4 of the agent's tab that follows it to a new tab, that a hold ends
// the recording and records nothing until it is released, that a killed recorder's recording is
// kept up to its last whole fragment, that a changing tab is taken at up to MAX_FPS and a still one
// costs no frame, that a page sees no event and draws the same frames through every phase of the
// recorder, and that a guest paused with its memory kept ends the recording where it stopped. The hold and release are the very commands the control plane runs
// (recordingGuest.ts), pointed at a temporary directory.
// Skipped where no Chromium or no ffmpeg is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';
import { holdCmd, releaseCmd, HOLDS_DIR, RELEASE_PAUSE_HOLD_CMD } from '../recordingGuest';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const ffmpeg = Bun.which('ffmpeg'), ffprobe = Bun.which('ffprobe');
const skip = !chrome || !ffmpeg || !ffprobe;
/** A port below Linux's ephemeral range (32768-60999) that nothing listens on now: an outgoing
 *  connection of a test running beside this one takes its local port from that range (#3934). */
function freePort(): number {
  for (let i = 0; i < 50; i++) {
    const p = 28000 + Math.floor(Math.random() * 2000);
    try { const l = Bun.listen({ hostname: '127.0.0.1', port: p, socket: { data() {} } }); l.stop(true); return p; } catch { /* taken */ }
  }
  throw new Error('no free port below the ephemeral range');
}
const PORT = freePort();
let CHROMIUM_PORT = freePort();
while (CHROMIUM_PORT === PORT) CHROMIUM_PORT = freePort();
const root = mkdtempSync(join(tmpdir(), 'pt-rec-e2e-'));
const profile = join(root, 'profile');
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) { try { p.kill(9); } catch { /* gone */ } } rmSync(root, { recursive: true, force: true }); });

// ── the site ────────────────────────────────────────────────────────────────

const PAGES: Record<string, string> = {
  '/still': '<title>still</title><body style="margin:0;background:#0000ff"><h1 style="color:#fff">still</h1></body>',
  '/anim': '<title>anim</title><body style="margin:0;background:#fff"><div id=b style="width:300px;height:300px;background:#ff0000;position:absolute"></div>'
    + '<script>let x=0;setInterval(()=>{x=(x+9)%900;b.style.left=x+"px"},50)</script></body>',
  '/probe': '<title>probe</title><body><p>probe</p></body>',
  // Busy: its main thread blocked 1.8 s in every 2, each time followed by a move of its own URL.
  '/busy': '<title>busy</title><body style="background:#ff0000"><script>let n=0;setInterval(()=>{const e=Date.now()+1800;while(Date.now()<e);history.replaceState(null,"","/busy?n="+(++n))},2000);</script></body>',
  '/blue': '<title>blue</title><body style="margin:0;background:#0000ff"><h1 style="color:#fff">blue</h1></body>',
  // A tab that moves itself without pause (it changes its URL every 300 ms, as a background page
  // may), red, and counts the animation frames it is given while it reads itself as hidden.
  '/red': '<title>red</title><body style="margin:0;background:#ff0000"><h1>red</h1><script>'
    + 'window.__hiddenRaf=0;let n=0;(function f(){if(document.hidden)__hiddenRaf++;requestAnimationFrame(f)})();'
    + 'setInterval(()=>history.replaceState(null,"","/red?n="+(++n)),300);</script></body>',
  // Logs every event a page gets when it is shown, hidden, focused or resized, and the time of
  // every animation frame it draws (it redraws on each, so the recorder casts, then polls it).
  '/observer': '<title>observer</title><body style="margin:0;background:#fff"><div id=b style="width:200px;height:200px;background:#0a0;position:absolute"></div><script>'
    + 'window.__log=[];window.__raf=[];let x=0;'
    + 'const L=(e)=>()=>__log.push([e+":"+document.visibilityState,performance.now()]);'
    + 'for(const e of ["visibilitychange","freeze","resume"])document.addEventListener(e,L(e),true);'
    + 'for(const e of ["focus","blur","resize","pagehide","pageshow"])window.addEventListener(e,L(e),true);'
    + 'visualViewport.addEventListener("resize",L("vv-resize"));visualViewport.addEventListener("scroll",L("vv-scroll"));'
    + 'matchMedia("(orientation: landscape)").addEventListener("change",L("mq-change"));'
    + 'const f=(t)=>{__raf.push(t);x=(x+7)%900;b.style.left=x+"px";requestAnimationFrame(f)};requestAnimationFrame(f);'
    + '</script></body>',
};
let site: ReturnType<typeof Bun.serve>;

// ── a CDP client through the proxy ──────────────────────────────────────────

type Client = { send: (m: string, p?: object, s?: string) => Promise<any>; events: any[]; close: () => void };
async function client(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); const events: any[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, events, close: () => w.close() };
}

// ── the recorder ────────────────────────────────────────────────────────────

const RECORDER = join(import.meta.dir, 'recorder.cjs');
type Recorder = { dir: string; proc: ReturnType<typeof Bun.spawn>; stop: (sig?: number) => Promise<void> };
/** For the tests of the frame rates: the CPU-pressure backoff out of reach. It reads the machine's
 *  /proc/pressure/cpu, which on a shared test machine is other jobs' (52% on 2026-12-04, when every
 *  rate test read the 1 fps POLL_FPS); the rates are what they measure. The page-view test keeps it,
 *  as a guest does. */
const CALM = { busyPressure: 2 };

async function startRecorder(name: string, extra: object = {}, dir = join(root, name), nodeArgs: string[] = []): Promise<Recorder> {
  mkdirSync(dir, { recursive: true });
  const cfg = join(root, `${name}.json`);
  // Its holds directory and the "installed" marker the control plane's hold command looks for (guestCmd).
  mkdirSync(`${dir}-holds`, { recursive: true });
  writeFileSync(`${dir}-rec.js`, '// the recorder is installed');
  // Chunks every 1.5 s, whatever their size, so the tests see several (the real recorder waits for 16 KiB).
  // Its private-contexts directory of its own (none exists until a test makes it), never the machine's.
  writeFileSync(cfg, JSON.stringify({ dir, holdsDir: `${dir}-holds`, privateDir: `${dir}-private`, chromiumPort: CHROMIUM_PORT, chunkMs: 1500, minChunkBytes: 0, ffmpeg, ...extra }));
  rmSync(join(dir, '.ready'), { force: true });
  // Its own process group, so a kill takes its ffmpeg too.
  // Its log beside its directory, for a failure to show.
  const proc = Bun.spawn(['setsid', 'node', ...nodeArgs, RECORDER, cfg], { stdout: Bun.file(`${dir}.log`), stderr: 'inherit' });
  procs.push(proc);
  for (let i = 0; i < 100 && !existsSync(join(dir, '.ready')); i++) await Bun.sleep(100);
  expect(existsSync(join(dir, '.ready'))).toBe(true);
  return {
    dir, proc,
    stop: async (sig = 15) => { try { process.kill(-proc.pid, sig); } catch { /* gone */ } await proc.exited; },
  };
}
const recorderLog = (dir: string) => { try { return readFileSync(`${dir}.log`, 'utf8').trim().split('\n').slice(-8).join(' | '); } catch { return ''; } };
/** The time (s from its start) of every frame in an MP4. */
function frameTimes(file: string): number[] {
  const r = Bun.spawnSync([ffprobe!, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
  return r.stdout.toString().trim().split('\n').filter(Boolean).map(Number).sort((a, b) => a - b);
}
/** A control-plane command (recordingGuest.ts) run here against recorder `dir`'s files. */
const guestCmd = (cmd: string[], dir: string) => cmd.map((a) => a === '/var/lib/pt-browser-launch/rec.js' ? `${dir}-rec.js`
  : a === HOLDS_DIR ? `${dir}-holds` : a === '/var/lib/pt-recorder/held' ? join(dir, 'held') : a);
const recordings = (dir: string) => readdirSync(dir).filter((n) => /^\d{13}-[0-9a-z]{4}$/.test(n)).sort();
const meta = (dir: string, id: string) => JSON.parse(readFileSync(join(dir, id, 'meta.json'), 'utf8'));
/** The recording's chunks joined: the MP4 the control plane serves. */
function mp4Of(dir: string, id: string): string {
  const chunks = readdirSync(join(dir, id)).filter((f) => /^\d{6}\.m4s$/.test(f)).sort();
  const out = join(root, `${id}.mp4`);
  writeFileSync(out, Buffer.concat(chunks.map((c) => readFileSync(join(dir, id, c)))));
  return out;
}
function probe(file: string): { codec: string; width: number; height: number; frames: number; duration: number } {
  const r = Bun.spawnSync([ffprobe!, '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames:format=duration', '-of', 'json', file]);
  const j = JSON.parse(r.stdout.toString());
  const s = j.streams[0];
  return { codec: s.codec_name, width: s.width, height: s.height, frames: Number(s.nb_read_frames), duration: Number(j.format.duration) };
}
/** The average colour of the frame shown at `t` seconds (ffmpeg scales it to one pixel). */
function colourAt(file: string, t: number): [number, number, number] {
  const r = Bun.spawnSync([ffmpeg!, '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const b = r.stdout;
  return [b[0], b[1], b[2]];
}
const run = (cmd: string[]) => Bun.spawnSync(cmd).exitCode;

let agent: Client;
let tab = '';
let session = '';

beforeAll(async () => {
  if (skip) return;
  site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(PAGES[new URL(req.url).pathname] ?? 'not found', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const env = { ...process.env, ...fingerprintEnv(fingerprintFor('rec-e2e', { country: 'US' }, version)) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${CHROMIUM_PORT}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(CHROMIUM_PORT), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Client | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await client(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  agent = c!;
  const { targetInfos } = await agent.send('Target.getTargets');
  tab = targetInfos.find((t: any) => t.type === 'page').targetId;
  ({ sessionId: session } = await agent.send('Target.attachToTarget', { targetId: tab, flatten: true }));
  await agent.send('Runtime.enable', {}, session);
  await agent.send('Page.enable', {}, session);
}, 30_000);

const go = async (path: string) => { await agent.send('Page.navigate', { url: `http://127.0.0.1:${site.port}${path}` }, session); await Bun.sleep(400); };

// What a page can learn about itself, and what the client sees of the browser.
const SELF = `(async () => {
  let hit = 0; const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { hit++; return ''; };
  console.log(new Error('a')); console.log({ e: new Error('b') });
  Error.prepareStackTrace = was;
  const raf = await new Promise((r) => { let n = 0; const f = () => { n++; requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(() => r(n), 1000); });
  return {
    hit, raf, globals: Object.getOwnPropertyNames(window).length, symbols: Object.getOwnPropertySymbols(window).length,
    scripts: document.scripts.length, frames: window.frames.length, resources: performance.getEntriesByType('resource').length,
    hidden: document.hidden, visibility: document.visibilityState, focus: document.hasFocus(), webdriver: navigator.webdriver,
    size: [innerWidth, innerHeight, outerWidth, outerHeight, screen.width, screen.height, screen.availHeight, devicePixelRatio],
    ua: navigator.userAgent,
  };
})()`;
async function look() {
  await go('/probe');
  const before = agent.events.length;
  await agent.send('Page.reload', {}, session);
  await Bun.sleep(600);
  const created = agent.events.slice(before).filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === session);
  // The page's own world, and any other: the recorder reads visibility in an isolated world of its
  // own, which a client with Runtime enabled is told of (type "isolated"), and a page never sees.
  const contexts = created.filter((e) => e.params.context.auxData?.isDefault).length;
  const others = created.filter((e) => !e.params.context.auxData?.isDefault).map((e) => e.params.context.auxData?.type);
  const self = (await agent.send('Runtime.evaluate', { expression: SELF, awaitPromise: true, returnByValue: true }, session)).result.value;
  const targets = (await agent.send('Target.getTargets')).targetInfos.map((t: any) => `${t.type}:${t.url}`).sort();
  return { self, contexts, others, targets };
}

test.skipIf(skip)('a page sees nothing of the recorder: its view of itself, the client\'s view of the browser and its screencast are the same', async () => {
  const without = await look();
  const r = await startRecorder('stealth');
  await go('/anim');
  await Bun.sleep(1500);
  const withIt = await look();
  // The client's own screencast still gets frames beside the recorder's.
  await go('/anim');
  await agent.send('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 640, maxHeight: 400 }, session);
  let frames = 0;
  for (let i = 0; i < 40 && frames < 3; i++) {
    await Bun.sleep(100);
    for (const e of agent.events.splice(0)) if (e.method === 'Page.screencastFrame' && e.sessionId === session) { frames++; await agent.send('Page.screencastFrameAck', { sessionId: e.params.sessionId }, session); }
  }
  await agent.send('Page.stopScreencast', {}, session);
  await r.stop();
  const recs = recordings(r.dir);
  if (!recs.length) console.log(`[recorder e2e] no recording; the recorder said: ${recorderLog(r.dir)}`);
  expect(recs.length).toBeGreaterThanOrEqual(1);
  console.log(`[recorder e2e] page view without/with recorder: raf ${without.self.raf}/${withIt.self.raf}, page contexts ${without.contexts}/${withIt.contexts} (isolated beside them ${without.others.length}/${withIt.others.length}), `
    + `targets ${without.targets.length}/${withIt.targets.length}; client screencast frames beside it: ${frames}; recordings: ${recs.length}`);

  const { raf: rafWithout, ...selfWithout } = without.self;
  const { raf: rafWith, ...selfWith } = withIt.self;
  expect(selfWith).toEqual(selfWithout);
  expect(withIt.self.hit).toBe(0);
  // The page keeps drawing at its own rate (60 Hz, give or take a frame or two of timer jitter).
  expect(Math.abs(rafWith - rafWithout)).toBeLessThanOrEqual(6);
  expect(withIt.contexts).toBe(without.contexts);
  expect(withIt.others.every((t: string) => t === 'isolated')).toBe(true);
  expect(withIt.targets).toEqual(without.targets);
  expect(frames).toBeGreaterThanOrEqual(3);
}, 60_000);

test.skipIf(skip)('the recording is an H.264 MP4 of the agent\'s tab, following it to a new tab, timed as it happened', async () => {
  await go('/probe');
  const r = await startRecorder('follow');
  const t0 = Date.now();
  await go('/anim');
  await Bun.sleep(3000);
  const { targetId } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/still` });
  await Bun.sleep(2500);
  await r.stop();
  const wall = (Date.now() - t0) / 1000;
  await agent.send('Target.closeTarget', { targetId });
  const [id] = recordings(r.dir);
  const m = meta(r.dir, id!);
  expect(m.end_reason).toBe('stopped');
  expect(m.chunks).toBeGreaterThanOrEqual(2);
  const file = mp4Of(r.dir, id!);
  const p = probe(file);
  console.log(`[recorder e2e] follow: ${JSON.stringify(p)} over ${wall.toFixed(1)} s, ${m.chunks} chunks, ${m.bytes} bytes, ${m.frames} frames`);
  expect(p.codec).toBe('h264');
  expect(p.width % 2 + p.height % 2).toBe(0);
  expect(p.width).toBeLessThanOrEqual(1280);
  expect(p.height).toBeLessThanOrEqual(800);
  expect(p.frames).toBeGreaterThanOrEqual(10);
  expect(Math.abs(p.duration - wall)).toBeLessThan(1.5);
  // The animation's frames are red on white; the last frame is the new tab's blue.
  const [rr, , bb] = colourAt(file, 1.5);
  expect(rr).toBeGreaterThan(bb);
  const [r2, , b2] = colourAt(file, p.duration - 0.2);
  expect(b2).toBeGreaterThan(200);
  expect(r2).toBeLessThan(60);
}, 60_000);

test.skipIf(skip)('a hold ends the recording and nothing is recorded until it is released; released, a new recording starts', async () => {
  await go('/anim');
  const r = await startRecorder('hold');
  await Bun.sleep(1500);
  const asHere = (cmd: string[]) => guestCmd(cmd, r.dir);
  const held = run(asHere(holdCmd({ until: Date.now() + 60_000, reason: 'handoff', nonce: 'hnd_e2e' }, 10)));
  expect(held).toBe(0);
  const [first] = recordings(r.dir);
  // Acknowledged only once the recording is ended and all in chunks.
  expect(meta(r.dir, first!).end_reason).toBe('handoff');
  expect(existsSync(join(r.dir, first!, 'open.part'))).toBe(false);
  await Bun.sleep(2000);
  expect(recordings(r.dir)).toEqual([first!]);
  expect(run(asHere(releaseCmd('hnd_e2e')))).toBe(0);
  expect(existsSync(join(`${r.dir}-holds`, 'hnd_e2e.json'))).toBe(false);
  for (let i = 0; i < 30 && recordings(r.dir).length < 2; i++) await Bun.sleep(100);
  expect(recordings(r.dir).length).toBe(2);
  // A recorder that is not installed acknowledges nothing and holds nothing: exit 2.
  rmSync(`${r.dir}-rec.js`);
  expect(run(asHere(holdCmd({ until: Date.now() + 60_000, reason: 'paused', nonce: 'p2' }, 1)))).toBe(2);
  await r.stop();
  expect(probe(mp4Of(r.dir, first!)).codec).toBe('h264');
}, 60_000);

test.skipIf(skip)('a recorder killed mid-recording keeps it to its last whole fragment; the next start ends it as interrupted', async () => {
  await go('/anim');
  const dir = join(root, 'crash');
  const r = await startRecorder('crash', { chunkMs: 60_000 }, dir);
  await Bun.sleep(3000);
  const [id] = recordings(dir);
  expect(existsSync(join(dir, id!, 'open.part'))).toBe(true);
  await r.stop(9);
  const r2 = await startRecorder('crash', { chunkMs: 60_000 }, dir);
  await r2.stop();
  const m = meta(dir, id!);
  expect(m.end_reason).toBe('interrupted');
  expect(m.ended_at).toBeGreaterThan(m.started_at);
  expect(existsSync(join(dir, id!, 'open.part'))).toBe(false);
  const p = probe(mp4Of(dir, id!));
  console.log(`[recorder e2e] after a kill: ${JSON.stringify(p)}, ${m.chunks} chunks`);
  expect(p.codec).toBe('h264');
  expect(p.frames).toBeGreaterThanOrEqual(3);
}, 60_000);

test.skipIf(skip)('a changing tab is taken at up to MAX_FPS; a still one is written once, then only as keepalives', async () => {
  await go('/anim');
  const r = await startRecorder('rate', { ...CALM, maxFps: 5, stillMs: 2000, sustainedMs: 60_000 });
  await Bun.sleep(4000);
  const stillAt = Date.now();
  await go('/still');
  await Bun.sleep(6000);
  await r.stop();
  const [id] = recordings(r.dir);
  const m = meta(r.dir, id!);
  // Frame times from the MP4 itself, split where the tab went still (and settled, 0.5 s later).
  const split = (stillAt - m.started_at) / 1000;
  const times = frameTimes(mp4Of(r.dir, id!));
  const moving = times.filter((t) => t < split - 0.2 && t >= 0.2).length / ((split - 0.4));
  const still = times.filter((t) => t > split + 0.5);
  console.log(`[recorder e2e] rate: ${moving.toFixed(1)} frames a second while the page drew 20 a second (cap 5); ${still.length} frames in the ${((m.ended_at - stillAt) / 1000 - 0.5).toFixed(1)} s after it went still: ${JSON.stringify(still.map((t) => +(t - split).toFixed(1)))}`);
  expect(moving).toBeGreaterThanOrEqual(3.5);
  expect(moving).toBeLessThanOrEqual(5.5);
  // Still: a keepalive every 5 s and the stop's last frame; nothing per screenshot.
  expect(still.length).toBeLessThanOrEqual(3);
}, 30_000);

test.skipIf(skip)('a tab that changes without pause for SUSTAINED_MS is taken at SUSTAINED_FPS', async () => {
  await go('/anim');
  const r = await startRecorder('sustained', { ...CALM, maxFps: 5, sustainedFps: 2, sustainedMs: 1500 });
  await Bun.sleep(6000);
  await r.stop();
  const [id] = recordings(r.dir);
  const times = frameTimes(mp4Of(r.dir, id!));
  const rate = (a: number, b: number) => times.filter((t) => t >= a && t < b).length / (b - a);
  console.log(`[recorder e2e] sustained: ${rate(0.2, 1.4).toFixed(1)} frames a second in its first 1.5 s, ${rate(2.5, 5.5).toFixed(1)} after`);
  expect(rate(0.2, 1.4)).toBeGreaterThanOrEqual(3.5);
  expect(rate(2.5, 5.5)).toBeGreaterThanOrEqual(1.5);
  expect(rate(2.5, 5.5)).toBeLessThanOrEqual(2.7);
}, 30_000);

// ── what a page can observe, with and without the recorder, through every phase of it ──────────

/** One run of the same script, with or without the recorder: the agent opens /observer (it redraws
 *  on every frame); the recorder (if any) attaches and takes it at MAX_FPS, is held and released as a
 *  handoff does, follows the agent to a new tab and back, and stops. The page's own record of its
 *  events and animation frames comes back, cut by phase in page time. */
async function observe(withRecorder: boolean) {
  await go('/observer');
  const t = async () => (await agent.send('Runtime.evaluate', { expression: 'performance.now()', returnByValue: true }, session)).result.value as number;
  const phases: Record<string, [number, number]> = {};
  const phase = async (name: string, ms: number) => { const a = await t(); await Bun.sleep(ms); phases[name] = [a, await t()]; };
  const name = `observe-${withRecorder ? 'with' : 'without'}`;
  const attachAt = await t();
  const r = withRecorder ? await startRecorder(name, { maxFps: 5 }) : null;
  phases.attach = [attachAt, await t()];
  await phase('first second', 1000);
  await phase('recording', 2000);
  const asHere = (cmd: string[]) => guestCmd(cmd, r!.dir);
  const holdAt = await t();
  if (r) expect(run(asHere(holdCmd({ until: Date.now() + 60_000, reason: 'handoff', nonce: 'obs' }, 10)))).toBe(0);
  await phase('held', 1500);
  phases.held![0] = holdAt;
  if (r) expect(run(asHere(releaseCmd('obs')))).toBe(0);
  await phase('released', 1500);
  // The agent's own tab switch: the recorder follows it to the new tab and back.
  const switchAt = await t();
  const { targetId } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/still` });
  await Bun.sleep(1500);
  await agent.send('Target.closeTarget', { targetId });
  await Bun.sleep(300);
  await agent.send('Target.activateTarget', { targetId: tab });
  await phase('followed back', 1500);
  const switchEnd = await t();
  const detachAt = await t();
  if (r) await r.stop();
  await phase('stopped', 800);
  phases.stopped![0] = detachAt;
  const page = (await agent.send('Runtime.evaluate', {
    expression: 'JSON.stringify({ log: __log, raf: __raf, visibility: document.visibilityState, focus: document.hasFocus() })', returnByValue: true,
  }, session)).result.value;
  const { log, raf, visibility, focus } = JSON.parse(page) as { log: [string, number][]; raf: number[]; visibility: string; focus: boolean };
  const frames: Record<string, { fps: number; p99: number; max: number }> = {};
  for (const [k, [a, b]] of Object.entries(phases)) {
    if (k === 'attach' || k === 'followed back') continue;
    const ts = raf.filter((x) => x >= a && x <= b);
    const gaps = ts.slice(1).map((x, i) => x - ts[i]!).sort((p, q) => p - q);
    frames[k] = { fps: Math.round((ts.length - 1) / ((b - a) / 1000)), p99: Math.round(gaps[Math.floor(gaps.length * 0.99)] ?? 0), max: Math.round(gaps[gaps.length - 1] ?? 0) };
  }
  const within = (a: number, b: number) => log.filter(([, at]) => at >= a && at <= b).map(([e]) => e);
  return {
    // Only the recorder acts: it attaches, records, is held and released, and detaches.
    quiet: [...within(phases.attach![0], phases.released![1]), ...within(phases.stopped![0], phases.stopped![1])],
    // The agent switches tabs: its own events, whose focus and blur order headless Chromium varies.
    switched: within(switchAt, switchEnd), all: log.map(([e]) => e),
    frames, visibility, focus, recordings: r ? recordings(r.dir).length : 0,
    frameCount: r ? recordings(r.dir).reduce((n, id) => n + meta(r.dir, id).frames, 0) : 0,
  };
}

test.skipIf(skip)('a page sees no event and draws the same frames while the recorder attaches, records, is held and released, follows tabs and detaches', async () => {
  const without = await observe(false);
  const withIt = await observe(true);
  console.log(`[recorder e2e] page events without: ${JSON.stringify(without.all)}; with: ${JSON.stringify(withIt.all)}; while only the recorder acted: without ${without.quiet.length}, with ${withIt.quiet.length}`);
  console.log(`[recorder e2e] animation frames per phase (fps, p99 gap ms, max gap ms) without: ${JSON.stringify(without.frames)}`);
  console.log(`[recorder e2e] animation frames per phase (fps, p99 gap ms, max gap ms) with:    ${JSON.stringify(withIt.frames)}; recordings ${withIt.recordings}, ${withIt.frameCount} frames taken`);
  // It recorded: two recordings (the hold split them), and frames in them.
  expect(withIt.recordings).toBe(2);
  expect(withIt.frameCount).toBeGreaterThanOrEqual(8);
  // While only the recorder acted, the page got no event at all: no visibility, focus, blur,
  // resize, freeze or lifecycle event, with it or without it.
  expect(withIt.quiet).toEqual([]);
  expect(without.quiet).toEqual([]);
  // The agent's tab switch: the same visibility changes (focus and blur order varies run to run
  // without the recorder too), and the page ends as visible and as focused.
  const vis = (l: string[]) => l.filter((e) => e.startsWith('visibilitychange'));
  expect(vis(withIt.switched)).toEqual(vis(without.switched));
  expect([withIt.visibility, withIt.focus]).toEqual([without.visibility, without.focus]);
  // The page draws at its own rate in every phase: within 10% of the run without, and no frame it
  // waits for longer than one missed vsync more than without.
  for (const k of Object.keys(without.frames)) {
    const a = without.frames[k]!, b = withIt.frames[k]!;
    expect(`${k}: ${b.fps} fps`).toBe(Math.abs(b.fps - a.fps) <= Math.max(6, a.fps * 0.1) ? `${k}: ${b.fps} fps` : `${k}: ${a.fps} fps`);
    expect(b.p99).toBeLessThanOrEqual(Math.max(a.p99, 17) + 17);
  }
}, 90_000);

test.skipIf(skip)('a guest paused with its memory kept: the stepped clock ends the recording where it stopped, and a pause\'s hold is dropped', async () => {
  // The host steps a memory-restored guest's frozen wall clock (host-agent guestSyncClock); here a
  // preload moves the recorder's Date.now by the offset in a file, which is what the step looks like
  // from inside: the wall clock jumps, the monotonic one does not.
  const shift = join(root, 'clock-offset');
  const shim = join(root, 'clock-shim.cjs');
  writeFileSync(shim, `const fs = require('fs'); const real = Date.now; let off = 0, at = 0;
Date.now = () => { const t = real(); if (t - at > 50) { at = t; try { off = Number(fs.readFileSync(${JSON.stringify(shift)}, 'utf8')) || 0; } catch { off = 0; } } return t + off; };`);
  writeFileSync(shift, '0');
  await go('/anim');
  const dir = join(root, 'step');
  const r = await startRecorder('step', { chunkMs: 1000 }, dir, ['--require', shim]);
  await Bun.sleep(2500);
  // A pause hold as pauseBrowser leaves it (the recorder acknowledges it), then the "resume".
  const asHere = (cmd: string[]) => guestCmd(cmd, dir);
  // First a step with no hold (the idle timeout and the maximum run time stop a guest without one).
  const before = Date.now();
  writeFileSync(shift, String(3_600_000));
  await Bun.sleep(2500);
  const [first, second] = recordings(dir);
  const m1 = meta(dir, first!);
  expect(m1.end_reason).toBe('interrupted');
  // It ends where the guest's clock was before the step, not an hour later.
  expect(m1.ended_at).toBeGreaterThanOrEqual(before - 1000);
  expect(m1.ended_at).toBeLessThanOrEqual(before + 1000);
  expect(second).toBeDefined();
  expect(meta(dir, second!).started_at).toBeGreaterThanOrEqual(before + 3_600_000);
  // Then a pause's hold, acknowledged, and a second step within its life (in the recorder's clock,
  // now an hour ahead): that stop is over, so the hold no longer holds and it records again at once.
  // The file stays (root's directory); the resume's RELEASE_PAUSE_HOLD_CMD removes it.
  expect(run(asHere(holdCmd({ until: Date.now() + 3 * 3_600_000, reason: 'paused', nonce: 'p01step' }, 10)))).toBe(0);
  writeFileSync(shift, String(7_200_000));
  for (let i = 0; i < 40 && recordings(dir).length < 3; i++) await Bun.sleep(100);
  expect(recordings(dir).length).toBe(3);
  expect(existsSync(join(`${dir}-holds`, 'p01step.json'))).toBe(true);
  expect(run(asHere(RELEASE_PAUSE_HOLD_CMD))).toBe(0);
  expect(existsSync(join(`${dir}-holds`, 'p01step.json'))).toBe(false);
  // A handoff's hold is not lifted by a step: a person may still be typing.
  expect(run(asHere(holdCmd({ until: Date.now() + 5 * 3_600_000, reason: 'handoff', nonce: 'hnd_step' }, 10)))).toBe(0);
  writeFileSync(shift, String(10_800_000));
  await Bun.sleep(2000);
  expect(recordings(dir).length).toBe(3);
  await r.stop();
  const p = probe(mp4Of(dir, first!));
  console.log(`[recorder e2e] clock step: first recording ${JSON.stringify(p)} ended ${m1.ended_at - before} ms from the step, ${recordings(dir).length} recordings`);
  expect(p.codec).toBe('h264');
  expect(p.duration).toBeLessThan(10);
}, 60_000);

// ── review fixes: never a background tab, holds from the first instant, a deleted directory ──────

/** Each frame of an MP4: its time (s) and its average colour. */
function framesOf(file: string): { t: number; rgb: [number, number, number] }[] {
  const times = frameTimes(file);
  const r = Bun.spawnSync([ffmpeg!, '-v', 'error', '-i', file, '-vf', 'scale=1:1', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const b = r.stdout;
  return times.map((t, i) => ({ t, rgb: [b[i * 3]!, b[i * 3 + 1]!, b[i * 3 + 2]!] as [number, number, number] }));
}

/** The agent opens a red tab that keeps moving itself, then a blue one in front of it: what the red
 *  one counted of animation frames while hidden, and (with the recorder) every frame recorded after
 *  the blue one opened. */
async function backgroundTab(withRecorder: boolean) {
  await go('/blue');
  const r = withRecorder ? await startRecorder(`bgtab-${Date.now()}`) : null;
  await Bun.sleep(800);
  const { targetId: red } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/red` });
  await Bun.sleep(1200);
  const blueAt = Date.now();
  const { targetId: blue } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/blue` });
  await Bun.sleep(6000);
  if (r) await r.stop();
  const { sessionId: rs } = await agent.send('Target.attachToTarget', { targetId: red, flatten: true });
  const hiddenRaf = (await agent.send('Runtime.evaluate', { expression: 'window.__hiddenRaf', returnByValue: true }, rs)).result.value as number;
  await agent.send('Target.closeTarget', { targetId: blue });
  await agent.send('Target.closeTarget', { targetId: red });
  await agent.send('Target.activateTarget', { targetId: tab });
  if (!r) return { hiddenRaf, after: [] as { t: number; rgb: [number, number, number] }[], log: '' };
  const after: { t: number; rgb: [number, number, number] }[] = [];
  for (const id of recordings(r.dir)) {
    const m = meta(r.dir, id);
    for (const f of framesOf(mp4Of(r.dir, id))) if (m.started_at + f.t * 1000 > blueAt + 700) after.push(f);
  }
  return { hiddenRaf, after, log: recorderLog(r.dir) };
}

test.skipIf(skip)('a background tab that keeps moving itself is never recorded, and never drawn while it is hidden', async () => {
  const without = await backgroundTab(false);
  const withIt = await backgroundTab(true);
  const red = withIt.after.filter((f) => f.rgb[0] > 150 && f.rgb[2] < 100).length;
  const blue = withIt.after.filter((f) => f.rgb[2] > 150 && f.rgb[0] < 100).length;
  console.log(`[recorder e2e] background tab: animation frames it ran while hidden without/with the recorder ${without.hiddenRaf}/${withIt.hiddenRaf}; frames after the front tab opened: ${blue} blue (front), ${red} red (background)`);
  expect(withIt.hiddenRaf).toBe(without.hiddenRaf);
  expect(red).toBe(0);
  expect(blue).toBeGreaterThanOrEqual(1);
}, 60_000);

test.skipIf(skip)('holds are in force from the first instant: a handoff\'s outlives a pause\'s release and a restart; a pause\'s from another boot holds nothing', async () => {
  await go('/anim');
  const dir = join(root, 'holds-e2e');
  mkdirSync(`${dir}-holds`, { recursive: true });
  // Before the recorder runs: an active handoff's hold (no boot) and a pause's from a boot before this one.
  writeFileSync(join(`${dir}-holds`, 'hnd_live.json'), JSON.stringify({ until: Date.now() + 600_000, reason: 'handoff', nonce: 'hnd_live', boot: '' }));
  writeFileSync(join(`${dir}-holds`, 'p01old.json'), JSON.stringify({ until: Date.now() + 600_000, reason: 'paused', nonce: 'p01old', boot: 'a-boot-before-this-one' }));
  const r = await startRecorder('holds-e2e', {}, dir);
  await Bun.sleep(2000);
  expect(recordings(dir)).toEqual([]);
  // A pause during the handoff, its hold lifted by the resume: the handoff's still holds.
  expect(run(guestCmd(holdCmd({ until: Date.now() + 120_000, reason: 'paused', nonce: 'p01now' }, 5), dir))).toBe(0);
  expect(run(guestCmd(RELEASE_PAUSE_HOLD_CMD, dir))).toBe(0);
  expect(readdirSync(`${dir}-holds`).sort()).toEqual(['hnd_live.json']);
  await Bun.sleep(1500);
  expect(recordings(dir)).toEqual([]);
  // The guest stops under it and starts again (a pause that did not keep memory): still nothing.
  await r.stop(9);
  const r2 = await startRecorder('holds-e2e', {}, dir);
  await Bun.sleep(2000);
  expect(recordings(dir)).toEqual([]);
  // The handoff ends: recording starts.
  expect(run(guestCmd(releaseCmd('hnd_live'), dir))).toBe(0);
  for (let i = 0; i < 40 && recordings(dir).length < 1; i++) await Bun.sleep(100);
  console.log(`[recorder e2e] holds: nothing recorded for 5.5 s under a handoff's hold across a pause's release and a restart; recordings after it ended: ${recordings(dir).length}`);
  expect(recordings(dir).length).toBe(1);
  await r2.stop();
}, 60_000);

test.skipIf(skip)('a recording deleted under the recorder ends there, and the next one starts; the recorder keeps running', async () => {
  await go('/anim');
  const r = await startRecorder('deleted', { chunkMs: 500 });
  await Bun.sleep(2000);
  const [first] = recordings(r.dir);
  expect(first).toBeDefined();
  rmSync(join(r.dir, first!), { recursive: true, force: true });
  for (let i = 0; i < 50 && recordings(r.dir).length < 1; i++) await Bun.sleep(100);
  await Bun.sleep(1500);
  const alive = r.proc.exitCode === null;
  const after = recordings(r.dir);
  console.log(`[recorder e2e] deleted under it: alive ${alive}, recordings after ${JSON.stringify(after)}; it said: ${recorderLog(r.dir).split(' | ').filter((l) => /deleted|exited|Error/.test(l)).join(' | ')}`);
  expect(alive).toBe(true);
  expect(after.length).toBe(1);
  expect(after[0]).not.toBe(first);
  expect(recorderLog(r.dir)).toContain('its directory was deleted');
  await r.stop();
  expect(probe(mp4Of(r.dir, after[0]!)).codec).toBe('h264');
}, 30_000);

test.skipIf(skip)('a restricted browser records only the tabs its CDP clients may use: not one on a private address', async () => {
  await go('/anim');
  const r = await startRecorder('restricted', { restricted: true, filterFile: join(import.meta.dir, 'cdp-filter.cjs') });
  await Bun.sleep(2500);
  const onPrivate = recordings(r.dir).length;
  await agent.send('Page.navigate', { url: 'data:text/html,<body style="margin:0;background:%230000ff"><h1>public</h1></body>' }, session);
  for (let i = 0; i < 40 && recordings(r.dir).length < 1; i++) await Bun.sleep(100);
  console.log(`[recorder e2e] restricted: recordings while the tab was on 127.0.0.1 ${onPrivate}, after it moved to a data: page ${recordings(r.dir).length}`);
  expect(onPrivate).toBe(0);
  expect(recordings(r.dir).length).toBe(1);
  await r.stop();
}, 30_000);

/** Frames recorded between two wall times, a second each, from every recording in `dir`. */
function rateBetween(dir: string, from: number, to: number): number {
  let n = 0;
  for (const id of recordings(dir)) {
    const m = meta(dir, id);
    for (const t of frameTimes(mp4Of(dir, id))) if (m.started_at + t * 1000 >= from && m.started_at + t * 1000 < to) n++;
  }
  return n / ((to - from) / 1000);
}

test.skipIf(skip)('a busy hidden tab with newer activity does not slow the recording of the visible one', async () => {
  await go('/blue');
  const r = await startRecorder('busy', { ...CALM, maxFps: 5, sustainedMs: 60_000 });
  // Another site, so another renderer: its busy main thread is not the visible tab's.
  const { targetId: busy } = await agent.send('Target.createTarget', { url: `http://localhost:${site.port}/busy` });
  await Bun.sleep(500);
  const { targetId: front } = await agent.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/anim` });
  const from = Date.now() + 1500;
  await Bun.sleep(7500);
  const to = Date.now();
  await r.stop();
  await agent.send('Target.closeTarget', { targetId: front });
  await agent.send('Target.closeTarget', { targetId: busy });
  await agent.send('Target.activateTarget', { targetId: tab });
  const rate = rateBetween(r.dir, from, to);
  console.log(`[recorder e2e] busy hidden tab: the visible animating tab recorded at ${rate.toFixed(1)} frames a second (cap 5)`);
  expect(rate).toBeGreaterThanOrEqual(3);
}, 40_000);

test.skipIf(skip)('a popup window a page opens and keeps moving does not take the recording from the agent\'s tab', async () => {
  await go('/blue');
  const r = await startRecorder('popup');
  await Bun.sleep(800);
  const openAt = Date.now();
  await agent.send('Runtime.evaluate', { expression: "window.open('/red', 'pt-popup', 'popup,width=500,height=400'); 1", returnByValue: true }, session);
  await Bun.sleep(6000);
  await r.stop();
  const popup = (await agent.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page' && t.url.includes('/red'));
  const after: { t: number; rgb: [number, number, number] }[] = [];
  for (const id of recordings(r.dir)) {
    const m = meta(r.dir, id);
    for (const f of framesOf(mp4Of(r.dir, id))) if (m.started_at + f.t * 1000 > openAt + 700) after.push(f);
  }
  if (popup) await agent.send('Target.closeTarget', { targetId: popup.targetId });
  await agent.send('Target.activateTarget', { targetId: tab });
  const red = after.filter((f) => f.rgb[0] > 150 && f.rgb[2] < 100).length;
  const blue = after.filter((f) => f.rgb[2] > 150 && f.rgb[0] < 100).length;
  console.log(`[recorder e2e] popup: opened ${!!popup} (opener ${popup?.openerId ? 'set' : 'none'}); frames after it opened: ${blue} blue (the agent's tab), ${red} red (the popup)`);
  expect(popup?.openerId).toBeTruthy();
  expect(red).toBe(0);
  expect(blue).toBeGreaterThanOrEqual(1);
}, 30_000);

/** What saved logins' component does (browsers/credentialGuest.ts, pt-private-contexts-v1): on Chromium's
 *  own port, a browser context of its own, named in the recorder's private directory when `name`, then
 *  a red tab in it, in front, for 5 s. The recorder is stopped after; then the frames recorded once
 *  that tab was open are counted and the context is disposed. */
async function contextTab(r: Recorder, name: boolean): Promise<{ red: number; blue: number }> {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${CHROMIUM_PORT}/json/version`)).json() as any;
  const own = await client(webSocketDebuggerUrl);
  const { browserContextId: ctx } = await own.send('Target.createBrowserContext', { disposeOnDetach: false });
  if (name) { mkdirSync(`${r.dir}-private`, { recursive: true }); writeFileSync(join(`${r.dir}-private`, ctx), ''); }
  const openAt = Date.now();
  await own.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/red`, browserContextId: ctx });
  await Bun.sleep(5000);
  await r.stop();
  const frames: { t: number; rgb: [number, number, number] }[] = [];
  for (const id of recordings(r.dir)) {
    const m = meta(r.dir, id);
    for (const f of framesOf(mp4Of(r.dir, id))) if (m.started_at + f.t * 1000 > openAt + 700) frames.push(f);
  }
  await own.send('Target.disposeBrowserContext', { browserContextId: ctx });
  own.close();
  return { red: frames.filter((f) => f.rgb[0] > 150 && f.rgb[2] < 100).length, blue: frames.filter((f) => f.rgb[2] > 150 && f.rgb[0] < 100).length };
}

test.skipIf(skip)('a private browser context of the browser\'s own is never recorded; a context a client made is', async () => {
  await go('/blue');
  // A context the agent's client could have made (Playwright's newContext()): its newest visible tab is recorded.
  const r1 = await startRecorder('ctx-public');
  await Bun.sleep(1500);
  const pub = await contextTab(r1, false);
  // The same, named private before its tab opens: the login tab is never recorded, the agent's tab still is.
  const r2 = await startRecorder('ctx-private');
  await Bun.sleep(1500);
  const priv = await contextTab(r2, true);
  await agent.send('Target.activateTarget', { targetId: tab });
  console.log(`[recorder e2e] contexts: a client's context ${pub.red} red frames (its tab) and ${pub.blue} blue; a private context ${priv.red} red and ${priv.blue} blue (the agent's tab)`);
  expect(pub.red).toBeGreaterThanOrEqual(1);
  expect(priv.red).toBe(0);
  expect(priv.blue).toBeGreaterThanOrEqual(1);
}, 40_000);

test.skipIf(skip)('a still tab keeps every frame at its own time: the first, a keepalive and the last', async () => {
  await go('/blue');
  const r = await startRecorder('still');
  await Bun.sleep(6500);
  await r.stop();
  const [id] = recordings(r.dir);
  const m = meta(r.dir, id!);
  const times = frameTimes(mp4Of(r.dir, id!));
  const wall = (m.ended_at - m.started_at) / 1000;
  console.log(`[recorder e2e] still tab: ${m.frames} frames written, ${times.length} in the MP4 at ${JSON.stringify(times.map((t) => +t.toFixed(2)))}; ${wall.toFixed(2)} s recorded`);
  expect(times.length).toBe(m.frames);
  expect(times.length).toBeGreaterThanOrEqual(3);
  expect(Math.abs(times[times.length - 1]! - wall)).toBeLessThan(0.3);
}, 30_000);

test.skipIf(skip)('a chunk is closed at CHUNK_MS only once it holds 16 KiB: only a recording\'s last may be smaller', async () => {
  await go('/blue');
  const r = await startRecorder('minchunk', { chunkMs: 500, minChunkBytes: 16 * 1024 });
  await Bun.sleep(4000);
  const [id] = recordings(r.dir);
  const before = readdirSync(join(r.dir, id!)).filter((f) => /^\d{6}\.m4s$/.test(f));
  await r.stop();
  const after = readdirSync(join(r.dir, id!)).filter((f) => /^\d{6}\.m4s$/.test(f)).sort();
  const sizes = after.map((f) => readFileSync(join(r.dir, id!, f)).length);
  console.log(`[recorder e2e] min chunk: a still tab for 4 s at a 500 ms CHUNK_MS closed ${before.length} chunks; at its end ${after.length}, of ${JSON.stringify(sizes)} bytes`);
  expect(before.length).toBe(0);
  expect(after.length).toBe(1);
  expect(probe(mp4Of(r.dir, id!)).codec).toBe('h264');
}, 30_000);
