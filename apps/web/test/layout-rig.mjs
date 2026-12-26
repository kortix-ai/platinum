// Widths as a browser lays them out: a piece of the dashboard's markup, its real stylesheets and Inter, in headless
// Chrome at the window widths a test names, once everything has slid in. happy-dom has no layout, so it cannot see a number that is cut off.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';

const WEB = join(import.meta.dirname, '..');

/** PT_CHROME, a Chrome of the system, or the one Playwright installed (the CI runner image has it). */
function findChrome() {
  const cache = join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright');
  const played = existsSync(cache) ? readdirSync(cache).filter(d => /^chromium-/.test(d)).map(d => join(cache, d, 'chrome-linux64/chrome')) : [];
  return [process.env.PT_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
    ...played, ...played.map(p => p.replace('linux64', 'linux'))].find(p => p && existsSync(p));
}
export const chrome = findChrome();

let sheet;
/** The stylesheets /dashboard links, in its order. */
const styles = () => sheet ??= (async () => {
  const from = join(WEB, 'app/globals.css');
  const { css } = await postcss([tailwind({ base: WEB })]).process(readFileSync(from, 'utf8'), { from });
  const inter = readFileSync(join(WEB, 'app/fonts/inter/Inter-latin.woff2')).toString('base64');
  return [css, ...['components/ui/ui.css', 'app/dashboard/shell.css', 'components/gpu.css'].map(f => readFileSync(join(WEB, f), 'utf8')),
    `@font-face{font-family:InterTest;font-weight:400 600;src:url(data:font/woff2;base64,${inter})}:root{--font-inter:InterTest}*{animation:none!important;transition:none!important}`].join('\n');
})();

/**
 * `html` in a window of each width, and what `selector` finds there: `{ [width]: [{ text, left, right, width, clipped }] }`.
 * `clipped`: its text needs more room than it has. An input's text is its value.
 */
export async function layout(html, widths, selector) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-layout-'));
  const page = `<!doctype html><html class="pt-dash-dark"><head><style>${await styles()}</style></head><body>${html}</body></html>`;
  const measure = `
    const PAGE = ${JSON.stringify(page).replaceAll('<', '\\u003c')}, out = {};
    (async () => {
      for (const w of ${JSON.stringify(widths)}) {
        const f = document.createElement('iframe');
        f.style.cssText = 'border:0;height:1200px;width:' + w + 'px';
        await new Promise(done => { f.onload = done; f.srcdoc = PAGE; document.body.append(f); });
        const d = f.contentDocument;
        await d.fonts.load('28px InterTest'); await d.fonts.ready;
        out[w] = [...d.querySelectorAll(${JSON.stringify(selector)})].map(e => {
          const r = e.getBoundingClientRect();
          return { text: e.value ?? e.textContent, left: r.left, right: r.right, width: r.width, clipped: e.scrollWidth > e.clientWidth };
        });
        f.remove();
      }
      document.title = 'measured';
      document.body.innerHTML = '<pre id="out"></pre>';
      document.getElementById('out').textContent = btoa(unescape(encodeURIComponent(JSON.stringify(out))));
    })();`;
  try {
    writeFileSync(join(dir, 'page.html'), `<!doctype html><meta charset="utf-8"><body><script>${measure}</script></body>`);
    const dom = execFileSync(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--window-size=1600,1300',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=20000', '--dump-dom', 'file://' + join(dir, 'page.html')],
    { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'], timeout: 50_000 });
    const got = /<pre id="out">([^<]+)<\/pre>/.exec(dom);
    if (!got) throw new Error('the page was not measured');
    return JSON.parse(Buffer.from(got[1], 'base64').toString('utf8'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
