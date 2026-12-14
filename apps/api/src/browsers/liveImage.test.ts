// Live browser images (liveImage.ts, image.ts LIVE_SH): which creates get one, on which hosts, from
// which template, and what the guest decides at the restore, run in sh.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_SUPERVISOR, BROWSER_TEMPLATE, BROWSER_TEMPLATE_PREFIXES, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE_PREFIXES, KILL_NETWORK, KILL_RESEEDED, LIVE_BUILDER_KEYS,
  LIVE_ANY_CPU_ENV, LIVE_CLASS_ENV, LIVE_CLOCK, LIVE_POLICY, LIVE_POLICY_FILE, LIVE_RESEED, LIVE_WHY, LIVE_ZONE, guestFiles, kindOfTemplate,
} from './image';
import {
  LIVE_CLASSES, LIVE_IDENTITY_KEYS, LIVE_TEMPLATE_PREFIX, bakeWaitMs, hostQualifies, liveClassEnv, liveClassOf, liveEligible, liveRecipe,
  liveRecipeId, liveTemplateName, pickLiveTemplate, vendorOfCpuModel,
} from './liveImage';
import { fingerprintEnv, fingerprintFor } from './fingerprint';
import { launchFlags } from './proxy';
import { K, __setConfigValueForTest, browserLiveImageAnyCpuAnywhere, browserLiveImageAnyCpuOn, browserLiveImageAnywhere, browserLiveImageOn } from '../config';
import { liveBrowserTemplateRefusal } from '../api/sandboxes';
import { Database } from 'bun:sqlite';

const MANAGED = { PT_BROWSER_LAUNCH_FLAGS: launchFlags(null, 'managed').join(' ') };
const envOf = (input: Parameters<typeof fingerprintFor>[1], extra: Record<string, string> = {}) =>
  ({ ...fingerprintEnv(fingerprintFor(`seed-${Math.random()}`, input)), ...extra });

describe('which creates are in a live class', () => {
  test('the default fingerprint (Linux, US) is, bare or on the managed proxy, whatever its seed, zone or screen', () => {
    for (let i = 0; i < 20; i++) {
      expect(liveClassOf(envOf({}))).toBe('us-en-bare');
      expect(liveClassOf(envOf({ country: 'US' }, MANAGED))).toBe('us-en-managed');
    }
    // The zone, screen and window are applied at the restore: any of them is in.
    expect(liveClassOf(envOf({ country: 'US', timezone: 'Asia/Tokyo' }))).toBe('us-en-bare');
  });

  test('what only a launch sets differs: not in a class', () => {
    expect(liveClassOf(envOf({ country: 'GB' }))).toBeNull();
    expect(liveClassOf(envOf({ locale: 'fr-FR' }))).toBeNull();
    expect(liveClassOf(envOf({ platform: 'windows' }))).toBeNull();
    expect(liveClassOf(envOf({ platform: 'mac' }))).toBeNull();
    expect(liveClassOf(envOf({}, { PT_BROWSER_LAUNCH_FLAGS: '--disable-quic' }))).toBeNull();
    const fp = fingerprintFor('older', {}, '154.0.7000.1');
    expect(liveClassOf(fingerprintEnv(fp))).toBeNull();
    expect(liveClassOf({})).toBeNull();
  });

  test('the class identity is the four launch-only lines, and the builder carries only keys the guest unsets before the create\'s', () => {
    expect([...LIVE_IDENTITY_KEYS]).toEqual(['PT_BROWSER_UA', 'PT_BROWSER_LANG', 'PT_BROWSER_ACCEPT_LANG', 'PT_BROWSER_LAUNCH_FLAGS']);
    for (const cls of LIVE_CLASSES) {
      const env = liveClassEnv(cls);
      expect(env[LIVE_CLASS_ENV]).toBe(cls);
      for (const k of Object.keys(env)) if (k !== LIVE_CLASS_ENV) expect(LIVE_BUILDER_KEYS as readonly string[]).toContain(k);
      expect(env).toMatchObject({ PT_BROWSER_LANG: 'en-US', PT_BROWSER_ACCEPT_LANG: 'en-US,en', PT_BROWSER_SCREEN: '{0,0 1920x1080 workAreaTop=32 workAreaBottom=0}',
        PT_BROWSER_WINDOW: '1920,1048', PT_BROWSER_WINDOW_POS: '0,32' });
      expect(env.PT_BROWSER_UA).toMatch(/^Mozilla\/5\.0 \(X11; Linux x86_64\) .* Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
    }
    expect(liveClassEnv('us-en-managed').PT_BROWSER_LAUNCH_FLAGS).toBe('--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic');
    expect('PT_BROWSER_LAUNCH_FLAGS' in liveClassEnv('us-en-bare')).toBe(false);
  });

  test('only a headless, fingerprinted create on the current template, with no profile, restricted CDP, signing, console events, extensions or custom proxy', () => {
    const base = { kind: 'headless' as const, current: true, fingerprinted: true, profile: false, restricted: false, webBotAuth: false,
      consoleEvents: false, extensions: false, proxy: null as 'managed' | 'custom' | null, quickProxy: false };
    expect(liveEligible(base)).toBe(true);
    expect(liveEligible({ ...base, proxy: 'managed', quickProxy: true })).toBe(true);
    for (const off of [{ kind: 'headful' as const }, { current: false }, { fingerprinted: false }, { profile: true }, { restricted: true },
      { webBotAuth: true }, { consoleEvents: true }, { extensions: true }, { proxy: 'custom' as const }, { proxy: 'custom' as const, quickProxy: true },
      // A managed proxy whose exit decides the fingerprint (no place named): its Chromium restarts on a launch file.
      { proxy: 'managed' as const, quickProxy: false }]) {
      expect(liveEligible({ ...base, ...off })).toBe(false);
    }
  });
});

describe('on which hosts', () => {
  test('a CPU model\'s vendor, as /proc/cpuinfo names it; anything else is not known', () => {
    expect(vendorOfCpuModel('AMD EPYC 8434P 48-Core Processor')).toBe('AuthenticAMD');
    expect(vendorOfCpuModel('AMD Ryzen 9 7950X3D 16-Core Processor')).toBe('AuthenticAMD');
    expect(vendorOfCpuModel('Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz')).toBe('GenuineIntel');
    expect(vendorOfCpuModel('Intel(R) Core(TM) i9-13900K')).toBe('GenuineIntel');
    for (const m of ['', 'Neoverse-V2', undefined, null, 42]) expect(vendorOfCpuModel(m)).toBeNull();
  });

  test('a host qualifies only as Intel offering its guests RDRAND; AMD never, whatever it offers; not reported, never', () => {
    const intel = 'Intel(R) Xeon(R) CPU E5-2620 v3 @ 2.40GHz', amd = 'AMD EPYC 8434P 48-Core Processor';
    const ecx = (rdrand: boolean) => ({ '0x1.0.ecx': (rdrand ? 1 << 30 : 0) | 0x7ffa3203 & ~(1 << 30), '0x7.0.ebx': 0x029c6fbf });
    expect(hostQualifies({ cpuModel: intel, cpuFeatures: ecx(true) })).toBe(true);
    expect(hostQualifies({ cpuModel: intel, cpuFeatures: ecx(false) })).toBe(false);
    expect(hostQualifies({ cpuModel: amd, cpuFeatures: ecx(true) })).toBe(false);
    expect(hostQualifies({ cpuModel: intel })).toBe(false);
    expect(hostQualifies({ cpuFeatures: ecx(true) })).toBe(false);
    for (const m of [null, undefined, {}, 'x']) expect(hostQualifies(m)).toBe(false);
  });

  test('a create from a global live template is the browsers service\'s alone; an org\'s template of such a name is the org\'s', () => {
    const name = liveTemplateName('us-en-bare', new Date());
    expect(liveBrowserTemplateRefusal({ name, orgId: null }, null)).toBe(true);
    expect(liveBrowserTemplateRefusal({ name, orgId: null }, { browser_id: 'brw_01M9195JHZ2FQ5GDZ40YYMY3J7' })).toBe(false);
    expect(liveBrowserTemplateRefusal({ name, orgId: 'org_tenant' }, null)).toBe(false);
    expect(liveBrowserTemplateRefusal({ name: BROWSER_TEMPLATE, orgId: null }, null)).toBe(false);
    expect(liveBrowserTemplateRefusal({ name: null, orgId: null }, null)).toBe(false);
  });

  test('the maximum age is a whole number of hours (the seed baker\'s query takes it as seconds)', () => {
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, 36);
    for (const v of [1.5, 2.25, 24.0001]) expect(() => __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, v)).toThrow(/whole number of hours/);
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, undefined);
  });

  test('a refused bake waits 10 min, doubling, up to 6 h', () => {
    expect([1, 2, 3, 6, 7, 20].map((n) => bakeWaitMs(n) / 60_000)).toEqual([10, 20, 40, 320, 360, 360]);
  });
});

describe('from which template', () => {
  test('a live template\'s name: the recipe by hash, then the bake time; never a kind\'s prefix', () => {
    const name = liveTemplateName('us-en-managed', new Date('2026-12-04T18:46:31.123Z'));
    expect(name).toBe(`live-browser-${liveRecipeId('us-en-managed')}-202612041846`);
    expect(liveRecipeId('us-en-managed')).toMatch(/^us-en-managed-[0-9a-f]{8}$/);
    expect(liveRecipeId('us-en-bare')).not.toBe(liveRecipeId('us-en-managed').replace('managed', 'bare'));
    expect(name.length).toBeLessThanOrEqual(128);
    expect(name).toMatch(/^[a-zA-Z0-9._-]+$/);
    for (const p of [...BROWSER_TEMPLATE_PREFIXES, ...HEADFUL_TEMPLATE_PREFIXES]) expect(name.startsWith(p)).toBe(false);
    expect(kindOfTemplate(name)).toBe('headless');
    // The recipe names the headless template it derives from, whose name carries the image and the guest code.
    expect(liveRecipe('us-en-bare').parent).toBe(BROWSER_TEMPLATE);
    expect(liveRecipe('us-en-bare').capture_env).toEqual({ PT_BROWSER_CAPTURE: '1', ...liveClassEnv('us-en-bare') });
  });

  test('of the ready ones of the class\'s current recipe within the maximum age, the one the most hosts hold, then the newest', () => {
    const now = Date.parse('2026-12-04T20:00:00Z'), H = 3_600_000;
    const row = (cls: 'us-en-bare' | 'us-en-managed', ageMs: number, hosts = 3, state = 'ready', id = `${cls}-${ageMs}`) =>
      ({ id, name: liveTemplateName(cls, new Date(now - ageMs)), state, createdAt: new Date(now - ageMs), hosts });
    const rows = [row('us-en-bare', 25 * H, 9), row('us-en-bare', 3 * H), row('us-en-bare', 2 * H),
      // Just baked: no host holds its image yet.
      row('us-en-bare', 60_000, 0),
      row('us-en-managed', H), row('us-en-bare', 30 * 60_000, 9, 'building'),
      { id: 'old-recipe', name: 'live-browser-us-en-bare-00000000-202612041900', state: 'ready', createdAt: new Date(now - H), hosts: 9 }];
    expect(pickLiveTemplate(rows, 'us-en-bare', now, 24 * H)?.id).toBe(`us-en-bare-${2 * H}`);
    expect(pickLiveTemplate(rows, 'us-en-managed', now, 24 * H)?.id).toBe(`us-en-managed-${H}`);
    // A new bake on its first host does not take every create onto it: the one most hosts hold does.
    expect(pickLiveTemplate([row('us-en-bare', 20 * H, 5), row('us-en-bare', 10 * 60_000, 1)], 'us-en-bare', now, 24 * H)?.id).toBe(`us-en-bare-${20 * H}`);
    expect(pickLiveTemplate([row('us-en-bare', 20 * H, 5), row('us-en-bare', 10 * 60_000, 5)], 'us-en-bare', now, 24 * H)?.id).toBe('us-en-bare-600000');
    // One no host holds never serves; past the maximum age, none.
    expect(pickLiveTemplate([row('us-en-bare', 60_000, 0)], 'us-en-bare', now, 24 * H)).toBeNull();
    expect(pickLiveTemplate([row('us-en-bare', 60_000, 1)], 'us-en-bare', now, 24 * H)?.id).toBe('us-en-bare-60000');
    expect(pickLiveTemplate([row('us-en-bare', 2 * H)], 'us-en-bare', now, H)).toBeNull();
    expect(LIVE_TEMPLATE_PREFIX).toBe('live-browser-');
  });
});

describe('the flag', () => {
  afterEach(() => { for (const k of [K.ORG_OVERRIDES, K.BROWSERS_LIVE_IMAGE, K.BROWSERS_LIVE_IMAGE_ANY_CPU]) __setConfigValueForTest(k, undefined); });

  test('any CPU: off by default; one org by its override, else the flag; anywhere only for an org that has live images too', () => {
    expect(browserLiveImageAnyCpuOn('org_a')).toBe(false);
    expect(browserLiveImageAnyCpuAnywhere()).toBe(false);
    // The grant alone, live images off: nothing to keep a live template for.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImageAnyCpu: true } });
    expect(browserLiveImageAnyCpuOn('org_a')).toBe(true);
    expect(browserLiveImageAnyCpuAnywhere()).toBe(false);
    // Live images on for another org only: still nothing on any CPU.
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImageAnyCpu: true }, org_b: { browserLiveImage: true } });
    expect(browserLiveImageAnyCpuAnywhere()).toBe(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImageAnyCpu: true, browserLiveImage: true }, org_b: { browserLiveImageAnyCpu: false } });
    expect(browserLiveImageAnyCpuAnywhere()).toBe(true);
    // The flag grants every org but one refused by its override.
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_ANY_CPU, true);
    expect([browserLiveImageAnyCpuOn('org_a'), browserLiveImageAnyCpuOn('org_b'), browserLiveImageAnyCpuOn('org_c')]).toEqual([true, false, true]);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { browserLiveImageAnyCpu: false } });
    expect(browserLiveImageAnyCpuAnywhere()).toBe(false);
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE, true);
    expect(browserLiveImageAnyCpuAnywhere()).toBe(true);
    for (const v of [1, 'yes', null]) {
      expect(() => __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImageAnyCpu: v } })).toThrow(/browserLiveImageAnyCpu must be a boolean/);
    }
  });

  test('off by default; one org on or off by its override; anywhere when the flag or any org is on', () => {
    expect(browserLiveImageOn('org_a')).toBe(false);
    expect(browserLiveImageAnywhere()).toBe(false);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImage: true }, org_b: { browserLiveImage: false } });
    expect([browserLiveImageOn('org_a'), browserLiveImageOn('org_b'), browserLiveImageOn('org_c')]).toEqual([true, false, false]);
    expect(browserLiveImageAnywhere()).toBe(true);
    __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE, true);
    expect([browserLiveImageOn('org_a'), browserLiveImageOn('org_b'), browserLiveImageOn('org_c')]).toEqual([true, false, true]);
    // A boolean and nothing else: a typo is refused at the write, never read as on.
    for (const v of [1, 'yes', null]) {
      expect(() => __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLiveImage: v } })).toThrow(/browserLiveImage must be a boolean/);
    }
  });
});

describe('the guest at the restore (image.ts LIVE_SH)', () => {
  const live = guestFiles(BROWSER_SUPERVISOR)['live.sh'];

  test('only a headless builder whose env names a class runs it; the regular hold and the headful image are as they were', () => {
    const files = guestFiles(BROWSER_SUPERVISOR);
    expect(files['hold.sh'].split('\n').slice(0, 2)).toEqual(['if [ -n "$PT_BROWSER_CAPTURE" ]; then', '  [ -n "$PT_BROWSER_LIVE_CLASS" ] && . $R/live.sh']);
    expect(Object.keys(guestFiles(HEADFUL_SUPERVISOR))).not.toContain('live.sh');
    expect(guestFiles(HEADFUL_SUPERVISOR)['hold.sh']).not.toContain('PT_BROWSER_LIVE_CLASS');
    expect(Bun.spawnSync(['sh', '-n', '-c', live]).exitCode).toBe(0);
    // It never returns into the regular supervisor.
    expect(live.trimEnd().split('\n').slice(-2)).toEqual(['wait', 'exit']);
  });

  test('the builder: no DAD, sign-in off by policy, no UMA recording, a settled Chromium with its tabs closed and its profile audited, then captured', () => {
    const at = (s: string) => { const i = live.indexOf(s); expect(i).toBeGreaterThanOrEqual(0); return i; };
    expect(live).toContain(`echo '${JSON.stringify(LIVE_POLICY)}' >${LIVE_POLICY_FILE}`);
    expect(LIVE_POLICY).toEqual({ BrowserSignin: 0 });
    expect(live).toContain("sed 's/--metrics-recording-only//' $R/chromium.flags >$R/live.flags");
    expect(live).toContain('/usr/bin/chromium $(cat $R/live.flags) about:blank');
    // No TZ in the builder: Chromium follows /etc/localtime, which the restore points at the browser's zone.
    expect(live).toContain('env ${PT_BROWSER_TZ:+"TZ=$PT_BROWSER_TZ"} $e ');
    expect(at('accept_dad')).toBeLessThan(at('node $R/cdp-proxy.js'));
    expect(at('remount,barrier=0')).toBeLessThan(at('/usr/bin/chromium'));
    expect(at('node $R/cdp-proxy.js')).toBeLessThan(at('sleep 10\n'));
    expect(at('sleep 10\n')).toBeLessThan(at('live-profile.js close 9222'));
    // The builder's network state: cookies and HTTP cache cleared, then the network service killed
    // (its in-memory Reporting and NEL state), before the audit.
    expect(at('live-profile.js close 9222')).toBeLessThan(at('live-profile.js clean 9222'));
    expect(at('live-profile.js clean 9222')).toBeLessThan(live.indexOf(KILL_NETWORK));
    expect(live.indexOf(KILL_NETWORK)).toBeLessThan(at('live-profile.js audit'));
    expect(KILL_NETWORK).toContain('-e network.mojom.NetworkService');
    expect(KILL_NETWORK).not.toContain('--type=renderer');
    // The proxy's own state directory (its applied mark), made before the proxy starts.
    expect(at('mkdir -m 700 $R/live && chown kernel:kernel $R/live')).toBeLessThan(at('node $R/cdp-proxy.js'));
    expect(at('live-profile.js audit')).toBeLessThan(at('date +%s >$R/live-built'));
    expect(at('date +%s >$R/live-built')).toBeLessThan(at(': >/run/pt-browser/warm'));
    // The audit and the scrub run as the browser user, which owns the profile.
    expect(live).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- node $R/live-profile.js audit');
    expect(live).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- node $R/live-profile.js scrub');
  });

  test('the restore: the whole env, then the zone, then the decision; renderers and the network service are killed before the release, a restart\'s Chromium after it', () => {
    const at = (s: string) => { const i = live.indexOf(s); expect(i).toBeGreaterThanOrEqual(0); return i; };
    const hold = at(': >/run/pt-browser/warm');
    expect(at('. $R/env-wait.sh')).toBeGreaterThan(hold);
    expect(at('pt_env_ok "$pt_env" && whole=1')).toBeGreaterThan(at('. $R/env-wait.sh'));
    // The builder's identity never survives into the browser's env.
    expect(live).toContain(`unset ${LIVE_BUILDER_KEYS.join(' ')}; while IFS= read -r l;`);
    const zone = at('ln -sfn /usr/share/zoneinfo/$z');
    const decide = at('[ -n "$whole" ] || why="$why env"');
    const kills = live.indexOf(KILL_RESEEDED, decide);
    const released = at(': >$R/released');
    expect(zone).toBeGreaterThan(at('pt_env_ok "$pt_env" && whole=1'));
    expect(decide).toBeGreaterThan(zone);
    expect(kills).toBeGreaterThan(decide);
    expect(released).toBeGreaterThan(kills);
    expect(at('printf \'%s\\n\' "$PT_BROWSER_FP" >$L/fp.new')).toBeLessThan(released);
    expect(at('echo $m >$R/live-mode')).toBeLessThan(released);
    // The create's options for the live proxy, whose own env is the builder's.
    expect(at("grep -E '^(PT_BROWSER_CDP_ACCESS|PT_BROWSER_CONSOLE_EVENTS|PT_BROWSER_ACTION_SPEED|PT_BROWSER_REDUCED_MOTION)=' $R/env >$R/live-opts.new")).toBeLessThan(released);
    // The clock first: the decision counts the age to the control plane's time.
    expect(live.indexOf(LIVE_CLOCK)).toBeGreaterThan(at('pt_env_ok "$pt_env" && whole=1'));
    expect(live.indexOf(LIVE_CLOCK)).toBeLessThan(decide);
    expect(at('[ $m = restart ] && pt_kc')).toBeGreaterThan(released);
    // The mark for a later cold boot of the browser's disk, left as the browser user before the release.
    expect(at('setpriv --reuid=kernel --regid=kernel --init-groups -- touch /var/lib/platinum-browser/profile/.pt-live-image')).toBeLessThan(released);
    // A restart wipes the image's profile; every Chromium after the release starts on a scrubbed one.
    expect(live).toContain('if [ -n "$why" ]; then m=restart; : >$R/wipe; : >$R/restart');
    expect(live).toContain('[ -f $R/wipe ] && rm -rf /var/lib/platinum-browser/profile/* $R/wipe');
  });

  /** LIVE_WHY in sh, with /proc/cpuinfo and the run directory of a test's own. */
  const FLAGS = 'fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ht syscall nx pdpe1gb rdtscp lm constant_tsc rep_good nopl xtopology cpuid tsc_known_freq pni pclmulqdq ssse3 fma cx16 pcid sse4_1 sse4_2 x2apic movbe popcnt tsc_deadline_timer aes xsave avx f16c';
  function why(env: Record<string, string>, o: { vendor?: string; rdrand?: boolean; builtAgoS?: number | null; whole?: boolean; unsafe?: boolean; clock?: boolean; rs?: boolean } = {}) {
    const d = mkdtempSync(join(tmpdir(), 'live-why-'));
    const flags = `flags\t\t: ${FLAGS}${o.rdrand === false ? '' : ' rdrand'} hypervisor lahf_lm abm\n`;
    writeFileSync(join(d, 'cpuinfo'), o.vendor === undefined ? `processor\t: 0\nvendor_id\t: GenuineIntel\ncpu family\t: 6\n${flags}`
      : o.vendor ? `processor\t: 0\nvendor_id\t: ${o.vendor}\n${flags}` : 'processor\t: 0\n');
    if (o.builtAgoS !== null) writeFileSync(join(d, 'live-built'), String(Math.floor(Date.now() / 1000) - (o.builtAgoS ?? 60)));
    if (o.unsafe) writeFileSync(join(d, 'live-unsafe'), 'a UMA client id');
    const cls = liveClassEnv('us-en-bare');
    const script = `R=${d}; cls='${cls.PT_BROWSER_UA}|en-US|en-US,en|'; whole=${o.whole === false ? '' : '1'}; clock=${o.clock === false ? '' : '1'}; rs=${o.rs ? '1' : ''}
${LIVE_WHY.replaceAll('/proc/cpuinfo', join(d, 'cpuinfo'))}
printf '%s' "$why"`;
    const r = Bun.spawnSync(['sh', '-c', script], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().trim();
  }
  const ok = () => {
    const { PT_BROWSER_UA, PT_BROWSER_LANG, PT_BROWSER_ACCEPT_LANG } = liveClassEnv('us-en-bare');
    return { PT_BROWSER_UA, PT_BROWSER_LANG, PT_BROWSER_ACCEPT_LANG, PT_BROWSER_LIVE: '1', PT_BROWSER_LIVE_MAX_AGE_S: '86400',
      PT_BROWSER_LIVE_NOW: String(Math.floor(Date.now() / 1000)) };
  };

  test('the live Chromium serves only when every check holds; each failing one is named', () => {
    expect(why(ok())).toBe('');
    expect(why(ok(), { whole: false })).toBe('env');
    expect(why({ ...ok(), PT_BROWSER_LIVE: '' })).toBe('not-chosen');
    expect(why({ ...ok(), PT_BROWSER_LANG: 'fr-FR' })).toBe('class');
    expect(why({ ...ok(), PT_BROWSER_LAUNCH_FLAGS: MANAGED.PT_BROWSER_LAUNCH_FLAGS })).toBe('class');
    expect(why({ ...ok(), PT_BROWSER_CDP_ACCESS: 'restricted' })).toBe('options');
    expect(why({ ...ok(), PT_BROWSER_CONSOLE_EVENTS: '1' })).toBe('options');
    expect(why(ok(), { unsafe: true })).toBe('profile');
    expect(why(ok(), { builtAgoS: 90_000 })).toBe('age:90000s');
    expect(why(ok(), { builtAgoS: null })).toBe('age:unknowns');
    expect(why({ ...ok(), PT_BROWSER_LIVE_MAX_AGE_S: 'x' })).toMatch(/^age:\d+s$/);
    expect(why({ ...ok(), PT_BROWSER_LIVE: '', PT_BROWSER_LANG: 'de-DE' }, { whole: false })).toBe('env not-chosen class');
  });

  test('any CPU but Intel with RDRAND is refused, whatever the env says; an unknown one too', () => {
    expect(why(ok(), { vendor: 'AuthenticAMD' })).toBe('vendor:AuthenticAMD');
    // The old enable paths are gone: neither a vendor list nor a self-test switch lets AMD in.
    expect(why({ ...ok(), PT_BROWSER_LIVE_VENDORS: 'GenuineIntel,AuthenticAMD', PT_BROWSER_LIVE_SELFTEST: '1' }, { vendor: 'AuthenticAMD' })).toBe('vendor:AuthenticAMD');
    expect(why(ok(), { vendor: 'HygonGenuine' })).toBe('vendor:HygonGenuine');
    expect(why(ok(), { rdrand: false })).toBe('no-rdrand');
    expect(why(ok(), { vendor: '' })).toBe('vendor:unknown no-rdrand');
    // The any-CPU grant alone is no different: only the guest's own reseed lets another CPU in.
    expect(why({ ...ok(), [LIVE_ANY_CPU_ENV]: '1' }, { vendor: 'AuthenticAMD' })).toBe('vendor:AuthenticAMD');
  });

  test('a CPU that is not Intel with RDRAND serves once this guest reseeded the image\'s random state; every other check still holds', () => {
    expect(why(ok(), { vendor: 'AuthenticAMD', rs: true })).toBe('');
    expect(why(ok(), { rdrand: false, rs: true })).toBe('');
    expect(why(ok(), { vendor: '', rs: true })).toBe('');
    expect(why(ok(), { vendor: 'AuthenticAMD', rs: true, unsafe: true })).toBe('profile');
    expect(why({ ...ok(), PT_BROWSER_LANG: 'fr-FR' }, { vendor: 'AuthenticAMD', rs: true })).toBe('class');
    expect(why(ok(), { vendor: 'AuthenticAMD', rs: true, clock: false })).toBe('clock:behind');
  });

  test('the reseed runs only for a create granted any CPU, as root, and $rs is set only when it says every flag was set', () => {
    expect(LIVE_RESEED).toBe('rs=; [ "$PT_BROWSER_LIVE_ANY_CPU" = 1 ] && node $R/live-profile.js reseed && rs=1');
    expect(live).toContain(`${LIVE_RESEED}\n`);
    expect(live).not.toContain('-- node $R/live-profile.js reseed');
    const run = (env: Record<string, string>, exit: number) => {
      const d = mkdtempSync(join(tmpdir(), 'live-rs-'));
      mkdirSync(join(d, 'bin'));
      writeFileSync(join(d, 'bin', 'node'), `#!/bin/sh\necho "$@" >>${d}/calls\nexit ${exit}\n`, { mode: 0o755 });
      const r = Bun.spawnSync(['sh', '-c', `R=${d}\n${LIVE_RESEED}\nprintf '%s' "$rs"`], { env: { PATH: `${join(d, 'bin')}:/usr/bin:/bin`, ...env } });
      return { rs: r.stdout.toString(), calls: existsSync(join(d, 'calls')) ? readFileSync(join(d, 'calls'), 'utf8').trim() : '' };
    };
    expect(run({}, 0)).toEqual({ rs: '', calls: '' });
    expect(run({ [LIVE_ANY_CPU_ENV]: '0' }, 0)).toEqual({ rs: '', calls: '' });
    const on = run({ [LIVE_ANY_CPU_ENV]: '1' }, 0);
    expect(on.rs).toBe('1');
    expect(on.calls).toMatch(/^\S+\/live-profile\.js reseed$/);
    expect(run({ [LIVE_ANY_CPU_ENV]: '1' }, 1).rs).toBe('');
  });

  test('the restore reseeds as soon as the create\'s env is in: before the clock wait, the zone, the decision and the kills; the builder keeps no record', () => {
    const at = (s: string, from = 0) => { const i = live.indexOf(s, from); expect(i).toBeGreaterThanOrEqual(0); return i; };
    const reseed = at(`${LIVE_RESEED}\n`);
    expect(reseed).toBeGreaterThan(at(': >/run/pt-browser/warm'));
    expect(reseed).toBeGreaterThan(at('pt_env_ok "$pt_env" && whole=1'));
    // The env loaded first: the grant is in it.
    expect(reseed).toBeGreaterThan(at(`unset ${LIVE_BUILDER_KEYS.join(' ')}; while IFS= read -r l;`, at(': >/run/pt-browser/warm')));
    expect(reseed).toBeLessThan(live.indexOf(LIVE_CLOCK));
    expect(reseed).toBeLessThan(at('ln -sfn /usr/share/zoneinfo/$z'));
    const decide = at('[ -n "$whole" ] || why="$why env"');
    expect(reseed).toBeLessThan(decide);
    expect(live.indexOf(KILL_RESEEDED, decide)).toBeGreaterThan(decide);
    // Nothing of the reseed is taken from the builder: it reads the processes at the restore.
    expect(live).not.toContain('live-profile.js flags');
  });

  test('the age is counted to the control plane\'s time, and a guest clock that has not caught up refuses', () => {
    // The guest's clock frozen at the capture (the host steps it later): the age by the create's time.
    const now = Math.floor(Date.now() / 1000);
    expect(why({ ...ok(), PT_BROWSER_LIVE_NOW: String(now + 90_000) })).toBe('age:90060s');
    expect(why(ok(), { clock: false })).toBe('clock:behind');
    expect(why({ ...ok(), PT_BROWSER_LIVE_NOW: '' })).toBe('clock:none age:unknowns');
    expect(why({ ...ok(), PT_BROWSER_LIVE_NOW: '17964x' })).toBe('clock:none age:unknowns');
  });

  test('the clock wait: done once the guest reads the create\'s time less 30 s, else not after its reads', () => {
    const run = (nowS: string) => Bun.spawnSync(['sh', '-c', `${LIVE_CLOCK.replace('-ge 250 ]', '-ge 5 ]')}\nprintf '%s' "$clock"`],
      { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PT_BROWSER_LIVE_NOW: nowS } }).stdout.toString();
    const now = Math.floor(Date.now() / 1000);
    expect(run(String(now))).toBe('1');
    expect(run(String(now + 25))).toBe('1');
    expect(run(String(now + 3600))).toBe('');
    expect(run('')).toBe('');
    expect(LIVE_CLOCK).toContain('-ge 250 ]');
  });

  test('the zone: the browser\'s zone file, renamed into /etc/localtime; anything that is not a zone is UTC', () => {
    for (const [tz, want] of [['Asia/Tokyo', 'Asia/Tokyo'], ['America/New_York', 'America/New_York'], ['', 'UTC'], ['../../etc/passwd', 'UTC'],
      ['/etc/passwd', 'UTC'], ['Not/AZone', 'UTC']] as const) {
      const d = mkdtempSync(join(tmpdir(), 'live-zone-'));
      mkdirSync(join(d, 'etc'));
      writeFileSync(join(d, 'etc', 'localtime'), 'old');
      const r = Bun.spawnSync(['sh', '-c', LIVE_ZONE.replaceAll('/etc/localtime', join(d, 'etc', 'localtime'))],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', PT_BROWSER_TZ: tz } });
      expect(r.exitCode).toBe(0);
      if (!existsSync(`/usr/share/zoneinfo/${want}`)) continue;
      expect(readlinkSync(join(d, 'etc', 'localtime'))).toBe(`/usr/share/zoneinfo/${want}`);
      expect(existsSync(join(d, 'etc', 'localtime.pt'))).toBe(false);
    }
  });
});

test('a cold boot of a live browser\'s disk (the regular supervisor) scrubs its profile once, on the mark the release left', () => {
  const line = BROWSER_SUPERVISOR.split('\n').find((l) => l.includes('.pt-live-image'))!;
  expect(line).toBe("  [ -f /var/lib/platinum-browser/profile/.pt-live-image ] && [ -f $R/live-profile.js ] && "
    + "HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups -- sh -c 'node $0/live-profile.js scrub $1 && rm -f $2' $R "
    + '/var/lib/platinum-browser/profile /var/lib/platinum-browser/profile/.pt-live-image');
  // It sits in the Chromium loop, before Chromium starts (the loop opens with the shared kill function, `kc`, since the kill loops read names with the shell).
  const loop = BROWSER_SUPERVISOR.slice(BROWSER_SUPERVISOR.indexOf('while :; do\n  kc\n'));
  expect(loop.indexOf(line)).toBeGreaterThan(0);
  expect(loop.indexOf(line)).toBeLessThan(loop.indexOf('/usr/bin/chromium'));
  // Run as the test user, on a profile of its own.
  const d = mkdtempSync(join(tmpdir(), 'live-cold-')), P = join(d, 'profile');
  mkdirSync(join(P, 'Default'), { recursive: true });
  writeFileSync(join(P, 'Local State'), JSON.stringify({ user_experience_metrics: { limited_entropy_randomization_source: 'IMAGE' } }));
  writeFileSync(join(P, 'Default', 'Preferences'), JSON.stringify({ enterprise_profile_guid: 'IMAGE', signin: { allowed: false } }));
  writeFileSync(join(d, 'live-profile.js'), readFileSync(join(import.meta.dir, 'guest', 'live-profile.cjs')));
  const run = () => Bun.spawnSync(['sh', '-c', `R=${d}\n${line.replace('HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups -- ', '')
    .replaceAll('/var/lib/platinum-browser/profile', P)}\ntrue`]);
  expect(run().exitCode).toBe(0);
  expect(existsSync(join(P, '.pt-live-image'))).toBe(false);
  writeFileSync(join(P, '.pt-live-image'), '');
  run();
  expect(JSON.parse(readFileSync(join(P, 'Local State'), 'utf8')).user_experience_metrics).toEqual({});
  expect(JSON.parse(readFileSync(join(P, 'Default', 'Preferences'), 'utf8')).enterprise_profile_guid).toBeUndefined();
  expect(existsSync(join(P, '.pt-live-image'))).toBe(false);
  // Once: Chromium's own identifiers, written later, stay.
  writeFileSync(join(P, 'Default', 'Preferences'), JSON.stringify({ enterprise_profile_guid: 'OWN' }));
  run();
  expect(JSON.parse(readFileSync(join(P, 'Default', 'Preferences'), 'utf8')).enterprise_profile_guid).toBe('OWN');
  // The headful image has no profile tool: its line never runs one.
  expect(Object.keys(guestFiles(HEADFUL_SUPERVISOR))).not.toContain('live-profile.js');
});

describe('the image\'s profile (guest/live-profile.cjs)', () => {
  const tool = (...a: string[]) => Bun.spawnSync(['node', join(import.meta.dir, 'guest', 'live-profile.cjs'), ...a]);
  const profile = (o: { localState: object; prefs: object; gcm?: string[] }) => {
    const d = mkdtempSync(join(tmpdir(), 'live-prof-'));
    mkdirSync(join(d, 'Default', 'GCM Store', 'Encryption'), { recursive: true });
    for (const f of o.gcm ?? []) writeFileSync(join(d, 'Default', 'GCM Store', f), 'x');
    writeFileSync(join(d, 'Local State'), JSON.stringify(o.localState));
    writeFileSync(join(d, 'Default', 'Preferences'), JSON.stringify(o.prefs));
    return d;
  };
  const LS = { user_experience_metrics: { limited_entropy_randomization_source: 'A1', low_entropy_source3: 7, pseudo_low_entropy_source: 8, stability: { x: 1 } }, browser: { y: 2 } };
  const PREFS = { enterprise_profile_guid: 'g', google: { services: { signin_scoped_device_id: 'd', other: 1 } }, signin: { allowed: false }, profile: { z: 3 } };

  test('audit: a clean image passes; a UMA client id, sign-in on, or a GCM check-in is named', () => {
    expect(tool('audit', profile({ localState: LS, prefs: PREFS })).exitCode).toBe(0);
    const bad = tool('audit', profile({ localState: { user_experience_metrics: { client_id2: 'c' } }, prefs: { signin: { allowed: true } }, gcm: ['000003.log', 'CURRENT'] }));
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString().trim()).toBe('a UMA client id (client_id2); browser sign-in on (signin.allowed); a GCM check-in (000003.log, CURRENT)');
    const none = tool('audit', mkdtempSync(join(tmpdir(), 'live-prof-')));
    expect(none.exitCode).toBe(1);
    expect(none.stdout.toString()).toContain('no profile');
  });

  test('audit: network state the builder kept (a cookie, an HTTP cache entry, a NEL policy, a Reporting endpoint) is named; empty tables pass', () => {
    const sqlite = (file: string, ddl: string[], rows: [string, number][]) => {
      const db = new Database(file, { create: true });
      for (const d of ddl) db.run(d);
      db.transaction(() => { for (const [table, n] of rows) for (let i = 0; i < n; i++) db.run(`INSERT INTO ${table} DEFAULT VALUES`); })();
      db.close();
    };
    const COOKIES = ['CREATE TABLE meta(key TEXT, value TEXT)', 'CREATE TABLE cookies(host_key TEXT DEFAULT \'.google.com\', name TEXT DEFAULT \'NID\', value TEXT DEFAULT \'x\')'];
    const NEL = ['CREATE TABLE meta(key TEXT, value TEXT)', 'CREATE TABLE nel_policies(origin TEXT DEFAULT \'https://www.google.com\')',
      'CREATE TABLE reporting_endpoints(url TEXT DEFAULT \'https://csp.withgoogle.com/csp/report-to/gws/none\')', 'CREATE TABLE reporting_endpoint_groups(g TEXT)'];
    const clean = profile({ localState: LS, prefs: PREFS });
    sqlite(join(clean, 'Default', 'Cookies'), COOKIES, []);
    sqlite(join(clean, 'Default', 'Reporting and NEL'), NEL, []);
    mkdirSync(join(clean, 'Default', 'Cache', 'Cache_Data', 'index-dir'), { recursive: true });
    writeFileSync(join(clean, 'Default', 'Cache', 'Cache_Data', 'index'), 'x');
    expect(tool('audit', clean).exitCode).toBe(0);
    const dirty = profile({ localState: LS, prefs: PREFS });
    mkdirSync(join(dirty, 'Default', 'Network'));
    // 3000 cookies: the table spans more than one page, so its b-tree has interior pages.
    sqlite(join(dirty, 'Default', 'Network', 'Cookies'), COOKIES, [['cookies', 3000]]);
    sqlite(join(dirty, 'Default', 'Reporting and NEL'), NEL, [['nel_policies', 1], ['reporting_endpoints', 2]]);
    mkdirSync(join(dirty, 'Default', 'Cache', 'Cache_Data'), { recursive: true });
    for (const f of ['476c681087b1b29f_0', 'e068284c066e7a24_0', 'index']) writeFileSync(join(dirty, 'Default', 'Cache', 'Cache_Data', f), 'x');
    const r = tool('audit', dirty);
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString().trim()).toBe('3000 cookies (Default/Network/Cookies); 1 NEL policy (Default/Reporting and NEL); '
      + '2 Reporting endpoints (Default/Reporting and NEL); 2 HTTP cache entries');
    // A file that is not SQLite is not taken for empty.
    const odd = profile({ localState: LS, prefs: PREFS });
    writeFileSync(join(odd, 'Default', 'Cookies'), 'not a database');
    expect(tool('audit', odd).stdout.toString()).toContain('an unreadable Cookies (Default/Cookies)');
  });

  test('scrub: each identifier and the GCM store go; everything else stays', () => {
    const d = profile({ localState: { ...LS, user_experience_metrics: { ...LS.user_experience_metrics, client_id2: 'c', client_id_timestamp: '1' } }, prefs: PREFS, gcm: ['CURRENT'] });
    const r = tool('scrub', d);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain('Local State, Preferences, GCM Store');
    expect(JSON.parse(readFileSync(join(d, 'Local State'), 'utf8'))).toEqual({ user_experience_metrics: { stability: { x: 1 } }, browser: { y: 2 } });
    expect(JSON.parse(readFileSync(join(d, 'Default', 'Preferences'), 'utf8'))).toEqual({ google: { services: { other: 1 } }, signin: { allowed: false }, profile: { z: 3 } });
    expect(existsSync(join(d, 'Default', 'GCM Store'))).toBe(false);
    // Again: nothing left to remove, nothing said.
    expect(tool('scrub', d).stdout.toString()).toBe('');
  });
});

describe('the image\'s random state (guest/live-profile.cjs reseed), on a /proc of the test\'s own', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const lp = require('./guest/live-profile.cjs');
  const PAGE = 4096;
  const vm = (start: number, pages: number, o: { perms?: string; name?: string; inode?: number; wf?: boolean } = {}) =>
    `${start.toString(16).padStart(8, '0')}-${(start + pages * PAGE).toString(16).padStart(8, '0')} ${o.perms ?? 'rw-p'} 00000000 00:00 ${o.inode ?? 0} ${o.name ?? ''}\n`
    + `Size:               ${pages * 4} kB\nRss:                   4 kB\nVmFlags: rd wr mr mw me ac${o.wf === false ? '' : ' wf'} sd\n`;
  /** A process of the fake /proc: its exe, command line, smaps and a memory file whose offsets are
   *  addresses, with `words` (address: 32-bit value) written in. */
  function proc(root: string, pid: number, o: { exe?: string; args?: string[]; smaps: string; words: Record<number, number> }) {
    const d = join(root, String(pid));
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true });
    Bun.spawnSync(['ln', '-s', o.exe ?? '/opt/chrome-for-testing/chrome', join(d, 'exe')]);
    writeFileSync(join(d, 'cmdline'), [o.exe ?? '/opt/chrome-for-testing/chrome', ...(o.args ?? [])].join('\0') + '\0');
    writeFileSync(join(d, 'smaps'), o.smaps);
    const mem = Buffer.alloc(0x200000);
    for (const [a, v] of Object.entries(o.words)) mem.writeUInt32LE(v, Number(a));
    writeFileSync(join(d, 'mem'), mem);
  }
  const word = (root: string, pid: number, a: number) => readFileSync(join(root, String(pid), 'mem')).readUInt32LE(a);
  /** Browser 100 (one flag, and pages that are no flag), GPU 101 (two pages merged into one mapping,
   *  both flags), a renderer 102 (killed next), and what is not Chromium (103, node). */
  function fleet() {
    const root = mkdtempSync(join(tmpdir(), 'live-proc-'));
    proc(root, 100, { smaps: vm(0x8000, 1, { wf: false }) + vm(0x10000, 1) + vm(0x11000, 1, { inode: 77, name: '/x.so' }) + vm(0x12000, 1), words: { 0x8000: 1, 0x10000: 1, 0x11000: 1, 0x12000: 2 } });
    proc(root, 101, { args: ['--type=gpu-process'], smaps: vm(0x20000, 2), words: { 0x20000: 1, 0x21000: 1 } });
    proc(root, 102, { args: ['--type=renderer'], smaps: vm(0x10000, 1), words: { 0x10000: 1 } });
    proc(root, 103, { exe: '/usr/local/bin/node', smaps: vm(0x10000, 1), words: { 0x10000: 1 } });
    mkdirSync(join(root, 'self'));
    return root;
  }

  test('the wipe-on-fork mappings read: anonymous and read-write, of any size; neighbours the kernel merged included', () => {
    expect(lp.wipeOnForkMappings(vm(0x10000, 1) + vm(0x20000, 2) + vm(0x30000, 1, { wf: false }) + vm(0x40000, 1, { perms: 'r--p' })
      + vm(0x50000, 1, { inode: 9, name: '/lib/x.so' }) + vm(0x60000, 1, { name: '[anon:x]' }) + vm(0x80000, 300))).toEqual(
      [[0x10000, 0x11000], [0x20000, 0x22000], [0x60000, 0x61000], [0x80000, 0x80000 + 300 * PAGE]]);
    const page = Buffer.alloc(PAGE);
    page.writeUInt32LE(1, 0);
    expect(lp.holdsFlag(page)).toBe(true);
    page[100] = 1;
    expect(lp.holdsFlag(page)).toBe(false);
    expect(lp.holdsFlag(Buffer.alloc(PAGE))).toBe(false);
  });

  test('every flag in a process the restore keeps is set to 0, read as the processes are now, and a renderer\'s too; another program and pages that are no flag stay', () => {
    const root = fleet();
    // In pid order: /proc's listing order is the filesystem's.
    expect(lp.flagPages(root).sort((x: { pid: number }, y: { pid: number }) => x.pid - y.pid)).toEqual([{ pid: 100, kind: 'browser', pages: [0x10000] }, { pid: 101, kind: 'kept', pages: [0x20000, 0x21000] }]);
    // A utility process started at any time before, its flag set up late: found all the same.
    proc(root, 104, { args: ['--type=utility', '--utility-sub-type=storage.mojom.StorageService'], smaps: vm(0x30000, 1), words: { 0x30000: 1 } });
    expect(lp.reseedForkFlags(root)).toEqual({ ok: true, why: [], zeroed: 4, procs: 3, killed: 1 });
    expect([word(root, 100, 0x10000), word(root, 101, 0x20000), word(root, 101, 0x21000), word(root, 104, 0x30000), word(root, 102, 0x10000)]).toEqual([0, 0, 0, 0, 0]);
    expect([word(root, 100, 0x8000), word(root, 100, 0x11000), word(root, 100, 0x12000), word(root, 103, 0x10000)]).toEqual([1, 1, 2, 1]);
    // Again: every flag already 0 (as a fork left it), and the browser process has none to set.
    expect(lp.reseedForkFlags(root)).toMatchObject({ ok: false, zeroed: 0, why: ['the browser process: no fork-detection flag set to 0'] });
  });

  test('a mapping too large to read, or a process that cannot be read, fails the reseed; a process that is gone does not', () => {
    const big = fleet();
    proc(big, 101, { args: ['--type=gpu-process'], smaps: vm(0x20000, 257), words: { 0x20000: 1 } });
    expect(lp.reseedForkFlags(big)).toMatchObject({ ok: false, why: ['kept 101: a wipe-on-fork mapping of 257 pages at 20000'] });
    const unreadable = fleet();
    rmSync(join(unreadable, '101', 'smaps'));
    mkdirSync(join(unreadable, '101', 'smaps'));
    expect(lp.reseedForkFlags(unreadable)).toMatchObject({ ok: false, why: ['kept 101: EISDIR'] });
    // A renderer that cannot be read: killed next all the same, so no failure.
    const renderer = fleet();
    rmSync(join(renderer, '102', 'smaps'));
    expect(lp.reseedForkFlags(renderer)).toMatchObject({ ok: true, killed: 0 });
    // A zombie (its cmdline empty) is not listed: no failure.
    const zombie = fleet();
    rmSync(join(zombie, '101', 'smaps'));
    writeFileSync(join(zombie, '101', 'cmdline'), '');
    expect(lp.reseedForkFlags(zombie)).toMatchObject({ ok: true, zeroed: 1, procs: 1 });
    // No Chromium at all: nothing reseeded.
    expect(lp.reseedForkFlags(mkdtempSync(join(tmpdir(), 'live-proc-')))).toMatchObject({ ok: false });
  });
});
