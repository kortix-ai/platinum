// The browser guest's Chromium and CDP proxy, run on this machine: Chromium with the image's
// switches (image.ts CHROMIUM_FLAGS) and the fingerprint's (FINGERPRINT_FLAGS, expanded by sh
// from the env a create passes, as in the guest), its zone from TZ, and guest/cdp-proxy.js in
// front of it with the same env. Prints the proxy's CDP URL; a client (the stealth bench, a test)
// connects there as it would to a Platinum browser. Linux only (the guest's OS).
//
//   bun verify/fingerprint/guest-local.ts [--seed s] [--country DE] [--platform windows]
//       [--no-fingerprint] [--chrome <path>] [--port 39222]
//
// Ctrl-C stops both.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../../apps/api/src/browsers/image';
import { fingerprintEnv, fingerprintFor, type FingerprintInput } from '../../apps/api/src/browsers/fingerprint';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const chrome = opt('chrome') ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`;
const port = Number(opt('port') ?? 39222);
const cdpPort = port + 1;
const input: FingerprintInput = { country: opt('country'), platform: opt('platform') as any, timezone: opt('timezone'), locale: opt('locale') };
// The fingerprint names the Chromium that runs here, as the guest's names the image's.
const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome, '--version']).stdout.toString())?.[1];
const fp = args.includes('--no-fingerprint') ? null : fingerprintFor(opt('seed') ?? 'local', input, version);
const env: Record<string, string> = { ...process.env as Record<string, string>, ...(fp ? fingerprintEnv(fp) : {}) };

const profile = mkdtempSync(join(tmpdir(), 'pt-guest-'));
const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${cdpPort}`
  : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f);
// As the supervisor runs it: sh expands the fingerprint's switches inside double quotes.
const quoted = flags.map((f) => `'${f.replace(/'/g, `'\\''`)}'`).join(' ');
const browser = spawn('sh', ['-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${quoted} ${FINGERPRINT_FLAGS}`], { env, stdio: ['ignore', 'ignore', 'ignore'] });
const proxy = spawn('node', [join(import.meta.dir, '../../apps/api/src/browsers/guest/cdp-proxy.cjs')], {
  env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(cdpPort), PT_PROXY_HOST: '127.0.0.1' }, stdio: ['ignore', 'inherit', 'inherit'],
});
const stop = () => { proxy.kill('SIGKILL'); browser.kill('SIGKILL'); rmSync(profile, { recursive: true, force: true }); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
browser.on('exit', (c) => { console.error(`chromium exited (${c})`); stop(); });
console.log(`fingerprint: ${fp ? JSON.stringify({ ua: fp.userAgent, tz: fp.timezone, lang: fp.languages, screen: fp.screen, window: fp.window, gpu: fp.webgl.renderer, hc: fp.hardwareConcurrency, dm: fp.deviceMemory }) : 'none'}`);
console.log(`CDP: ws://127.0.0.1:${port}/`);
