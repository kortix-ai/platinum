// The browser template's entrypoint reaches the guest through two shells: the
// build writes it into /sbin/pt-app inside an unquoted heredoc, as
// `exec sh -c "<entrypoint>"` (infra/scripts/template-from-docker.sh), and the
// guest's sh reads that line at boot. This replays both steps and checks that
// the supervisor script arrives byte for byte and parses; then runs the CDP
// proxy it writes against a stand-in for Chromium's DevTools endpoint.

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { BFCACHE_ENV, BFCACHE_OFF_SWITCH } from './image';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { KILL_CHROMIUM, NO_DAD, ROOT_NO_BARRIER } from './image';
import { LIST_STEPS, LIST_STEP_ENVS } from './image';
import {
  BROWSER_KINDS, BROWSER_PORT, BROWSER_SUPERVISOR, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, BROWSER_TEMPLATE_PREFIXES, CHROMIUM_FLAGS, CHROMIUM_START_URL,
  DESKTOP_FONT_PACKAGES, HEADFUL_FLAGS, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_BUILD, HEADFUL_TEMPLATE_PREFIXES, HEADFUL_WORK_AREA,
  RESTART_CHROMIUM_CMD, RESTART_NOW_FILE, RESTRICTED_POLICY_FILE, SCREEN_BRIDGE, SCREEN_POLICY_FILE, SCREEN_SOCKET, cdpProbeCmd, cdpProbeOk, guestFiles,
  kindOfTemplate, proxyListeningCmd, restrictedPolicy, screenPolicy, UNBLOCK_PERMISSIONS, HUMAN_ENV, WM_READY, ZOOM_RESET,
  CAMO_ENV, CHROMIUM_FLAGS_CAMO3, HEADFUL_FLAGS_CAMO3, strictStealth,
  DOH_ENV, DOH_POLICY, DOH_POLICY_FILE, DOH_TEMPLATES, CAPTCHA_AGENT_READY, captchaAgentInstallCmd,
} from './image';
import { SPEC_LINE_MAX_BYTES, TEMPLATE_ENTRYPOINT_MAX_GLOBAL, specCmdLineBytes, specSteps } from '../api/templateSpecSteps';
import { UNLOCKED_ENV, UNLOCKED_SWITCHES, CHROMIUM_FLAGS_UNLOCKED, CHROMIUM_FLAGS_CAMO3_UNLOCKED, HEADFUL_FLAGS_UNLOCKED, HEADFUL_FLAGS_CAMO3_UNLOCKED, CDP_ACCESS_ENV } from './image';
import { claimPorts } from '../test/ports';
import { FONT_SETS, windowsFontConfig } from './fontPersona';
import { LEAN_ENV, LEAN_DISABLED_FEATURES, CHROMIUM_FLAGS_LEAN, CHROMIUM_FLAGS_CAMO3_LEAN, HEADFUL_FLAGS_LEAN, HEADFUL_FLAGS_CAMO3_LEAN } from './image';

// The headful supervisor sources its display and capture hold from the guest bundle (image.ts
// HEADFUL_FILES); this is the script it runs, those files put back where they are sourced.
/** A supervisor with the scripts it sources from the guest bundle put back where it sources them. */
const expanded = (sup: string, names: string[]) => {
  const f = guestFiles(sup);
  for (const n of names) expect(sup).toContain(`. $R/${n}\n`);
  return names.reduce((t, n) => t.replace(`. $R/${n}\n`, f[n]), sup);
};
/** A supervisor's own text, without the guest bundle's base64 (guestFiles reads that): its bytes are any letters, and
 *  a bundle once spelled Xvfb by chance, so a check that a word is absent reads the script, not the payload. */
const scriptOf = (sup: string) => sup.replace(/[A-Za-z0-9+/]{200,}={0,2}/g, '');
const HEADFUL_EXPANDED = expanded(HEADFUL_SUPERVISOR, ['display.sh', 'hold.sh', 'workarea.sh']);
const BROWSER_EXPANDED = expanded(BROWSER_SUPERVISOR, ['hold.sh']);

const dir = mkdtempSync(join(tmpdir(), 'browser-ep-'));

/** The program the guest's sh runs for a template build's entrypoint: written by the build's
 *  heredoc, then read back by sh -c with the program printed instead of run. */
function throughTheBuild(entrypoint: string, name: string): string {
  const ptApp = join(dir, name);
  // The build step, as template-from-docker.sh writes an explicit entrypoint.
  const build = Bun.spawnSync(['bash', '-c', `cat > "$OUT" << EOF\n#!/bin/sh\nexec sh -c "$ENTRYPOINT_MODE"\nEOF`], {
    env: { ...process.env, OUT: ptApp, ENTRYPOINT_MODE: entrypoint },
  });
  expect(build.exitCode).toBe(0);
  // The boot step, with the program sh -c would run printed instead of run.
  const printed = join(dir, `${name}.print`);
  writeFileSync(printed, readFileSync(ptApp, 'utf8').replace('exec sh -c ', 'printf %s '));
  return Bun.spawnSync(['sh', printed]).stdout.toString();
}

test('the supervisor reaches the guest unchanged through the build heredoc and sh -c', () => {
  expect(throughTheBuild(BROWSER_TEMPLATE_BUILD.entrypoint, 'pt-app')).toBe(BROWSER_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', BROWSER_SUPERVISOR]).exitCode).toBe(0);
  expect(Bun.spawnSync(['sh', '-n', '-c', BROWSER_EXPANDED]).exitCode).toBe(0);
  expect(BROWSER_TEMPLATE).toMatch(/^browser-3d8e0ae1-[0-9a-f]{8}$/);
});

test('a restored browser does no IPv6 DAD whatever its host agent runs: the supervisor turns it off before the capture hold', () => {
  // In the template's memory image before the capture, so the restore's link bounce re-adds the
  // link-local address final, not tentative. After the supervisor's head (cdpWaitCmd knows it by it).
  for (const [sup, exp] of [[BROWSER_SUPERVISOR, BROWSER_EXPANDED], [HEADFUL_SUPERVISOR, HEADFUL_EXPANDED]]) {
    expect(sup.split('\n')[2]).toBe(NO_DAD);
    expect(exp.indexOf(NO_DAD)).toBeLessThan(exp.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]; then'));
    expect(exp.indexOf(NO_DAD)).toBeLessThan(exp.indexOf('/usr/bin/chromium'));
  }
  // What it does: every interface's accept_dad, `all` and `default` included, set to 0; with no
  // IPv6 at all (no such directory) it changes nothing and the supervisor goes on.
  const conf = mkdtempSync(join(tmpdir(), 'nodad-'));
  for (const i of ['all', 'default', 'eth0', 'lo']) { mkdirSync(join(conf, i)); writeFileSync(join(conf, i, 'accept_dad'), '1\n'); }
  const run = (root: string) => Bun.spawnSync(['sh', '-c', `${NO_DAD.replace('/proc/sys/net/ipv6/conf', root)}; echo next`]);
  const ran = run(conf);
  expect(ran.exitCode).toBe(0);
  expect(ran.stdout.toString()).toBe('next\n');
  for (const i of ['all', 'default', 'eth0', 'lo']) expect(readFileSync(join(conf, i, 'accept_dad'), 'utf8').trim()).toBe('0');
  const none = run(join(conf, 'missing'));
  expect([none.exitCode, none.stdout.toString(), none.stderr.toString()]).toEqual([0, 'next\n', '']);
  rmSync(conf, { recursive: true, force: true });
});

test('a restored browser\'s root disk has no journal barriers: the supervisor remounts it before the capture hold, never fatally', () => {
  // In the template's memory image before the capture (a mount's options are kernel state, so every
  // restore keeps them), and before any Chromium: its first page's request waited on fsyncs.
  for (const [sup, exp] of [[BROWSER_SUPERVISOR, BROWSER_EXPANDED], [HEADFUL_SUPERVISOR, HEADFUL_EXPANDED]]) {
    expect(sup.split('\n')[3]).toBe(ROOT_NO_BARRIER);
    expect(exp.indexOf(ROOT_NO_BARRIER)).toBeLessThan(exp.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]; then'));
    expect(exp.indexOf(ROOT_NO_BARRIER)).toBeLessThan(exp.indexOf('/usr/bin/chromium'));
  }
  expect(ROOT_NO_BARRIER).toStartWith('mount -o remount,barrier=0 / ');
  // A mount that refuses (no privilege, another filesystem) says so and the supervisor goes on.
  const dir = mkdtempSync(join(tmpdir(), 'nobarrier-'));
  writeFileSync(join(dir, 'mount'), '#!/bin/sh\necho "mount: permission denied" >&2\nexit 32\n', { mode: 0o755 });
  const ran = Bun.spawnSync(['sh', '-c', `${ROOT_NO_BARRIER}; echo next`], { env: { PATH: `${dir}:/usr/bin:/bin` } });
  expect([ran.exitCode, ran.stdout.toString(), ran.stderr.toString()]).toEqual([0, '[pt-browser] the root disk keeps its journal barriers\nnext\n', '']);
  rmSync(dir, { recursive: true, force: true });
});

test('every Chromium starts on about:blank, never its New Tab page, whatever the browser\'s CDP access', () => {
  // The New Tab page loaded start.duckduckgo.com (the image's policy); a first load cancelled left a
  // page on its empty document (URL ''), which Playwright's connectOverCDP waited on forever.
  expect(CHROMIUM_START_URL).toBe('about:blank');
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_EXPANDED]) {
    expect(sup).toContain(' /usr/bin/chromium $(cat $R/$cf) about:blank ');
    expect(sup).not.toContain(':+about:blank}');
  }
});

test('each of the proxy\'s own CDP sessions forgets an answer once it arrives', () => {
  // A session that kept every answer grew for the life of the proxy (the keeper: +25.6 MB per 3,000
  // connections with 11 tabs, review of #3993). Each session's map is cleared answer by answer.
  const src = readFileSync(join(import.meta.dir, 'guest/cdp-proxy.cjs'), 'utf8');
  const sessions = src.match(/const pending = new Map\(\);/g) ?? [];
  expect(sessions.length).toBe(2);   // the fingerprint injector and the page keeper
  expect((src.match(/pending\.delete\(msg\.id\)/g) ?? []).length).toBe(sessions.length);
});

test('the guest starts Chromium as the unprivileged user and nothing of the image entrypoint', () => {
  expect(BROWSER_TEMPLATE_BUILD.base_image).toContain('@sha256:');
  expect(BROWSER_SUPERVISOR).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- /usr/bin/chromium $(cat $R/$cf) ');
  expect(guestFiles(BROWSER_SUPERVISOR)['chromium.flags']).toStartWith('--headless=new --remote-debugging-port=9222 ');
  expect(BROWSER_SUPERVISOR).not.toContain('--remote-allow-origins');
  expect(scriptOf(BROWSER_SUPERVISOR)).not.toMatch(/\/wrapper|supervisord|kernel-images-api|Xvfb|chromedriver|pulseaudio/);
  expect(scriptOf(BROWSER_SUPERVISOR).length).toBeLessThan(BROWSER_SUPERVISOR.length / 2);
});

test('the headless template is the pinned image with the headful image\'s fonts installed by its build, not at boot', () => {
  // A spec build, whose one step the templates route takes as it is. The headful one is a spec
  // build too (its display server and the live view's files: HEADFUL_STEPS), taken as it is.
  expect([BROWSER_KINDS.headless.route, BROWSER_KINDS.headful.route]).toEqual(['/from-spec', '/from-spec']);
  expect<unknown>(specSteps.parse(BROWSER_TEMPLATE_BUILD.steps)).toEqual(BROWSER_TEMPLATE_BUILD.steps);
  expect<unknown>(specSteps.parse(HEADFUL_TEMPLATE_BUILD.steps)).toEqual(HEADFUL_TEMPLATE_BUILD.steps);
  expect(BROWSER_TEMPLATE_BUILD).not.toHaveProperty('image');
  expect(HEADFUL_TEMPLATE_BUILD).not.toHaveProperty('image');
  // from-spec reads the capture condition by this name alone: under the other, the template
  // would be captured the moment its builder booted.
  expect(BROWSER_TEMPLATE_BUILD).not.toHaveProperty('captureCondition');
  // Every package once, the four the headless image already has among them, on one RUN line.
  expect(new Set(DESKTOP_FONT_PACKAGES).size).toBe(32);
  for (const p of ['fonts-noto-cjk', 'fonts-noto-color-emoji', 'fonts-noto-mono', 'fonts-nanum'] as const) expect(DESKTOP_FONT_PACKAGES).toContain(p);
  const [step] = BROWSER_TEMPLATE_BUILD.steps;
  expect(step.op).toBe('run');
  expect(step.cmd).not.toContain('\n');
  expect(Bun.spawnSync(['sh', '-n', '-c', step.cmd]).exitCode).toBe(0);
  // From one dated Ubuntu snapshot, plus Ubuntu's archive for jammy's frozen release pocket only (same files, so
  // apt takes each from whichever answers: the snapshot 503'd most font fetches on Prod 2026-12-10), failing on any
  // fetch that still fails after ten tries backing off up to 60 s.
  expect(step.cmd).toMatch(/^export DEBIAN_FRONTEND=noninteractive S=https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\d{8}T\d{6}Z && /);
  expect(step.cmd).toContain("printf 'deb %s jammy main universe\\ndeb %s jammy-updates main universe\\ndeb %s jammy-security main universe\\ndeb http://archive.ubuntu.com/ubuntu jammy main universe\\n' $S $S $S >/tmp/pt-fonts/fonts.list");
  // The archive serves no moving pocket: -updates and -security come from the pin alone.
  expect(step.cmd).not.toMatch(/archive\.ubuntu\.com\/ubuntu jammy-(updates|security)/);
  expect(step.cmd).toContain("A='-o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=/tmp/pt-fonts -o Acquire::Retries=10 -o Acquire::Retries::Delay::Maximum=60'");
  expect(step.cmd).toContain(`apt-get $A update --error-on=any && apt-get $A install -y --no-install-recommends ${DESKTOP_FONT_PACKAGES.join(' ')} && `);
  // The sources list, the fetched packages and the lists go (the image's apt keeps every package it fetches), then fc-cache.
  expect(step.cmd).toEndWith(' && rm -r /tmp/pt-fonts && apt-get clean && rm -rf /var/lib/apt/lists/* && fc-cache -f');
  // Nothing is fetched at boot, and the entrypoint holds no font package.
  expect(BROWSER_TEMPLATE_BUILD.entrypoint).not.toMatch(/apt-get|fonts-/);
});

/** The watch script as the supervisor writes it into the guest. */
const watchSh = () => guestFiles(BROWSER_SUPERVISOR)['watch.sh'];

test('the supervisor runs the watch with bash beside each Chromium, and the log cap too', () => {
  expect(BROWSER_SUPERVISOR).toContain('bash $R/watch.sh $c &');
  expect(BROWSER_SUPERVISOR).toContain('bash $R/watch.sh logs &');
  expect(BROWSER_SUPERVISOR).toContain('mkfifo $R/tick');
  // The run directory stays root's: root executes the watch from it.
  expect(BROWSER_SUPERVISOR).toMatch(/chown -h kernel:kernel \/var\/lib\/platinum-browser \/var\/lib\/platinum-browser\/profile \|\| exit 1/);
  const w = watchSh();
  expect(Bun.spawnSync(['bash', '-n', '-c', w]).exitCode).toBe(0);
  expect(w).toContain(`websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/`);
  expect(w).toContain(`echo '{"id":1,"method":"Browser.getVersion"}' | timeout $a websocat`);
  // 5 s an ask, 15 s while the guest is starved for CPU.
  expect(w).toContain('a=5; [ -n "$starved" ] && a=15');
  // Once Chromium's own port still answers, only the proxy goes, once; else both.
  expect(w).toContain("pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'; soft= n=0");
  expect(w).toContain(`pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'; kill -9 "$c" 2>/dev/null; exit`);
  // No sleep, date or awk: between asks the watch starts no process.
  expect(w).not.toMatch(/\b(sleep|date|awk)\b/);
});

// The watch, run for real with its probe, its pressure files and /proc/stat replaced: under memory pressure it
// starts no probe and acts on nothing; without it, it asks every second until an answer and acts on a browser that
// never answers once armed. `fast`: one ask a second once armed (5 s in the guest) and a hang window of
// `hangS`; `cpuSome`: cpu "some" pressure; `stealPct`: the share of CPU time /proc/stat shows the host taking;
// `port`: where the proxy's port is (a listener of the test's, or one nothing listens on).
type WatchOpts = { cpuSome?: string; stealPct?: number; port?: number; fast?: boolean; hangS?: number; memAfterS?: number };
async function runWatch(psiFull: string, probeAnswers: boolean, seconds: number, boot = 90, o: WatchOpts = {}) {
  const d = mkdtempSync(join(tmpdir(), 'browser-watch-'));
  writeFileSync(join(d, 'psi'), `some avg10=60.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=${psiFull} avg60=0.50 avg300=0.00 total=1\n`);
  writeFileSync(join(d, 'cpu'), `some avg10=${o.cpuSome ?? '0.00'} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
  // /proc/stat's cpu line, its counters moving as a guest's do: 100 ticks each tick, `stealPct` of them stolen.
  let ticks = 0;
  const stat = () => {
    const sl = Math.round(ticks * (o.stealPct ?? 0) / 100), rest = ticks - sl;
    writeFileSync(join(d, 'stat.tmp'), `cpu  ${Math.round(rest / 2)} 0 ${Math.round(rest / 4)} ${rest - Math.round(rest / 2) - Math.round(rest / 4)} 0 0 0 ${sl} 0 0\ncpu0 0 0 0 0 0 0 0 0 0 0\n`);
    Bun.spawnSync(['mv', '-f', join(d, 'stat.tmp'), join(d, 'stat')]);
  };
  stat();
  const clock = setInterval(() => { ticks += 100; stat(); }, 100);
  Bun.spawnSync(['mkfifo', join(d, 'tick')]);
  // The probe counts its runs and answers (or not) as Chromium would.
  writeFileSync(join(d, 'websocat'), `#!/bin/sh\necho x >> ${d}/asked\n${probeAnswers ? `echo '{"id":1,"result":{"product":"Chrome/155"}}'` : 'exit 1'}\n`, { mode: 0o755 });
  for (const t of ['curl', 'pkill']) writeFileSync(join(d, t), `#!/bin/sh\necho ${t} >> ${d}/acted\nexit 1\n`, { mode: 0o755 });
  let script = watchSh().replaceAll('/proc/pressure/memory', join(d, 'psi')).replaceAll('/proc/pressure/cpu', join(d, 'cpu'))
    .replaceAll('/proc/stat', join(d, 'stat')).replaceAll('/run/pt-browser/tick', join(d, 'tick')).replace(/-ge 90 \]/, `-ge ${boot} ]`);
  if (o.port) script = script.replaceAll(`127.0.0.1:${BROWSER_PORT}/`, `127.0.0.1:${o.port}/`).replaceAll(`127.0.0.1/${BROWSER_PORT}`, `127.0.0.1/${o.port}`);
  if (o.fast) script = script.replace('left=$((5 -', 'left=$((1 -').replace(/-ge 180 \]/, `-ge ${o.hangS ?? 180} ]`);
  writeFileSync(join(d, 'watch.sh'), script);
  const victim = Bun.spawn(['sleep', '60']);
  const w = Bun.spawn(['bash', join(d, 'watch.sh'), String(victim.pid)], { env: { ...process.env, PATH: `${d}:${process.env.PATH}` }, stdout: 'pipe' });
  try {
    // A memory stall from memAfterS on (memory "full" pressure 55%).
    if (o.memAfterS !== undefined) { await Bun.sleep(o.memAfterS * 1000); writeFileSync(join(d, 'psi'), 'some avg10=60.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=55.00 avg60=0.50 avg300=0.00 total=1\n'); }
    await Bun.sleep((seconds - (o.memAfterS ?? 0)) * 1000);
  } finally { w.kill(); victim.kill(); clearInterval(clock); }
  const count = (f: string) => { try { return readFileSync(join(d, f), 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; } };
  const log = await new Response(w.stdout).text();
  return { asked: count('asked'), acted: count('acted'), log };
}

test('under memory pressure the watch starts no probe and acts on nothing', async () => {
  const r = await runWatch('55.23', false, 4, 0);
  expect(r.asked).toBe(0);
  expect(r.acted).toBe(0);
}, 10_000);

test('without pressure the watch asks every second until the first answer', async () => {
  const r = await runWatch('0.00', true, 3.5);
  expect(r.asked).toBeGreaterThanOrEqual(1);
  expect(r.acted).toBe(0);
  const silent = await runWatch('0.00', false, 3.5);
  expect(silent.asked).toBeGreaterThanOrEqual(3);
}, 10_000);

// CPU starvation (WATCH_HOLD_CPU_SOME, WATCH_HOLD_STEAL): 23 browsers at once on one Dev host left a slow but live proxy
// unanswered for six asks in a row, and the watch's restart dropped its client. A proxy that still takes connections
// while the guest is starved is held, not restarted, until WATCH_HANG_S passes with no answer at all.
describe('the watch under CPU starvation', () => {
  /** A listener where the proxy's port is: it takes connections and never answers, as a proxy late under starvation. */
  async function lateProxy() {
    const port = await claimPorts(1);
    const srv = net.createServer(() => {}).listen(port, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    return { port, close: () => srv.close() };
  }

  test('cpu pressure: a proxy that takes connections and does not answer is held for six asks and more, and says why once', async () => {
    const p = await lateProxy();
    try {
      const r = await runWatch('0.00', false, 9, 0, { cpuSome: '93.10', port: p.port, fast: true });
      expect(r.asked).toBeGreaterThanOrEqual(6);
      expect(r.acted).toBe(0);
      expect(r.log.match(/is late under CPU starvation \(cpu some 93%, steal \d+%\); not counted as a miss/g)?.length).toBe(1);
    } finally { p.close(); }
  }, 15_000);

  test('steal the guest\'s own pressure does not see: the same proxy is held too', async () => {
    const p = await lateProxy();
    try {
      const r = await runWatch('0.00', false, 9, 0, { stealPct: 70, port: p.port, fast: true });
      expect(r.asked).toBeGreaterThanOrEqual(6);
      expect(r.acted).toBe(0);
    } finally { p.close(); }
  }, 15_000);

  test('an idle guest: six asks with no answer restart, as before', async () => {
    const p = await lateProxy();
    try {
      const r = await runWatch('0.00', false, 9, 0, { stealPct: 1, port: p.port, fast: true });
      expect(r.acted).toBeGreaterThanOrEqual(1);
      expect(r.log).toContain('has not answered for 6 checks in a row (0 while starved)');
    } finally { p.close(); }
  }, 15_000);

  test('a memory stall after a held miss: no hang window runs under it, nothing is started (the memory guard\'s)', async () => {
    const p = await lateProxy();
    try {
      const r = await runWatch('0.00', false, 8, 0, { cpuSome: '93.10', port: p.port, fast: true, hangS: 2, memAfterS: 1 });
      expect(r.acted).toBe(0);
    } finally { p.close(); }
  }, 15_000);

  test('a starved guest whose proxy takes no connection: every ask is a miss', async () => {
    const port = await claimPorts(1);
    const r = await runWatch('0.00', false, 9, 0, { cpuSome: '93.10', port, fast: true });
    expect(r.acted).toBeGreaterThanOrEqual(1);
    expect(r.log).toContain('has not answered for 6 checks in a row (0 while starved)');
  }, 15_000);

  test('no answer for the whole hang window restarts, starved or not', async () => {
    const p = await lateProxy();
    try {
      const r = await runWatch('0.00', false, 7, 0, { cpuSome: '93.10', port: p.port, fast: true, hangS: 3 });
      expect(r.acted).toBeGreaterThanOrEqual(1);
      expect(r.log).toMatch(/has not answered for \d+ checks in a row \([1-9]\d* while starved\)/);
    } finally { p.close(); }
  }, 15_000);
});

test('root never writes through a path the browser user could have redirected', () => {
  expect(BROWSER_SUPERVISOR).toContain('rm -rf $R; [ -L /var/lib/platinum-browser/profile ] && rm -f /var/lib/platinum-browser/profile');
  expect(BROWSER_SUPERVISOR).toContain('chown -h kernel:kernel');
  expect(BROWSER_SUPERVISOR).not.toMatch(/chown (?!-h)/);
});

test('the image\'s policy stops blocking notifications and geolocation, and stays valid JSON', () => {
  const line = guestFiles(BROWSER_SUPERVISOR)['policy.sh'];
  expect(BROWSER_SUPERVISOR).toContain('sh $R/policy.sh');
  const f = join(dir, 'policy.json');
  writeFileSync(f, '{\n  "PasswordManagerEnabled": false,\n  "DefaultNotificationsSetting": 2,\n  "DefaultGeolocationSetting": 2,\n  "TranslateEnabled": false\n}\n');
  expect(Bun.spawnSync(['sh', '-c', line.replaceAll('/etc/chromium/policies/managed/policy.json', f)]).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ AllowFileSelectionDialogs: false, SpellcheckEnabled: false, PasswordManagerEnabled: false, TranslateEnabled: false });
});

test('the image\'s proxy CA leaves the system bundle and nothing else is dropped', () => {
  const m = BROWSER_SUPERVISOR.match(/awk -v k="\$k" '([^']+)'/);
  expect(m).not.toBeNull();
  const pem = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\nMORE\n-----END CERTIFICATE-----\n`;
  const bundle = pem('AAA') + pem('IMAGECA') + pem('BBB');
  const r = Bun.spawnSync(['awk', '-v', 'k=IMAGECA', m![1]], { stdin: Buffer.from(bundle) });
  expect(r.stdout.toString()).toBe(pem('AAA') + pem('BBB'));
});

test('the readiness probe is a CDP WebSocket through the port clients use, and parses', () => {
  const [sh, c, script] = cdpProbeCmd(15);
  expect([sh, c]).toEqual(['sh', '-c']);
  // What node is handed once sh has removed its quoting.
  const js = Bun.spawnSync(['sh', '-c', script.replace('exec node -e ', 'printf %s ')]).stdout.toString();
  expect(js).toContain(`new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/')`);
  expect(js).toContain("method:'Browser.getVersion'");
  expect(() => new Function(js)).not.toThrow();
  expect(cdpProbeOk({ exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n' })).toBe(true);
  expect(cdpProbeOk({ exit_code: 1, stdout: '' })).toBe(false);
});

// ── the CDP proxy, run for real against a stand-in Chromium ─────────────────

/** The proxy program as the supervisor writes it into the guest. */
const guestJs = (name: string) => guestFiles(BROWSER_SUPERVISOR)[name];
const proxyJs = () => guestJs('cdp-proxy.js');

// The stand-in listens where Chromium does (9222) and records each request head it gets.
const seen: string[] = [];
let chromium: net.Server | null = null;
let proxy: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { proxy?.kill(); chromium?.close(); });

// Ports of our own here: the program's 3000 and 9222 may be taken on the machine running the test.
// Claimed across the parallel test files (test/ports.ts), below Linux's ephemeral range: the
// browser e2e files beside this one start proxies and Chromiums on ports of their own.
const PROXY = await claimPorts(2);
const CHROME = await claimPorts(2);

async function upgrade(path: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(PROXY, '127.0.0.1', () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: 3000-x.example\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    });
    let got = '';
    s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { s.destroy(); resolve(got); } });
    s.on('error', reject);
    s.on('close', () => resolve(got));
  });
}

const ws = { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' };

test('the proxy joins any path to Chromium\'s browser target and refuses a page in the guest', async () => {
  const js = proxyJs();
  // Its own ports are the image's, unless the env (a test, a local run) says otherwise.
  expect(js).toContain(`Number(process.env.PT_PROXY_PORT||${BROWSER_PORT})`);
  expect(js).toContain('Number(process.env.PT_CHROMIUM_PORT||9222)');
  writeFileSync(join(dir, 'cdp-proxy.js'), js);
  writeFileSync(join(dir, 'stealth.cjs'), guestJs('stealth.cjs'));
  // What Chromium answers: its version (naming the browser target) over HTTP, and the upgrade.
  const version = JSON.stringify({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${CHROME}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
  chromium = net.createServer((s) => {
    let head = '';
    s.on('data', (d) => {
      head += d;
      if (!head.includes('\r\n\r\n')) return;
      if (head.startsWith('GET /json/version ')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${version.length}\r\nConnection: close\r\n\r\n${version}`);
      // The proxy's own session (its page keeper, node's WebSocket) is not a client's upgrade.
      if (/^user-agent: node\r$/im.test(head)) return void s.destroy();
      seen.push(head);
      s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
  }).listen(CHROME, '127.0.0.1');
  // No fingerprint in the env: the proxy only joins sockets (the stand-in speaks no CDP).
  proxy = Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'inherit', env: { ...process.env, PT_PROXY_PORT: String(PROXY), PT_CHROMIUM_PORT: String(CHROME), PT_BROWSER_FP: '', PT_CDP_DOWNLOAD_DIR: '' },
  });
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((ok) => {
      const s = net.connect(PROXY, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
    });
    if (up) break;
    await Bun.sleep(50);
  }

  const ok = await upgrade('/?t=abc.def', { ...ws, Cookie: 'x=1', 'X-Pt-Token': 'abc' });
  expect(ok).toStartWith('HTTP/1.1 101');
  expect(seen.at(-1)).toStartWith(`GET /devtools/browser/0b5c1c1e-1111-2222-3333-444455556666 HTTP/1.1\r\nHost: 127.0.0.1:${CHROME}\r\n`);
  expect(seen.at(-1)).toContain('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==');
  expect(seen.at(-1)).not.toMatch(/cookie|x-pt-token|origin/i);

  // A page in the browser reaching for its own controls carries an Origin from inside the guest.
  const n = seen.length;
  expect(await upgrade('/', { ...ws, Origin: 'https://evil.example' })).toStartWith('HTTP/1.1 403');
  expect(seen.length).toBe(n);
  // An Upgrade that is not a WebSocket handshake is not joined to Chromium.
  expect(await upgrade('/', { Upgrade: 'h2c', Connection: 'Upgrade' })).toStartWith('HTTP/1.1 400');
  expect(await upgrade('/', { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13' })).toStartWith('HTTP/1.1 400');
  expect(seen.length).toBe(n);
  // Plain HTTP gets nothing.
  expect(await upgrade('/json/version', {})).toStartWith('HTTP/1.1 404');
});

test('an upgrade waits for a Chromium that is still starting instead of answering 503', async () => {
  // A restored browser is handed out once the proxy listens, with its Chromium still starting.
  const port = PROXY + 1, chrome = CHROME + 1;
  writeFileSync(join(dir, 'cdp-proxy.js'), proxyJs());
  writeFileSync(join(dir, 'stealth.cjs'), guestJs('stealth.cjs'));
  const late = Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'inherit', env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome), PT_BROWSER_FP: '', PT_CDP_DOWNLOAD_DIR: '' },
  });
  let stand: net.Server | null = null;
  try {
    for (let i = 0; i < 100; i++) {
      const up = await new Promise<boolean>((ok) => {
        const s = net.connect(port, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
      });
      if (up) break;
      await Bun.sleep(50);
    }
    const answer = new Promise<string>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`GET / HTTP/1.1\r\nHost: 3000-x.example\r\n` + Object.entries(ws).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      });
      let got = '';
      s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { s.destroy(); resolve(got); } });
      s.on('error', reject);
      s.on('close', () => resolve(got));
    });
    await Bun.sleep(700);
    const version = JSON.stringify({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${chrome}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
    stand = net.createServer((s) => {
      let head = '';
      s.on('data', (d) => {
        head += d;
        if (!head.includes('\r\n\r\n')) return;
        if (head.startsWith('GET /json/version ')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${version.length}\r\nConnection: close\r\n\r\n${version}`);
        s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
    }).listen(chrome, '127.0.0.1');
    expect(await answer).toStartWith('HTTP/1.1 101');
  } finally { late.kill(); stand?.close(); }
}, 20_000);

// ── headful ─────────────────────────────────────────────────────────────────

test('the headful supervisor reaches the guest unchanged and starts its display before Chromium', () => {
  expect(throughTheBuild(HEADFUL_TEMPLATE_BUILD.entrypoint, 'pt-app-headful')).toBe(HEADFUL_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', HEADFUL_SUPERVISOR]).exitCode).toBe(0);
  expect(Bun.spawnSync(['sh', '-n', '-c', HEADFUL_EXPANDED]).exitCode).toBe(0);
  expect(HEADFUL_TEMPLATE).toMatch(/^headful-browser-de0a4992-[0-9a-f]{8}$/);
  expect(HEADFUL_TEMPLATE_BUILD.base_image).toContain('onkernel/chromium-headful@sha256:');
  const asBrowser = 'HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups --';
  const xvfb = HEADFUL_EXPANDED.indexOf(`${asBrowser} Xtigervnc :1 -geometry 1920x1080 -depth 24 -dpi 96 -ac -nolisten tcp `);
  const wm = HEADFUL_EXPANDED.indexOf(`DISPLAY=:1 ${asBrowser} openbox --sm-disable`);
  const chromium = HEADFUL_EXPANDED.indexOf(`DISPLAY=:1 TZ="\${PT_BROWSER_TZ:-UTC}" env $e ${asBrowser} /usr/bin/chromium $(cat $R/$cf)`);
  expect(xvfb).toBeGreaterThan(0);
  expect(wm).toBeGreaterThan(xvfb);
  expect(chromium).toBeGreaterThan(wm);
  // Each Chromium start waits (bounded) for the window manager to own the display.
  expect(HEADFUL_EXPANDED).toContain("xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]");
  // The rest is the headless supervisor's: the same watch, proxy, log cap and restart loop.
  const watchOf = (sup: string) => sup.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d >\$R\/watch\.sh/)?.[1];
  expect(watchOf(HEADFUL_EXPANDED)).toBe(watchOf(BROWSER_SUPERVISOR)!);
  for (const line of ['bash $R/watch.sh $c &', 'bash $R/watch.sh logs &', 'node $R/cdp-proxy.js']) expect(HEADFUL_EXPANDED).toContain(line);
  expect(BROWSER_SUPERVISOR).not.toMatch(/DISPLAY=|openbox/);
});

test('headful Chromium draws a maximized X11 window with WebGL, and keeps every other headless flag', () => {
  const dropped = ['--headless=new', '--ozone-platform=headless', '--hide-scrollbars'];
  for (const f of [...dropped, '--window-size=1920,1080', '--disable-software-rasterizer']) expect(HEADFUL_FLAGS).not.toContain(f);
  for (const f of ['--ozone-platform=x11', '--start-maximized', '--enable-unsafe-swiftshader']) expect(HEADFUL_FLAGS).toContain(f);
  // Xvfb's fingerprint on Xtigervnc depends on it: without it Chromium on Xvnc reads pointer and hover "none" (a bot
  // signal; review of #4018), where a desktop reads a fine pointer that hovers.
  expect(HEADFUL_FLAGS).toContain('--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4');
  expect(HEADFUL_FLAGS.filter((f) => !CHROMIUM_FLAGS.includes(f)).sort()).toEqual(['--ozone-platform=x11', '--start-maximized']);
  expect(CHROMIUM_FLAGS.filter((f) => !HEADFUL_FLAGS.includes(f)).sort()).toEqual([...dropped].sort());
  // The fingerprint's window size and headless-only screen switch stay out: the display and the
  // window manager set both.
  expect(HEADFUL_EXPANDED).not.toContain('--window-size=');
  expect(HEADFUL_EXPANDED).not.toContain('--screen-info=');
  expect(HEADFUL_EXPANDED).toContain('"--user-agent=$PT_BROWSER_UA"');
});

test('headful openbox keeps a top bar out of the maximized window: the image config plus margins, else a minimal one, said', () => {
  const display = guestFiles(HEADFUL_SUPERVISOR)['display.sh'];
  const lines = display.split('\n');
  const conf = [lines.find((l) => l.startsWith("m='"))!, lines.find((l) => l.startsWith('sed '))!].join('\n');
  expect(conf).toContain('/etc/xdg/openbox/rc.xml');
  expect(display).toContain('openbox --sm-disable --config-file $o &\n');
  expect(conf).toContain(' o=$R/openbox.xml\n');
  const run = (rc: string | null) => {
    const d = mkdtempSync(join(tmpdir(), 'openbox-'));
    if (rc !== null) writeFileSync(join(d, 'rc.xml'), rc);
    const r = Bun.spawnSync(['sh', '-c', `R=${d}\n${conf.replaceAll('/etc/xdg/openbox/rc.xml', join(d, 'rc.xml'))}`]);
    return { log: r.stdout.toString() + r.stderr.toString(), xml: readFileSync(join(d, 'openbox.xml'), 'utf8') };
  };
  const margins = '<margins><top>32</top></margins>';
  expect(HEADFUL_WORK_AREA).toEqual({ top: 32, bottom: 0 });
  // The image's config, shaped as the pinned one (its mouse bindings matter): kept, the margins added last.
  const image = '<?xml version="1.0"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc">\n  <theme><name>kernel-light</name></theme>\n  <mouse/>\n</openbox_config>\n';
  expect(run(image)).toEqual({ log: '', xml: image.replace('</openbox_config>', `${margins}</openbox_config>`) });
  // None in the image (sed says so in the log), or one with nowhere to put them: a minimal config that still has the bar.
  const minimal = `<openbox_config>${margins}</openbox_config>\n`;
  expect(run(null)).toMatchObject({ xml: minimal, log: expect.stringContaining('rc.xml') });
  expect(run('<openbox_config/>').xml).toBe(minimal);
});

test('neither kind turns off the Media Router, whose absence a page reads as automation', () => {
  // guest/switches.e2e.test.ts shows what a page sees of it; this holds where no Chromium runs.
  for (const flags of [CHROMIUM_FLAGS, HEADFUL_FLAGS]) {
    const off = flags.filter((f) => f.startsWith('--disable-features=')).flatMap((f) => f.split('=')[1].split(','));
    expect(off).toContain('Translate');
    expect(off).not.toContain('MediaRouter');
  }
});

test('a Windows fingerprint\'s Chromium starts with its font set and Segoe UI as its UI font, any other value with neither', () => {
  // Both supervisors carry both files (fontPersona.ts) and choose by the create env, at each start.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const files = guestFiles(sup);
    expect(FONT_SETS).toEqual(['windows', 'windows-11']);
    expect(files['fontconfig-windows.conf']).toBe(windowsFontConfig(false));
    expect(files['fontconfig-windows-11.conf']).toBe(windowsFontConfig(true));
    const pick = sup.split('\n').find((l) => l.includes('FONTCONFIG_FILE'))!;
    // Chosen after the launch env is read, on the line Chromium starts from.
    const lines = sup.split('\n');
    expect(lines.indexOf(pick)).toBe(lines.findIndex((l) => l.includes('e=; [ -f $L/env ] && e=$(cat $L/env)')) + 1);
    // The UI font goes on Chromium's command line as one argument, before the fingerprint's
    // switches and the launch flags (which come last, so they win).
    expect(sup).toContain(' $(cat $R/$cf) about:blank ${u:+"$u"} ');
    expect(sup).toMatch(/ \$\{u:\+"\$u"\} .* \$x &\n/);
    const env = (fonts: string | null) => Bun.spawnSync(['sh', '-c', `R=/run/pt-browser; e='TZ=Europe/Paris'\n${pick}\nset -- \${u:+"$u"}; printf '%s|%s' "$e" "$#"; for a do printf '[%s]' "$a"; done`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(fonts === null ? {} : { PT_BROWSER_FONTS: fonts }) },
    }).stdout.toString();
    expect(env('windows')).toBe('FONTCONFIG_FILE=/run/pt-browser/fontconfig-windows.conf TZ=Europe/Paris|1[--system-font-family=Segoe UI]');
    expect(env('windows-11')).toBe('FONTCONFIG_FILE=/run/pt-browser/fontconfig-windows-11.conf TZ=Europe/Paris|1[--system-font-family=Segoe UI]');
    // Nothing else names a file or a UI font: no set, an unknown one, or a path.
    for (const other of [null, '', 'linux', 'mac', '../../etc/x', 'windows-11 X=1', 'windows*']) expect(env(other)).toBe('TZ=Europe/Paris|0');
  }
});

test('the headful display takes the fingerprint\'s work area once the env is known: a Windows taskbar, not a top bar', () => {
  const area = guestFiles(HEADFUL_SUPERVISOR)['workarea.sh'];
  // After the capture hold (the env is known from then on) and before the first Chromium.
  const at = (s: string) => HEADFUL_SUPERVISOR.indexOf(s);
  expect(at('. $R/hold.sh\n')).toBeGreaterThan(at('. $R/display.sh\n'));
  expect(at('. $R/workarea.sh\n')).toBeGreaterThan(at('. $R/hold.sh\n'));
  expect(at('. $R/workarea.sh\n')).toBeLessThan(at('/usr/bin/chromium $(cat $R/$cf) about:blank'));
  expect(BROWSER_SUPERVISOR).not.toContain('workarea.sh');
  expect(guestFiles(BROWSER_SUPERVISOR)['workarea.sh']).toBeUndefined();
  // Run it with openbox, xprop and setpriv stood in for: what it writes and asks.
  const run = (screen: string | null, workArea = '') => {
    const d = mkdtempSync(join(tmpdir(), 'workarea-'));
    const bin = join(d, 'bin');
    Bun.spawnSync(['mkdir', '-p', bin]);
    writeFileSync(join(d, 'rc.xml'), '<openbox_config><theme/></openbox_config>\n');
    writeFileSync(join(d, 'openbox.xml'), 'started\n');
    writeFileSync(join(bin, 'setpriv'), '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n');
    writeFileSync(join(bin, 'openbox'), `#!/bin/sh\necho "openbox $*" >>${d}/calls\n`);
    writeFileSync(join(bin, 'xprop'), `#!/bin/sh\necho "xprop $*" >>${d}/calls; echo '_NET_WORKAREA(CARDINAL) = ${workArea}'\n`);
    for (const f of ['setpriv', 'openbox', 'xprop']) Bun.spawnSync(['chmod', '+x', join(bin, f)]);
    // Sourced by the supervisor: the line after it must still run (a fatal expansion would end the
    // supervisor, and with it every Chromium start).
    const r = Bun.spawnSync(['sh', '-c', `R=${d}; o=$R/openbox.xml\n${area.replaceAll('/etc/xdg/openbox/rc.xml', join(d, 'rc.xml'))}\necho pt-after`], {
      env: { PATH: `${bin}:${process.env.PATH}`, ...(screen === null ? {} : { PT_BROWSER_SCREEN: screen }) },
    });
    const read = (f: string) => { try { return readFileSync(join(d, f), 'utf8'); } catch { return ''; } };
    expect(r.stdout.toString()).toBe('pt-after\n');
    return { exit: r.exitCode, xml: read('openbox.xml'), calls: read('calls').trim().split('\n').filter(Boolean) };
  };
  // A Windows fingerprint (fingerprint.ts WORK_AREA.windows): the taskbar's 48 px at the bottom.
  const win = run('{0,0 2560x1440 workAreaTop=0 workAreaBottom=48}', '0, 0, 1920, 1032');
  expect(win.exit).toBe(0);
  expect(win.xml).toBe('<openbox_config><theme/><margins><top>0</top><bottom>48</bottom></margins></openbox_config>\n');
  expect(win.calls).toEqual(['openbox --reconfigure', 'xprop -root _NET_WORKAREA']);
  // The display's own (a Linux fingerprint's GNOME top bar), none, or garbage: nothing changes.
  // A leading zero too: dash reads 08 in $(( )) as a bad octal number ("Illegal number") and exits.
  for (const same of ['{0,0 1920x1080 workAreaTop=32 workAreaBottom=0}', null, '', '{0,0 1920x1080}', '{workAreaTop=x0 workAreaBottom=48}', '{workAreaTop=99999 workAreaBottom=0}',
    '{0,0 1920x1080 workAreaTop=08 workAreaBottom=0}', '{0,0 1920x1080 workAreaTop=0 workAreaBottom=0048}']) {
    expect(run(same)).toEqual({ exit: 0, xml: 'started\n', calls: [] });
  }
  // macOS's menu bar; and the wait for _NET_WORKAREA is bounded (2 s) when it never shows the area.
  const t0 = Date.now();
  const mac = run('{0,0 1440x900 workAreaTop=25 workAreaBottom=0}', '0, 32, 1920, 1048');
  expect(mac.xml).toContain('<margins><top>25</top><bottom>0</bottom></margins>');
  expect(mac.calls.filter((c) => c.startsWith('xprop')).length).toBe(21);
  expect(Date.now() - t0).toBeLessThan(6000);
});

test('a headful template never serves a headless create, nor the other way round', () => {
  expect(kindOfTemplate(HEADFUL_TEMPLATE)).toBe('headful');
  expect(kindOfTemplate(BROWSER_TEMPLATE)).toBe('headless');
  expect(kindOfTemplate(null)).toBe('headless');
  for (const p of BROWSER_TEMPLATE_PREFIXES) expect(HEADFUL_TEMPLATE.startsWith(p)).toBe(false);
  for (const p of HEADFUL_TEMPLATE_PREFIXES) expect(BROWSER_TEMPLATE.startsWith(p)).toBe(false);
});

/** The wait a captured guest holds in, as the supervisor runs it, on paths under a temp dir. */
function holdWait(d: string): string[] {
  const line = BROWSER_EXPANDED.split('\n').find((l) => l.includes("bash -c 'exec 4<>"))!;
  const cmd = /bash -c '([^']*)'/.exec(line)![1];
  return ['bash', '-c', cmd.replaceAll('/run/pt-browser/go', join(d, 'go')).replaceAll('/etc/pt-env', join(d, 'pt-env'))];
}
const exited = (p: ReturnType<typeof Bun.spawn>, ms: number) =>
  Promise.race([p.exited.then(() => true), Bun.sleep(ms).then(() => false)]);

test('the template is captured held before Chromium, with the builder env, never with a running Chromium', () => {
  expect(BROWSER_TEMPLATE_BUILD.capture).toBe('stateful');
  expect(BROWSER_TEMPLATE_BUILD.capture_env).toEqual({ PT_BROWSER_CAPTURE: '1' });
  expect(BROWSER_TEMPLATE_BUILD.capture_condition.cmd).toBe('test -f /run/pt-browser/warm');
  const hold = BROWSER_EXPANDED.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const ready = BROWSER_EXPANDED.indexOf(': >/run/pt-browser/warm');
  const killAll = BROWSER_EXPANDED.indexOf('kill -9', hold);
  const loop = BROWSER_EXPANDED.indexOf('while :; do\n  kc\n');
  const proxy = BROWSER_EXPANDED.indexOf('node $R/cdp-proxy.js');
  const exported = BROWSER_EXPANDED.indexOf('export "$l"');
  // The builder's Chromium is killed before the capture condition can pass, and the CDP proxy
  // and the customer-facing Chromium loop start only after the hold, with the create's env.
  expect(hold).toBeGreaterThan(0);
  expect(killAll).toBeGreaterThan(hold);
  expect(ready).toBeGreaterThan(killAll);
  expect(exported).toBeGreaterThan(ready);
  expect(proxy).toBeGreaterThan(exported);
  expect(loop).toBeGreaterThan(proxy);
  // The warm-up never touches the customer's profile.
  const warm = BROWSER_EXPANDED.slice(hold, ready);
  expect(warm).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile about:blank &');
  // The headful template is captured the same way, with its display up before the hold: the
  // image keeps the display server and window manager, and a restore starts only Chromium.
  expect(HEADFUL_TEMPLATE_BUILD).toMatchObject({ capture: 'stateful', capture_condition: BROWSER_TEMPLATE_BUILD.capture_condition,
    capture_env: BROWSER_TEMPLATE_BUILD.capture_env });
  const hHold = HEADFUL_EXPANDED.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const hReady = HEADFUL_EXPANDED.indexOf(': >/run/pt-browser/warm');
  const hDisplay = HEADFUL_EXPANDED.indexOf(' Xtigervnc :1 ');
  const hWm = HEADFUL_EXPANDED.indexOf('openbox --sm-disable');
  const hProxy = HEADFUL_EXPANDED.indexOf('node $R/cdp-proxy.js');
  const hExported = HEADFUL_EXPANDED.indexOf('export "$l"');
  expect(hDisplay).toBeGreaterThan(0);
  expect(hWm).toBeGreaterThan(hDisplay);
  expect(hHold).toBeGreaterThan(hWm);
  expect(hReady).toBeGreaterThan(hHold);
  expect(hExported).toBeGreaterThan(hReady);
  expect(hProxy).toBeGreaterThan(hExported);
  // Its warm-up Chromium waits for the display and draws on it, never on the customer's profile.
  const hWarm = HEADFUL_EXPANDED.slice(hHold, hReady);
  expect(hWarm).toContain('xprop -root _NET_SUPPORTING_WM_CHECK');
  expect(hWarm).toContain('DISPLAY=:1 ');
  expect(hWarm).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile about:blank &');
  // A warm-up that died (no display) ends the wait at once.
  expect(hWarm).toContain('|| ! kill -0 $c 2>/dev/null ||');
  // It is marked ready either way, loudly when the warm-up never answered: refusing would abort
  // the capture, and three aborts turn warm starts off for the shared template (seedBaker.ts).
  expect(HEADFUL_EXPANDED).toContain('[ -n "$w" ] || echo "[pt-browser] WARNING: warm-up never answered"');
  // boot_id is read before the image is taken, so every copy of one image shares it.
  expect(HEADFUL_EXPANDED.slice(HEADFUL_EXPANDED.indexOf('[ -n "$w" ] ||'))).toMatch(/^[^\n]*\n  cat \/proc\/sys\/kernel\/random\/boot_id >\/dev\/null\n  : >\/run\/pt-browser\/warm\n/);
  expect(BROWSER_EXPANDED).not.toContain('kill -0 $c');
  // The headless supervisor has no display.
  expect(scriptOf(BROWSER_EXPANDED)).not.toContain('Xvfb');
  // Both still fit a global template's entrypoint cap (both templates are global), as a
  // from-image build takes it and as a from-spec build's Dockerfile line.
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) {
    expect(b.global).toBe(true);
    expect(Buffer.byteLength(b.entrypoint, 'utf8')).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
    expect(specCmdLineBytes(b.entrypoint)).toBeLessThanOrEqual(SPEC_LINE_MAX_BYTES);
  }
  // The headless template is a spec build, which writes its entrypoint as one Containerfile line
  // (hosts specToDockerfile): the SPEC_LINE_MAX_BYTES bound above is the one it must keep.
  expect(BROWSER_KINDS.headless.route).toBe('/from-spec');
  // Each supervisor holds before Chromium from the guest bundle's hold.sh, not inline.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) expect(sup).not.toContain('if [ -n "$PT_BROWSER_CAPTURE" ]');
});

// A managed-proxy browser's DNS-over-HTTPS policy (DOH_POLICY): the supervisor writes it when the
// create's env names it (DOH_ENV), after the hold has exported that env and before the CDP proxy
// and Chromium start, in both supervisors. Without the env nothing is written, so every other
// browser keeps the system resolver.
test('the supervisor writes the DNS-over-HTTPS policy before Chromium starts, only when the env names it', () => {
  const line = `[ -z "$${DOH_ENV}" ] || sh $R/doh.sh || exit 1`;
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const at = sup.indexOf(line);
    expect(at).toBeGreaterThan(sup.indexOf('[ -z "$PT_BROWSER_CDP_ACCESS" ]'));
    expect(at).toBeLessThan(sup.indexOf('node $R/cdp-proxy.js'));
    expect(at).toBeLessThan(sup.indexOf('\nwhile :; do\n  kc\n'));
    expect(sup.indexOf('\nwhile :; do\n  kc\n')).toBeGreaterThan(0);
  }
  // Both holds are guest files, sourced (image.ts guestScripts), so their exports reach this line.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    expect(sup.indexOf('. $R/hold.sh')).toBeGreaterThan(-1);
    expect(sup.indexOf(line)).toBeGreaterThan(sup.indexOf('. $R/hold.sh'));
    expect(guestFiles(sup)['hold.sh']).toContain('export "$l"');
  }
  const sh = guestFiles(BROWSER_SUPERVISOR)['doh.sh'];
  expect(sh).toBe(guestFiles(HEADFUL_SUPERVISOR)['doh.sh']);
  // Run for real, the policy's path pointed into a scratch directory.
  const d = mkdtempSync(join(tmpdir(), 'browser-doh-'));
  const f = join(d, 'managed', 'pt-doh.json');
  const run = (env: Record<string, string>) => Bun.spawnSync(['sh', '-c', `R=${d}; ${line}`], { env: { PATH: process.env.PATH ?? '', ...env } });
  writeFileSync(join(d, 'doh.sh'), sh.replaceAll(DOH_POLICY_FILE, f).replaceAll(DOH_POLICY_FILE.replace(/\/[^/]+$/, ''), join(d, 'managed')));
  expect(run({}).exitCode).toBe(0);
  expect(() => readFileSync(f, 'utf8')).toThrow();
  expect(run({ [DOH_ENV]: '1' }).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual(DOH_POLICY);
  // Both resolvers' templates, as Chromium reads them (space-separated): one blocked is not fatal.
  expect(JSON.parse(readFileSync(f, 'utf8')).DnsOverHttpsTemplates.split(' ')).toEqual(['https://chrome.cloudflare-dns.com/dns-query', 'https://dns.google/dns-query{?dns}']);
  expect([...DOH_TEMPLATES]).toHaveLength(2);
  expect(DOH_POLICY_FILE).toBe('/etc/opt/chrome_for_testing/policies/managed/pt-doh.json');
  // A write that fails ends the supervisor before Chromium starts (the create's wait then fails).
  writeFileSync(join(d, 'doh.sh'), 'exit 3');
  expect(run({ [DOH_ENV]: '1' }).exitCode).toBe(1);
});

/** Every `/proc` scan in a script, from its `for` to its `done`. */
const procScans = (script: string): string[] =>
  [...script.matchAll(/for d in \/proc\/\[0-9\]\*;[\s\S]*?\bdone\b/g)].map((m) => m[0]);
/** A scan that forks per /proc entry: a command substitution or a pipeline inside its loop (the
 *  case pattern's `|` and an `||` are neither). */
const forksPerEntry = (scan: string): boolean => /\$\(|`|\|/.test(scan.replace(/chromium\*\|chrome\*|\|\|/g, ''));

test('every Chromium kill loop reads each name with the shell, never a fork per process', () => {
  // The supervisor defines the scan once, as `kc`, before it sources the capture hold (hold.sh, from
  // the guest bundle); the hold's warm-up and every Chromium start (the first included) call it. The
  // control plane's restart for the managed policy runs the same text. A `cat` per /proc entry (about
  // 90 in a restored guest) cost 320 ms.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const def = sup.indexOf(`\nkc(){ ${KILL_CHROMIUM}; }\n`);
    expect(def).toBeGreaterThan(0);
    const loop = sup.slice(sup.indexOf('\nwhile :; do\n') + 1);
    expect(loop).toStartWith('while :; do\n  kc\n');
    expect(sup.indexOf('\nwhile :; do\n')).toBeGreaterThan(def);
    expect(procScans(sup)).toEqual([KILL_CHROMIUM]);
  }
  for (const x of [BROWSER_EXPANDED, HEADFUL_EXPANDED]) {
    const hold = x.slice(x.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]'));
    expect(hold.slice(0, hold.indexOf('rm -rf /run/pt-browser/warm-profile'))).toEndWith('  kill -9 $c\n  kc\n  ');
    expect(x.indexOf('\nkc(){')).toBeLessThan(x.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]'));
  }
  // The restart the create asks for skips the supervisor's pause first (RESTART_NOW_FILE, #4000).
  expect(RESTART_CHROMIUM_CMD).toEqual(['sh', '-c', `: >${RESTART_NOW_FILE} 2>/dev/null; ${KILL_CHROMIUM}; exit 0`]);
  for (const script of [BROWSER_EXPANDED, HEADFUL_EXPANDED, RESTART_CHROMIUM_CMD[2]]) {
    const scans = procScans(script);
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) expect(forksPerEntry(scan)).toBe(false);
  }
  // The guard sees the old loop for what it was.
  expect(forksPerEntry('for d in /proc/[0-9]*; do case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "${d#/proc/}";; esac; done')).toBe(true);
  expect(forksPerEntry('for d in /proc/[0-9]*; do n=`cat $d/comm`; done')).toBe(true);
  expect(forksPerEntry('for d in /proc/[0-9]*; do cat $d/comm | grep -q chromium && kill -9 ${d#/proc/}; done')).toBe(true);
});

test('the supervisors parse in every shell at hand', () => {
  for (const sh of ['sh', 'bash', 'dash'].filter((x) => Bun.which(x))) {
    for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR, BROWSER_EXPANDED, HEADFUL_EXPANDED]) {
      const r = Bun.spawnSync([sh, '-n', '-c', sup]);
      expect(r.stderr.toString()).toBe('');
      expect(r.exitCode).toBe(0);
    }
  }
});

test('the kill scan kills Chromium processes by name and nothing else', () => {
  // On a fake /proc, in every shell at hand, as the supervisor's function: Chromium's processes are
  // killed, nothing else is, and an entry whose name cannot be read (the process exited) is skipped
  // quietly, never killed under the name read before it.
  const d = mkdtempSync(join(tmpdir(), 'browser-kill-'));
  const procs: Record<string, string | null> = { 101: 'chromium', 102: null, 103: 'node', 104: 'chrome_crashpad', 105: 'chromium-browse', 106: 'xchromium' };
  for (const [pid, name] of Object.entries(procs)) {
    Bun.spawnSync(['mkdir', '-p', join(d, pid)]);
    if (name !== null) writeFileSync(join(d, pid, 'comm'), `${name}\n`);
  }
  const def = BROWSER_SUPERVISOR.split('\n').find((l) => l.startsWith('kc(){'))!;
  const fake = def.replace('/proc/[0-9]*', `${d}/[0-9]*`).replace('${d#/proc/}', `\${d#${d}/}`).replace('kill -9', 'echo');
  expect(fake).not.toBe(def);
  for (const sh of ['sh', 'bash', 'dash'].filter((x) => Bun.which(x))) {
    const r = Bun.spawnSync([sh, '-c', `${fake}\nkc`]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim().split('\n')).toEqual(['101', '104', '105']);
    expect(r.stderr.toString()).toBe('');
  }
});

test('a released guest takes its fingerprint from the create env, each value literal', () => {
  // The builder's env has no fingerprint; the proxy and Chromium read it from their env.
  // The export reads the snapshot the hold checked (ENV_COMPLETE_WAIT), through a here-document:
  // its expansion of $pt_env is never expanded again, so a value stays literal.
  const all = BROWSER_EXPANDED.split('\n');
  const at = all.findIndex((l) => l.includes('export "$l"'));
  const line = `pt_env=$(cat /etc/pt-env)\n${all.slice(at, at + 3).join('\n')}`;
  const d = mkdtempSync(join(tmpdir(), 'browser-env-'));
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  writeFileSync(join(d, 'pt-env'), [
    'PT_BROWSER_START=1', `PT_BROWSER_UA=${ua}`, 'PT_BROWSER_FP=eyJhIjoxfQ==', 'PT_BROWSER_LANG=$(touch pwned)',
    'PT_BROWSER_SCREEN={0,0 1920x1080 workAreaTop=0 workAreaBottom=40}', 'OTHER=no', '',
  ].join('\n'));
  const r = Bun.spawnSync(['sh', '-c', `${line.replaceAll('/etc/pt-env', join(d, 'pt-env'))}
printf '%s\n' "$PT_BROWSER_UA" "$PT_BROWSER_FP" "$PT_BROWSER_LANG" "$PT_BROWSER_SCREEN" "\${OTHER-unset}"`], { cwd: d });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString().split('\n').slice(0, 5)).toEqual([
    ua, 'eyJhIjoxfQ==', '$(touch pwned)', '{0,0 1920x1080 workAreaTop=0 workAreaBottom=40}', 'unset',
  ]);
  expect(Bun.spawnSync(['test', '-e', join(d, 'pwned')]).exitCode).toBe(1);
});

test('the listener check releases a held guest and answers once the CDP proxy listens', () => {
  const d = mkdtempSync(join(tmpdir(), 'browser-listen-'));
  const tcp = join(d, 'tcp');
  const cmd = proxyListeningCmd(0.1)[2].replaceAll('/run/pt-browser/go', join(d, 'go')).replaceAll('/proc/net/tcp', tcp);
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
  // Only Chromium's own port (9222, 240E) listens, and port 3000 as a client's connection: no.
  writeFileSync(tcp, head
    + '   0: 0100007F:240E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0\n'
    + '   1: 0100007F:9C40 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000     0        0 2 1 0 20 4 30 10 -1\n');
  expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(1);
  writeFileSync(tcp, head + '   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3 1 0 100 0 0 10 0\n');
  expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(0);
  // It writes the release FIFO first, as the CDP probe does.
  expect(proxyListeningCmd(1)[2]).toStartWith(cdpProbeCmd(1)[2].split('exec node')[0]);
});

// The guest's bash is 5.x; the wait's fractional `read -t` needs bash 4 or later (macOS ships 3.2).
const bashMajor = Number(/version (\d+)/.exec(Bun.spawnSync(['bash', '--version']).stdout.toString())?.[1] ?? 0);

test.skipIf(bashMajor < 4)('a held guest waits through the builder env and starts on the create env or a probe', async () => {
  // One waiter per FIFO, as in the guest: two bash readers on one FIFO race for its line, and
  // the one that loses blocks in read() for good (bash 5.2 polls, then reads blocking).
  const held = () => {
    const d = mkdtempSync(join(tmpdir(), 'browser-hold-'));
    writeFileSync(join(d, 'pt-env'), 'PT_BROWSER_CAPTURE=1\n');
    expect(Bun.spawnSync(['mkfifo', join(d, 'go')]).exitCode).toBe(0);
    return { d, p: Bun.spawn(holdWait(d), { stdout: 'ignore', stderr: 'ignore' }) };
  };
  const a = held();
  const b = held();
  try {
    // Neither the builder's env nor time alone starts it.
    expect(await exited(a.p, 300)).toBe(false);
    expect(await exited(b.p, 1)).toBe(false);
    // Started by a CDP probe when no env arrives.
    const probe = cdpProbeCmd(1)[2].split('; exec node')[0].replaceAll('/run/pt-browser/go', join(a.d, 'go'));
    expect(Bun.spawnSync(['sh', '-c', probe]).exitCode).toBe(0);
    // A generous ceiling for what must happen (it returns as soon as it does): on a loaded CI
    // runner 2 s was not enough and this failed main's deploy (2026-12-03, 862975888).
    expect(await exited(a.p, 10_000)).toBe(true);
    // Started by the create's env, which the host writes after it reseeds the guest.
    expect(await exited(b.p, 1)).toBe(false);
    writeFileSync(join(b.d, 'pt-env'), 'PT_BROWSER_START=1\n');
    expect(await exited(b.p, 10_000)).toBe(true);
  } finally { a.p.kill(9); b.p.kill(9); }
  const d = a.d;
  // A probe of a browser that is not held (no FIFO) neither blocks nor fails.
  const none = cdpProbeCmd(1)[2].split('; exec node')[0].replaceAll('/run/pt-browser/go', join(d, 'absent'));
  expect(Bun.spawnSync(['sh', '-c', `${none}; true`]).exitCode).toBe(0);
}, 30_000);

// ── a restart the create asks for ───────────────────────────────────────────

/** What the supervisor does once a Chromium has exited, on a run directory under `d`. */
function afterExit(supervisor: string, d: string): string {
  const lines = supervisor.split('\n');
  const at = lines.findIndex((l) => l.includes('Chromium exited ($?); starting it again'));
  expect(at).toBeGreaterThan(0);
  expect(lines[at + 1]).toBe('  kill $w 2>/dev/null');
  expect(lines[at + 3]).toBe('done');
  return `R=${d}\n${lines[at + 2]}`;
}

test('a restart the create asks for starts the next Chromium at once; one that exits by itself waits a second', () => {
  expect(RESTART_NOW_FILE).toBe('/run/pt-browser/restart');
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const d = mkdtempSync(join(tmpdir(), 'browser-restart-'));
    const step = afterExit(sup, d);
    // Asked for: no pause, and the mark is used up.
    writeFileSync(join(d, 'restart'), '');
    let t = performance.now();
    expect(Bun.spawnSync(['sh', '-c', step]).exitCode).toBe(0);
    expect(performance.now() - t).toBeLessThan(500);
    expect(existsSync(join(d, 'restart'))).toBe(false);
    // Not asked for (a crash, the watch's restart): the pause stays, so a Chromium that cannot start does not spin.
    t = performance.now();
    expect(Bun.spawnSync(['sh', '-c', step]).exitCode).toBe(0);
    expect(performance.now() - t).toBeGreaterThanOrEqual(950);
  }
  // The restricted-CDP restart marks it before it kills, as the proxy's does (proxy.test.ts).
  const cmd = RESTART_CHROMIUM_CMD[2];
  expect(cmd).toStartWith(`: >${RESTART_NOW_FILE} 2>/dev/null; `);
  expect(cmd.indexOf(RESTART_NOW_FILE)).toBeLessThan(cmd.indexOf('kill -9'));
});

// ── the display stream (live view, docs/internal/browser-live-view-display.md) ──

test('the headful display is TigerVNC\'s Xvnc: Xvfb\'s screen, RFB on a Unix socket of the browser user only, no TCP', () => {
  const display = guestFiles(HEADFUL_SUPERVISOR)['display.sh'];
  const line = display.split('\n').find((l) => l.includes(' Xtigervnc '))!;
  // The screen the fingerprint reads, as Xvfb drew it: 1920x1080, depth 24, 96 dpi.
  expect(line).toContain('Xtigervnc :1 -geometry 1920x1080 -depth 24 -dpi 96 -ac -nolisten tcp ');
  // RFB on the socket only (no TCP port, no listen address), no password, no clipboard either way,
  // no resize by a viewer, and every viewer shared.
  for (const f of ['-rfbport -1', `-rfbunixpath ${SCREEN_SOCKET}`, '-rfbunixmode 0600', '-SecurityTypes None', '-SendCutText 0', '-AcceptCutText 0',
    '-SendPrimary 0', '-SetPrimary 0', '-AcceptSetDesktopSize 0', '-AlwaysShared', '-BlacklistTimeout 0']) expect(line).toContain(` ${f}`);
  // No viewer's keys or pointer, whatever reaches the socket (review of #4018: Xvnc takes both by default, and a
  // token sent straight to a host's edge reaches the bridge without the control plane's filter).
  for (const f of ['-AcceptKeyEvents 0', '-AcceptPointerEvents 0']) expect(line).toContain(` ${f} `);
  expect(line).not.toMatch(/-interface|-localhost|-websocket|-httpd|-rfbauth|-PasswordFile/);
  // Its directory is made afresh by root and handed to the browser user; a stale socket goes.
  expect(display).toContain('rm -rf $X /tmp/.X1-lock $S; mkdir -m 1777 $X && mkdir -m 700 $S && chown -h kernel:kernel $S || exit 1');
  expect(display).toContain(`rm -f $X/X1 /tmp/.X1-lock ${SCREEN_SOCKET}`);
  expect(SCREEN_SOCKET).toBe('/run/pt-browser/screen/rfb');
  expect(BROWSER_SUPERVISOR).not.toMatch(/Xtigervnc|screen\.cjs|NODE_OPTIONS/);
});

test('the headful CDP proxy loads the display bridge ahead of itself; its command line is every browser\'s', () => {
  const asBrowser = 'HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups --';
  expect(HEADFUL_SUPERVISOR).toContain(`  NODE_OPTIONS=--require=${SCREEN_BRIDGE} ${asBrowser} node $R/cdp-proxy.js\n`);
  expect(BROWSER_SUPERVISOR).toContain(`  ${asBrowser} node $R/cdp-proxy.js\n`);
  // The watch restarts a proxy by its command line, which the bridge leaves as it is.
  expect(watchSh()).toContain("pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'");
  // The proxy itself, every browser's, knows nothing of the screen.
  expect(guestFiles(HEADFUL_SUPERVISOR)['cdp-proxy.js']).toBe(guestFiles(BROWSER_SUPERVISOR)['cdp-proxy.js']);
  expect(guestFiles(HEADFUL_SUPERVISOR)['cdp-proxy.js']).not.toContain('.pt/screen');
});

test('the headful template is a spec build: TigerVNC pinned by sha256 and ldd, no terminal, the bridge, policy and openbox', () => {
  expect(BROWSER_KINDS.headful.route).toBe('/from-spec');
  expect(BROWSER_KINDS.headless.route).toBe('/from-spec');
  const [run, bridge, unzoom, policy, openbox] = HEADFUL_TEMPLATE_BUILD.steps;
  expect(run.op).toBe('run');
  const cmd = (run as { cmd: string }).cmd;
  // One line: the host writes a single-line cmd as `RUN <cmd>`.
  expect(cmd).not.toMatch(/[\r\n]/);
  expect(cmd).toStartWith('set -e; ');
  const deb = 'pool/universe/t/tigervnc/tigervnc-standalone-server_1.12.0+dfsg-4ubuntu0.22.04.1_amd64.deb';
  expect(cmd).toContain(`for u in 'https://snapshot.ubuntu.com/ubuntu/20261117T193803Z/${deb}' 'http://archive.ubuntu.com/ubuntu/${deb}'; do `);
  // Whichever source answers, the bytes are the pinned ones, or the build fails.
  const sum = "echo '1a232f6a8b584a46dd9e86e0576a659f63d07fdcb0324118165a7fccbaecad01  '$D/x.deb | sha256sum -c -";
  expect(cmd).toContain(`curl -fsSL --retry 5 --retry-all-errors -o $D/x.deb "$u" && ${sum} && break; rm -f $D/x.deb; done; ${sum}; `);
  expect(cmd).toContain('install -m 755 $D/x/usr/bin/Xtigervnc /usr/bin/Xtigervnc');
  // A missing library fails the build (a `! cmd` would not, under set -e).
  expect(cmd).toContain("if ldd /usr/bin/Xtigervnc | grep 'not found'; then exit 1; fi");
  for (const t of ['xterm', 'lxterm', 'uxterm', 'koi8rxterm', 'x-terminal-emulator']) expect(cmd).toContain(` ${t}`);
  expect(cmd).toContain('rm -rf /usr/bin/neko /etc/neko /etc/alternatives/x-terminal-emulator');
  // The script's own sh parses it.
  expect(Bun.spawnSync(['sh', '-n', '-c', cmd]).exitCode).toBe(0);
  const content = (s: unknown) => Buffer.from((s as { content_b64: string }).content_b64, 'base64').toString('utf8');
  expect(bridge).toMatchObject({ op: 'copy', dst: SCREEN_BRIDGE, mode: '644' });
  expect(content(bridge)).toBe(readFileSync(join(import.meta.dir, 'guest', 'screen.cjs'), 'utf8'));
  expect(unzoom).toMatchObject({ op: 'copy', dst: ZOOM_RESET, mode: '644' });
  expect(content(unzoom)).toBe(readFileSync(join(import.meta.dir, 'guest', 'unzoom.cjs'), 'utf8'));
  expect(policy).toMatchObject({ op: 'copy', dst: SCREEN_POLICY_FILE, mode: '644' });
  expect(JSON.parse(content(policy))).toEqual(screenPolicy(9222));
  expect(openbox).toMatchObject({ op: 'copy', dst: '/etc/xdg/openbox/rc.xml', mode: '644' });
  // Only Chromium's tabbed windows are maximized: a page's popup keeps the size it asked for (on Dev,
  // window.open(..., "width=500,height=400") read outerWidth 500 and resizeTo worked; with every
  // window maximized it read 1920x1080, which a page can see).
  expect(content(openbox)).toContain('<application role="browser" type="normal">\n      <maximized>yes</maximized>');
  expect(content(openbox)).not.toContain('class="*"');
  expect(content(openbox)).not.toContain('A-Left');
  // The host writes the entrypoint as one Containerfile line, JSON-quoted: within the spec line's bound.
  expect(specCmdLineBytes(HEADFUL_TEMPLATE_BUILD.entrypoint)).toBeLessThanOrEqual(SPEC_LINE_MAX_BYTES);
});

test('the display\'s policy blocks all the restricted policy does and more, allows the same, and wins over it', () => {
  const r = restrictedPolicy(9222), p = screenPolicy(9222);
  for (const u of r.URLBlocklist) expect(p.URLBlocklist).toContain(u);
  for (const u of ['view-source:*', 'javascript://*', 'devtools://*', 'chrome://*', 'file://*', '*:9222']) expect(p.URLBlocklist).toContain(u);
  expect(p.URLAllowlist).toEqual(r.URLAllowlist);
  expect(p.AllowFileSelectionDialogs).toBe(false);
  // The browser's UI holds nothing a viewer could open (review of #4018), and no print dialog
  // freezes a page. On Dev each read "OK" in chrome://policy, ExtensionSettings with a conflict
  // warning against the image's own (this file's applied), 2026-12-04.
  expect(p).toMatchObject({
    PasswordManagerEnabled: false, ExtensionInstallBlocklist: ['*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } },
    IncognitoModeAvailability: 1, BrowserGuestModeEnabled: false, BrowserAddPersonEnabled: false, PrintingEnabled: false,
  });
  // One directory (the image links /etc/opt/chrome_for_testing/policies to /etc/chromium/policies);
  // Chromium takes a policy set in two files from the last name in byte order.
  const base = (f: string) => f.slice(f.lastIndexOf('/') + 1);
  expect(SCREEN_POLICY_FILE.startsWith('/etc/chromium/policies/managed/')).toBe(true);
  expect(RESTRICTED_POLICY_FILE.startsWith('/etc/opt/chrome_for_testing/policies/managed/')).toBe(true);
  expect(Buffer.compare(Buffer.from(base(SCREEN_POLICY_FILE)), Buffer.from(base(RESTRICTED_POLICY_FILE)))).toBe(1);
  expect(Buffer.compare(Buffer.from(base(SCREEN_POLICY_FILE)), Buffer.from('policy.json'))).toBe(1);
});

test('a zoom never outlives its Chromium: before each headful start the profile loses its zoom levels, as the browser user', () => {
  const asBrowser = 'HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups --';
  const reset = `  ${asBrowser} node ${ZOOM_RESET} /var/lib/platinum-browser/profile/Default/Preferences\n`;
  const at = HEADFUL_SUPERVISOR.indexOf(reset);
  const start = HEADFUL_SUPERVISOR.indexOf(`/usr/bin/chromium $(cat $R/$cf) ${CHROMIUM_START_URL}`);
  expect(at).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(at);
  // Inside the restart loop, so every start: a crash, a watch restart, a proxy launch.
  expect(HEADFUL_SUPERVISOR.lastIndexOf('while :; do', at)).toBeGreaterThan(HEADFUL_SUPERVISOR.indexOf('node $R/cdp-proxy.js'));
  expect(BROWSER_SUPERVISOR).not.toContain('unzoom');
  // The script on a profile Chromium wrote with a zoomed site and a default zoom.
  const d = mkdtempSync(join(tmpdir(), 'pt-zoom-'));
  const f = join(d, 'Preferences');
  const prefs = { partition: { per_host_zoom_levels: { x: { 'example.com': { zoom_level: 0.5 } } }, default_zoom_level: { x: 1.2 }, other: 1 }, profile: { name: 'p' } };
  writeFileSync(f, JSON.stringify(prefs), { mode: 0o600 });
  const inode = statSync(f).ino;
  const run = (file: string) => Bun.spawnSync(['node', join(import.meta.dir, 'guest', 'unzoom.cjs'), file]).exitCode;
  expect(run(f)).toBe(0);
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ partition: { other: 1 }, profile: { name: 'p' } });
  // Written beside it and renamed over it (a new file), with the old one's mode, and nothing left behind.
  expect(statSync(f).ino).not.toBe(inode);
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(readdirSync(d)).toEqual(['Preferences']);
  // No profile yet, or one Chromium left half-written: nothing to do, and no failure.
  expect(run(join(d, 'missing'))).toBe(0);
  writeFileSync(f, '{"partition":');
  expect(run(f)).toBe(0);
  expect(readFileSync(f, 'utf8')).toBe('{"partition":');
});

/** The headful supervisor's lines from `if [ -n "$PT_BROWSER_HUMAN" ]; then` to its `fi`. */
function humanBlock(): string[] {
  const l = HEADFUL_SUPERVISOR.split('\n');
  const a = l.indexOf(`  if [ -n "$${HUMAN_ENV}" ]; then`);
  expect(a).toBeGreaterThan(0);
  return l.slice(a, l.indexOf('  fi', a) + 1);
}
const AS_BROWSER_ = 'HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups -- ';

test('a headful Chromium start: with PT_BROWSER_HUMAN no fork on the display wait and node only for a zoomed profile; without it, the lines as before', () => {
  expect(HUMAN_ENV).toBe('PT_BROWSER_HUMAN');
  const block = humanBlock();
  const at = HEADFUL_SUPERVISOR.indexOf(block.join('\n'));
  // Right before the headful Chromium start, inside the restart loop.
  expect(HEADFUL_SUPERVISOR.slice(at + block.join('\n').length)).toStartWith('\n  DISPLAY=:1 TZ="${PT_BROWSER_TZ:-UTC}" env $e ');
  expect(BROWSER_SUPERVISOR).not.toContain(HUMAN_ENV);
  expect(block[3]).toBe('  else');
  // Without it: exactly the zoom reset and display wait of the supervisor before this flag.
  expect(block.slice(4, 6)).toEqual([
    `  ${AS_BROWSER_}node ${ZOOM_RESET} /var/lib/platinum-browser/profile/Default/Preferences`,
    "  n=0; until [ -S /tmp/.X11-unix/X1 ] && DISPLAY=:1 xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done",
  ]);
  // With it: the reset only for a profile that names a zoom level, and the wait on shell tests only.
  expect(block[1]).toBe(`  z=/var/lib/platinum-browser/profile/Default/Preferences; [ -f $z ] && ${AS_BROWSER_}grep -qs zoom_level $z && ${AS_BROWSER_}node ${ZOOM_RESET} $z`);
  expect(block[2]).toBe(`  n=0; until [ -S /tmp/.X11-unix/X1 ] && [ -f ${WM_READY} ] || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done`);
  expect(block[2].replaceAll('||', '').replaceAll('&&', '')).not.toMatch(/xprop|\||\$\((?!\()|`/);
  // The builder's warm-up still waits for the window manager itself (no create's env there yet).
  expect(HEADFUL_EXPANDED).toContain("until [ -S /tmp/.X11-unix/X1 ] && DISPLAY=:1 xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 600 ]");

  // Run, with a stand-in node and xprop, a display socket and the mark.
  const d = mkdtempSync(join(tmpdir(), 'pt-human-start-'));
  const bin = join(d, 'bin');
  Bun.spawnSync(['mkdir', '-p', bin, join(d, 'p', 'Default'), join(d, 'x')]);
  writeFileSync(join(bin, 'node'), `#!/bin/sh\necho "node $*" >>${join(d, 'ran')}\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'xprop'), `#!/bin/sh\necho xprop >>${join(d, 'ran')}; echo '_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x200001'\n`, { mode: 0o755 });
  const sock = Bun.listen({ unix: join(d, 'x', 'X1'), socket: { data() {} } });
  writeFileSync(join(d, 'wm-ready'), '');
  const script = block.join('\n').replaceAll(AS_BROWSER_, '').replaceAll('/var/lib/platinum-browser/profile', join(d, 'p'))
    .replaceAll('/tmp/.X11-unix', join(d, 'x')).replaceAll(WM_READY, join(d, 'wm-ready'));
  const run = (human: boolean) => {
    rmSync(join(d, 'ran'), { force: true });
    const r = Bun.spawnSync(['sh', '-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...(human ? { PT_BROWSER_HUMAN: '1' } : {}) } });
    expect(r.stderr.toString()).toBe('');
    expect(r.exitCode).toBe(0);
    return existsSync(join(d, 'ran')) ? readFileSync(join(d, 'ran'), 'utf8').trim().split('\n') : [];
  };
  const prefs = join(d, 'p', 'Default', 'Preferences');
  // A create's first start (no profile yet): with the flag nothing runs at all; without it node and xprop, as before.
  expect(run(true)).toEqual([]);
  expect(run(false)).toEqual([`node ${ZOOM_RESET} ${prefs}`, 'xprop']);
  // A profile with no zoom: nothing either; a zoomed site or a default zoom: the reset runs on the file.
  writeFileSync(prefs, JSON.stringify({ partition: { other: 1 }, profile: { name: 'p' } }));
  expect(run(true)).toEqual([]);
  writeFileSync(prefs, JSON.stringify({ partition: { per_host_zoom_levels: { x: { 'example.com': { zoom_level: 0.5 } } } } }));
  expect(run(true)).toEqual([`node ${ZOOM_RESET} ${prefs}`]);
  writeFileSync(prefs, JSON.stringify({ partition: { default_zoom_level: { x: 1.2 } } }));
  expect(run(true)).toEqual([`node ${ZOOM_RESET} ${prefs}`]);
  sock.stop(true);
  rmSync(d, { recursive: true, force: true });
});

test('the window manager loop marks the display while openbox owns it, and unmarks it when openbox exits', async () => {
  expect(WM_READY).toBe('/run/pt-browser/wm-ready');
  // The window manager loop, run with a stand-in openbox (owns the display 0.3 s after it starts,
  // exits after 1.2 s) and xprop: the mark is there while openbox owns the display, gone once it
  // exits, and back when the loop has started it again.
  const display = guestFiles(HEADFUL_SUPERVISOR)['display.sh'];
  const loop = display.slice(display.indexOf('(while :; do\n  until [ -S $X/X1 ]'));
  expect(loop).toContain(`: >${WM_READY}`);
  const d = mkdtempSync(join(tmpdir(), 'pt-wm-'));
  const bin = join(d, 'bin');
  Bun.spawnSync(['mkdir', '-p', bin]);
  writeFileSync(join(bin, 'openbox'), `#!/bin/sh\nsleep 0.3; : >${d}/owned; sleep 0.9; rm -f ${d}/owned; exit 3\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'xprop'), `#!/bin/sh\n[ -f ${d}/owned ] && echo '_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x200001' || echo '_NET_SUPPORTING_WM_CHECK:  not found.'\n`, { mode: 0o755 });
  const sock = Bun.listen({ unix: join(d, 'X1'), socket: { data() {} } });
  const mark = join(d, 'wm-ready');
  const script = `X=${d} o=/dev/null\n${loop.replaceAll(WM_READY, mark).replace('HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups -- openbox', 'openbox')}wait\n`;
  const p = Bun.spawn(['timeout', '6', 'sh', '-c', script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: 'pipe', stderr: 'pipe' });
  const seen: string[] = [];
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < 3600) {
    const now = existsSync(mark) ? 'marked' : 'unmarked';
    if (now !== last) { seen.push(now); last = now; }
    await Bun.sleep(20);
  }
  p.kill(15);
  await p.exited;
  sock.stop(true);
  expect(seen.slice(0, 4)).toEqual(['unmarked', 'marked', 'unmarked', 'marked']);
  expect(await new Response(p.stdout).text()).toContain('[pt-browser] the window manager exited (3); starting it again');
  rmSync(d, { recursive: true, force: true });
}, 15_000);

// The image's own policy (Dev guest, 2026-12-03) with the two permission lines the image ships.
const IMAGE_POLICY = `{
  "PasswordManagerEnabled": false,
  "DefaultNotificationsSetting": 2,
  "DefaultGeolocationSetting": 2,
  "DefaultSearchProviderEnabled": true,
  "NewTabPageLocation": "https://start.duckduckgo.com/",
  "ExtensionSettings": {
    "*": {
      "allowed_types": ["extension"],
      "install_sources": ["*"]
    }
  }
}
`;

test('back/forward cache: Chromium starts from its list less --disable-back-forward-cache only when the create asked for it', () => {
  expect(BFCACHE_OFF_SWITCH).toBe('--disable-back-forward-cache');
  expect(LIST_STEP_ENVS.has(BFCACHE_ENV)).toBe(true);
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const files = guestFiles(sup);
    for (const [camo, bf, list, on] of [['', '', 'chromium.flags', false], ['', '1', 'chromium.flags', true], ['3', '1', 'chromium-camo3.flags', true],
      ['4', '1', 'chromium-camo3.flags', true], ['3', '', 'chromium-camo3.flags', false], ['', '0', 'chromium.flags', false], ['', 'yes', 'chromium.flags', false]] as const) {
      const base = files[list].split(' ');
      // The switch sits between two others in every shipped list, where the step's pattern (a space each side) finds it.
      expect(base.indexOf(BFCACHE_OFF_SWITCH)).toBeGreaterThan(0);
      expect(base.indexOf(BFCACHE_OFF_SWITCH)).toBeLessThan(base.length - 1);
      const got = listChosen(sup, { ...(camo ? { [CAMO_ENV]: camo } : {}), ...(bf ? { [BFCACHE_ENV]: bf } : {}) });
      expect([camo, bf, got]).toEqual([camo, bf, on ? base.filter((f) => f !== BFCACHE_OFF_SWITCH) : base]);
    }
  }
  // The capture builder's warm-up keeps the regular list.
  expect(BROWSER_EXPANDED).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile');
});

test('the boot policy edit: permissions at their defaults, new tabs blank, no file dialog, valid JSON, idempotent', () => {
  const d = mkdtempSync(join(tmpdir(), 'browser-policy-'));
  const f = join(d, 'policy.json');
  writeFileSync(f, IMAGE_POLICY);
  const cmd = guestFiles(BROWSER_SUPERVISOR)['policy.sh'].replaceAll('/etc/chromium/policies/managed/policy.json', f);
  expect(cmd).toContain(f);
  expect(UNBLOCK_PERMISSIONS).toContain('NewTabPageLocation');
  for (let run = 0; run < 2; run++) {           // a cold boot runs it again on the same file
    expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(0);
    const p = JSON.parse(readFileSync(f, 'utf8'));
    expect(p.NewTabPageLocation).toBe('about:blank');
    expect(p.AllowFileSelectionDialogs).toBe(false);
    expect(p.SpellcheckEnabled).toBe(false);
    expect(p.DefaultNotificationsSetting).toBeUndefined();
    expect(p.DefaultGeolocationSetting).toBeUndefined();
    expect(p.PasswordManagerEnabled).toBe(false);
    expect(readFileSync(f, 'utf8').match(/AllowFileSelectionDialogs/g)).toHaveLength(1);
  }
});

// ── camouflage wave 3 (browsers.camo_wave3) ─────────────────────────────────

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

test('unlocked off: Chromium gets the switches it had before, byte for byte; on: the same with site isolation off', () => {
  // The lists every browser gets without the grant are main's, as the wave-3 test below pins them.
  expect([sha(CHROMIUM_FLAGS.join(' ')), sha(HEADFUL_FLAGS.join(' '))]).toEqual(['57fdde4a310beafe', '79c2d24861c4ac9c']);
  expect(UNLOCKED_SWITCHES).toEqual({ add: ['--disable-site-isolation-trials'], disableFeatures: ['IsolateOrigins', 'site-per-process'] });
  const list = (flags: readonly string[], k: string) => flags.find((f) => f.startsWith(k))!.slice(k.length).split(',');
  for (const [a, b] of [[CHROMIUM_FLAGS, CHROMIUM_FLAGS_UNLOCKED], [CHROMIUM_FLAGS_CAMO3, CHROMIUM_FLAGS_CAMO3_UNLOCKED],
    [HEADFUL_FLAGS, HEADFUL_FLAGS_UNLOCKED], [HEADFUL_FLAGS_CAMO3, HEADFUL_FLAGS_CAMO3_UNLOCKED]] as const) {
    // Every other switch as it was, in order, then the one added; the disabled features gain the two, at the end.
    expect(b.filter((f) => !f.startsWith('--disable-features='))).toEqual([...a.filter((f) => !f.startsWith('--disable-features=')), '--disable-site-isolation-trials']);
    expect(list(b, '--disable-features=')).toEqual([...list(a, '--disable-features='), 'IsolateOrigins', 'site-per-process']);
    // Nothing a page reads moves: the Media Router stays on, the enabled features are the same, the sandbox switch as it was.
    expect(list(b, '--disable-features=')).not.toContain('MediaRouter');
    expect(list(b, '--enable-features=')).toEqual(list(a, '--enable-features='));
    expect(b.includes('--no-zygote')).toBe(false);
  }
});

test('the supervisor starts Chromium from the unlocked list only when the create asked for it, never for a restricted browser', () => {
  expect(LIST_STEP_ENVS.has(UNLOCKED_ENV)).toBe(true);
  for (const [sup, off, offCamo, on, onCamo] of [
    [BROWSER_SUPERVISOR, CHROMIUM_FLAGS, CHROMIUM_FLAGS_CAMO3, CHROMIUM_FLAGS_UNLOCKED, CHROMIUM_FLAGS_CAMO3_UNLOCKED],
    [HEADFUL_SUPERVISOR, HEADFUL_FLAGS, HEADFUL_FLAGS_CAMO3, HEADFUL_FLAGS_UNLOCKED, HEADFUL_FLAGS_CAMO3_UNLOCKED]] as const) {
    for (const [camo, u, cdp, want] of [['', '', '', off], ['', '1', '', on], ['3', '1', '', onCamo], ['4', '1', '', onCamo], ['3', '', '', offCamo],
      ['', '1', 'restricted', off], ['3', '1', 'restricted', offCamo], ['', '0', '', off], ['', 'yes', '', off]] as const) {
      const got = listChosen(sup, { ...(camo ? { [CAMO_ENV]: camo } : {}), ...(u ? { [UNLOCKED_ENV]: u } : {}), ...(cdp ? { [CDP_ACCESS_ENV]: cdp } : {}) });
      expect([camo, u, cdp, got]).toEqual([camo, u, cdp, [...want]]);
    }
  }
  // The capture builder's warm-up keeps the regular list.
  expect(BROWSER_EXPANDED).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile');
});

test('wave 3 off: Chromium gets the switches it had before, byte for byte; on: the same less six', () => {
  // The browser fold's CHROMIUM_FLAGS and HEADFUL_FLAGS without wave 3 (its merge base in #3923, 9db4aa737^1,
  // which carries #3977's Media Router and the other members' switches), joined as the guest's chromium.flags.
  expect([sha(CHROMIUM_FLAGS.join(' ')), sha(HEADFUL_FLAGS.join(' '))]).toEqual(['57fdde4a310beafe', '79c2d24861c4ac9c']);
  for (const [sup, off, on] of [[BROWSER_SUPERVISOR, CHROMIUM_FLAGS, CHROMIUM_FLAGS_CAMO3], [HEADFUL_SUPERVISOR, HEADFUL_FLAGS, HEADFUL_FLAGS_CAMO3]] as const) {
    const files = guestFiles(sup);
    expect(files['chromium.flags']).toBe(off.join(' '));
    expect(files['chromium-camo3.flags']).toBe(on.join(' '));
    const gone = off.filter((f) => !on.includes(f)), added = on.filter((f) => !off.includes(f));
    expect(gone.filter((f) => !/^--(disable|enable)-features=/.test(f)).sort()).toEqual(
      ['--autoplay-policy=no-user-gesture-required', '--disable-ipc-flooding-protection', '--disable-popup-blocking',
        ...(sup === BROWSER_SUPERVISOR ? ['--hide-scrollbars'] : [])].sort());
    // The feature lists lose one feature each and keep the rest in order.
    const list = (flags: readonly string[], k: string) => flags.find((f) => f.startsWith(k))!.slice(k.length).split(',');
    expect(list(on, '--disable-features=')).toEqual(list(off, '--disable-features=').filter((x) => x !== 'ThirdPartyStoragePartitioning'));
    expect(list(on, '--enable-features=')).toEqual(['DevToolsWebMCPSupport']);
    expect(added.every((f) => /^--(disable|enable)-features=/.test(f))).toBe(true);
  }
});

test('lean launch off: Chromium gets the switches it had before, byte for byte; on: the same with the omnibox popups\' WebUI off', () => {
  // The lists every browser gets without the grant are main's, as the wave-3 test below pins them.
  expect([sha(CHROMIUM_FLAGS.join(' ')), sha(HEADFUL_FLAGS.join(' '))]).toEqual(['57fdde4a310beafe', '79c2d24861c4ac9c']);
  expect(LEAN_DISABLED_FEATURES).toEqual(['WebUIOmniboxPopup', 'WebUIOmniboxAimPopup']);
  const list = (flags: readonly string[], k: string) => flags.find((f) => f.startsWith(k))!.slice(k.length).split(',');
  for (const [off, on] of [[CHROMIUM_FLAGS, CHROMIUM_FLAGS_LEAN], [CHROMIUM_FLAGS_CAMO3, CHROMIUM_FLAGS_CAMO3_LEAN],
    [HEADFUL_FLAGS, HEADFUL_FLAGS_LEAN], [HEADFUL_FLAGS_CAMO3, HEADFUL_FLAGS_CAMO3_LEAN]] as const) {
    // Every other switch as it was, in order; the disabled features gain the two, at the end.
    expect(on.filter((f) => !f.startsWith('--disable-features='))).toEqual(off.filter((f) => !f.startsWith('--disable-features=')));
    expect(list(on, '--disable-features=')).toEqual([...list(off, '--disable-features='), ...LEAN_DISABLED_FEATURES]);
    // Nothing a page reads moves: the Media Router stays on, the enabled features are the same.
    expect(list(on, '--disable-features=')).not.toContain('MediaRouter');
    expect(list(on, '--enable-features=')).toEqual(list(off, '--enable-features='));
  }
});

test('the supervisor starts Chromium from the lean list only when the create asked for it, on either wave', () => {
  expect(LIST_STEP_ENVS.has(LEAN_ENV)).toBe(true);
  for (const [sup, off, offCamo, on, onCamo] of [
    [BROWSER_SUPERVISOR, CHROMIUM_FLAGS, CHROMIUM_FLAGS_CAMO3, CHROMIUM_FLAGS_LEAN, CHROMIUM_FLAGS_CAMO3_LEAN],
    [HEADFUL_SUPERVISOR, HEADFUL_FLAGS, HEADFUL_FLAGS_CAMO3, HEADFUL_FLAGS_LEAN, HEADFUL_FLAGS_CAMO3_LEAN]] as const) {
    for (const [camo, l, want] of [['', '', off], ['', '1', on], ['3', '', offCamo], ['3', '1', onCamo], ['4', '1', onCamo], ['', '0', off], ['', 'yes', off]] as const) {
      const got = listChosen(sup, { ...(camo ? { [CAMO_ENV]: camo } : {}), ...(l ? { [LEAN_ENV]: l } : {}) });
      expect([camo, l, got]).toEqual([camo, l, [...want]]);
    }
  }
  // The capture builder's warm-up and a live image's Chromium keep the regular list.
  expect(BROWSER_EXPANDED).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile');
});

test('the supervisor starts Chromium with the wave-3 switches only when the create asked for wave 3 or 4', () => {
  const line = BROWSER_SUPERVISOR.split('\n').find((l) => l.includes('cf=chromium.flags'))!;
  expect(line).toContain(`case "$${CAMO_ENV}" in 3|4)`);
  // Wave 4 is wave 3's switches (image.ts CAMO_ENV); anything else is main's list.
  for (const [v, want] of [['', 'chromium.flags'], ['3', 'chromium-camo3.flags'], ['4', 'chromium-camo3.flags'], ['1', 'chromium.flags'], ['5', 'chromium.flags'], ['34', 'chromium.flags']] as const) {
    const r = Bun.spawnSync(['sh', '-c', `${line}; printf %s "$cf"`], { env: { PATH: process.env.PATH!, ...(v ? { [CAMO_ENV]: v } : {}) } });
    expect([v, r.stdout.toString()]).toEqual([v, want]);
  }
  expect(BROWSER_SUPERVISOR).toContain('/usr/bin/chromium $(cat $R/$cf)');
  expect(HEADFUL_SUPERVISOR).toContain('/usr/bin/chromium $(cat $R/$cf)');
});

/** The supervisor's list choice and list steps, run in sh over its guest bundle: the switches Chromium starts with. */
function listChosen(sup: string, env: Record<string, string>): string[] {
  const lines = sup.split('\n');
  const at = lines.findIndex((l) => l.includes('cf=chromium.flags'));
  const R = mkdtempSync(join(tmpdir(), 'list-'));
  try {
    for (const [k, v] of Object.entries(guestFiles(sup))) if (k.endsWith('.flags') || /^flags-[a-z]+\.sh$/.test(k)) writeFileSync(join(R, k), v);
    const r = Bun.spawnSync(['sh', '-c', `${lines[at]}\n${lines[at + 1]}\ncat "$R/$cf"`], { env: { PATH: process.env.PATH!, R, ...env } });
    if (r.exitCode !== 0) throw new Error(`list choice: ${r.stderr.toString()}`);
    return r.stdout.toString().trim().split(/\s+/);
  } finally { rmSync(R, { recursive: true, force: true }); }
}

test('list steps: the supervisor sources each one after it picks a list; with no step env set, Chromium gets the shipped list', () => {
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) {
    const lines = sup.split('\n');
    const at = lines.findIndex((l) => l.includes('cf=chromium.flags'));
    expect(lines[at + 1]).toBe('  for s in $R/flags-*.sh; do [ -f "$s" ] && . "$s"; done');
    const files = guestFiles(sup);
    for (const name of Object.keys(LIST_STEPS)) expect(files[name]).toBe(LIST_STEPS[name]);
    expect(listChosen(sup, {})).toEqual(files['chromium.flags'].split(' '));
    expect(listChosen(sup, { [CAMO_ENV]: '3' })).toEqual(files['chromium-camo3.flags'].split(' '));
  }
  expect(LIST_STEP_ENVS.size).toBe(Object.keys(LIST_STEPS).length);
});

test('the shipped init script: wave 3 strict, the script every other browser gets as it shipped before', () => {
  const s = guestFiles(BROWSER_SUPERVISOR)['stealth.cjs'];
  expect(s).toMatch(/function ptStealth3\([^)]*\)\{"use strict";/);
  expect(s).toMatch(/^function ptStealth\(fp,inWorker,workerHost\)\{const g=globalThis/);
  expect(() => strictStealth('function other(){}')).toThrow(/ptStealth3/);
});

describe('the CAPTCHA agent is seen running in every mode it starts in', () => {
  // Dev 2026-12-06: every mode "auto" create failed with 502 after 23 s, because the agent of an auto
  // browser logs "watching pages (egress …)" and the create waited only for the two other lines.
  const agent = require('./guest/captcha-agent.cjs') as { startLine: (cfg: { mode: string; recover?: boolean }, egress: string | null) => string };
  const grepPattern = /grep -aqE '([^']+)'/.exec(captchaAgentInstallCmd(20)[2]!)![1]!;
  const modes: Array<[string, { mode: string; recover?: boolean }, string | null]> = [
    ['manual (solve: manual)', { mode: 'manual' }, null],
    ['CAPTCHAs only (solve: auto)', { mode: 'auto' }, null],
    ['first-page block recovery, solve: auto', { mode: 'auto', recover: true }, null],
    ['first-page block recovery, solve: manual', { mode: 'manual', recover: true }, null],
    ['mode "auto" with CAPTCHA solving', { mode: 'auto' }, 'direct'],
    ['mode "auto" on the exit, CAPTCHAs off', { mode: 'off' }, 'residential'],
  ];
  for (const [name, cfg, egress] of modes) {
    test(`${name}: the start line satisfies both the create's wait and the guest's grep`, () => {
      const line = `[pt-captcha] ${agent.startLine(cfg, egress)}`;
      expect(CAPTCHA_AGENT_READY.test(line)).toBe(true);
      const dir = mkdtempSync(join(tmpdir(), 'pt-agent-start-'));
      try {
        const log = join(dir, 'app.log');
        writeFileSync(log, `chromium up\n${line}\n`);
        expect(Bun.spawnSync(['grep', '-aqE', grepPattern, log]).exitCode).toBe(0);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
  test('the auto start line is the one an auto browser\'s agent logs', () => {
    expect(agent.startLine({ mode: 'auto' }, 'direct')).toBe('watching pages (egress direct, solving CAPTCHAs)');
  });
});
