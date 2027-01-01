// What a vendor SDK contract test needs around the router: a local Chromium standing in for every
// browser (PT_TEST_CHROME, Playwright's cache, or a system Chrome; PT_TEST_CHROME=none skips it),
// a site to browse that sets a cookie when asked, and Playwright run under Node connecting through
// a URL an SDK returned (pwBrowse.fixture.mjs: Playwright's CDP client does not connect under Bun).

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME === 'none' ? null : process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) if (existsSync(p)) return p;
  return null;
}

export type ContractEnv = {
  chrome: string | null;
  /** The Chromium's browser CDP endpoint, or '' without one. */
  cdp: string;
  siteUrl: (path: string) => string;
  /** Connects Playwright (under Node) to `cdpUrl`, opens `path` on the site, and returns what the page saw. */
  browse: (cdpUrl: string, path: string) => Promise<{ title: string; text: string; cookies: string[] }>;
  /** The URL the browser's first page shows, read over CDP by Playwright. */
  firstPageUrl: (cdpUrl: string) => Promise<string>;
  stop: () => void;
};

export async function startContractEnv(): Promise<ContractEnv> {
  const chrome = findChrome();
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let dir = '';
  let cdp = '';
  if (chrome) {
    dir = mkdtempSync(join(tmpdir(), 'pt-compat-chrome-'));
    proc = Bun.spawn([chrome, '--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`,
      '--no-first-run', '--no-default-browser-check', 'about:blank'], { stderr: 'pipe', stdout: 'ignore' });
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    let buf = '';
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !cdp) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { cdp = m[1]; reader.releaseLock(); }
    }
    if (!cdp) throw new Error(`Chromium did not print its DevTools endpoint: ${buf.slice(-500)}`);
  }
  const site = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      const headers: Record<string, string> = { 'content-type': 'text/html' };
      if (u.pathname === '/login') headers['set-cookie'] = 'session=signed-in-42; Path=/; Max-Age=3600';
      return new Response(`<title>compat ${u.pathname}</title><p>${req.headers.get('cookie') ?? 'no cookie'}</p>`, { headers });
    },
  });
  const siteUrl = (p: string) => `http://127.0.0.1:${site.port}${p}`;
  const node = async (args: string[]) => {
    const p = Bun.spawn(['node', join(import.meta.dir, 'pwBrowse.fixture.mjs'), ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`playwright (node) exited ${code}: ${err.slice(-800)}`);
    return JSON.parse(out.trim().split('\n').pop()!);
  };
  return {
    chrome, cdp, siteUrl,
    browse: (cdpUrl, path) => node([cdpUrl, siteUrl(path)]),
    firstPageUrl: async (cdpUrl) => (await node([cdpUrl, '--first-page-url'])).url,
    stop: () => {
      site.stop(true);
      if (proc) proc.kill(9);
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}
