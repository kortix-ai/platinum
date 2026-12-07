// Live-view measurement harness: one page, three transports, the same counters and probe.
//   cdp   CDP screencast over a (live-link) CDP WebSocket: JPEG frames, Input.dispatchKeyEvent.
//   rfb   RFB (VNC) over a WebSocket, decoded by noVNC 1.6: KeyEvent input.
//   h264  H.264 access units over a WebSocket, decoded by WebCodecs: xdotool input (guest).
// window.H is driven by run.mjs through Playwright.
import RFB from './novnc/core/rfb.js';
import Display from './novnc/core/display.js';

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const S = { kind: null, frames: 0, bytes: 0, msgs: 0, presents: [], sample: null, lastLum: null, waiters: [], firstFrame: null, err: null };
window.S = S;

// Every WebSocket's received bytes, whoever opened it (noVNC opens its own).
const NativeWS = window.WebSocket;
window.WebSocket = function (url, protos) {
  const ws = protos === undefined ? new NativeWS(url) : new NativeWS(url, protos);
  ws.addEventListener('message', (e) => {
    S.msgs++;
    const d = e.data;
    S.bytes += typeof d === 'string' ? d.length : (d.byteLength ?? d.size ?? 0);
  });
  return ws;
};
window.WebSocket.prototype = NativeWS.prototype;
Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

function lumAt(c2d, x, y) {
  const d = c2d.getImageData(Math.round(x), Math.round(y), 1, 1).data;
  return (d[0] + d[1] + d[2]) / 3;
}
function samplePoint(w, h) {
  const sp = S.sample ?? { fx: 0.5, fy: 0.5 };
  return sp.fx !== undefined ? { x: sp.fx * w, y: sp.fy * h } : sp;
}
function presented(lum) {
  const t = performance.now();
  S.frames++;
  S.presents.push(t);
  if (S.firstFrame === null) S.firstFrame = t;
  if (lum !== undefined) {
    S.lastLum = lum;
    for (const w of S.waiters.splice(0)) { if (Math.abs(lum - w.from) > 100) w.res(t); else S.waiters.push(w); }
  }
}

// ── cdp ──────────────────────────────────────────────────────────────────────
let cdp = null;
async function connectCdp(url, o) {
  const ws = new WebSocket(url);
  let id = 0; const pend = new Map();
  const call = (method, params = {}, sessionId) => new Promise((res) => {
    const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  let sid = null, busy = false, latest = null;
  const draw = async () => {
    if (busy || !latest) return;
    busy = true;
    const p = latest; latest = null;
    try {
      const bin = Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bin], { type: 'image/jpeg' }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
      ctx.drawImage(bmp, 0, 0); bmp.close();
      const sp = samplePoint(canvas.width, canvas.height);
      presented(lumAt(ctx, sp.x, sp.y));
    } catch (e) { S.err = String(e); }
    busy = false;
    if (latest) draw();
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Page.screencastFrame') {
      // Ack at once, as the dashboard does: Chromium keeps at most a couple in flight.
      ws.send(JSON.stringify({ id: ++id, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId }, sessionId: m.sessionId }));
      latest = m.params; draw();
    }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const t = await call('Target.getTargets');
  const page = (t.result?.targetInfos ?? []).find((x) => x.type === 'page' && x.attached !== undefined && !x.url.startsWith('chrome'))
    ?? (t.result?.targetInfos ?? []).find((x) => x.type === 'page');
  const a = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  sid = a.result.sessionId;
  await call('Page.startScreencast', o.screencast ?? { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 }, sid);
  cdp = { ws, call, sid };
}
async function keyCdp(k) {
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: `Key${k.toUpperCase()}`, text: k, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) }, cdp.sid);
  cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: `Key${k.toUpperCase()}`, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0) }, cdp.sid);
}

// ── rfb ──────────────────────────────────────────────────────────────────────
let rfb = null;
const origFlip = Display.prototype.flip;
Display.prototype.flip = function (fromQueue) {
  const queued = this._renderQ.length !== 0 && !fromQueue;
  const damaged = this._damageBounds.left < this._damageBounds.right && this._damageBounds.top < this._damageBounds.bottom;
  const r = origFlip.call(this, fromQueue);
  if (!queued && damaged && S.kind === 'rfb') {
    const t = this._target.getContext('2d', { willReadFrequently: true });
    const sp = samplePoint(this._fbWidth, this._fbHeight);
    presented(lumAt(t, sp.x, sp.y));
  }
  return r;
};
async function connectRfb(url, o) {
  const div = document.getElementById('v');
  canvas.style.display = 'none';
  rfb = new RFB(div, url, { wsProtocols: o.wsProtocols ?? ['binary'], credentials: o.credentials ?? {} });
  rfb.viewOnly = false;
  rfb.scaleViewport = false;
  rfb.qualityLevel = o.quality ?? 6;
  rfb.compressionLevel = o.compression ?? 2;
  rfb.addEventListener('credentialsrequired', () => rfb.sendCredentials(o.credentials ?? { password: '' }));
  rfb.addEventListener('disconnect', (e) => { S.err = `disconnect clean=${e.detail.clean}`; });
  await new Promise((res, rej) => {
    rfb.addEventListener('connect', res, { once: true });
    setTimeout(() => rej(new Error('rfb connect timeout')), 20000);
  });
}
function keyRfb(k) { rfb.sendKey(k.charCodeAt(0), `Key${k.toUpperCase()}`); }

// ── h264 ─────────────────────────────────────────────────────────────────────
let h = null;
async function connectH264(url, o) {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  let configured = false, n = 0;
  const dec = new VideoDecoder({
    output: (f) => {
      if (canvas.width !== f.displayWidth) { canvas.width = f.displayWidth; canvas.height = f.displayHeight; }
      ctx.drawImage(f, 0, 0); f.close();
      const sp = samplePoint(canvas.width, canvas.height);
      presented(lumAt(ctx, sp.x, sp.y));
    },
    error: (e) => { S.err = String(e); },
  });
  ws.onmessage = (e) => {
    const b = new Uint8Array(e.data);
    const au = b.subarray(8);
    // NAL types present: 7 SPS, 5 IDR.
    let key = false, sps = null;
    for (let i = 0; i + 4 < au.length; i++) {
      if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
        const t = au[i + 3] & 31;
        if (t === 5) key = true;
        if (t === 7 && !sps) sps = au.subarray(i + 4, i + 7);
      }
    }
    if (!configured) {
      if (!key || !sps) return;
      const codec = 'avc1.' + [...sps].map((x) => x.toString(16).padStart(2, '0')).join('');
      dec.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
      configured = true;
    }
    dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: (n++) * 33333, data: au }));
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  h = { ws };
}
function keyH264(k) { h.ws.send(JSON.stringify({ t: 'key', k })); }

// ── the API ──────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
window.H = {
  async connect(kind, url, o = {}) {
    S.kind = kind;
    S.sample = o.sample ?? null;
    if (kind === 'cdp') await connectCdp(url, o);
    else if (kind === 'rfb') await connectRfb(url, o);
    else await connectH264(url, o);
    const t0 = performance.now();
    while (S.frames === 0 && performance.now() - t0 < 20000) await sleep(50);
    return { frames: S.frames, err: S.err };
  },
  reset() { S.frames = 0; S.bytes = 0; S.msgs = 0; S.presents = []; },
  stats() { return { frames: S.frames, bytes: S.bytes, msgs: S.msgs, lastLum: S.lastLum, err: S.err, presents: S.presents.slice() }; },
  setSample(sp) { S.sample = sp; },
  key(k) { return S.kind === 'cdp' ? keyCdp(k) : S.kind === 'rfb' ? keyRfb(k) : keyH264(k); },
  /** n key presses; each waits for the probe pixel to flip. Returns ms per press (null = timed out). */
  async latency(n, k = 'a', timeoutMs = 3000) {
    const out = [];
    for (let i = 0; i < n; i++) {
      await sleep(300 + Math.random() * 300);
      const from = S.lastLum;
      const seen = new Promise((res) => { S.waiters.push({ from, res }); setTimeout(() => res(null), timeoutMs); });
      const t0 = performance.now();
      window.H.key(k);
      const t1 = await seen;
      S.waiters = [];
      out.push(t1 === null ? null : +(t1 - t0).toFixed(1));
    }
    return out;
  },
  snapshot() {
    const c = S.kind === 'rfb' ? rfb._display._target : canvas;
    return c.toDataURL('image/png');
  },
};
