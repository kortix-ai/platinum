// Test-only: a Chromium of the test's own, whatever runs beside it.
//
// A browser e2e test used to pick a DevTools port at random and take whatever answered that port's /json/version.
// Two Chromiums that drew the same port (two tests of one file, whose Chromiums live until the file ends, or two
// files run side by side) did not both get it: the second could not bind it, and its test reached the FIRST
// Chromium. Its client and agent then worked the other test's tabs too: the flaky "a Turnstile widget whose checkbox
// comes after its wait" case saw a second solve ask and a click attempt on a widget in another test's background
// tab (2026-12-07). Chromium started with --remote-debugging-port=0 picks a free port itself and writes it, with its
// browser target's path, to <profile>/DevToolsActivePort: read from the test's own profile, it can only name the
// test's own Chromium.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The flags with Chromium's DevTools on a port of its own choosing (devtoolsOf reads which). */
export const ownDevtoolsPort = (flags: string[]): string[] =>
  flags.map((f) => (f.startsWith('--remote-debugging-port=') ? '--remote-debugging-port=0' : f));

/** The DevTools endpoint of the Chromium started with `profile` as its --user-data-dir: { port, ws } (the browser
 *  target's WebSocket URL), once Chromium wrote it. Throws after `ms`. */
export async function devtoolsOf(profile: string, ms = 15_000): Promise<{ port: number; ws: string }> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    let text = '';
    try { text = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8'); } catch { continue; }
    const [port, path] = text.trim().split('\n');
    if (/^\d+$/.test(port ?? '') && (path ?? '').startsWith('/devtools/browser/')) return { port: Number(port), ws: `ws://127.0.0.1:${port}${path}` };
  }
  throw new Error(`Chromium wrote no DevToolsActivePort in ${profile} within ${ms} ms`);
}
