// Starts the browsers the bench compares: Chromium with Platinum's image.ts flags (headless), and
// the same flags made headful under its own Xvfb display (the shape an OS-input solver needs).
import { chromium, type Browser } from 'playwright-core';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const DEFAULT_CHROME = process.env.CHROME
  ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`;

/** CHROMIUM_FLAGS read out of apps/api/src/browsers/image.ts at run time, so they never drift. */
export function platinumFlags(): string[] {
  const src = readFileSync(join(HERE, '../../../apps/api/src/browsers/image.ts'), 'utf8');
  const m = /const CHROMIUM_FLAGS = (\[[\s\S]*?\]);/.exec(src);
  if (!m) throw new Error('CHROMIUM_FLAGS not found in image.ts');
  return new Function('CHROMIUM_CDP_PORT', 'PROFILE_DIR', `return ${m[1]}`)(9222, '/x') as string[];
}

/** headless: image.ts as is. headful: image.ts less --headless/--ozone-platform=headless, on an X display. */
export type Mode = 'headless' | 'headful';

export interface Launched {
  browser: Browser; display?: string; flags: string[];
  close(): Promise<void>;
}

/** A display number with no live X server. A lock left by a dead Xvfb counts as free. */
async function freeDisplay(): Promise<number> {
  for (let n = 90; n < 140; n++) {
    const lock = `/tmp/.X${n}-lock`;
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8').trim());
      try { process.kill(pid, 0); continue; } catch { /* dead: Xvfb takes the stale lock over */ }
    } else if (existsSync(`/tmp/.X11-unix/X${n}`)) continue;
    return n;
  }
  throw new Error('no free X display');
}

export async function launch(mode: Mode, opts: { chrome?: string; extraFlags?: string[]; width?: number; height?: number } = {}): Promise<Launched> {
  const W = opts.width ?? 1920, H = opts.height ?? 1080;
  let xvfb: ChildProcess | undefined; let display: string | undefined;
  if (mode === 'headful') {
    const n = await freeDisplay();
    display = `:${n}`;
    xvfb = spawn('Xvfb', [display, '-screen', '0', `${W}x${H}x24`, '-nolisten', 'tcp'], { stdio: 'ignore' });
    for (let i = 0; i < 50 && !existsSync(`/tmp/.X11-unix/X${n}`); i++) await sleep(100);
  }
  const profile = mkdtempSync(join(tmpdir(), 'pt-captcha-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  let flags = platinumFlags().map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f);
  if (mode === 'headful') {
    flags = flags.filter((f) => f !== '--headless=new' && f !== '--ozone-platform=headless')
      .map((f) => f.startsWith('--window-size=') ? `--window-size=${W},${H}` : f)
      .concat(['--window-position=0,0', '--ozone-platform=x11']);
  }
  flags = flags.concat(opts.extraFlags ?? [], ['about:blank']);
  const proc = spawn(opts.chrome ?? DEFAULT_CHROME, flags, {
    stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, ...(display ? { DISPLAY: display } : {}) },
  });
  let ws = '';
  for (let i = 0; i < 100 && !ws; i++) {
    await sleep(200);
    try { ws = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch {}
  }
  if (!ws) { proc.kill('SIGKILL'); xvfb?.kill(); throw new Error('Chromium did not open its DevTools port'); }
  const browser = await chromium.connectOverCDP(ws);
  return {
    browser, display, flags,
    async close() {
      await browser.close().catch(() => {});
      proc.kill('SIGKILL'); xvfb?.kill('SIGTERM'); // TERM lets Xvfb remove its lock
      await sleep(300);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
