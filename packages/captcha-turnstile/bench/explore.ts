// Loads a page headful and dumps a screenshot plus the elements a puzzle solver would need.
import { launch } from './env.ts';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const url = process.argv[2]; const name = process.argv[3] ?? 'explore'; const clickSel = process.argv[4];
const L = await launch('headful');
try {
  const p = L.browser.contexts()[0].pages()[0];
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(6000);
  if (clickSel) { await p.locator(clickSel).first().click({ timeout: 5000 }).catch((e) => console.log('click fail', e.message.slice(0, 100))); await sleep(5000); }
  for (const f of p.frames()) console.log('frame', f.url().slice(0, 120));
  const info = await p.evaluate(() => [...document.querySelectorAll('img,canvas,button,input,form,[class*=captcha],[class*=geetest],[class*=slider]')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).slice(0, 60).map((e) => { const r = e.getBoundingClientRect(); return `${e.tagName} .${(e.getAttribute('class') ?? '').slice(0, 60)} #${e.id} ${(e as HTMLImageElement).src?.slice(0, 80) ?? ''} name=${e.getAttribute('name') ?? ''} [${r.x | 0},${r.y | 0} ${r.width | 0}x${r.height | 0}] ${(e.textContent ?? '').trim().slice(0, 30)}`; }));
  console.log(info.join('\n'));
  await p.screenshot({ path: `${process.env.S}/${name}.png` });
} finally { await L.close(); }
