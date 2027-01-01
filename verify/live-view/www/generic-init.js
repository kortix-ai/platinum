// Playwright init script: measures any canvas-based viewer without touching its code.
//   bytes   every WebSocket message received
//   frames  animation frames in which the framebuffer canvas was drawn on
//   probe   the pixel at the sample point, read right after each draw on that canvas
(() => {
  const S = { frames: 0, bytes: 0, msgs: 0, presents: [], sample: { fx: 0.5, fy: 0.5 }, lastLum: null, waiter: null, t0: null, armed: false, dirty: false, fb: null, err: null };
  window.S = S;
  const NativeWS = window.WebSocket;
  const W = function (url, protos) {
    const ws = protos === undefined ? new NativeWS(url) : new NativeWS(url, protos);
    ws.addEventListener('message', (e) => { S.msgs++; const d = e.data; S.bytes += typeof d === 'string' ? d.length : (d.byteLength ?? d.size ?? 0); });
    return ws;
  };
  W.prototype = NativeWS.prototype;
  Object.assign(W, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = W;

  const P = CanvasRenderingContext2D.prototype;
  const getImageData = P.getImageData;
  function probe(ctx) {
    const c = ctx.canvas;
    if (c.width < 800) return;
    S.fb = c; S.dirty = true;
    if (!S.waiter) return;
    const d = getImageData.call(ctx, Math.round(S.sample.fx * c.width), Math.round(S.sample.fy * c.height), 1, 1).data;
    const lum = (d[0] + d[1] + d[2]) / 3;
    if (S.armed && S.t0 !== null && Math.abs(lum - S.waiter.from) > 100) { const w = S.waiter; S.waiter = null; w.res(performance.now() - S.t0); }
  }
  for (const m of ['drawImage', 'putImageData', 'fillRect']) {
    const orig = P[m];
    P[m] = function (...a) { const r = orig.apply(this, a); try { probe(this); } catch (e) { S.err = String(e); } return r; };
  }
  const tick = () => {
    if (S.dirty) {
      S.dirty = false; S.frames++; S.presents.push(performance.now());
      if (S.fb) { const d = getImageData.call(S.fb.getContext('2d'), Math.round(S.sample.fx * S.fb.width), Math.round(S.sample.fy * S.fb.height), 1, 1).data; S.lastLum = (d[0] + d[1] + d[2]) / 3; }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // The key's own delivery time: the viewer handles it right after this capture listener.
  addEventListener('keydown', () => { if (S.armed && S.t0 === null) S.t0 = performance.now(); }, true);

  window.H = {
    reset() { S.frames = 0; S.bytes = 0; S.msgs = 0; S.presents = []; },
    stats() { return { frames: S.frames, bytes: S.bytes, msgs: S.msgs, lastLum: S.lastLum, err: S.err, presents: S.presents.slice(), fb: S.fb ? [S.fb.width, S.fb.height] : null }; },
    setSample(sp) { S.sample = sp; },
    arm() {
      S.t0 = null; S.armed = true;
      S.done = new Promise((res) => { S.waiter = { from: S.lastLum, res }; setTimeout(() => { if (S.waiter) { S.waiter = null; res(null); } }, 3000); });
      return S.lastLum;
    },
    async wait() { const v = await S.done; S.armed = false; return v === null ? null : +v.toFixed(1); },
    snapshot() { return S.fb ? S.fb.toDataURL('image/png') : null; },
  };
})();
