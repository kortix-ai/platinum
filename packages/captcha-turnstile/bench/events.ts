// What a page sees from each input path: records pointer events on a local page, in the main frame
// and in a cross-origin iframe, for OS input (xdotool) and CDP input (Input.dispatchMouseEvent).
//   node bench/events.ts [--mode headful|headless]
import { createServer } from 'node:http';
import { launch, type Mode } from './env.ts';
import { CdpInput, OsInput, type Pointer } from '../src/input.ts';

const argv = process.argv.slice(2);
const mode = (argv.includes('--mode') ? argv[argv.indexOf('--mode') + 1] : 'headful') as Mode;
const REC = `<script>
window.ev = [];
for (const t of ['mousemove','mousedown','mouseup','click','pointermove','pointerdown']) addEventListener(t, (e) => ev.push({
  t: e.type, trusted: e.isTrusted, cx: e.clientX, cy: e.clientY, sx: e.screenX, sy: e.screenY, mx: e.movementX, my: e.movementY,
  pt: e.pointerType, pressure: e.pressure, w: e.width, h: e.height, ts: e.timeStamp, buttons: e.buttons }), true);
</script>`;
// two origins: localhost and 127.0.0.1 are different sites, so the iframe is out-of-process
const srv = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url?.startsWith('/frame')) res.end(`<body style="margin:0;background:#eef">${REC}frame</body>`);
  else res.end(`<body style="margin:0">${REC}<iframe src="http://127.0.0.1:${port}/frame" style="position:absolute;left:300px;top:200px;width:300px;height:200px;border:0"></iframe></body>`);
});
let port = 0;
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
port = (srv.address() as { port: number }).port;

const summary = (ev: Array<Record<string, number | string | boolean>>) => {
  const mv = ev.filter((e) => e.t === 'mousemove');
  const offs = [...new Set(mv.map((e) => `${Number(e.sx) - Number(e.cx)},${Number(e.sy) - Number(e.cy)}`))];
  const zeroMove = mv.filter((e) => e.mx === 0 && e.my === 0).length;
  const pd = ev.find((e) => e.t === 'pointerdown');
  return { moves: mv.length, trusted: [...new Set(ev.map((e) => e.trusted))], screenMinusClient: offs.slice(0, 4), zeroMovement: `${zeroMove}/${mv.length}`, pointerdown: pd ? { pt: pd.pt, pressure: pd.pressure, w: pd.w, h: pd.h } : null, clicks: ev.filter((e) => e.t === 'click').length };
};

for (const input of mode === 'headful' ? ['os', 'cdp'] : ['cdp']) {
  const L = await launch(mode);
  try {
    const page = L.browser.contexts()[0].pages()[0];
    await page.goto(`http://localhost:${port}/`);
    await page.waitForTimeout(1000);
    const pointer: Pointer = input === 'os' ? await OsInput.forPage(page, L.display!, { seed: 1, start: { x: 100, y: 100 } }) : new CdpInput(page, { seed: 1, start: { x: 100, y: 100 } });
    if (pointer instanceof OsInput) await pointer.warp();
    await pointer.moveTo({ x: 200, y: 120 }); await pointer.click();         // main frame
    await pointer.moveTo({ x: 450, y: 300 }); await pointer.click();         // inside the cross-origin iframe
    await pointer.moveTo({ x: 150, y: 500 });
    await page.evaluate(() => { (window as unknown as { ev: unknown[] }).ev.length = 0; });
    await pointer.drag(160);
    await page.waitForTimeout(300);
    const drag = await page.evaluate(() => (window as unknown as { ev: Array<{ t: string; ts: number; buttons: number }> }).ev);
    const dm = drag.filter((e) => e.t === 'mousemove');
    const gaps = dm.slice(1).map((e, i) => e.ts - dm[i].ts).sort((a, b) => a - b);
    const dragInfo = { moves: dm.length, heldButtons: [...new Set(dm.map((e) => e.buttons))], ms: Math.round(dm.at(-1)!.ts - dm[0].ts), gapP10: +gaps[Math.floor(gaps.length * 0.1)].toFixed(1), gapP50: +gaps[Math.floor(gaps.length / 2)].toFixed(1), gapP90: +gaps[Math.floor(gaps.length * 0.9)].toFixed(1) };
    const fr = page.frames().find((f) => f.url().includes('/frame'))!;
    const inner = await fr.evaluate(() => (window as unknown as { ev: [] }).ev);
    const win = await page.evaluate(() => ({ screenX, screenY, chromeTop: outerHeight - innerHeight }));
    console.log(JSON.stringify({ mode, input, win, iframe: summary(inner), drag: dragInfo }));
  } finally { await L.close(); }
}
srv.close();
