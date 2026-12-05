// Restricted CDP's pieces agree with each other: the path and env the template's CDP proxy reads
// are the ones the create writes, both supervisors start a restricted browser on about:blank, and
// the filter rides in the create rather than in the template's capped entrypoint.

import { expect, test } from 'bun:test';
import {
  BROWSER_SUPERVISOR, BROWSER_TEMPLATE_BUILD, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CHROMIUM_FLAGS, CHROMIUM_START_URL, HEADFUL_SUPERVISOR,
  HEADFUL_TEMPLATE_BUILD, LAUNCH_DIR, RESTRICTED_POLICY_FILE, guestFiles, restrictedCdpProbeCmd, restrictedPolicy,
} from './image';
import { TEMPLATE_ENTRYPOINT_MAX_GLOBAL } from '../api/templateSpecSteps';

test('the proxy in the template reads the filter where the create writes it, and the env the create sets', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const proxy = guestFiles(sup)['cdp-proxy.js'];
    expect(proxy).toContain(`"${CDP_FILTER_FILE}"`);
    expect(proxy).toContain(CDP_ACCESS_ENV);
    expect(proxy).toContain('"restricted"');
    // The filter itself is not in the template.
    expect(Object.keys(guestFiles(sup))).not.toContain('cdp-filter.cjs');
  }
  expect(CDP_FILTER_FILE.startsWith(`${LAUNCH_DIR}/`)).toBe(true);
  // Exported to the proxy and Chromium of a browser restored from the template's image (image.ts captureHold).
  expect(CDP_ACCESS_ENV.startsWith('PT_BROWSER_')).toBe(true);
});

test('a restricted browser\'s Chromium starts on about:blank, never its New Tab page (as every browser\'s does)', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const start = sup.split('\n').filter((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile'));
    expect(start).toHaveLength(1);
    expect(start[0]).toContain(`$(cat $R/chromium.flags) ${CHROMIUM_START_URL} `);
    expect(CHROMIUM_START_URL).toBe('about:blank');
  }
});

test('the filter is too large for the template entrypoint, which still fits without it', () => {
  // A global template's cap: the browser templates are global (BROWSER_TEMPLATE_BUILD.global).
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) expect(Buffer.byteLength(b.entrypoint, 'utf8')).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
  expect(BROWSER_TEMPLATE_BUILD.entrypoint.length + Buffer.from(CDP_FILTER_JS).toString('base64').length).toBeGreaterThan(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
});

test('the proof runs node on the script as one argument, never through a shell\'s parsing of it', () => {
  const cmd = restrictedCdpProbeCmd(20);
  expect(cmd.slice(0, 4)).toEqual(['sh', '-c', 'exec node -e "$1"', 'restricted-cdp-probe']);
  expect(cmd[4]).toContain("method:'Storage.getCookies'");
  expect(cmd[4]).toContain('const end=Date.now()+20000;');
});

test('a restricted browser\'s Chromium starts under a managed policy that blocks file://, its own pages and its DevTools port', () => {
  const port = Number(CHROMIUM_FLAGS.find((f) => f.startsWith('--remote-debugging-port='))!.split('=')[1]);
  expect(restrictedPolicy(port).URLBlocklist).toEqual(['file://*', 'chrome://*', 'chrome-untrusted://*', 'devtools://*', `*:${port}`]);
  // Only Chromium's own top-chrome UI is let back in: never file://, a settings page or the DevTools port.
  expect(restrictedPolicy(port).URLAllowlist).toEqual(['chrome://top-chrome']);
  // Chrome for Testing reads this directory (the image links it to /etc/chromium/policies).
  expect(RESTRICTED_POLICY_FILE.startsWith('/etc/opt/chrome_for_testing/policies/managed/')).toBe(true);
  // Each supervisor sources its capture hold (and the headful one its display) from the guest
  // bundle (image.ts guestScripts): read the script it runs, those files put back where they are sourced.
  const run = (sup: string) => { const f = guestFiles(sup); return sup.replace('. $R/display.sh\n', f['display.sh'] ?? '').replace('. $R/hold.sh\n', f['hold.sh']); };
  for (const sup of [run(BROWSER_SUPERVISOR), run(HEADFUL_SUPERVISOR)]) {
    const lines = sup.split('\n');
    const write = lines.findIndex((l) => l.includes(RESTRICTED_POLICY_FILE));
    expect(write).toBeGreaterThan(-1);
    const line = lines[write];
    // Only for a restricted browser; a write that fails ends the supervisor before Chromium starts.
    expect(line.startsWith(`[ -z "$${CDP_ACCESS_ENV}" ] || {`)).toBe(true);
    expect(line.endsWith('|| exit 1')).toBe(true);
    expect(JSON.parse(/echo '([^']+)'/.exec(line)![1])).toEqual(restrictedPolicy(port));
    // Before the proxy and Chromium start, after a restored guest has exported the create's env.
    expect(write).toBeLessThan(lines.findIndex((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile')));
    expect(write).toBeLessThan(lines.findIndex((l) => l.includes('cdp-proxy.js')));
    const restored = lines.findIndex((l) => l.includes('restored from the template image'));
    expect(restored).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(restored);
  }
});
