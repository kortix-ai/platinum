// reCAPTCHA v3 score on Google's own demo (recaptcha-demo.appspot.com), per browser shape.
//   node bench/recaptcha.ts --mode headful|headless --input os|cdp --trials 2
// Score 1 = first execute on load, no input. Score 2 = after ~5 s of human-shaped pointer motion,
// then a click on the page's "Try again" link (a second execute).
import { launch, type Mode } from './env.ts';
import { CdpInput, OsInput, type Pointer } from '../src/input.ts';
import { appendFileSync, mkdirSync } from 'node:fs';
import { aimPoint, rng } from '../src/human.ts';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const mode = opt('mode', 'headful') as Mode, input = opt('input', 'os'), trials = Number(opt('trials', '1'));
const out = opt('out', `${process.env.S ?? '/tmp'}/rc3`); mkdirSync(out, { recursive: true });
const extra = argv.filter((a) => a.startsWith('--extra-flag=')).map((a) => a.slice(13));
const URL = 'https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php';

async function score(p: import('playwright-core').Page): Promise<number | undefined> {
  for (let i = 0; i < 30; i++) {
    const m = /"score":\s*([\d.]+)/.exec(await p.evaluate(() => document.body.innerText).catch(() => ''));
    if (m) return Number(m[1]);
    await sleep(500);
  }
  return undefined;
}

for (let t = 0; t < trials; t++) {
  const L = await launch(mode, { extraFlags: extra });
  const row: Record<string, unknown> = { mode, input, trial: t, extra: extra.join(' ') };
  try {
    const p = L.browser.contexts()[0].pages()[0];
    await p.goto(URL, { waitUntil: 'domcontentloaded' });
    row.score1 = await score(p);
    const pointer: Pointer = input === 'os' && L.display ? await OsInput.forPage(p, L.display) : new CdpInput(p);
    if (pointer instanceof OsInput) await pointer.warp();
    const r = rng();
    for (let i = 0; i < 6; i++) { await pointer.moveTo({ x: 200 + r() * 900, y: 150 + r() * 500 }); await sleep(200 + r() * 600); }
    await p.mouse.wheel(0, 200).catch(() => {}); await sleep(500); await p.mouse.wheel(0, -200).catch(() => {});
    const box = await p.locator('a[href="/recaptcha-v3-request-scores.php"]').boundingBox();
    if (box) { await pointer.moveTo(aimPoint(box, r), { targetWidth: box.width }); await sleep(150); await pointer.click(); }
    await p.waitForLoadState('domcontentloaded');
    await sleep(1000);
    row.score2 = await score(p);
  } catch (e) { row.error = (e as Error).message; }
  finally { await L.close(); }
  console.log(JSON.stringify(row));
  appendFileSync(`${out}/results.jsonl`, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
}
