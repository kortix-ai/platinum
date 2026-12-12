// GeeTest v3 slide on a public demo page, through solveGeetest3.
//   node bench/geetest3.ts --input os|cdp --trials 5 [--method diff|piece|bg] [--mode headful|headless]
import { launch } from './env.ts';
import { CdpInput, OsInput, type Pointer } from '../src/input.ts';
import { solveGeetest3 } from '../src/geetest.ts';
import { appendFileSync, mkdirSync } from 'node:fs';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const input = opt('input', 'os'), trials = Number(opt('trials', '1')), method = opt('method', 'diff') as 'diff' | 'piece' | 'bg';
const mode = opt('mode', 'headful') as 'headful' | 'headless';
const out = opt('out', `${process.env.S ?? '/tmp'}/gt3`); mkdirSync(out, { recursive: true });

for (let t = 0; t < trials; t++) {
  const row: Record<string, unknown> = { input, method, mode, trial: t };
  let L;
  try {
    L = await launch(mode);
    const p = L.browser.contexts()[0].pages()[0];
    await p.goto('https://2captcha.com/demo/geetest', { waitUntil: 'domcontentloaded' });
    await p.locator('.geetest_radar_tip').waitFor({ timeout: 20000 });
    await sleep(1500);
    const pointer: Pointer = input === 'os' && L.display ? await OsInput.forPage(p, L.display) : new CdpInput(p);
    if (pointer instanceof OsInput) await pointer.warp();
    const res = await solveGeetest3(p, { pointer, method });
    row.ok = res.ok;
    row.attempts = res.attempts.map((a) => ({ gapX: a.gap.x, score: +a.gap.score.toFixed(3), pieceX: a.pieceX, dist: +a.dragPx.toFixed(1), ok: a.ok }));
    row.radar = await p.locator('.geetest_radar_tip').innerText().catch(() => '');
    await p.screenshot({ path: `${out}/${input}-${method}-${mode}-${t}.png` });
  } catch (e) { row.error = (e as Error).message.slice(0, 200); }
  finally { await L?.close(); }
  console.log(JSON.stringify(row));
  appendFileSync(`${out}/results.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  await sleep(3000);
}
