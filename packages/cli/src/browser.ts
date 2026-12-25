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

/** Starts the opener: `missing` when there is none, `failed` when it fails within the first moments, as xdg-open does when it
 *  finds no browser. One that is still running then may be the browser itself, so it is left alone. */
export function launch(link: string, run: typeof spawn = spawn, platform?: NodeJS.Platform, wait = 1500): Promise<'opened' | 'missing' | 'failed'> {
  return new Promise((res) => {
    try {
      const child = run(...opener(link, platform), { stdio: 'ignore', detached: true });
      const timer = setTimeout(() => { child.unref(); res('opened'); }, wait);
      const done = (how: 'opened' | 'missing' | 'failed') => { clearTimeout(timer); res(how); };
      child.once('error', () => done('missing')).once('exit', (code) => done(code === 0 ? 'opened' : 'failed'));
    } catch { res('missing'); }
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

/** A link as it may be printed: safe for a terminal, and without what can hold a credential, which is the name and password in
 *  front of the host, and all from the `?` or `#` on (a private preview has its token there). `whole` keeps the latter, for a
 *  link that the CLI made itself and that the user has to open by hand. */
export function shownLink(url: unknown, whole = false): string {
  const s = String(url), cut = (x: string) => (whole ? x : x.replace(/[?#].*/s, ''));
  try {
    const u = new URL(s);
    if (u.username || u.password) { u.username = ''; u.password = ''; return termSafe(cut(u.href)); }
    if (u.host || u.protocol === 'mailto:') return termSafe(cut(s));
  } catch { /* not a link that can be taken apart: below */ }
  return termSafe(cut(s.replace(/^((?:https?|ftp|blob):)?.*@/is, '$1//')));
}

export interface OpenOptions {
  /** Says nothing when the opener fails. With no opener at all, or a link that is not opened, the link is still printed. */
  quiet?: boolean;
  /** The user has to open this link by hand when nothing else does, so it is printed whole. */
  whole?: boolean;
  /** How to get a link that works, for one that is not printed whole. */
  hint?: string;
  run?: typeof spawn;
  platform?: NodeJS.Platform;
}

export function openUrl(url: string, { quiet, whole, hint, run, platform }: OpenOptions = {}): void {
  const link = browserLink(url), shown = shownLink(link ?? url, whole);
  const cut = shown !== shownLink(link ?? url, true) ? `  the rest of the link is not shown, because it can hold an access token${hint ? `; ${hint}` : ''}\n` : '';
  if (!link) return void process.stderr.write(`not opened, because it is not a plain https link: ${shown}\n${cut}`);
  void launch(link, run, platform).then((how) => { if (how === 'missing' || (how === 'failed' && !quiet)) process.stderr.write(`${shown}\n${cut}`); });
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
