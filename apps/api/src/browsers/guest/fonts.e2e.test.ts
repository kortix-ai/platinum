// A Windows fingerprint's fonts (fontPersona.ts), run for real: a local Chromium with the guest's
// switches started as the supervisor starts it for a Windows font set (FONTCONFIG_FILE), measured
// as pixelscan and FingerprintJS measure a font: a span in "'<name>', <generic>" against one in the
// generic alone, for monospace, sans-serif and serif. Whatever faces this machine has: every family
// fontconfig lists here that is not a Windows family must read as absent, and must read as present
// without the file (so the test sees a real face hidden, not a face that was never there); every
// Windows family whose stand-in (or metric-compatible face) is installed here must read as present.
// Skipped where no Chromium (PT_TEST_CHROME, or Playwright's) or no fc-list is found.

import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from '../image';
import { HIDDEN, SYSTEM_FONT, WINDOWS_11_FONTS, WINDOWS_FONTS, windowsFontConfig } from '../fontPersona';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [join(homedir(), '.cache/ms-playwright'), process.env.PLAYWRIGHT_BROWSERS_PATH ?? '']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const fcList = spawnSync('fc-list', [':', 'family']);
const families = fcList.error ? [] : [...new Set(String(fcList.stdout).split('\n').map((l) => l.split(',')[0].trim()).filter(Boolean))];
// Below the ephemeral range, so no outgoing connection holds them.
const PORT = 25000 + Math.floor(Math.random() * 2000);
const dir = mkdtempSync(join(tmpdir(), 'pt-fonts-e2e-'));
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop) s(); rmSync(dir, { recursive: true, force: true }); });

/** Which of `names` a page measures as installed. */
const MEASURE = (names: string[]) => `(() => {
  const s = document.createElement('span'); s.style.fontSize = '72px'; s.textContent = 'mmmmmmmmmmlli'; document.body.appendChild(s);
  const bases = ['monospace', 'sans-serif', 'serif'], base = {};
  for (const b of bases) { s.style.fontFamily = b; base[b] = s.offsetWidth + 'x' + s.offsetHeight; }
  const out = ${JSON.stringify(names)}.filter((n) => bases.some((b) => { s.style.fontFamily = "'" + n + "'," + b; return s.offsetWidth + 'x' + s.offsetHeight !== base[b]; }));
  s.remove(); return out;
})()`;

/** One Chromium with the guest's switches and this env; the names it measures as installed. */
const installed = (port: number, env: Record<string, string>, names: string[]): Promise<string[]> => evaluate(port, env, MEASURE(names));
/** The width of a line in each of these CSS font-family values. */
const WIDTHS = (families: string[]) => `(() => {
  const s = document.createElement('span'); s.style.fontSize = '72px'; s.textContent = 'mmMwWLliI0fiflO&1'; document.body.appendChild(s);
  const out = ${JSON.stringify(families)}.map((f) => { s.style.fontFamily = f; return s.getBoundingClientRect().width; });
  s.remove(); return out;
})()`;

/** One Chromium with the guest's switches and this env; what the expression gives in its page. */
async function evaluate(port: number, env: Record<string, string>, expression: string, extra: string[] = []): Promise<any> {
  const profile = mkdtempSync(join(dir, 'profile-'));
  const flags = [...CHROMIUM_FLAGS, ...extra].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f);
  const c = Bun.spawn([chrome!, ...flags, 'about:blank'], { env: { ...process.env, ...env }, stdout: 'ignore', stderr: 'ignore' });
  stop.push(() => c.kill(9));
  try {
    let page: string | null = null;
    for (let i = 0; i < 100 && !page; i++) {
      await Bun.sleep(100);
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => null) as { type: string; webSocketDebuggerUrl: string }[] | null;
      page = list?.find((t) => t.type === 'page')?.webSocketDebuggerUrl ?? null;
    }
    expect(page).not.toBeNull();
    const w = new WebSocket(page!);
    await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
    const got = await new Promise<any>((r) => {
      w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id === 1) r(x.result?.result?.value); };
      w.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    w.close();
    return got;
  } finally { c.kill(9); await c.exited; }
}

test.skipIf(!chrome || !families.length)('a Windows font set: Windows families read as installed, this machine\'s own families as absent', async () => {
  const windows = new Map<string, string | null>([...WINDOWS_FONTS, ...WINDOWS_11_FONTS]);
  const lower = new Set([...windows.keys()].map((k) => k.toLowerCase()));
  // This machine's faces that are no Windows family (Liberation Sans, DejaVu Sans, Noto Color Emoji, ...).
  const own = families.filter((f) => !lower.has(f.toLowerCase()));
  // Windows families whose face is here: a stand-in that is installed, or a metric-compatible one
  // (Chromium's own: Liberation for Arial, Times New Roman and Courier New, Carlito, Caladea).
  const compatible: Record<string, string> = { Arial: 'Liberation Sans', 'Times New Roman': 'Liberation Serif', 'Courier New': 'Liberation Mono', Calibri: 'Carlito', Cambria: 'Caladea' };
  const has = (f: string) => families.some((x) => x.toLowerCase() === f.toLowerCase());
  const expectWindows = [...windows].filter(([w, s]) => (s ? has(s) && s !== 'Noto Color Emoji' : !!compatible[w] && has(compatible[w]))).map(([w]) => w);
  const file = join(dir, 'fonts-windows-11.conf');
  writeFileSync(file, windowsFontConfig(true));
  // The one face a hidden name lands on (fontPersona.ts HIDDEN: D050000L in the guest, which
  // installs it; this machine's default face where it is missing) is the one name that is not
  // hidden: Chromium takes a face that is the family asked for.
  const landing = String(spawnSync('fc-match', [HIDDEN[0], 'family'], { env: { ...process.env, FONTCONFIG_FILE: file } }).stdout).split(',')[0].trim();
  const hidden = own.filter((f) => f !== landing);

  // Without the file (a Linux fingerprint): this machine's own families are there to be found.
  const bare = await installed(PORT, {}, own);
  expect(bare.length).toBeGreaterThan(0);
  // With it: none of them, and the Windows families that have a face here.
  const win = await installed(PORT + 1, { FONTCONFIG_FILE: file }, [...hidden, ...windows.keys()]);
  expect(win.filter((f) => hidden.includes(f))).toEqual([]);
  for (const w of expectWindows) expect(win).toContain(w);
}, 60_000);

test.skipIf(!chrome || !families.length)('a Windows font set: system-ui is Segoe UI\'s face, as on Windows (--system-font-family, as the supervisor passes it)', async () => {
  // Segoe UI's stand-in, or (on a machine without it) a face this machine has in its place.
  const segoe = WINDOWS_FONTS.find(([w]) => w === 'Segoe UI')![1]!;
  const here = [segoe, 'FreeSans', 'DejaVu Sans', 'Liberation Sans'].find((f) => families.some((x) => x.toLowerCase() === f.toLowerCase()));
  if (!here) return;
  const file = join(dir, 'fonts-system-ui.conf');
  writeFileSync(file, windowsFontConfig(true).replaceAll(`<string>${segoe}</string>`, `<string>${here}</string>`));
  const families3 = WIDTHS(['system-ui', "'Segoe UI'", 'sans-serif']);
  const [ui, segoeUi, sans] = await evaluate(PORT + 2, { FONTCONFIG_FILE: file }, families3, [`--system-font-family=${SYSTEM_FONT}`]);
  expect(ui).toBe(segoeUi);
  // sans-serif stays Arial's face (Chromium's setting), as on Windows: a different width here.
  expect(sans).not.toBe(segoeUi);
  // Without the switch system-ui is this machine's default face, not Segoe UI's.
  const [bareUi, bareSegoe] = await evaluate(PORT + 3, { FONTCONFIG_FILE: file }, families3);
  expect(bareUi).not.toBe(bareSegoe);
}, 60_000);
