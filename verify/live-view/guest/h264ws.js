// Prototype: H.264 of the X display over a WebSocket, one access unit per binary message.
// ffmpeg (x11grab + libx264 zerolatency) runs only while a client is connected.
// Text messages from the client are input: {"t":"key","k":"a"} | {"t":"move","x":..,"y":..} | {"t":"click"}
const http = require('http'), crypto = require('crypto'), { spawn } = require('child_process');
const PORT = +process.env.PORT || 7080, FPS = process.env.FPS || '30', SIZE = process.env.SIZE || '', BR = process.env.BR || '';
const CRF = process.env.CRF || '26', DISPLAY = process.env.DISPLAY || ':1';
function frame(op, payload) {
  const n = payload.length; let h;
  if (n < 126) { h = Buffer.alloc(2); h[1] = n; }
  else if (n < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  h[0] = 0x80 | op; return Buffer.concat([h, payload]);
}
const srv = http.createServer((q, s) => { s.writeHead(200); s.end('h264ws\n'); });
srv.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  sock.setNoDelay(true);
  const args = ['-loglevel', 'error', '-f', 'x11grab', '-draw_mouse', '1', '-framerate', FPS, '-video_size', '1920x1080', '-i', DISPLAY];
  if (SIZE) args.push('-vf', `scale=${SIZE}:flags=fast_bilinear`);
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
    '-g', '600', '-bf', '0', '-threads', '2', '-x264-params', 'repeat-headers=1:aud=1:sliced-threads=1');
  if (BR) args.push('-b:v', BR, '-maxrate', BR, '-bufsize', BR); else args.push('-crf', CRF);
  args.push('-f', 'h264', '-');
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, DISPLAY } });
  // Split the Annex B stream on access unit delimiters (00 00 00 01 09).
  let buf = Buffer.alloc(0);
  const AUD = Buffer.from([0, 0, 0, 1, 9]);
  ff.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const i = buf.indexOf(AUD, 1);
      if (i < 0) break;
      const au = buf.subarray(0, i); buf = buf.subarray(i);
      const ts = Buffer.alloc(8); ts.writeDoubleBE(Date.now());
      if (!sock.destroyed) sock.write(frame(2, Buffer.concat([ts, au])));
    }
  });
  let xd = null;
  const xdo = (a) => { const p = spawn('xdotool', a, { env: { ...process.env, DISPLAY }, stdio: 'ignore' }); p.on('error', () => {}); };
  let rx = Buffer.alloc(0);
  sock.on('data', (d) => {
    rx = Buffer.concat([rx, d]);
    while (rx.length >= 2) {
      const op = rx[0] & 15; let len = rx[1] & 127, off = 2;
      if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
      const masked = rx[1] & 128; const mk = masked ? rx.subarray(off, off + 4) : null; if (masked) off += 4;
      if (rx.length < off + len) return;
      const p = Buffer.from(rx.subarray(off, off + len)); rx = rx.subarray(off + len);
      if (mk) for (let i = 0; i < p.length; i++) p[i] ^= mk[i & 3];
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(frame(10, p)); continue; }
      if (op !== 1) continue;
      let m; try { m = JSON.parse(p.toString()); } catch { continue; }
      if (m.t === 'key') xdo(['key', '--clearmodifiers', m.k]);
      else if (m.t === 'move') xdo(['mousemove', String(m.x), String(m.y)]);
      else if (m.t === 'click') xdo(['click', '1']);
      else if (m.t === 'wheel') xdo(['click', m.dy > 0 ? '5' : '4']);
    }
  });
  const end = () => { try { ff.kill('SIGKILL'); } catch {} };
  sock.on('close', end); sock.on('error', end);
});
srv.listen(PORT, '0.0.0.0', () => console.log('h264ws on', PORT));
