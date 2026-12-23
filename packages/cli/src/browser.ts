// Opens a link in the user's default browser, for every command that does so. Never throws and never waits: when no
// browser can be started (headless, CI), or the link is not one to open, it prints the link and the command goes on.
import { spawn } from 'node:child_process';
import { termSafe } from './output';

/** The program that opens a link here, and its arguments. The link is one argument and no shell reads it: `cmd /c start`
 *  took a `&` in a link as the end of it and ran what came after. */
export function opener(link: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === 'darwin') return ['open', [link]];
  if (platform === 'win32') return [`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\rundll32.exe`, ['url.dll,FileProtocolHandler', link]];
  return ['xdg-open', [link]];
}

/** Starts the opener and leaves it alone. `failed` runs when there is none. */
export function launch(link: string, failed: () => void, run: typeof spawn = spawn, platform?: NodeJS.Platform): void {
  try {
    run(...opener(link, platform), { stdio: 'ignore', detached: true }).on('error', failed).unref();
  } catch { failed(); }
}

const LOCAL = /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/;

/** The link as the browser would read it, or null for one that is not to be opened: it is not https (http only on this
 *  computer, for local development), it hides a character, or it has a name or password in front of the host. */
export function browserLink(url: unknown): string | null {
  if (typeof url !== 'string' || /[\s\p{Cc}\p{Cf}]/u.test(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password) return null;
  return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL.test(u.hostname)) ? u.href : null;
}

export function openUrl(url: string, run: typeof spawn = spawn, platform?: NodeJS.Platform): void {
  const link = browserLink(url);
  if (link) launch(link, () => process.stderr.write(link + '\n'), run, platform);
  else process.stderr.write(`not opened, because it is not a plain https link: ${termSafe(url)}\n`);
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
