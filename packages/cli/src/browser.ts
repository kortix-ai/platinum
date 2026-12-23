// Opens a link in the user's default browser, for every command that does so. Never throws, and the
// command goes on at once: when no browser starts (headless, CI), or the link is not one to open, it prints the link.
import { spawn } from 'node:child_process';
import { termSafe } from './output';

/** The program that opens a link here, and its arguments. The link is one argument and no shell reads it: `cmd /c start`
 *  took a `&` in a link as the end of it and ran what came after. */
export function opener(link: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === 'darwin') return ['open', [link]];
  if (platform === 'win32') return [`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\rundll32.exe`, ['url.dll,FileProtocolHandler', link]];
  return ['xdg-open', [link]];
}

/** Starts the opener. False when there is none, or when it fails within the first moments, as xdg-open does when it finds no
 *  browser. One that is still running then may be the browser itself, so it is left alone. */
export function launch(link: string, run: typeof spawn = spawn, platform?: NodeJS.Platform, wait = 1500): Promise<boolean> {
  return new Promise((res) => {
    try {
      const child = run(...opener(link, platform), { stdio: 'ignore', detached: true });
      const timer = setTimeout(() => { child.unref(); res(true); }, wait);
      const done = (ok: boolean) => { clearTimeout(timer); res(ok); };
      child.once('error', () => done(false)).once('exit', (code) => done(code === 0));
    } catch { res(false); }
  });
}

const LOCAL = /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/;

/** The link as the browser would read it, or null for one that is not to be opened: it is not https (http only on this
 *  computer, for local development) or one of the schemes in `also`, it hides a character, or it has a name or password in
 *  front of the host. */
export function browserLink(url: unknown, also: string[] = []): string | null {
  if (typeof url !== 'string' || /[\s\p{Cc}\p{Cf}]/u.test(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password) return null;
  return u.protocol === 'https:' || also.includes(u.protocol) || (u.protocol === 'http:' && LOCAL.test(u.hostname)) ? u.href : null;
}

/** A link as it may be printed: safe for a terminal, and without the name and password that can stand in front of the host. */
export function shownLink(url: unknown): string {
  const s = String(url);
  try {
    const u = new URL(s);
    if (u.username || u.password) { u.username = ''; u.password = ''; return termSafe(u.href); }
    if (u.host || u.protocol === 'mailto:') return termSafe(s);
  } catch { /* not a link that can be taken apart: below */ }
  return termSafe(s.replace(/^((?:https?|ftp|blob):)?.*@/is, '$1//'));
}

export function openUrl(url: string, run: typeof spawn = spawn, platform?: NodeJS.Platform): void {
  const link = browserLink(url);
  if (!link) return void process.stderr.write(`not opened, because it is not a plain https link: ${shownLink(url)}\n`);
  void launch(link, run, platform).then((ok) => { if (!ok) process.stderr.write(link + '\n'); });
}

// api.platinum.dev → https://platinum.dev/dashboard ; api.preview.… → preview.…
export function dashboardUrl(apiUrl: string): string {
  try {
    const u = new URL(apiUrl);
    u.hostname = u.hostname.replace(/^api\./, '');
    u.pathname = '/dashboard';
    return u.origin + u.pathname;
  } catch {
    return apiUrl;
  }
}
