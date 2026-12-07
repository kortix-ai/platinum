// A warm pool's CAPTCHA agent (guest/captcha-agent.cjs idle mode; image.ts captchaAgentIdleCmd and
// captchaAgentClaimCmd): the fill puts the agent in place with no config, the supervisor runs it, and it
// waits holding nothing; a claim moves the config into place and the agent starts on it at once, its start
// line naming the claim's nonce.
//
// The agent runs as the guest runs it (node, its own process, the supervisor's loop stood in for by a
// shell loop of the same shape); the commands run in sh as written, their guest paths pointed at a
// temporary directory (`chown root:root` dropped: the test is not root). Mode "manual" starts without
// Chromium, so no browser is needed.

import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPTCHA_AGENT_FILE, CAPTCHA_AGENT_IDLE, CAPTCHA_AGENT_IDLE_FILE, CAPTCHA_AGENT_JS, CAPTCHA_AGENT_STARTED_FILE, CAPTCHA_CONFIG, captchaAgentClaimCmd, captchaAgentIdleCmd, captchaAgentInstallCmd, LAUNCH_DIR } from '../image';

const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(9); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function guest() {
  const root = mkdtempSync(join(tmpdir(), 'pt-captcha-idle-'));
  dirs.push(root);
  const L = join(root, 'launch');
  mkdirSync(L);
  writeFileSync(join(root, 'app.log'), '');
  return { root, L, log: join(root, 'app.log') };
}
type G = ReturnType<typeof guest>;
/** The supervisor's loop for the agent (image.ts), its paths in `g`: runs the agent whenever its file is there. */
function supervisor(g: G) {
  const p = Bun.spawn(['bash', '-c', `while :; do [ -f ${g.L}/captcha-agent.cjs ] && node ${g.L}/captcha-agent.cjs ${g.L}/captcha.json >>${g.log} 2>&1; sleep 1; done`], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(p);
}
const local = (g: G, cmd: string[]) => cmd[2].replaceAll(LAUNCH_DIR, g.L).replaceAll('/var/log/pt-app.log', g.log).replaceAll('chown root:root', 'true');
async function sh(script: string) {
  const p = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
  return { code: await p.exited, err: await new Response(p.stderr).text() };
}
const config = (nonce?: string) => JSON.stringify({ endpoint: 'https://api.invalid', token: 'ptc_brw_TEST_x', mode: 'manual', wait: {}, ...(nonce ? { nonce } : {}) });
const logOf = (g: G) => readFileSync(g.log, 'utf8');

test('the fill: the agent in place with no config idles under the supervisor; never a config', async () => {
  const g = guest();
  supervisor(g);
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  const r = await sh(local(g, captchaAgentIdleCmd(8)));
  expect([r.code, r.err]).toEqual([0, '']);
  expect(logOf(g)).toContain(CAPTCHA_AGENT_IDLE);
  expect(existsSync(join(g.L, 'captcha-agent.cjs'))).toBe(true);
  expect(existsSync(join(g.L, 'captcha.json'))).toBe(false);
}, 20_000);

test('the claim: the config moved into place starts the idle agent at once, its start line naming the nonce', async () => {
  const g = guest();
  supervisor(g);
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  expect((await sh(local(g, captchaAgentIdleCmd(8)))).code).toBe(0);
  writeFileSync(join(g.L, 'captcha.json.new'), config('n-claim1'));
  chmodSync(join(g.L, 'captcha.json.new'), 0o644);
  const t0 = performance.now();
  const r = await sh(local(g, captchaAgentClaimCmd('n-claim1', 5000)));
  const ms = performance.now() - t0;
  expect([r.code, r.err]).toEqual([0, '']);
  expect(logOf(g)).toContain('[pt-captcha] manual mode: solving only when asked (nonce n-claim1)');
  // The token's file: 0600, in place, nothing left beside it.
  expect(statSync(join(g.L, 'captcha.json')).mode & 0o777).toBe(0o600);
  expect(existsSync(join(g.L, 'captcha.json.new'))).toBe(false);
  // No supervisor look and no node start in it: the agent was already running.
  expect(ms).toBeLessThan(800);
}, 20_000);

test('the claim on a browser with no idle agent: exit 5, the config it was handed removed, nothing in place', async () => {
  const g = guest();
  writeFileSync(join(g.L, 'captcha.json.new'), config('n-absent'));
  const r = await sh(local(g, captchaAgentClaimCmd('n-absent', 2000)));
  expect(r.code).toBe(5);
  expect(existsSync(join(g.L, 'captcha.json.new'))).toBe(false);
  expect(existsSync(join(g.L, 'captcha.json'))).toBe(false);
  // An agent file with no idle agent running (a supervisor that never ran it): the same.
  writeFileSync(join(g.L, 'captcha-agent.cjs'), CAPTCHA_AGENT_JS);
  writeFileSync(join(g.L, 'captcha.json.new'), config('n-absent2'));
  expect((await sh(local(g, captchaAgentClaimCmd('n-absent2', 2000)))).code).toBe(5);
  expect(existsSync(join(g.L, 'captcha.json'))).toBe(false);
}, 20_000);

test('a fill never puts the agent beside a config there already', async () => {
  const g = guest();
  writeFileSync(join(g.L, 'captcha.json'), config());
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  expect((await sh(local(g, captchaAgentIdleCmd(2)))).code).toBe(6);
  expect(existsSync(join(g.L, 'captcha-agent.cjs'))).toBe(false);
}, 20_000);

test('a create\'s agent, its config there before it starts, runs at once as before: no idle line, no nonce', async () => {
  const g = guest();
  writeFileSync(join(g.L, 'captcha.json'), config());
  writeFileSync(join(g.L, 'captcha-agent.cjs'), CAPTCHA_AGENT_JS);
  supervisor(g);
  for (let i = 0; i < 100 && !/manual mode/.test(logOf(g)); i++) await Bun.sleep(50);
  expect(logOf(g)).toContain('[pt-captcha] manual mode: solving only when asked');
  expect(logOf(g)).not.toContain(CAPTCHA_AGENT_IDLE);
  expect(logOf(g)).not.toContain('(nonce');
}, 20_000);

test('the guest paths the commands name are the ones the agent and the supervisor use', () => {
  expect(CAPTCHA_AGENT_FILE).toBe(`${LAUNCH_DIR}/captcha-agent.cjs`);
  expect(CAPTCHA_CONFIG).toBe(`${LAUNCH_DIR}/captcha.json`);
  expect(() => captchaAgentClaimCmd('bad nonce;rm', 1000)).toThrow();
});

// Review of #4234: the claim found the idle agent by its line in the last 64 KiB of the app log, which a
// busy browser's log can push out of it; it then installed the agent the regular way, whose config was
// written in place, where the idle agent could read it half-written. Now both are state files beside the
// config, and every config is moved in whole.
test('a claim finds the idle agent by its state file however much the log has grown since', async () => {
  const g = guest();
  supervisor(g);
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  expect((await sh(local(g, captchaAgentIdleCmd(8)))).code).toBe(0);
  expect(readFileSync(join(g.L, 'captcha-agent.idle'), 'utf8').trim()).toMatch(/^\d+$/);
  // 200 KiB of a browser's own logging after the idle line.
  writeFileSync(g.log, logOf(g) + 'x'.repeat(200 * 1024) + '\n');
  writeFileSync(join(g.L, 'captcha.json.new'), config('n-late1'));
  const r = await sh(local(g, captchaAgentClaimCmd('n-late1', 5000)));
  expect([r.code, r.err]).toEqual([0, '']);
  expect(readFileSync(join(g.L, 'captcha-agent.started'), 'utf8').trim()).toBe('n-late1');
  // The idle state is gone once it runs.
  expect(existsSync(join(g.L, 'captcha-agent.idle'))).toBe(false);
}, 20_000);

test('a stale idle state file (its agent gone) is no idle agent: exit 5', async () => {
  const g = guest();
  writeFileSync(join(g.L, 'captcha-agent.cjs'), CAPTCHA_AGENT_JS);
  writeFileSync(join(g.L, 'captcha-agent.idle'), '2147480000\n');
  writeFileSync(join(g.L, 'captcha.json.new'), config('n-stale'));
  expect((await sh(local(g, captchaAgentClaimCmd('n-stale', 2000)))).code).toBe(5);
  expect(existsSync(join(g.L, 'captcha.json'))).toBe(false);
}, 20_000);

test('the regular install moves the config in whole, so an idle agent starts on it', async () => {
  const g = guest();
  supervisor(g);
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  expect((await sh(local(g, captchaAgentIdleCmd(8)))).code).toBe(0);
  const pid = readFileSync(join(g.L, 'captcha-agent.idle'), 'utf8').trim();
  // The install, as a create (or a claim that found no idle agent) runs it: config and agent beside their places.
  writeFileSync(join(g.L, 'captcha.json.new'), config());
  writeFileSync(join(g.L, 'captcha-agent.cjs.new'), CAPTCHA_AGENT_JS);
  const r = await sh(local(g, captchaAgentInstallCmd(8)));
  expect([r.code, r.err]).toEqual([0, '']);
  expect(statSync(join(g.L, 'captcha.json')).mode & 0o777).toBe(0o600);
  expect(existsSync(join(g.L, 'captcha.json.new'))).toBe(false);
  // The idle agent took it: no crash, no restart (its pid is the one that started on it).
  await Bun.sleep(300);
  expect(logOf(g)).not.toMatch(/Unexpected|SyntaxError|JSON/);
  expect(existsSync(join(g.L, 'captcha-agent.idle'))).toBe(false);
  expect(() => process.kill(Number(pid), 0)).not.toThrow();
}, 20_000);

test('the state files the commands name are the ones beside the config', () => {
  expect(CAPTCHA_AGENT_IDLE_FILE).toBe(`${LAUNCH_DIR}/captcha-agent.idle`);
  expect(CAPTCHA_AGENT_STARTED_FILE).toBe(`${LAUNCH_DIR}/captcha-agent.started`);
});
