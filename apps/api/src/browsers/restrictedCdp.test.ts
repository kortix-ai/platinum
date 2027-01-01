// Restricted CDP's pieces agree with each other: the path and env the template's CDP proxy reads
// are the ones the create writes, both supervisors start a restricted browser on about:blank, and
// the filter rides in the create rather than in the template's capped entrypoint.

import { expect, test } from 'bun:test';
import {
  BROWSER_SUPERVISOR, BROWSER_TEMPLATE_BUILD, CDP_ACCESS_ENV, CDP_FILTER_FILE, CDP_FILTER_JS, CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS,
  HEADFUL_FINGERPRINT_FLAGS, HEADFUL_FLAGS, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE_BUILD, LAUNCH_DIR, PROFILE_DIR, RESTRICTED_POLICY_FILE, guestFiles,
  restrictedCdpProbeCmd, restrictedPolicy, CLEAR_CERT_DECISIONS_JS, RESTRICTED_GENERATION, RESTRICTED_LOCK, RESTRICTED_MARK, RESTRICTED_POLICY_JSON,
  RESTRICTED_STATE, RESTRICTED_SWEEP_HELD, RESTRICTED_UPGRADE_EXIT, RESTRICTED_NET_CHECK, RESTRICTED_NET_CHAIN, RESTRICTED_NET_LOCK, RESTRICTED_NET_TRIES, RESTRICTED_PROOF_PORT, restrictedNetScript, restrictedNetCmd, restrictedMarkCmd, restrictedStateCmd, restrictedSweepRestartCmd, restrictedUpgradeCmd,
} from './image';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
    const starts = proxyStarts(lines);
    expect(write).toBeLessThan(starts.release);
    expect(write).toBeLessThan(starts.cold);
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
// Generation 4 (#4115): the guest's network rules (image.ts restrictedNetScript) and the proof that
// needs them, which every running restricted browser must get; on top of generation 3's filter
// (#4063 with #3923's per-answer filter, private contexts and remote objects, and #4121's login
// window left held). #4116's action speed rides along without a raise of its own: its fast path runs
// only when the CDP proxy passes fastAnswers, which only a browser created with the flag's env does.
// So does the wave-3 check's fix (still 4, unreleased): no event names a private target or context,
// one only the discovery session saw included, no command names one, and a deeply nested sessionId
// is not walked. So does the proof's own port fix: its TLS site waits for PROOF_PORT instead of
// taking a port the rules refuse, and each proof logs its steps' times; a running browser was already
// proven and need not get it.
// Generation 5 (#4281): the policy fills no saved password, address or card into a page
// (PasswordManagerBlocklist '*', PasswordManagerEnabled, AutofillAddressEnabled and
// AutofillCreditCardEnabled false) and grants no File System Access (DefaultFileSystem*GuardSetting 2),
// which a running restricted browser must get. Raised rather than left to the policy check (exit 11):
// a node at the same generation with the other policy would write its own back (a rolling deploy, a
// revert), and each write restarts Chromium; a higher generation is left as it is by an older node
// (the mixed-version test below). The fix of the proof's certificate, whose serial number had a zero byte too many one
// time in 256, rides along without a raise: a running browser was already proven and need not get it.
const PINNED = { generation: 5, filter: '6e2c80046c348afdcb15754018a2b4b3ed2e3ae3d8d8570ce77fd1bfae774fa6', policy: 'eedb7f0e4bd5886d37838e525046cfc8212dc4eaeb07cf30e58bd7bb7348354e' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Where a supervisor's CDP proxy starts doing anything: the release of a prestarted one (image.ts
 *  PROXY_PRESTART) and the cold start after the restore. A prestarted proxy starts before the hold
 *  but waits, parked at its first statement, until that release; its restart waits for the release's
 *  env file. Those are the only proxy lines before the restore, which this checks too. */
function proxyStarts(lines: string[]): { release: number; cold: number } {
  const restored = lines.findIndex((l) => l.includes('restored from the template image'));
  lines.forEach((l, i) => {
    if (i < restored && l.includes('cdp-proxy.js')) {
      const gated = l.includes('PT_PROXY_PRESTART_FIFO=') || lines.slice(Math.max(0, i - 3), i).some((p) => p.includes('until [ -f /run/pt-browser/prestart/release.env ]'));
      expect({ line: l.trim(), gated }).toEqual({ line: l.trim(), gated: true });
    }
  });
  return {
    release: lines.findIndex((l) => l.includes("echo go >/run/pt-browser/prestart/go")),
    cold: lines.findIndex((l, i) => i > restored && l.includes('cdp-proxy.js')),
  };
}

/** restrictedStateCmd as `node` asks it, run for real on a guest's mark and policy file in `dir`
 *  (the network rules' check stands in as passed): its exit. */
function stateAs(dir: string, node?: { generation: number; policyJson: string }): number {
  const argv = restrictedStateCmd(node);
  argv[4] = join(dir, 'mark'); argv[6] = join(dir, 'policy.json'); argv[8] = 'true';
  return Bun.spawnSync(argv).exitCode ?? -1;
}

test('mixed versions: a node never rewrites a policy of a newer generation, and a newer node upgrades an older guest', () => {
  // The previous node: one generation lower, with the policy as it was before this generation.
  const { PasswordManagerBlocklist: _1, PasswordManagerEnabled: _2, AutofillAddressEnabled: _3, AutofillCreditCardEnabled: _4,
    DefaultFileSystemReadGuardSetting: _5, DefaultFileSystemWriteGuardSetting: _6, ...previous } = JSON.parse(RESTRICTED_POLICY_JSON);
  const older = { generation: RESTRICTED_GENERATION - 1, policyJson: JSON.stringify(previous) };
  expect(older.policyJson).not.toBe(RESTRICTED_POLICY_JSON);
  const guest = (mark: string, policy: string) => {
    const d = tmp();
    writeFileSync(join(d, 'mark'), mark);
    writeFileSync(join(d, 'policy.json'), policy);
    return d;
  };
  // A guest this release brought up to date: current here; the older node leaves it as it is (no
  // upgrade, so no rewrite and no restart), during a rolling deploy or after a revert.
  const upgraded = guest(String(RESTRICTED_GENERATION), RESTRICTED_POLICY_JSON);
  expect(stateAs(upgraded)).toBe(RESTRICTED_STATE.current);
  expect(stateAs(upgraded, older)).toBe(RESTRICTED_STATE.current);
  // An older template's cold boot wrote its own policy under this generation's mark: this node puts its
  // policy back; the older node still leaves it.
  const coldBooted = guest(String(RESTRICTED_GENERATION), older.policyJson);
  expect(stateAs(coldBooted)).toBe(RESTRICTED_STATE.policyStale);
  expect(stateAs(coldBooted, older)).toBe(RESTRICTED_STATE.current);
  // A guest the older node set up: older here, so upgraded (filter, policy, generation together); current there.
  const previousGuest = guest(String(RESTRICTED_GENERATION - 1), older.policyJson);
  expect(stateAs(previousGuest)).toBe(RESTRICTED_STATE.older);
  expect(stateAs(previousGuest, older)).toBe(RESTRICTED_STATE.current);
});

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
    expect([cmd[3], cmd[4], cmd[5], cmd[6], cmd[7], cmd[8]]).toEqual(['restricted-state', RESTRICTED_MARK, String(RESTRICTED_GENERATION), RESTRICTED_POLICY_FILE, RESTRICTED_POLICY_JSON, RESTRICTED_NET_CHECK]);
    // The network rules are asked about last; this machine has none, so the check is stood in for.
    let net = 'true';
    const state = () => { const r = Bun.spawnSync(cmd.map((a, i) => (i === 4 ? mark : i === 6 ? policy : i === 8 ? net : a))); return [r.exitCode, r.stdout.toString().trim()]; };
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
    // This generation and this policy, but the network rules gone (a reboot from an older template): stale.
    writeFileSync(mark, String(g)); writeFileSync(policy, RESTRICTED_POLICY_JSON); net = 'false';
    expect(state()).toEqual([RESTRICTED_STATE.policyStale, String(g)]);
    net = 'true';
    writeFileSync(mark, String(g + 1));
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
    // The network rules' check (argv 15) is stood in for: they are in (this machine has none).
    expect(cmd[15]).toBe(RESTRICTED_NET_CHECK);
    const at = cmd.map((a, i) => ({ 4: p.mark, 6: p.policy, 9: p.lock, 10: p.filter, 15: 'true' } as Record<number, string>)[i] ?? a);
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
  const order = ['flock -w 120 9', 'rm -f "$mark"', `trap 'rm -f "$tmp"; [ -n "$upgraded" ] || restart_proxy' EXIT`, 'mv -f "$tmp" "$filter"', 'mv -f "$pol.new" "$pol"', 'sh -c "$net" || exit 26',
    "\npkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'\ni=0",
    'setpriv --reuid=kernel --regid=kernel --init-groups -- node -e "$clear" "$prefs" || exit 23', 'node -e "$prove"; r=$?', 'mv -f "$mark.new" "$mark"', 'upgraded=1\necho "upgraded $want"'];
  const at = order.map((x) => script.indexOf(x));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  // The clear's code and Preferences, then the proof: the in-guest one, which also needs this generation answering.
  expect([cmd[11], cmd[12], cmd[13], cmd[14], cmd[15]]).toEqual([CLEAR_CERT_DECISIONS_JS, `${PROFILE_DIR}/Default/Preferences`, restrictedCdpProbeCmd(20)[4], restrictedNetScript(), RESTRICTED_NET_CHECK]);
  // Under the lock, "current" needs the rules in too (adversarial review of #4115).
  expect(script).toContain('[ "$g" -eq "$want" ] && [ "$(cat "$pol" 2>/dev/null)" = "$polJson" ] && sh -c "$netCheck"; }; then echo "current $g"; exit 0; fi');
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
      const at = restrictedUpgradeCmd(p.tmp, 20).map((a, i) => ({ 4: p.mark, 6: p.policy, 9: p.lock, 10: p.filter, 15: 'true', ...over } as Record<number, string>)[i] ?? a);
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
  const [lockLine, kill, chromium, exit] = cmd[2].split('\n');
  expect([lockLine, kill, exit]).toEqual([`exec 9>"$1" && flock -n 9 || exit ${RESTRICTED_SWEEP_HELD}`, "pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'; r=$?", 'exit $r']);
  // The sweep restarts Chromium too (the supervisor starts it again): a page in a context made
  // before this generation's filter cannot keep running. Every process by comm, as the upgrade does.
  expect(chromium).toMatch(/kill -9 "?\$\{d#\/proc\/\}"?/);
  expect(chromium).toContain('chromium*|chrome*');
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

// ── the network layer (adversarial review of #4063: a loopback service read by navigating to it) ──

/** iptables, ip6tables and their -restore stood in for, in `d`/bin. A -C of the OUTPUT jump succeeds
 *  once a restore of that family put the jump in; each restore's input is kept (`commits`); while
 *  `d`/fail.<tool> exists a restore of that family fails, every time when the file is empty, else
 *  the number of times it says. Every call is logged (`calls`), and so is `sleep`, which sleeps not. */
function fakeNetfilter(d: string) {
  const bin = join(d, 'bin'), log = join(d, 'calls');
  mkdirSync(bin, { recursive: true });
  for (const t of ['iptables', 'ip6tables']) {
    writeFileSync(join(bin, t), `#!/bin/sh
printf '%s %s\\n' ${t} "$*" >>'${log}'
case "$*" in *' -C OUTPUT '*) [ -f '${d}/slowcheck' ] && /bin/sleep 0.3; [ -f '${d}/jump.${t}' ]; exit $?;; esac
exit 0
`);
    writeFileSync(join(bin, `${t}-restore`), `#!/bin/sh
printf '%s-restore %s\\n' ${t} "$*" >>'${log}'
n=$(ls '${d}' | grep -c '^commit\\.${t}\\.'); f='${d}/commit.${t}.'$n
cat >"$f"
if [ -f '${d}/fail.${t}' ]; then
  left=$(cat '${d}/fail.${t}'); [ -z "$left" ] && exit 4
  [ "$left" -gt 0 ] && { echo $((left - 1)) >'${d}/fail.${t}'; exit 4; }
fi
grep -q '^-I OUTPUT 1 ' "$f" && : >'${d}/jump.${t}'
exit 0
`);
  }
  writeFileSync(join(bin, 'sleep'), `#!/bin/sh\nprintf 'sleep %s\\n' "$*" >>'${log}'\n`);
  for (const f of ['iptables', 'ip6tables', 'iptables-restore', 'ip6tables-restore', 'sleep']) chmodSync(join(bin, f), 0o755);
  return {
    bin,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } as Record<string, string>,
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    commits: (t: string) => readdirSync(d).filter((f) => f.startsWith(`commit.${t}.`)).sort((a, b) => Number(a.split('.').pop()) - Number(b.split('.').pop()))
      .map((f) => readFileSync(join(d, f), 'utf8').trim().split('\n')),
  };
}
/** What one family's restore commits: the chain declared (made, or emptied when it is there) and filled. */
const chainCommit = (loop: string, linkLocal: string, ports: number[]) => ['*filter', ':PT_RESTRICTED -',
  ...ports.map((p) => `-A PT_RESTRICTED -p tcp --syn -d ${loop} --dport ${p} -j RETURN`),
  '-A PT_RESTRICTED -p tcp --syn -m addrtype --dst-type LOCAL -j REJECT --reject-with tcp-reset',
  '-A PT_RESTRICTED -p udp -m addrtype --dst-type LOCAL -j REJECT',
  `-A PT_RESTRICTED -p tcp --syn -d ${linkLocal} -j REJECT --reject-with tcp-reset`,
  `-A PT_RESTRICTED -p udp -d ${linkLocal} -j REJECT`];
const V4 = chainCommit('127.0.0.0/8', '169.254.0.0/16', [9222, 18120, 18121]), V6 = chainCommit('::1/128', 'fe80::/10', []);
const JUMP = '-I OUTPUT 1 -m owner --uid-owner kernel -j PT_RESTRICTED';

test('the network rules: the browser user, new connections only, to the guest itself and link-local, but its three loopback ports; each family in one commit', () => {
  // The exempt ports: Chromium's DevTools port, the proxy forwarder's, the filter's policy proof's.
  expect(RESTRICTED_PROOF_PORT).toBe(18121);
  expect(RESTRICTED_NET_CHAIN).toBe('PT_RESTRICTED');
  expect(RESTRICTED_NET_CHECK).toBe('iptables -w -C OUTPUT -m owner --uid-owner kernel -j PT_RESTRICTED 2>/dev/null && ip6tables -w -C OUTPUT -m owner --uid-owner kernel -j PT_RESTRICTED 2>/dev/null');
  expect(restrictedNetCmd()).toEqual(['sh', '-c', restrictedNetScript(), 'restricted-net']);
  const d = tmp();
  try {
    const nf = fakeNetfilter(d);
    const run = () => Bun.spawnSync(['sh', '-c', restrictedNetScript()], { env: nf.env }).exitCode;
    // First install: the chain made and filled and the jump put in, one commit per family. Only SYN,
    // so a reply of a server the browser user owns (the CDP proxy answering on loopback) passes; no
    // exemption in v6 (Chromium listens on 127.0.0.1 only).
    expect(run()).toBe(0);
    expect([nf.commits('iptables'), nf.commits('ip6tables')]).toEqual([[[...V4, JUMP, 'COMMIT']], [[...V6, JUMP, 'COMMIT']]]);
    // Again (the create's exec after the supervisor's, an upgrade): emptied and refilled in the same
    // commit, so the live jump never leads to an empty chain (adversarial review of #4115: flushed
    // and refilled a rule at a time, 19 of 20 reinstalls let a connection through); no second jump.
    expect(run()).toBe(0);
    expect([nf.commits('iptables')[1], nf.commits('ip6tables')[1]]).toEqual([[...V4, 'COMMIT'], [...V6, 'COMMIT']]);
    // iptables itself is only asked whether the jump is there; every change is a restore that keeps
    // the rest of the table and waits for the xtables lock.
    const calls = nf.calls();
    expect(calls.filter((c) => /^ip6?tables /.test(c)).every((c) => c.endsWith(' -w -C OUTPUT -m owner --uid-owner kernel -j PT_RESTRICTED'))).toBe(true);
    expect(calls.filter((c) => c.includes('-restore ')).map((c) => c.split(' ').slice(1).join(' '))).toEqual(Array(4).fill('-w --noflush'));
    // A commit that does not go in fails the script, before the next family is tried.
    writeFileSync(join(d, 'fail.iptables'), '');
    expect(run()).toBe(1);
    expect(nf.commits('ip6tables')).toHaveLength(2);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// Dev 2026-12-06: the supervisor's install and the create's own (restrictedNetCmd) start in the same
// millisecond on a restored guest; both found no jump and both put one in. One install at a time now.
test('two installs at the same moment, the supervisor\'s and the create\'s, put in one jump, not two', async () => {
  expect(restrictedNetScript().split('\n').slice(0, 2)).toEqual([`l=${RESTRICTED_NET_LOCK}; [ -w /run ] || l=/tmp/pt-restricted-net.lock`,
    'exec 8>>"$l" && flock -w 10 8 || exit 1']);
  const d = tmp();
  try {
    const nf = fakeNetfilter(d);
    // Each one's check takes 300 ms, so without the lock both see no jump before either commits.
    writeFileSync(join(d, 'slowcheck'), '');
    const both = [0, 1].map(() => Bun.spawn(['sh', '-c', restrictedNetScript()], { env: nf.env }));
    expect(await Promise.all(both.map((p) => p.exited))).toEqual([0, 0]);
    for (const t of ['iptables', 'ip6tables']) {
      expect(nf.commits(t)).toHaveLength(2);
      expect(nf.commits(t).filter((c) => c.includes(JUMP))).toHaveLength(1);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a restricted browser\'s supervisor installs the rules before Chromium and the proxy start, tries again for 15 s, and a browser that is not restricted gets none', () => {
  const line = BROWSER_SUPERVISOR.split('\n').find((l) => l.includes('restricted-net.sh'))!;
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const f = guestFiles(sup);
    expect(f['restricted-net.sh']).toBe(restrictedNetScript());
    const lines = sup.replace('. $R/display.sh\n', f['display.sh'] ?? '').replace('. $R/hold.sh\n', f['hold.sh']).split('\n');
    const at = lines.findIndex((l) => l.includes('restricted-net.sh'));
    expect(lines[at]).toBe(line);
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.includes('restored from the template image')));
    const starts = proxyStarts(lines);
    expect(at).toBeLessThan(starts.release);
    expect(at).toBeLessThan(starts.cold);
    expect(at).toBeLessThan(lines.findIndex((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile')));
  }
  expect(line.startsWith(`[ -z "$${CDP_ACCESS_ENV}" ] || `)).toBe(true);
  expect(RESTRICTED_NET_TRIES).toBe(30);
  // The supervisor's own line, with the guest's script and netfilter stood in for.
  const d = tmp();
  try {
    const nf = fakeNetfilter(d);
    const R = join(d, 'run');
    mkdirSync(R);
    writeFileSync(join(R, 'restricted-net.sh'), restrictedNetScript());
    const sup = (env: Record<string, string> = {}) => {
      const r = Bun.spawnSync(['sh', '-c', line], { env: { ...nf.env, R, ...env } });
      return { exit: r.exitCode, out: r.stdout.toString().trim() };
    };
    const restricted = { [CDP_ACCESS_ENV]: 'restricted' };
    const count = (what: string) => nf.calls().filter((c) => c.startsWith(what)).length;
    // Not restricted: nothing.
    expect(sup()).toEqual({ exit: 0, out: '' });
    expect(nf.calls()).toEqual([]);
    // Restricted: in at the first try.
    expect(sup(restricted)).toEqual({ exit: 0, out: '' });
    expect([count('iptables-restore'), count('ip6tables-restore'), count('sleep')]).toEqual([1, 1, 0]);
    // The kernel modules not up yet at a cold boot (the first three tries fail): tried again every half second until in.
    writeFileSync(join(d, 'fail.iptables'), '3');
    expect(sup(restricted)).toEqual({ exit: 0, out: '' });
    expect([count('iptables-restore'), count('ip6tables-restore'), count('sleep 0.5')]).toEqual([5, 2, 3]);
    // Never in: after RESTRICTED_NET_TRIES the supervisor ends, saying so, before the proxy and Chromium.
    writeFileSync(join(d, 'fail.iptables'), '');
    expect(sup(restricted)).toEqual({ exit: 1, out: '[pt-browser] the restricted network rules did not go in after 30 tries; Chromium is not started' });
    expect([count('iptables-restore'), count('ip6tables-restore'), count('sleep 0.5')]).toEqual([5 + RESTRICTED_NET_TRIES, 2, 3 + RESTRICTED_NET_TRIES - 1]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// Adversarial review of #4115: under the lock the upgrade looked at the mark and the policy only. A
// guest at this generation and policy with no rules (a cold boot from a template whose supervisor
// installs none) printed "current", was recorded current, and never got them back.
test('the upgrade: this generation and this policy but the rules gone takes the whole path; the rules go back in, and the state check passes after', () => {
  const d = tmp();
  try {
    const nf = fakeNetfilter(d);
    // The guest's root and browser-user steps do nothing here: pkill, chown, setpriv (the clear),
    // node (the proof passes).
    for (const [f, body] of [['pkill', 'exit 1'], ['chown', 'exit 0'], ['setpriv', 'exit 0'], ['node', 'exit 0']]) {
      writeFileSync(join(nf.bin, f), `#!/bin/sh\nprintf '%s\\n' '${f}' >>'${join(d, 'calls')}'\n${body}\n`);
      chmodSync(join(nf.bin, f), 0o755);
    }
    const procs = join(d, 'procs');
    mkdirSync(procs);
    const p = { mark: join(d, 'mark'), policy: join(d, 'policy'), tmp: join(d, 'cdp-filter.cjs.01TEST.new'), lock: join(d, 'lock'), filter: join(d, 'cdp-filter.cjs') };
    const g = RESTRICTED_GENERATION;
    const cmd = restrictedUpgradeCmd(p.tmp, 20);
    // Chromium's processes are looked for in a directory of this test's own, never this machine's /proc.
    const script = cmd[2].replaceAll('/proc/[0-9]*', `${procs}/[0-9]*`);
    expect(cmd[2].split('/proc/[0-9]*').length).toBe(4);
    expect(script).not.toContain(' /proc/');
    const upgrade = () => {
      const r = Bun.spawnSync(cmd.map((a, i) => (i === 2 ? script : ({ 4: p.mark, 6: p.policy, 9: p.lock, 10: p.filter } as Record<number, string>)[i] ?? a)), { env: nf.env });
      return { exit: r.exitCode, out: r.stdout.toString().trim() };
    };
    const state = () => {
      const r = Bun.spawnSync(restrictedStateCmd().map((a, i) => (i === 4 ? p.mark : i === 6 ? p.policy : a)), { env: nf.env });
      return [r.exitCode, r.stdout.toString().trim()];
    };
    writeFileSync(p.mark, String(g)); writeFileSync(p.policy, RESTRICTED_POLICY_JSON);
    writeFileSync(p.filter, 'this generation\'s filter'); writeFileSync(p.tmp, 'this generation\'s filter');
    expect(state()).toEqual([RESTRICTED_STATE.policyStale, String(g)]);
    // A rules commit that fails: exit 26, the mark off (still stale), the proxy restarted.
    writeFileSync(join(d, 'fail.iptables'), '');
    expect(upgrade()).toEqual({ exit: 26, out: '' });
    expect([existsSync(p.mark), nf.calls().filter((c) => c === 'pkill').length]).toEqual([false, 1]);
    // It goes in: the whole path, the rules in (one commit per family, the jump with them), proven, marked.
    rmSync(join(d, 'fail.iptables'));
    writeFileSync(p.mark, String(g)); writeFileSync(p.tmp, 'this generation\'s filter');
    expect(upgrade()).toEqual({ exit: 0, out: `upgraded ${g}` });
    expect([nf.commits('iptables').at(-1), nf.commits('ip6tables').at(-1)]).toEqual([[...V4, JUMP, 'COMMIT'], [...V6, JUMP, 'COMMIT']]);
    expect(readFileSync(p.mark, 'utf8')).toBe(String(g));
    expect(state()).toEqual([RESTRICTED_STATE.current, String(g)]);
    // Now current under the lock too: nothing is done.
    const before = nf.calls().length;
    writeFileSync(p.tmp, 'this generation\'s filter');
    expect(upgrade()).toEqual({ exit: 0, out: `current ${g}` });
    expect(nf.calls().slice(before).filter((c) => !/ -w -C OUTPUT /.test(c))).toEqual([]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the proof asks the network layer too, unless a test guest has none; the upgrade names its failure', () => {
  expect(restrictedCdpProbeCmd(20)[4]).toContain('const N=1;');
  expect(restrictedCdpProbeCmd(20)[4]).toContain('process.exit(6)');
  expect(restrictedCdpProbeCmd(20, false)[4]).toContain('const N=0;');
  expect(restrictedCdpProbeCmd(20, false)[4].replace('const N=0;', 'const N=1;')).toBe(restrictedCdpProbeCmd(20)[4]);
  expect(RESTRICTED_UPGRADE_EXIT[26]).toBe('the network rules were not installed');
});

test('browsers that are not restricted carry none of it: the rules are one line run only for the restricted env, and the policy and switches are unchanged', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    expect(sup.split('\n').filter((l) => l.includes('iptables') || l.includes('restricted-net.sh')).every((l) => l.startsWith(`[ -z "$${CDP_ACCESS_ENV}" ] || `))).toBe(true);
    expect(sup).not.toContain('PT_RESTRICTED');
  }
  expect(RESTRICTED_POLICY_JSON).toBe(JSON.stringify(restrictedPolicy(9222)));
  for (const f of CHROMIUM_FLAGS) expect(f).not.toMatch(/proxy-server|host-resolver/);
});
