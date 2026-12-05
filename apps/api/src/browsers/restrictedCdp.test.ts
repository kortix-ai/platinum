// Restricted CDP's pieces agree with each other: the path and env the template's CDP proxy reads
// are the ones the create writes, both supervisors start a restricted browser on about:blank, and
// the filter rides in the create rather than in the template's capped entrypoint.

import { expect, test } from 'bun:test';
import {
  BROWSER_SUPERVISOR, BROWSER_TEMPLATE_BUILD, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS,
  HEADFUL_FINGERPRINT_FLAGS, HEADFUL_FLAGS, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE_BUILD, LAUNCH_DIR, PROFILE_DIR, RESTRICTED_POLICY_FILE, guestFiles,
  restrictedCdpProbeCmd, restrictedPolicy, CLEAR_CERT_DECISIONS_JS, RESTRICTED_GENERATION, RESTRICTED_LOCK, RESTRICTED_MARK, RESTRICTED_POLICY_JSON,
  RESTRICTED_STATE, RESTRICTED_SWEEP_HELD, restrictedMarkCmd, restrictedStateCmd, restrictedSweepRestartCmd, restrictedUpgradeCmd,
} from './image';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchFlags } from './proxy';
import { normalize as profileState } from './profiles';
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
    expect(start[0]).toContain(`$(cat $R/$cf) ${CHROMIUM_START_URL} `);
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
  // A certificate warning page cannot be clicked or typed past.
  expect(restrictedPolicy(port).SSLErrorOverrideAllowed).toBe(false);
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

test('no browser\'s Chromium starts with certificate checks or the same-origin policy off', () => {
  const launched = [
    ...CHROMIUM_FLAGS, ...HEADFUL_FLAGS, FINGERPRINT_FLAGS, HEADFUL_FINGERPRINT_FLAGS, BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR,
    ...Object.values(guestFiles(BROWSER_SUPERVISOR)), ...Object.values(guestFiles(HEADFUL_SUPERVISOR)),
    ...(['custom', 'managed', null] as const).flatMap((p) => launchFlags(null, p)),
  ];
  const loosened = /--(?:ignore-certificate-errors|ignore-ssl-errors|allow-insecure-localhost|ignore-urlfetcher-cert-requests|disable-web-security)/;
  expect(launched.filter((x) => loosened.test(x))).toEqual([]);
});

// ── an existing browser's guest kept current (service.ts keepRestrictedCurrent) ──────────────

const tmp = () => mkdtempSync(join(tmpdir(), 'pt-restricted-unit-'));

/** What RESTRICTED_GENERATION stands for: this filter and this policy. A change to either that a
 *  browser already running must get raises GENERATION in guest/cdp-filter.cjs and pins the new
 *  pair here; a change it need not get (a comment, a test seam) only pins the new pair. Either way
 *  it is a decision, not an accident: existing restricted browsers are upgraded in place (a CDP
 *  proxy and Chromium restart) only when the generation moves. */
// Generation 3 stays with #3923's filter changes merged in (its per-answer filter, private contexts, remote
// objects): no guest was ever recorded at 3 before this merge (#4063 was unmerged), and every browser made
// before it is recorded null, so stale, and upgraded to this filter either way.
// It stays 3 with a login window left held (a private page with an opener, only detached): the CDP
// proxy's half of that ships only with a new guest, so an in-place upgrade of the filter alone
// would restart every restricted browser without holding the window.
const PINNED = { generation: 3, filter: 'e828190e5ef76db842e762635ac5cacf56e80511b3751b3d8ede780cc2185a43', policy: 'c7964fa10de6b815cc533daefad86d921158cfefb5821d040b1296831b184740' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('the filter generation is pinned to the filter and policy it stands for', () => {
  const port = Number(CHROMIUM_FLAGS.find((f) => f.startsWith('--remote-debugging-port='))!.split('=')[1]);
  expect(RESTRICTED_POLICY_JSON).toBe(JSON.stringify(restrictedPolicy(port)));
  expect({ generation: RESTRICTED_GENERATION, filter: sha(CDP_FILTER_JS), policy: sha(RESTRICTED_POLICY_JSON) }).toEqual(PINNED);
  // The mark and the lock sit beside the filter, in root's launch directory.
  for (const f of [RESTRICTED_MARK, RESTRICTED_LOCK]) expect(f.startsWith(`${LAUNCH_DIR}/`)).toBe(true);
});

test('the state check: current at this generation with this policy, or at a higher one; stale below it, or with another policy', () => {
  const d = tmp();
  try {
    const mark = join(d, 'mark'), policy = join(d, 'policy');
    const cmd = restrictedStateCmd();
    expect([cmd[3], cmd[4], cmd[5], cmd[6], cmd[7]]).toEqual(['restricted-state', RESTRICTED_MARK, String(RESTRICTED_GENERATION), RESTRICTED_POLICY_FILE, RESTRICTED_POLICY_JSON]);
    const state = () => { const r = Bun.spawnSync(cmd.map((a, i) => (i === 4 ? mark : i === 6 ? policy : a))); return [r.exitCode, r.stdout.toString().trim()]; };
    const g = RESTRICTED_GENERATION;
    // No mark: set up before generations were recorded.
    expect(state()).toEqual([RESTRICTED_STATE.older, '0']);
    writeFileSync(policy, RESTRICTED_POLICY_JSON);
    const cases: [string, (string | number)[]][] = [['junk', [RESTRICTED_STATE.older, '0']], [String(g - 1), [RESTRICTED_STATE.older, String(g - 1)]], [String(g), [RESTRICTED_STATE.current, String(g)]]];
    for (const [m, want] of cases) {
      writeFileSync(mark, m);
      expect([m, state()]).toEqual([m, want]);
    }
    // As a supervisor writes the policy (echo, with a newline): still current.
    writeFileSync(policy, `${RESTRICTED_POLICY_JSON}\n`);
    expect(state()).toEqual([RESTRICTED_STATE.current, String(g)]);
    // An older template's supervisor wrote its own at a cold boot.
    writeFileSync(policy, JSON.stringify({ URLBlocklist: ['file://*'] }));
    expect(state()).toEqual([RESTRICTED_STATE.policyStale, String(g)]);
    // A newer control plane brought it further: left as it is, whatever the policy file says.
    writeFileSync(mark, String(g + 1));
    expect(state()).toEqual([RESTRICTED_STATE.current, String(g + 1)]);
    // A create's record.
    expect(Bun.spawnSync(restrictedMarkCmd().map((a, i) => (i === 4 ? mark : a))).exitCode).toBe(0);
    expect(readFileSync(mark, 'utf8')).toBe(String(g));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the upgrade asks again under the guest lock: a guest another control plane brought up to date meanwhile is left as it is', async () => {
  const d = tmp();
  try {
    const p = { mark: join(d, 'mark'), policy: join(d, 'policy'), tmp: join(d, 'cdp-filter.cjs.01TEST.new'), lock: join(d, 'lock'), filter: join(d, 'cdp-filter.cjs') };
    const cmd = restrictedUpgradeCmd(p.tmp, 20);
    expect([cmd[3], cmd[4], cmd[5], cmd[6], cmd[7], cmd[8], cmd[9], cmd[10]]).toEqual(['restricted-upgrade', RESTRICTED_MARK, String(RESTRICTED_GENERATION),
      RESTRICTED_POLICY_FILE, RESTRICTED_POLICY_JSON, p.tmp, RESTRICTED_LOCK, CDP_FILTER_FILE]);
    const at = cmd.map((a, i) => ({ 4: p.mark, 6: p.policy, 9: p.lock, 10: p.filter } as Record<number, string>)[i] ?? a);
    const run = () => Bun.spawn(at, { stdout: 'pipe' });
    const g = RESTRICTED_GENERATION;
    writeFileSync(p.filter, 'the guest\'s filter');
    // Current, or a newer control plane's: nothing written, the temporary filter gone.
    for (const [m, pol, said] of [[String(g), RESTRICTED_POLICY_JSON, `current ${g}`], [String(g + 1), '{}', `current ${g + 1}`]]) {
      writeFileSync(p.mark, m); writeFileSync(p.policy, pol); writeFileSync(p.tmp, 'a new filter');
      const r = run();
      expect([await r.exited, (await new Response(r.stdout).text()).trim()]).toEqual([0, said]);
      expect([existsSync(p.tmp), readFileSync(p.filter, 'utf8'), readFileSync(p.mark, 'utf8')]).toEqual([false, 'the guest\'s filter', m]);
    }
    // Stale when it starts, but another upgrade holds the lock and brings it up to date: this one
    // waits for the lock, finds it current, and does nothing more.
    rmSync(p.mark); writeFileSync(p.policy, '{}'); writeFileSync(p.tmp, 'a new filter');
    const other = Bun.spawn(['flock', p.lock, 'sh', '-c', `sleep 0.6; printf %s '${RESTRICTED_POLICY_JSON}' >"$1"; printf %s ${g} >"$2"`, 'other', p.policy, p.mark]);
    await Bun.sleep(150);
    const t0 = performance.now();
    const r = run();
    expect([await r.exited, (await new Response(r.stdout).text()).trim()]).toEqual([0, `current ${g}`]);
    expect(performance.now() - t0).toBeGreaterThan(300);
    expect(await other.exited).toBe(0);
    expect([existsSync(p.tmp), readFileSync(p.filter, 'utf8')]).toEqual([false, 'the guest\'s filter']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the clear takes every stored certificate decision out of Preferences and leaves the rest as it was', () => {
  const d = tmp();
  try {
    const f = join(d, 'Preferences');
    const clear = () => Bun.spawnSync(['node', '-e', CLEAR_CERT_DECISIONS_JS, f]).exitCode;
    // No file: nothing to do.
    expect(clear()).toBe(0);
    const prefs = { profile: { content_settings: { exceptions: {
      ssl_cert_decisions: { 'https://bank.test:443,*': { setting: { cert_exceptions_map: { '-202+x=': 1 }, version: 1 } } },
      cookies: { 'https://a.example:443,*': { setting: 1 } } } }, name: 'Person 1' }, browser: { window_placement: { maximized: true } } };
    writeFileSync(f, JSON.stringify(prefs));
    chmodSync(f, 0o600);
    expect(clear()).toBe(0);
    const { ssl_cert_decisions: _, ...kept } = prefs.profile.content_settings.exceptions;
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ ...prefs, profile: { ...prefs.profile, content_settings: { exceptions: kept } } });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    // None stored: the file is not written.
    const before = statSync(f).mtimeMs;
    Bun.sleepSync(20);
    expect(clear()).toBe(0);
    expect(statSync(f).mtimeMs).toBe(before);
    // A file that does not parse, or a link in its place, fails rather than be left as it is.
    writeFileSync(f, '{"profile":');
    expect(clear()).not.toBe(0);
    rmSync(f);
    symlinkSync(join(d, 'elsewhere'), f);
    expect(clear()).not.toBe(0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});


test('a saved profile carries cookies and localStorage only: no Preferences, so no stored certificate decision, reaches a new browser', () => {
  const cookie = { name: 'sid', value: 'v', domain: 'bank.test', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' };
  const { json } = profileState({
    cookies: [{ ...cookie, ssl_cert_decisions: { 'https://bank.test:443,*': 1 } }],
    origins: [{ origin: 'https://bank.test', localStorage: [{ name: 'k', value: 'v' }], preferences: {} }],
    preferences: { profile: { content_settings: { exceptions: { ssl_cert_decisions: { 'https://bank.test:443,*': { setting: { cert_exceptions_map: { x: 1 } } } } } } } },
    ssl_cert_decisions: { 'https://bank.test:443,*': 1 },
  });
  expect(JSON.parse(json)).toEqual({ cookies: [cookie], origins: [{ origin: 'https://bank.test', localStorage: [{ name: 'k', value: 'v' }] }] });
  expect(json).not.toContain('ssl_cert_decisions');
});

test('the upgrade\'s stale path: mark off, filter and policy in, the proxy and Chromium restarted, decisions cleared as the browser user, proven, marked', () => {
  const cmd = restrictedUpgradeCmd('/tmp/x.new', 20);
  const script = cmd[2];
  const order = ['flock -w 120 9', 'rm -f "$mark"', `trap 'rm -f "$tmp"; [ -n "$upgraded" ] || restart_proxy' EXIT`, 'mv -f "$tmp" "$filter"', 'mv -f "$pol.new" "$pol"',
    "\npkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'\ni=0",
    'setpriv --reuid=kernel --regid=kernel --init-groups -- node -e "$clear" "$prefs" || exit 23', 'node -e "$prove"; r=$?', 'mv -f "$mark.new" "$mark"', 'upgraded=1\necho "upgraded $want"'];
  const at = order.map((x) => script.indexOf(x));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  // The clear's code and Preferences, then the proof: the in-guest one, which also needs this generation answering.
  expect([cmd[11], cmd[12], cmd[13]]).toEqual([CLEAR_CERT_DECISIONS_JS, `${PROFILE_DIR}/Default/Preferences`, restrictedCdpProbeCmd(20)[4]]);
  expect(cmd[13]).toContain(`const G=${RESTRICTED_GENERATION};`);
  expect(cmd[13]).toContain("method:'Platinum.restrictedGeneration'");
});

// Adversarial review of #4063: a failure before the upgrade's own proxy restart (exit 21, 22) left
// the proxy serving every WebSocket already open through the older filter, URLs revoked or not.
test('a failed upgrade restarts the CDP proxy once the mark is off: no connection stays on the older filter; a current guest is left as it is', () => {
  const d = tmp();
  try {
    const bin = join(d, 'bin'), killed = join(d, 'killed');
    mkdirSync(bin);
    // The guest's pkill, recording what it was asked; chown (root's, in the guest) does nothing here.
    writeFileSync(join(bin, 'pkill'), `#!/bin/sh\nprintf '%s\\n' "$*" >>'${killed}'\n`);
    writeFileSync(join(bin, 'chown'), '#!/bin/sh\nexit 0\n');
    for (const f of ['pkill', 'chown']) chmodSync(join(bin, f), 0o755);
    writeFileSync(join(d, 'not-a-dir'), '');
    const p = { mark: join(d, 'mark'), policy: join(d, 'policy'), tmp: join(d, 'cdp-filter.cjs.01TEST.new'), lock: join(d, 'lock'), filter: join(d, 'cdp-filter.cjs') };
    const g = RESTRICTED_GENERATION;
    const run = (over: Record<number, string> = {}, env: Record<string, string> = {}) => {
      const at = restrictedUpgradeCmd(p.tmp, 20).map((a, i) => ({ 4: p.mark, 6: p.policy, 9: p.lock, 10: p.filter, ...over } as Record<number, string>)[i] ?? a);
      rmSync(killed, { force: true });
      const r = Bun.spawnSync(at, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
      return { exit: r.exitCode, killed: existsSync(killed) ? readFileSync(killed, 'utf8').trim().split('\n') : [], mark: existsSync(p.mark) };
    };
    const proxy = "-9 -u kernel -f ^node /run/pt-browser/cdp-proxy.js";
    writeFileSync(p.filter, 'the older filter');
    // Current: under the lock nothing is done, the proxy left running.
    writeFileSync(p.mark, String(g)); writeFileSync(p.policy, RESTRICTED_POLICY_JSON); writeFileSync(p.tmp, 'a new filter');
    expect(run()).toEqual({ exit: 0, killed: [], mark: true });
    // 21: the filter not moved into place (its temporary file gone). The mark is off and the proxy restarted.
    writeFileSync(p.mark, String(g - 1)); rmSync(p.tmp, { force: true });
    expect(run()).toEqual({ exit: 21, killed: [proxy], mark: false });
    expect(readFileSync(p.filter, 'utf8')).toBe('the older filter');
    // 22: the filter in, the policy not written. Restarted, whatever the exec's environment says.
    writeFileSync(p.mark, String(g - 1)); writeFileSync(p.tmp, 'a new filter');
    expect(run({ 6: join(d, 'not-a-dir', 'policy') }, { upgraded: '1' })).toEqual({ exit: 22, killed: [proxy], mark: false });
    expect(readFileSync(p.filter, 'utf8')).toBe('a new filter');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the operator\'s sweep restarts a guest\'s CDP proxy only when no upgrade holds the guest\'s lock', async () => {
  const cmd = restrictedSweepRestartCmd();
  expect([cmd[3], cmd[4]]).toEqual(['restricted-sweep-restart', RESTRICTED_LOCK]);
  const [lockLine, kill] = cmd[2].split('\n');
  expect([lockLine, kill]).toEqual([`exec 9>"$1" && flock -n 9 || exit ${RESTRICTED_SWEEP_HELD}`, "pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'"]);
  const d = tmp();
  try {
    const lock = join(d, 'lock');
    // Held by an upgrade: the sweep leaves the proxy to it, and says so, at once.
    // -o: the lock is the flock process's own, so killing it lets go of the lock.
    const held = Bun.spawn(['flock', '-o', lock, 'sleep', '5']);
    await Bun.sleep(150);
    const t0 = performance.now();
    // Only the lock line runs here (the kill is the guest's): what it answers while the lock is held.
    const r = Bun.spawnSync(['sh', '-c', `${lockLine}\nexit 0`, 'sweep', lock]);
    expect([r.exitCode, performance.now() - t0 < 1000]).toEqual([RESTRICTED_SWEEP_HELD, true]);
    held.kill(); await held.exited;
    expect(Bun.spawnSync(['sh', '-c', `${lockLine}\nexit 0`, 'sweep', lock]).exitCode).toBe(0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
